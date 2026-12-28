/**
 * ADR 1191 — tenant teardown as ONE walk of the data catalog (Data A+ plan
 * Wave 3, WS12 REF-5), in COMPARE MODE.
 *
 * Tenant teardown (the account-delete route and the ADR 0372 anon-tenant sweep)
 * is a hand-sequenced list of about ten purge calls, each added when someone
 * found the store the list before it forgot (KT-D1 kanban, ADR 0473 `wfreg:`,
 * KB-2 vectors, ADR 0434 active workspace, …). The catalog (ADR 1182) now
 * declares every collection's tenant keying and references, so the teardown
 * can be GENERATED: every declared store that holds a tenant's rows, children
 * before parents. This module:
 *
 *  1. `planTenantTeardown(entries)` — the generated plan, ordered by the
 *     catalog's declared references (a store is listed before every store it
 *     points at). Reference targets outside the feature store (`run`, `wfreg`,
 *     `sql:<table>`) are planned as `external` steps.
 *  2. `compareTenantTeardown(storage, tenantId, …)` — AFTER the hand-sequenced
 *     teardown has finished, probes each planned store for rows still held for
 *     the tenant (`leftover`), and lists the stores the hand list touched that
 *     the catalog does not declare (`undeclared`). Read-only; the hand teardown
 *     stays authoritative.
 *  3. A per-tenant PROGRESS record: the step reached, with timestamps, so a
 *     crashed teardown can be seen. Deleted when the teardown completes; kept
 *     (as `failed`) when it throws; never re-marked once done (review H1). It
 *     expires after 30 days (review H2): an `anon` record is retried by the
 *     anonymous-tenant sweep until it finishes, and an `account` record is
 *     keyed and labelled by a HASH of the tenant id, never the id itself.
 *
 * Bounded like ADR 1188 after its review, and since review H3 the SCAN is
 * bounded too, not only the result: a store probe reads at most `scanCap` keys
 * (`kvScanContaining`, an index range cut in the database, under a statement
 * timeout set to the remaining wall budget), and returns at most
 * `rowsPerStore` + 1 matches. Per-row point reads are budgeted, and a read
 * budget and wall-clock budget are checked before each store and each per-row
 * read. A store not fully read is `incomplete`; one past the budget is
 * `not-reached`; an `indexed` store whose rows carry no `tenantId` can only be
 * checked through its index markers and is `markers-only` (review M1); a
 * compare is `complete` only with none of the three. Never throws into
 * the teardown, never deletes or writes a data row: its only writes are the
 * summary row and the progress rows, both OUTSIDE the `hostext:` keyspace and
 * written with no `tenant_id` stamp, so the teardown it observes (whose SQL
 * half deletes every row stamped with the tenant) never deletes them.
 *
 * End-of-wave grade fixes (2026-11-29, ADR 1191 correction note):
 *  - TDW-1: a record's `expiresAt` is fixed at `startedAt + TTL` and carried
 *    across retries; `attempts` counts failures, and at
 *    `TEARDOWN_MAX_ATTEMPTS` the record is `failed-permanent` and no longer
 *    retried (it still expires).
 *  - TDW-2: the progress sweep runs on every retention tick, before the
 *    `OPENWOP_RETENTION_SWEEP_ENABLED` gate (`retentionSweepDaemon.ts`).
 *  - TDW-3: `teardownCompareVerdict` — `clean` only when no leftover AND at
 *    least one compare completed; otherwise `unverified`.
 *  - TDW-4: `unprobed` names every store the walk did not read (external
 *    steps, host-global stores holding tenant data, `hostsurf:*`, vectors).
 *  - TDW-5: a `field` / `indexed` store is scanned in the tenant's stamped
 *    slice (ADR 1180 `tenant_id`, unstamped rows kept), child namespaces
 *    excluded in SQL, so the cap covers the tenant's rows, not the store's.
 *  - TDW-6: a retry is claimed with a CAS lease (`claimTeardownRetry`), and an
 *    anon tenant active since its teardown started is not retried.
 *  - TDW-7: the account reference is an HMAC keyed by a host secret.
 *  - W3WF-2: the compare runs under the named host job `teardown-compare`.
 *  - W3WF-3: the `wfreg:` definitions the purge deleted are probed by id.
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { Storage } from '../storage/storage.js';
import { createLogger } from '../observability/logger.js';
import { buildDataCatalog, declaredPurgeHooks, PURGE_HOOK_EXTERNAL_STORES, type CollectionDeclaration, type PurgeHookDeclaration, type TenantKeying } from './dataCatalog.js';
import { readSource, tenantOfRow, type CatalogEntryLike } from './orphanScan.js';
import { runUnderWorkerContract } from '../storage/eventEraAdapter.js';

const log = createLogger('host.tenantTeardownWalk');

export const TEARDOWN_SUMMARY_KEY = 'tenant-teardown:summary';
export const TEARDOWN_PROGRESS_PREFIX = 'tenant-teardown:progress:';
const DEFAULT_ROWS_PER_STORE = 50;
const DEFAULT_MAX_READS = 2000;
const DEFAULT_BUDGET_MS = 30_000;
/** Review H3: keys one store probe may scan, whatever it matches. */
const DEFAULT_SCAN_CAP = 5000;
const MAX_IN_FLIGHT = 1;
const SUMMARY_MAX_STORES = 200;
const SUMMARY_MAX_UNDECLARED = 100;
const DAY_MS = 86_400_000;
/** A running teardown not updated for this long is reported as stalled. */
export const TEARDOWN_STALL_MS = 15 * 60_000;
/** Review H2: a progress record is written with an `expiresAt` this far ahead,
 *  and the anonymous-tenant sweep deletes it once that has passed. */
export const TEARDOWN_PROGRESS_TTL_MS = 30 * DAY_MS;
/** Review H2: an unfinished record not updated for this long is old news, shown
 *  as `info` rather than `attention`. */
export const TEARDOWN_PROGRESS_OLD_MS = 7 * DAY_MS;
/** Review M3: the heartbeat writes at most this often. */
export const TEARDOWN_HEARTBEAT_MS = 30_000;
/** REF-5b bar: complete compares in the window before the destructive switch. */
export const REF5B_MIN_COMPLETE_COMPARES = 10;
/** TDW-1: failed attempts after which an anon record is `failed-permanent`. */
export const TEARDOWN_MAX_ATTEMPTS = 5;
/** TDW-6: how long a claimed retry is held before another instance may take it. */
export const TEARDOWN_RETRY_LEASE_MS = 15 * 60_000;
const SUMMARY_MAX_UNPROBED = 100;

const positiveInt = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

/**
 * `OPENWOP_TEARDOWN_COMPARE`: `false` off, `true` on. Unset: on, except under
 * `NODE_ENV=test` (unrelated test teardowns would each start a walk). Progress
 * recording is NOT gated by this flag: it is a few point writes on the
 * teardown's own path and is how a crashed teardown is seen.
 */
export function teardownCompareEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.OPENWOP_TEARDOWN_COMPARE;
  if (v === 'false') return false;
  if (v === 'true') return true;
  return env.NODE_ENV !== 'test';
}

// ── the hand-sequenced steps (the authoritative teardown, as it stands) ──────

export type TeardownLane = 'account' | 'anon';

export type TeardownStepId =
  | 'usage-buckets' | 'sql-tables' | 'secret-cache' | 'kanban' | 'owned-workflow-defs' | 'approval-index'
  | 'hostext' | 'durable-surfaces' | 'vectors' | 'active-workspace' | 'toggle-overrides' | 'memberships';

export interface TeardownStepInfo {
  id: TeardownStepId;
  /** The stores the step deletes from, by catalog name where one exists.
   *  `hostext` is dynamic: the namespaces it actually purged are reported by
   *  `purgeTenantHostExt`'s `onPurged` callback. */
  stores: readonly string[];
  /** Re-running the step after it (or a later step) already ran is safe. */
  idempotent: boolean;
  /** It can be re-run from the progress record alone (no request context). */
  resumable: boolean;
  /** A step that must run before another (it reads rows that step deletes). */
  before?: TeardownStepId;
}

/**
 * The account-delete lane's order (`routes/account.ts`). The anon lane runs a
 * subset in its own order (`retentionSweepDaemon.ts`). The idempotency audit
 * behind each flag is ADR 1191 D4.
 */
export const TENANT_TEARDOWN_STEPS: readonly TeardownStepInfo[] = [
  { id: 'usage-buckets', stores: ['sql:managed_provider_usage', 'sql:media_provider_usage'], idempotent: true, resumable: true },
  { id: 'sql-tables', stores: ['sql:*'], idempotent: true, resumable: true },
  { id: 'secret-cache', stores: [], idempotent: true, resumable: true },
  { id: 'kanban', stores: ['kanban:board', 'kanban:card', 'kanban:work-item', 'kanban:work-item-dismissal', 'kanban:operation-receipt'], idempotent: true, resumable: true, before: 'hostext' },
  { id: 'owned-workflow-defs', stores: ['wfreg', 'workflow:ownership'], idempotent: true, resumable: true, before: 'hostext' },
  { id: 'approval-index', stores: ['approval:by-tenant-status'], idempotent: true, resumable: true },
  { id: 'hostext', stores: [], idempotent: true, resumable: true },
  { id: 'durable-surfaces', stores: ['hostsurf:*'], idempotent: true, resumable: true },
  { id: 'vectors', stores: ['vector:host_vectors'], idempotent: true, resumable: true },
  { id: 'active-workspace', stores: ['workspaces:active-pref'], idempotent: true, resumable: false },
  { id: 'toggle-overrides', stores: ['feature-toggle'], idempotent: true, resumable: true },
  { id: 'memberships', stores: ['access-members', 'access-deactivated-members'], idempotent: true, resumable: false },
];

const STEP_BY_ID = new Map(TENANT_TEARDOWN_STEPS.map((s) => [s.id, s]));

// ── 1. the generated plan ─────────────────────────────────────────────────────

export interface TeardownPlanStep {
  store: string;
  /** `hostext`: a declared feature-store collection, probed by the compare.
   *  `external`: a reference target outside the feature store (`run`, `wfreg`,
   *  `sql:<table>`), ordered but not probed (the SQL half is one transaction). */
  kind: 'hostext' | 'external';
  tenantKey?: TenantKeying;
  /** Stores this one points at (its parents), in the plan. */
  parents: string[];
  /** Placed by breaking a reference cycle, so a parent may precede it. */
  cycle: boolean;
}

export interface TeardownPlan {
  steps: TeardownPlanStep[];
  /** Catalog namespaces with no declaration: not planned, reported. */
  undeclared: string[];
  cycles: number;
}

/**
 * The generated teardown: every declared collection that can hold a tenant's
 * rows (everything but `host-global`), plus the external stores they point at,
 * in dependency order — a store comes before every store it references, so a
 * child is always deleted before its parent. Deterministic: ties and cycle
 * breaks go alphabetically.
 */
export function planTenantTeardown(entries: readonly CatalogEntryLike[]): TeardownPlan {
  const nodes = new Map<string, TeardownPlanStep>();
  const undeclared: string[] = [];
  for (const e of entries) {
    if (!e.declaration) { undeclared.push(e.namespace); continue; }
    if (e.declaration.tenantKey === 'host-global') continue;
    nodes.set(e.namespace, { store: e.namespace, kind: 'hostext', tenantKey: e.declaration.tenantKey, parents: [], cycle: false });
  }
  const catalogNames = new Set(entries.map((e) => e.namespace));
  // Edges child -> parent. A parent outside the catalog is an external store.
  for (const e of entries) {
    const child = nodes.get(e.namespace);
    if (!child) continue;
    for (const r of e.declaration?.references ?? []) {
      if (r.target === e.namespace) continue; // a self-reference orders nothing
      if (!nodes.has(r.target)) {
        if (catalogNames.has(r.target)) continue; // a host-global target: not torn down per tenant
        nodes.set(r.target, { store: r.target, kind: 'external', parents: [], cycle: false });
      }
      if (!child.parents.includes(r.target)) child.parents.push(r.target);
    }
  }
  // Kahn's algorithm, emitting a node once every node pointing at it is out.
  const waitingOn = new Map<string, number>();
  for (const n of nodes.values()) waitingOn.set(n.store, 0);
  for (const n of nodes.values()) for (const p of n.parents) waitingOn.set(p, (waitingOn.get(p) ?? 0) + 1);
  const remaining = new Set([...nodes.keys()].sort());
  const steps: TeardownPlanStep[] = [];
  let cycles = 0;
  while (remaining.size > 0) {
    const order = [...remaining];
    const ready = order.find((s) => (waitingOn.get(s) ?? 0) === 0);
    // No store is free: a reference cycle. Break it at the first name.
    const broke = ready === undefined;
    const next = ready ?? order[0];
    const step = next === undefined ? undefined : nodes.get(next);
    if (next === undefined || !step) break;
    if (broke) cycles += 1;
    remaining.delete(next);
    if (broke) step.cycle = true;
    step.parents.sort();
    steps.push(step);
    for (const p of step.parents) if (remaining.has(p)) waitingOn.set(p, Math.max(0, (waitingOn.get(p) ?? 0) - 1));
  }
  return { steps, undeclared: undeclared.sort(), cycles };
}

// ── 2. the compare ────────────────────────────────────────────────────────────

export type TeardownStoreStatus =
  /** No row for the tenant is left. */
  | 'clean'
  /** Rows (or `hostextidx:` markers) for the tenant are still there. */
  | 'leftover'
  /** Nothing found, but the read was cut short or some rows' tenant is unknown. */
  | 'incomplete'
  /** ADR 1191 review M1 — an `indexed` store whose rows carry no `tenantId`:
   *  only its index markers could be checked, and the index tolerates a missing
   *  marker (FU-DATA-1), so "no marker" is not proof of no row. Never clean. */
  | 'markers-only'
  /** The budget ran out before this store. */
  | 'not-reached'
  /** A store outside the feature store: ordered in the plan, not probed. */
  | 'external';

export interface TeardownStoreResult {
  store: string;
  status: TeardownStoreStatus;
  /** Rows still held for the tenant (a floor when `truncated`). */
  remaining: number;
  /** `indexed` stores: a `hostextidx:` marker for the tenant is still there. */
  markers?: boolean;
  skipped: number;
  truncated: boolean;
  /** `indexed` stores: the sampled rows carry no tenant field, so only markers were checked. */
  markersOnly?: true;
}

/** Was this store read in full, with every row's tenant known? A `leftover` store may still
 *  have been cut short, or hold rows that do not say whose they are. Pure. */
export function storeFullyRead(x: TeardownStoreResult): boolean {
  return x.status !== 'not-reached' && !x.truncated && x.skipped === 0 && !x.markersOnly;
}

/** What the hand-sequenced teardown actually did, for the `undeclared` diff. */
export interface TeardownTouched {
  lane: TeardownLane;
  /** Steps that ran, in order. */
  steps: TeardownStepId[];
  /** Feature-store namespaces `purgeTenantHostExt` deleted rows from. */
  hostextNamespaces?: string[];
  /** Rows of namespaces no live collection owns (`purgeTenantHostExt` ghosts). */
  ghostRows?: number;
  /** W3WF-3 — the workflow ids the owned-definitions purge was to delete
   *  (`deletableOwnedWorkflowIds`, read before it ran). Their `wfreg:` rows are
   *  probed; absent, `wfreg` is `unprobed`. */
  ownedWorkflowIds?: string[];
}

export interface TeardownCompareResult {
  version: 1;
  lane: TeardownLane;
  /** Planned steps (hostext + external). */
  planned: number;
  /** Only the stores that were not clean or external; never a tenant id. */
  stores: TeardownStoreResult[];
  /** Declared stores still holding the tenant's rows. */
  leftover: string[];
  /** Stores the hand list touched that the catalog does not declare. */
  undeclared: string[];
  /** TDW-4 — stores that may hold the tenant's data and the walk did not read:
   *  external steps (`run`, `sql:*`, `wfreg` without ids), host-global stores
   *  the hand list purges (`feature-toggle`, `workspaces:active-pref`),
   *  `hostsurf:*`, `vector:host_vectors`. ADR 1191 D5: each must be probed or
   *  accepted by name before the REF-5b switch. Absent on an older result. */
  unprobed?: string[];
  totals: { probed: number; clean: number; leftover: number; incomplete: number; markersOnly: number; notReached: number; external: number; reads: number };
  /** Every planned feature-store store was fully read (`storeFullyRead`). */
  complete: boolean;
  truncated?: 'budget';
}

export interface CompareTeardownOptions {
  entries?: readonly CatalogEntryLike[];
  touched?: TeardownTouched;
  rowsPerStore?: number;
  maxReads?: number;
  budgetMs?: number;
  /** Review H3: keys one store probe may scan. */
  scanCap?: number;
  clock?: () => number;
  /** ENV-N4 — declared purge hooks; defaults to the live registry. */
  purgeHooks?: ReadonlyMap<string, PurgeHookDeclaration>;
}

/** `purgeTenantHostExt` reports a tenant purge hook's deletions under this
 *  prefix (`hostExtPersistence.ts` TENANT_PURGE_HOOK_PREFIX; not imported, so
 *  this module stays free of the persistence layer's boot state). */
const PURGE_HOOK_PREFIX = 'purge-hook:';

/** Stores the hand list touched that the catalog does not declare. Pure. */
export function undeclaredTouched(entries: readonly CatalogEntryLike[], touched: TeardownTouched | undefined, hooks: ReadonlyMap<string, PurgeHookDeclaration> = new Map()): string[] {
  if (!touched) return [];
  const names = new Set(entries.map((e) => e.namespace));
  const declared = new Set(entries.filter((e) => e.declaration).map((e) => e.namespace));
  // An external store (`run`, `wfreg`, `sql:<table>`) a declared reference names
  // is declared by that reference.
  for (const e of entries) for (const r of e.declaration?.references ?? []) if (!names.has(r.target)) declared.add(r.target);
  const out = new Set<string>();
  for (const id of touched.steps) for (const s of STEP_BY_ID.get(id)?.stores ?? []) if (!declared.has(s)) out.add(s);
  for (const ns of touched.hostextNamespaces ?? []) {
    // A tenant purge hook (`purge-hook:<id>`) names no collection: undeclared
    // unless its id is itself a declared namespace.
    const named = ns.startsWith(PURGE_HOOK_PREFIX) ? ns.slice(PURGE_HOOK_PREFIX.length) : ns;
    if (declared.has(named)) continue;
    // ENV-N4 — a hook that declared what it deletes is declared when each item
    // it covers is: an external store or SQL table only when it is on the closed
    // PURGE_HOOK_EXTERNAL_STORES list (naming one is not enough), a namespace
    // only when the catalog declares it.
    const hook = ns.startsWith(PURGE_HOOK_PREFIX) ? hooks.get(named) : undefined;
    if (hook && hook.covers.every((c) => PURGE_HOOK_EXTERNAL_STORES.has(c) || declared.has(c))) continue;
    out.add(ns);
  }
  if ((touched.ghostRows ?? 0) > 0) out.add('hostext:<ghost>');
  return [...out].sort();
}

/**
 * TDW-4 — the stores the walk did not read that can hold a tenant's data: every
 * external step it did not probe, and every store a hand step names (the steps
 * that ran, or all of them when unknown) that is not a probed feature store.
 * Pure.
 */
export function unprobedStores(plan: TeardownPlan, results: readonly TeardownStoreResult[], touched: TeardownTouched | undefined): string[] {
  const probed = new Set(results.filter((x) => x.status !== 'external').map((x) => x.store));
  const out = new Set<string>();
  for (const x of results) if (x.status === 'external') out.add(x.store);
  const steps = touched ? touched.steps : TENANT_TEARDOWN_STEPS.map((s) => s.id);
  const planned = new Set(plan.steps.filter((x) => x.kind === 'hostext').map((x) => x.store));
  for (const id of steps) {
    for (const store of STEP_BY_ID.get(id)?.stores ?? []) if (!probed.has(store) && !planned.has(store)) out.add(store);
  }
  return [...out].sort();
}

async function listLimited(storage: Storage, prefix: string, limit: number): Promise<ReadonlyArray<{ key: string; value: string }>> {
  if (storage.kvListPage) return storage.kvListPage(prefix, { limit });
  // A backend without paging: the prefix is the tenant's own slice, which the
  // teardown has just emptied, so this is small; it is sliced to the bound.
  return (await storage.kvList(prefix)).slice(0, limit);
}

/**
 * After the hand-sequenced teardown of `tenantId`, probe every planned store
 * for rows still held for the tenant. Read-only.
 */
export async function compareTenantTeardown(storage: Storage, tenantId: string, opts: CompareTeardownOptions = {}): Promise<TeardownCompareResult> {
  const cap = opts.rowsPerStore ?? positiveInt(process.env.OPENWOP_TEARDOWN_COMPARE_ROWS_PER_STORE, DEFAULT_ROWS_PER_STORE);
  const maxReads = opts.maxReads ?? positiveInt(process.env.OPENWOP_TEARDOWN_COMPARE_MAX_READS, DEFAULT_MAX_READS);
  const budgetMs = opts.budgetMs ?? positiveInt(process.env.OPENWOP_TEARDOWN_COMPARE_BUDGET_MS, DEFAULT_BUDGET_MS);
  const scanCap = opts.scanCap ?? positiveInt(process.env.OPENWOP_TEARDOWN_COMPARE_SCAN_CAP, DEFAULT_SCAN_CAP);
  const clock = opts.clock ?? Date.now;
  const started = clock();
  const entries = opts.entries ?? buildDataCatalog().entries;
  const decls = new Map<string, CollectionDeclaration>();
  for (const e of entries) if (e.declaration) decls.set(e.namespace, e.declaration);
  const names = entries.map((e) => e.namespace);
  const plan = planTenantTeardown(entries);
  let reads = 0;
  const spent = (): boolean => clock() - started >= budgetMs || reads >= maxReads;
  const remainingMs = (): number => Math.max(1, budgetMs - (clock() - started));
  let budgetHit = false;
  const all: TeardownStoreResult[] = [];
  const needle = JSON.stringify(tenantId);
  // W3WF-3 — the `wfreg:` definitions the purge was to delete, probed by id.
  const wfregIds = opts.touched?.ownedWorkflowIds;
  const steps = wfregIds && !plan.steps.some((x) => x.store === 'wfreg')
    ? [...plan.steps, { store: 'wfreg', kind: 'external' as const, parents: [], cycle: false }]
    : plan.steps;

  for (const step of steps) {
    const r: TeardownStoreResult = { store: step.store, status: 'clean', remaining: 0, skipped: 0, truncated: false };
    all.push(r);
    if (step.kind === 'external' && !(step.store === 'wfreg' && wfregIds)) { r.status = 'external'; continue; }
    if (spent()) { r.status = 'not-reached'; budgetHit = true; continue; }
    if (step.store === 'wfreg' && wfregIds) {
      // A definition still stored after the purge is a leftover, even when its
      // ownership row is gone (the regression the ownership probe alone hides).
      try {
        for (const [i, id] of wfregIds.entries()) {
          if (i >= cap || spent()) { r.truncated = true; if (spent()) budgetHit = true; break; }
          reads += 1;
          if ((await storage.kvGet(`wfreg:${id}`)) !== null) r.remaining += 1;
        }
      } catch (err) {
        r.truncated = true;
        log.warn('teardown_compare_probe_failed', { store: 'wfreg', error: err instanceof Error ? err.message : String(err) });
      }
      if (r.remaining > 0) r.status = 'leftover';
      else if (r.truncated) r.status = 'incomplete';
      continue;
    }
    const decl = decls.get(step.store);
    const base = `hostext:${step.store}:`;
    const childPrefixes = names.filter((n) => n.startsWith(`${step.store}:`)).map((n) => `hostext:${n}:`);
    const own = (key: string): boolean => !childPrefixes.some((c) => key.startsWith(c));
    let markersOnly = false;

    try {
      if (decl?.tenantKey === 'id-prefix') {
        // The tenant leads the key: one LIMITed prefix read of the tenant's slice.
        const sep = decl.rowKey?.separator ?? ':';
        reads += 1;
        const raw = await listLimited(storage, `${base}${tenantId}${sep}`, cap + 1);
        if (raw.length > cap) r.truncated = true;
        for (const x of raw.slice(0, cap)) {
          if (!own(x.key)) continue;
          let row: unknown;
          try { row = JSON.parse(x.value); } catch { row = null; }
          const t = tenantOfRow(row);
          if (t !== undefined && t !== tenantId) continue; // another tenant whose id extends this one
          r.remaining += 1;
        }
      } else {
        if (decl?.tenantKey === 'indexed') {
          // A marker left behind is a leftover row of its own (GEN-1d).
          reads += 1;
          const markers = await listLimited(storage, `hostextidx:${step.store}:${tenantId}:`, 1);
          r.markers = markers.length > 0;
          // Review M1 — do this store's rows carry a `tenantId` at all? The
          // needle scan below only finds rows whose JSON names the tenant; if
          // the rows carry no tenant field, only the markers were checked.
          // One bounded sample of the store's first rows decides.
          reads += 1;
          const sample = (await listLimited(storage, base, 3)).filter((x) => own(x.key));
          markersOnly = sample.length > 0 && !sample.some((x) => {
            try { return tenantOfRow(JSON.parse(x.value)) !== undefined; } catch { return false; }
          });
        }
        let rows: Array<{ id: string; row: unknown }> = [];
        if (storage.kvScanContaining) {
          reads += 1;
          // Review H3 — the SCAN is capped in the database (at most `scanCap`
          // keys), not only the result; the needle is a superset filter.
          // TDW-5 — inside the tenant's ADR 1180 stamp (unstamped rows kept) and
          // without child namespaces, so the cap is spent on THIS tenant's rows,
          // not the whole store's across tenants.
          const scan = await storage.kvScanContaining(base, needle, {
            limit: cap + 1, scanCap, timeoutMs: remainingMs(), tenantId,
            ...(childPrefixes.length > 0 ? { excludePrefixes: childPrefixes } : {}),
          });
          if (scan.rows.length > cap || scan.scanned > scanCap) r.truncated = true;
          for (const x of scan.rows.slice(0, cap)) {
            if (!own(x.key)) continue;
            try { rows.push({ id: x.key.slice(base.length), row: JSON.parse(x.value) }); } catch { /* unreadable */ }
          }
        } else {
          const src = await readSource(storage, step.store, names.filter((n) => n.startsWith(`${step.store}:`)), cap, () => { reads += 1; });
          rows = src.rows;
          r.truncated = src.truncated;
        }
        for (const { id: rowId, row } of rows) {
          const t = tenantOfRow(row);
          if (t !== undefined) { if (t === tenantId) r.remaining += 1; continue; }
          if (decl?.tenantKey !== 'indexed') { r.skipped += 1; continue; }
          // No tenantId field: the index decides, one point read, within budget.
          if (spent()) { r.truncated = true; budgetHit = true; break; }
          reads += 1;
          if ((await storage.kvGet(`hostextidx:${step.store}:${tenantId}:${rowId}`)) !== null) r.remaining += 1;
        }
      }
    } catch (err) {
      // One store's probe failing (a statement timeout, a dropped connection)
      // makes that store unread, never the whole compare.
      r.truncated = true;
      log.warn('teardown_compare_probe_failed', { store: step.store, error: err instanceof Error ? err.message : String(err) });
    }
    if (markersOnly) r.markersOnly = true;
    if (r.remaining > 0 || r.markers) r.status = 'leftover';
    else if (r.truncated || r.skipped > 0) r.status = 'incomplete';
    else if (markersOnly) r.status = 'markers-only';
  }

  const count = (s: TeardownStoreStatus): number => all.filter((x) => x.status === s).length;
  const result: TeardownCompareResult = {
    version: 1,
    lane: opts.touched?.lane ?? 'account',
    planned: plan.steps.length,
    stores: all.filter((x) => x.status !== 'clean' && x.status !== 'external'),
    leftover: all.filter((x) => x.status === 'leftover').map((x) => x.store),
    undeclared: undeclaredTouched(entries, opts.touched, opts.purgeHooks ?? declaredPurgeHooks()),
    unprobed: unprobedStores(plan, all, opts.touched),
    totals: {
      probed: all.length - count('external') - count('not-reached'),
      clean: count('clean'), leftover: count('leftover'), incomplete: count('incomplete'), markersOnly: count('markers-only'),
      notReached: count('not-reached'), external: count('external'), reads,
    },
    complete: false,
  };
  if (budgetHit) result.truncated = 'budget';
  result.complete = all.every((x) => x.status === 'external' || storeFullyRead(x));
  return result;
}

// ── the summary row (Data Health / doctor) ────────────────────────────────────

export interface TeardownSummary {
  version: 1;
  since: string;
  updatedAt: string;
  compares: number;
  /** Compares that found at least one leftover store. */
  withLeftover: number;
  lastLeftoverAt?: string;
  complete: number;
  incomplete: number;
  lastIncompleteAt?: string;
  /** Complete compares with no leftover since the later of the last leftover
   *  and the last incomplete compare. The REF-5b bar reads this. */
  completeInWindow: number;
  /** Teardowns not compared because a compare was already running. */
  skipped: number;
  byLane: Partial<Record<TeardownLane, number>>;
  /** Per store: how often it was left holding rows. Store names only. */
  byStore: Record<string, { leftover: number; lastAt: string }>;
  /** Stores the hand list touched that the catalog does not declare. */
  undeclared: Record<string, { count: number; lastAt: string }>;
  /** TDW-4 — stores a compare could not read, by name (ADR 1191 D5). */
  unprobed: Record<string, { count: number; lastAt: string }>;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const rec = <V>(v: unknown): Record<string, V> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? { ...(v as Record<string, V>) } : {});

function parseTeardownSummary(raw: string): TeardownSummary | null {
  let p: unknown;
  try { p = JSON.parse(raw); } catch { return null; }
  if (typeof p !== 'object' || p === null) return null;
  const o = p as Record<string, unknown>;
  if (o.version !== 1 || typeof o.compares !== 'number') return null;
  const since = str(o.since) ?? new Date(0).toISOString();
  const lastLeftoverAt = str(o.lastLeftoverAt);
  const lastIncompleteAt = str(o.lastIncompleteAt);
  return {
    version: 1, since, updatedAt: str(o.updatedAt) ?? since,
    compares: num(o.compares), withLeftover: num(o.withLeftover), complete: num(o.complete), incomplete: num(o.incomplete),
    completeInWindow: num(o.completeInWindow), skipped: num(o.skipped),
    ...(lastLeftoverAt !== undefined ? { lastLeftoverAt } : {}), ...(lastIncompleteAt !== undefined ? { lastIncompleteAt } : {}),
    byLane: rec<number>(o.byLane), byStore: rec(o.byStore), undeclared: rec(o.undeclared), unprobed: rec(o.unprobed),
  };
}

export async function readTeardownSummary(storage: Storage): Promise<TeardownSummary | null> {
  const raw = await storage.kvGet(TEARDOWN_SUMMARY_KEY);
  return raw === null ? null : parseTeardownSummary(raw);
}

function foldTeardown(prior: TeardownSummary | null, r: TeardownCompareResult | null, nowIso: string): TeardownSummary {
  const s: TeardownSummary = prior
    ? { ...prior, byLane: { ...prior.byLane }, byStore: { ...prior.byStore }, undeclared: { ...prior.undeclared }, unprobed: { ...prior.unprobed } }
    : { version: 1, since: nowIso, updatedAt: nowIso, compares: 0, withLeftover: 0, complete: 0, incomplete: 0, completeInWindow: 0, skipped: 0, byLane: {}, byStore: {}, undeclared: {}, unprobed: {} };
  s.updatedAt = nowIso;
  if (r === null) { s.skipped += 1; return s; }
  s.compares += 1;
  s.byLane[r.lane] = (s.byLane[r.lane] ?? 0) + 1;
  const leftover = r.leftover.length > 0;
  if (leftover) { s.withLeftover += 1; s.lastLeftoverAt = nowIso; }
  if (r.complete) s.complete += 1;
  else { s.incomplete += 1; s.lastIncompleteAt = nowIso; }
  s.completeInWindow = leftover || !r.complete ? 0 : s.completeInWindow + 1;
  for (const store of r.leftover) {
    const e = s.byStore[store];
    if (!e && Object.keys(s.byStore).length >= SUMMARY_MAX_STORES) continue;
    s.byStore[store] = { leftover: (e?.leftover ?? 0) + 1, lastAt: nowIso };
  }
  for (const store of r.undeclared) {
    const e = s.undeclared[store];
    if (!e && Object.keys(s.undeclared).length >= SUMMARY_MAX_UNDECLARED) continue;
    s.undeclared[store] = { count: (e?.count ?? 0) + 1, lastAt: nowIso };
  }
  for (const store of r.unprobed ?? []) {
    const e = s.unprobed[store];
    if (!e && Object.keys(s.unprobed).length >= SUMMARY_MAX_UNPROBED) continue;
    s.unprobed[store] = { count: (e?.count ?? 0) + 1, lastAt: nowIso };
  }
  return s;
}

/**
 * TDW-3 — what the summary says, for Data Health: `leftover` when a compare
 * left rows; `clean` ONLY when none did AND at least one compare was complete
 * and the last compare was not incomplete; otherwise `unverified` (no compare
 * ever finished, so "no leftover" is not evidence). Pure.
 */
export function teardownCompareVerdict(s: TeardownSummary): 'leftover' | 'clean' | 'unverified' {
  if (s.withLeftover > 0) return 'leftover';
  if (s.complete > 0 && s.completeInWindow > 0) return 'clean';
  return 'unverified';
}

/** Fold one compare (or a skip, `null`) into the summary row. CAS, three tries. */
export async function recordTeardownCompare(storage: Storage, r: TeardownCompareResult | null, now: number = Date.now()): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const raw = await storage.kvGet(TEARDOWN_SUMMARY_KEY);
    const prior = raw === null ? null : parseTeardownSummary(raw);
    const next = JSON.stringify(foldTeardown(prior, r, new Date(now).toISOString()));
    if ((await storage.kvCompareAndSwap(TEARDOWN_SUMMARY_KEY, raw, next)).swapped) return;
  }
}

/**
 * The REF-5b bar, in whole days: no leftover and no incomplete compare since
 * the window opened, and at least `REF5B_MIN_COMPLETE_COMPARES` complete
 * compares inside it. 0 otherwise. The switch needs 14 days AND an empty
 * `undeclared` list (ADR 1191 D5).
 */
export function teardownDaysWithoutLeftover(s: TeardownSummary, now: number): number {
  if (s.completeInWindow < REF5B_MIN_COMPLETE_COMPARES) return 0;
  const starts = [s.since, s.lastLeftoverAt, s.lastIncompleteAt].filter((x): x is string => x !== undefined).map((x) => Date.parse(x));
  return Math.max(0, Math.floor((now - Math.max(...starts)) / DAY_MS));
}

// ── 3. the progress record ────────────────────────────────────────────────────

export interface TeardownProgress {
  version: 1;
  /** Which tenant. Named `tenant`, not `tenantId`, so no JSON tenant probe (the
   *  ghost walk, a tenant-key backfill) ever treats this record as the
   *  tenant's own row. Review H2: for the `anon` lane it is the tenant id (an
   *  anonymous id is not personal data, and the sweep needs it to retry); for
   *  the `account` lane it is `sha256:<32 hex>`, a hash of the id, never the id. */
  tenant: string;
  lane: TeardownLane;
  /** `done` (review, PR #6455): the teardown finished and `done()` is about to
   *  delete the record. Written first, so a record whose delete failed is never
   *  read as unfinished, retried or tombstoned as abandoned. */
  status: 'running' | 'failed' | 'done';
  startedAt: string;
  updatedAt: string;
  /** When the record may be deleted. TDW-1: fixed at `startedAt + 30 days`
   *  and carried across retries (it used to slide with every write, so a
   *  failing teardown never expired). */
  expiresAt?: string;
  /** TDW-1 — failed attempts so far. At `TEARDOWN_MAX_ATTEMPTS` the record is
   *  `failed-permanent`: kept as the record, never retried again. */
  attempts?: number;
  /** TDW-6 — the instance holding a claimed retry, and until when. */
  leaseOwner?: string;
  leaseUntil?: string;
  /** The last step that FINISHED, or absent before the first. */
  lastStep?: TeardownStepId;
  /** Every finished step with its time, in order. */
  steps: Array<{ step: TeardownStepId; at: string }>;
  failedAt?: string;
  /** TDW-N2 (review, PR #6455) — set by CAS when the sweep claims this expired
   *  record's abandoned-teardown audit, before it writes that audit. A record
   *  that carries it is never audited again. */
  tombstonedAt?: string;
}

/** TDW-7 — the host secret the account reference is keyed with:
 *  `OPENWOP_TEARDOWN_REF_SECRET`, else `OPENWOP_SESSION_SECRET`. Read per call. */
function teardownRefSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env.OPENWOP_TEARDOWN_REF_SECRET ?? env.OPENWOP_SESSION_SECRET;
  return v !== undefined && v.length > 0 ? v : undefined;
}

/** TDW-N5 — the secret the account reference was keyed with before a rotation.
 *  Rotating `OPENWOP_TEARDOWN_REF_SECRET` (or the session secret it falls back
 *  to) changes every account key, so an unfinished record was stranded under its
 *  old key until it expired. During a rotation the operator sets the old secret
 *  here, as `OPENWOP_ASSET_SIGNING_PREVIOUS_SECRET` works for signed URLs, and a
 *  record found under the old key is moved to the current one. Read per call. */
function teardownRefPreviousSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env.OPENWOP_TEARDOWN_REF_PREVIOUS_SECRET;
  return v !== undefined && v.length > 0 ? v : undefined;
}

function accountRefDigest(tenantId: string, secret: string | undefined): string {
  const digest = secret !== undefined
    ? createHmac('sha256', secret).update(tenantId).digest('hex')
    : createHash('sha256').update(tenantId).digest('hex');
  return digest.slice(0, 32);
}

/** Review H2 — the `account` lane's tenant reference: a hash, so the record a
 *  failed account delete leaves never holds the deleted person's tenant id.
 *  TDW-7: an HMAC-SHA256 keyed by a host secret, so knowing a uid is not enough
 *  to link the record to it; a host with no secret falls back to the plain
 *  SHA-256 it used before. The label stays `sha256:` either way. */
export function teardownTenantRef(tenantId: string, lane: TeardownLane): string {
  if (lane === 'anon') return tenantId;
  return `sha256:${accountRefDigest(tenantId, teardownRefSecret())}`;
}

const progressKey = (tenantId: string, lane: TeardownLane): string => {
  const ref = teardownTenantRef(tenantId, lane);
  return `${TEARDOWN_PROGRESS_PREFIX}${lane === 'anon' ? ref : `h:${ref.slice('sha256:'.length)}`}`;
};

/** TDW-N5 — where an account record sat before a rotation (`null` when no
 *  previous secret is set, or it gives the same key). */
const previousProgressKey = (tenantId: string, lane: TeardownLane): string | null => {
  const previous = teardownRefPreviousSecret();
  if (lane !== 'account' || previous === undefined) return null;
  const key = `${TEARDOWN_PROGRESS_PREFIX}h:${accountRefDigest(tenantId, previous)}`;
  return key === progressKey(tenantId, lane) ? null : key;
};

const STEP_IDS = new Set<string>(TENANT_TEARDOWN_STEPS.map((s) => s.id));
const isIso = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));

/** Review (LOW): a record with an unknown status, lane or step, or an
 *  unparseable time, is dropped (read as absent), never half-trusted. */
function parseProgress(raw: string): TeardownProgress | null {
  let p: unknown;
  try { p = JSON.parse(raw); } catch { return null; }
  if (typeof p !== 'object' || p === null) return null;
  const o = p as Record<string, unknown>;
  if (o.version !== 1 || typeof o.tenant !== 'string' || o.tenant.length === 0) return null;
  if (o.lane !== 'account' && o.lane !== 'anon') return null;
  if (o.status !== 'running' && o.status !== 'failed' && o.status !== 'done') return null;
  if (o.tombstonedAt !== undefined && !isIso(o.tombstonedAt)) return null;
  if (!isIso(o.startedAt) || !isIso(o.updatedAt)) return null;
  if (o.expiresAt !== undefined && !isIso(o.expiresAt)) return null;
  if (o.failedAt !== undefined && !isIso(o.failedAt)) return null;
  if (o.attempts !== undefined && !(typeof o.attempts === 'number' && Number.isInteger(o.attempts) && o.attempts >= 0)) return null;
  if (o.leaseUntil !== undefined && !isIso(o.leaseUntil)) return null;
  if (o.leaseOwner !== undefined && typeof o.leaseOwner !== 'string') return null;
  if (o.lastStep !== undefined && (typeof o.lastStep !== 'string' || !STEP_IDS.has(o.lastStep))) return null;
  if (!Array.isArray(o.steps)) return null;
  const steps: TeardownProgress['steps'] = [];
  for (const x of o.steps) {
    if (typeof x !== 'object' || x === null) return null;
    const e = x as Record<string, unknown>;
    if (typeof e.step !== 'string' || !STEP_IDS.has(e.step) || !isIso(e.at)) return null;
    steps.push({ step: e.step as TeardownStepId, at: e.at });
  }
  return {
    version: 1, tenant: o.tenant, lane: o.lane, status: o.status, startedAt: o.startedAt, updatedAt: o.updatedAt, steps,
    ...(o.expiresAt !== undefined ? { expiresAt: o.expiresAt } : {}),
    ...(o.lastStep !== undefined ? { lastStep: o.lastStep as TeardownStepId } : {}),
    ...(o.failedAt !== undefined ? { failedAt: o.failedAt } : {}),
    ...(typeof o.attempts === 'number' ? { attempts: o.attempts } : {}),
    ...(typeof o.leaseOwner === 'string' ? { leaseOwner: o.leaseOwner } : {}),
    ...(typeof o.leaseUntil === 'string' ? { leaseUntil: o.leaseUntil } : {}),
    ...(typeof o.tombstonedAt === 'string' ? { tombstonedAt: o.tombstonedAt } : {}),
  };
}

/** When a record may be deleted: its `expiresAt`, or (a record written before
 *  the field existed) 30 days after it STARTED (TDW-1: never after its last
 *  update, which a failing retry keeps moving). */
function expiresAtMs(p: TeardownProgress): number {
  return p.expiresAt !== undefined ? Date.parse(p.expiresAt) : Date.parse(p.startedAt) + TEARDOWN_PROGRESS_TTL_MS;
}

/** TDW-1 — out of attempts: kept as the record, never retried. Anon lane
 *  only (TDW-N4): an account deletion is never retried by the sweep, so it is
 *  never "out of retries", and counting it here made an account failure read
 *  as an anonymous one on Data Health. */
export const teardownFailedPermanently = (p: TeardownProgress): boolean =>
  p.lane === 'anon' && p.status === 'failed' && (p.attempts ?? 0) >= TEARDOWN_MAX_ATTEMPTS;

/** TDW-N1 — out of attempts, whatever the status: a retry that crashed
 *  mid-step leaves a `running` record, and `claimTeardownRetry` counts each
 *  claim, so a record that keeps crashing also stops being retried. */
const outOfAttempts = (p: TeardownProgress): boolean => p.lane === 'anon' && (p.attempts ?? 0) >= TEARDOWN_MAX_ATTEMPTS;

/** One teardown's progress writer. Every method swallows its own errors: a
 *  progress write must never fail or delay the teardown beyond its own write. */
export interface TeardownProgressRecorder {
  step(step: TeardownStepId): Promise<void>;
  /** The teardown finished: the record is removed, and every later call on
   *  this recorder does nothing (review H1). */
  done(): Promise<void>;
  /** The teardown threw: the record stays, marked `failed`. A no-op after `done()`. */
  failed(): Promise<void>;
  /** Review M3: bump `updatedAt` during a long step, at most once per
   *  `TEARDOWN_HEARTBEAT_MS`. Fire-and-forget; a no-op after `done()`. */
  heartbeat(): void;
  /** The steps that ran, in order, for the compare's `undeclared` diff. */
  readonly ran: TeardownStepId[];
}

export async function startTeardownProgress(
  storage: Storage, tenantId: string, lane: TeardownLane, now: () => number = Date.now,
  /** TDW-N1 — this run was claimed with `claimTeardownRetry`, which already
   *  counted the attempt; `failed()` then does not count it a second time. */
  opts: { claimed?: boolean } = {},
): Promise<TeardownProgressRecorder> {
  const iso = (ms: number = now()): string => new Date(ms).toISOString();
  const key = progressKey(tenantId, lane);
  const ran: TeardownStepId[] = [];
  const t0 = now();
  // TDW-1: the expiry is fixed when the teardown first starts.
  let current: TeardownProgress = { version: 1, tenant: teardownTenantRef(tenantId, lane), lane, status: 'running', startedAt: iso(t0), updatedAt: iso(t0), expiresAt: iso(t0 + TEARDOWN_PROGRESS_TTL_MS), steps: [] };
  // A record left by a crashed run is kept as history: its steps stay listed,
  // and its start, expiry and attempt count carry over (TDW-1).
  // TDW-N5: one written before a secret rotation is found under its old key
  // and moved here (the old copy is deleted after the first write below).
  let movedFrom: string | null = null;
  try {
    let prior = await storage.kvGet(key);
    const oldKey = prior === null ? previousProgressKey(tenantId, lane) : null;
    if (oldKey !== null) {
      prior = await storage.kvGet(oldKey);
      if (prior !== null) movedFrom = oldKey;
    }
    const p = prior === null ? null : parseProgress(prior);
    // A `done` record is a finished teardown whose delete failed: not history.
    if (p && p.status !== 'done') {
      current = {
        ...current, startedAt: p.startedAt, expiresAt: new Date(expiresAtMs(p)).toISOString(), steps: p.steps,
        ...(p.lastStep ? { lastStep: p.lastStep } : {}), ...(p.attempts !== undefined ? { attempts: p.attempts } : {}),
        // TDW-N8 — a claimed retry keeps the lease its claim set. Dropping it
        // here released the claim the moment the run started, so a peer's
        // sweep could claim and run the same teardown once this one stalled.
        ...(opts.claimed === true && p.leaseOwner !== undefined && p.leaseUntil !== undefined ? { leaseOwner: p.leaseOwner, leaseUntil: p.leaseUntil } : {}),
      };
    }
  } catch { /* best-effort */ }
  // Review H1: once `done()` has run, nothing may write the record again.
  let finished = false;
  let lastWriteAt = t0;
  // Writes are serialized, so a heartbeat issued before a step can never land
  // after it, and `done()`'s delete is never followed by a late write.
  let chain: Promise<boolean> = Promise.resolve(true);
  // Resolves whether THIS write landed (a failure is logged, never thrown).
  const write = (): Promise<boolean> => {
    const snapshot = JSON.stringify(current);
    const expiresAt = current.expiresAt;
    lastWriteAt = Date.parse(current.updatedAt);
    chain = chain.then(async () => {
      if (finished) return false;
      // No `tenant_id` stamp: the SQL half of the teardown deletes every stamped
      // row. `expiresAt` rides the ADR 1180 `expires_at` column as well.
      try { await storage.kvSet(key, snapshot, expiresAt !== undefined ? { expiresAt } : undefined); return true; } catch (err) {
        log.warn('teardown_progress_write_failed', { lane, error: err instanceof Error ? err.message : String(err) });
        return false;
      }
    });
    return chain;
  };
  // TDW-1: a write moves `updatedAt` only; `expiresAt` stays where it was set.
  const touch = (ms: number, patch: Partial<TeardownProgress> = {}): void => {
    current = { ...current, ...patch, updatedAt: iso(ms) };
    // TDW-N8 — a held lease is renewed with every write, so a long retry keeps
    // its claim for as long as it makes progress.
    if (current.leaseUntil !== undefined && current.status === 'running') current = { ...current, leaseUntil: iso(ms + TEARDOWN_RETRY_LEASE_MS) };
  };
  touch(t0);
  const moved = await write();
  // Delete the old record only once the new one is written: a failed move leaves
  // it under its old key, and the next start moves it (review of #7806).
  if (movedFrom !== null && moved) {
    try { await storage.kvDelete(movedFrom); } catch { /* it expires with its own TTL */ }
  }
  return {
    ran,
    async step(step) {
      if (finished) return;
      ran.push(step);
      const ms = now();
      touch(ms, { lastStep: step, steps: [...current.steps, { step, at: iso(ms) }] });
      await write();
    },
    heartbeat() {
      if (finished) return;
      const ms = now();
      if (ms - lastWriteAt < TEARDOWN_HEARTBEAT_MS) return;
      touch(ms);
      void write();
    },
    async done() {
      if (finished) return;
      // Wait for every write already queued, then close the recorder BEFORE the
      // delete, so nothing can write the record back.
      await chain;
      finished = true;
      // Review (PR #6455, TDW-N2): mark it `done` before the delete, so a record
      // whose delete fails reads as finished, never as an abandoned teardown.
      current = { ...current, status: 'done', updatedAt: iso() };
      try {
        await storage.kvSet(key, JSON.stringify(current), current.expiresAt !== undefined ? { expiresAt: current.expiresAt } : undefined);
      } catch { /* the delete below still runs */ }
      try { await storage.kvDelete(key); } catch { /* a `done` record is deleted by the next sweep */ }
    },
    async failed() {
      if (finished) return;
      const ms = now();
      // TDW-1: every failure counts toward the attempt cap. TDW-N1: a claimed
      // retry was counted when it was claimed, so it is not counted twice.
      const attempts = opts.claimed === true ? Math.max(1, current.attempts ?? 0) : (current.attempts ?? 0) + 1;
      touch(ms, { status: 'failed', failedAt: iso(ms), attempts });
      // TDW-N8 — a failed run gives its lease up, so the next sweep may retry it.
      const { leaseOwner: _owner, leaseUntil: _until, ...released } = current;
      current = released;
      await write();
    },
  };
}

export async function readTeardownProgress(storage: Storage, tenantId: string, lane: TeardownLane): Promise<TeardownProgress | null> {
  let raw = await storage.kvGet(progressKey(tenantId, lane));
  // TDW-N5: not yet moved from its pre-rotation key.
  const oldKey = raw === null ? previousProgressKey(tenantId, lane) : null;
  if (oldKey !== null) raw = await storage.kvGet(oldKey);
  return raw === null ? null : parseProgress(raw);
}

/** Open progress records (running or failed). Malformed, expired and `done`
 *  records are left out (the anonymous-tenant sweep deletes them). TDW-N7
 *  (review, PR #6455): read in pages of `limit` with the sweep's key cursor,
 *  up to `TEARDOWN_SWEEP_MAX_PAGES`; one page in key order let `anon:` records,
 *  which sort first, hide every account record from Data Health. `truncated`
 *  is set only when that page cap stopped the read. */
export async function listTeardownProgress(storage: Storage, limit = 100, now: number = Date.now()): Promise<{ rows: TeardownProgress[]; truncated: boolean }> {
  const read = { capped: false };
  const rows: TeardownProgress[] = [];
  for await (const entries of progressPages(storage, limit, read)) {
    for (const e of entries) if (e.progress && e.progress.status !== 'done' && expiresAtMs(e.progress) > now) rows.push(e.progress);
  }
  return { rows, truncated: read.capped };
}

type ProgressState = 'running' | 'stalled' | 'failed' | 'failed-permanent';
function progressState(r: TeardownProgress, now: number): ProgressState {
  if (teardownFailedPermanently(r)) return 'failed-permanent';
  if (r.status === 'failed') return 'failed';
  const stalled = now - Date.parse(r.updatedAt) >= TEARDOWN_STALL_MS;
  // TDW-N1 — a stalled record whose claims ran out is never retried again.
  if (stalled && outOfAttempts(r)) return 'failed-permanent';
  return stalled ? 'stalled' : 'running';
}

/** Running records not updated for `TEARDOWN_STALL_MS`, and failed ones
 *  (`failed` includes the `failed-permanent` ones, which `summarizeTeardownProgress`
 *  also counts apart). */
export function classifyTeardownProgress(rows: readonly TeardownProgress[], now: number): { running: number; stalled: number; failed: number } {
  let running = 0; let stalled = 0; let failed = 0;
  for (const r of rows) {
    const s = progressState(r, now);
    if (s === 'failed' || s === 'failed-permanent') failed += 1; else if (s === 'stalled') stalled += 1; else running += 1;
  }
  return { running, stalled, failed };
}

export interface TeardownProgressSummary {
  running: number;
  stalled: number;
  failed: number;
  /** Unfinished (stalled or failed), by lane. */
  anon: number;
  account: number;
  /** Unfinished records not updated for `TEARDOWN_PROGRESS_OLD_MS`. */
  old: number;
  /** The step each unfinished `account` teardown last finished (`none` before
   *  the first), distinct and sorted: what an operator can tell the person. */
  accountSteps: string[];
  /** TDW-1 — anon teardowns that failed `TEARDOWN_MAX_ATTEMPTS` times and are
   *  no longer retried (included in `failed`). Needs an operator. */
  failedPermanent: number;
}

/** Data Health's view of the progress records. No tenant reference leaves it. */
export function summarizeTeardownProgress(rows: readonly TeardownProgress[], now: number): TeardownProgressSummary {
  const c = classifyTeardownProgress(rows, now);
  let anon = 0; let account = 0; let old = 0; let failedPermanent = 0;
  const steps = new Set<string>();
  for (const r of rows) {
    const state = progressState(r, now);
    if (state === 'running') continue;
    if (state === 'failed-permanent') failedPermanent += 1;
    if (r.lane === 'anon') anon += 1;
    else { account += 1; steps.add(r.lastStep ?? 'none'); }
    if (now - Date.parse(r.updatedAt) >= TEARDOWN_PROGRESS_OLD_MS) old += 1;
  }
  return { ...c, anon, account, old, accountSteps: [...steps].sort(), failedPermanent };
}

/** TDW-N7 — the most records one sweep reads, in pages of `limit`. */
export const TEARDOWN_SWEEP_MAX_PAGES = 50;

/** Every progress record, page by page with a key cursor (TDW-N7): a single
 *  page of 100 in key order let `anon:` records, which sort before account
 *  keys, hide every account record behind them. */
async function* progressPages(storage: Storage, limit: number, read: { capped: boolean } = { capped: false }): AsyncGenerator<Array<{ key: string; raw: string; progress: TeardownProgress | null }>> {
  const max = limit * TEARDOWN_SWEEP_MAX_PAGES;
  if (!storage.kvListPage) {
    const all = await storage.kvList(TEARDOWN_PROGRESS_PREFIX);
    if (all.length > max) read.capped = true;
    yield all.slice(0, max).map((x) => ({ key: x.key, raw: x.value, progress: parseProgress(x.value) }));
    return;
  }
  let after: string | undefined;
  for (let page = 0; page < TEARDOWN_SWEEP_MAX_PAGES; page += 1) {
    const raw = await storage.kvListPage(TEARDOWN_PROGRESS_PREFIX, { limit, ...(after !== undefined ? { after } : {}) });
    if (raw.length === 0) return;
    yield raw.map((x) => ({ key: x.key, raw: x.value, progress: parseProgress(x.value) }));
    if (raw.length < limit) return;
    after = raw[raw.length - 1].key;
  }
  read.capped = true;
  log.warn('teardown_progress_sweep_capped', { pages: TEARDOWN_SWEEP_MAX_PAGES, limit });
}

/** TDW-N2 — before an unfinished anon record expires, leave a trace: its
 *  anchor is already gone, so the record is the only one. True when the
 *  tombstone was written (and the record may go).
 *
 *  Review (PR #6455): the audit is claimed first, by a CAS that puts
 *  `tombstonedAt` on the record as it was read. A sweep that loses the CAS
 *  (another instance claimed it, or the record changed or was deleted) writes
 *  no audit, so two sweeps never both write one. A failed audit takes the
 *  marker back off, so the next pass tries again. */
async function tombstoneAbandonedTeardown(storage: Storage, key: string, raw: string, p: TeardownProgress, now: number): Promise<boolean> {
  const marked = JSON.stringify({ ...p, tombstonedAt: new Date(now).toISOString() } satisfies TeardownProgress);
  try {
    if (!(await storage.kvCompareAndSwap(key, raw, marked, p.expiresAt !== undefined ? { expiresAt: p.expiresAt } : undefined)).swapped) return false;
  } catch (err) {
    log.warn('teardown_abandoned_claim_failed', { error: err instanceof Error ? err.message : String(err) });
    return false;
  }
  try {
    await storage.appendAudit({
      timestamp: new Date(now).toISOString(),
      action: 'governance.retention.abandoned',
      resource: 'governance:engine',
      outcome: 'failure',
      tenantId: p.tenant,
      payload: {
        feature: 'anon-tenant-lifecycle', tenantId: p.tenant, attempts: p.attempts ?? 0,
        startedAt: p.startedAt, failedAt: p.failedAt ?? null, lastStep: p.lastStep ?? null,
        steps: p.steps.map((x) => x.step),
      },
    });
    return true;
  } catch (err) {
    log.warn('teardown_abandoned_audit_failed', { error: err instanceof Error ? err.message : String(err) });
    await storage.kvCompareAndSwap(key, marked, raw, p.expiresAt !== undefined ? { expiresAt: p.expiresAt } : undefined).catch(() => { /* the marker stays; see below */ });
    return false;
  }
}

/** Review (PR #6455) — an anon teardown that may still be running: a retry
 *  holding a live lease, or a `running` record updated within the stall
 *  window. Its record is neither tombstoned nor deleted on expiry; the next
 *  pass looks again. */
const teardownMayBeLive = (p: TeardownProgress, now: number): boolean =>
  (p.leaseUntil !== undefined && Date.parse(p.leaseUntil) > now)
  || (p.status === 'running' && now - Date.parse(p.updatedAt) < TEARDOWN_STALL_MS);

/**
 * Review H2 — the anonymous-tenant sweep's pass over the progress records:
 * deletes expired and malformed ones, and returns the `anon` teardowns that
 * failed or stalled, for the sweep to run again (every anon step is
 * idempotent, ADR 1191 D4). Reads every record in pages of `limit` (TDW-N7);
 * never throws. An anon record gets an audit tombstone before it expires, and
 * is kept while that write fails (TDW-N2).
 */
export async function sweepTeardownProgress(storage: Storage, now: number = Date.now(), limit = 100): Promise<{ expired: number; retry: string[] }> {
  let expired = 0;
  const retry: string[] = [];
  try {
    for await (const entries of progressPages(storage, limit)) {
      for (const { key, raw, progress } of entries) {
        // Review (PR #6455) — a `done` record is a finished teardown whose
        // delete failed: delete it, never audit it as abandoned or retry it.
        if (progress && progress.status === 'done') {
          try { if (await storage.kvDelete(key)) expired += 1; } catch { /* next pass */ }
          continue;
        }
        if (!progress || expiresAtMs(progress) <= now) {
          // TDW-N2 — every anon record that expires is an unfinished teardown
          // whose anchor is already deleted: leave an audit trace first, and
          // keep the record while that write fails. One already tombstoned is
          // not audited again; one that may still be running is left alone.
          if (progress && progress.lane === 'anon') {
            if (teardownMayBeLive(progress, now)) continue;
            if (progress.tombstonedAt === undefined && !(await tombstoneAbandonedTeardown(storage, key, raw, progress, now))) continue;
          }
          try { if (await storage.kvDelete(key)) expired += 1; } catch { /* next pass */ }
          continue;
        }
        const state = progressState(progress, now);
        // TDW-1: a record out of attempts is kept, never retried. TDW-6: one
        // another instance has claimed (a live lease) is that instance's.
        const leased = progress.leaseUntil !== undefined && Date.parse(progress.leaseUntil) > now;
        if (progress.lane === 'anon' && (state === 'failed' || state === 'stalled') && !leased) retry.push(progress.tenant);
      }
    }
  } catch (err) {
    log.warn('teardown_progress_sweep_failed', { error: err instanceof Error ? err.message : String(err) });
  }
  return { expired, retry };
}

/** TDW-6 — this process's lease owner id. */
const INSTANCE_LEASE_OWNER = `teardown-${randomUUID()}`;

/**
 * TDW-6 — claim an anon retry before running it: a CAS on the record that sets
 * `leaseOwner` / `leaseUntil`, so two instances whose sweeps both listed the
 * same failed record never run it twice. Returns false when the record is gone,
 * out of attempts, already leased by another instance, or the CAS lost. Never
 * throws.
 */
export async function claimTeardownRetry(storage: Storage, tenantId: string, now: number = Date.now(), owner: string = INSTANCE_LEASE_OWNER): Promise<boolean> {
  try {
    const key = progressKey(tenantId, 'anon');
    const raw = await storage.kvGet(key);
    const p = raw === null ? null : parseProgress(raw);
    if (!p || p.status === 'done' || teardownFailedPermanently(p) || outOfAttempts(p)) return false;
    if (p.leaseUntil !== undefined && Date.parse(p.leaseUntil) > now && p.leaseOwner !== owner) return false;
    // TDW-N1 — the claim counts the attempt, in the same CAS: a retry that
    // crashes mid-step (no `failed()`) still spends one of the five.
    const next: TeardownProgress = { ...p, attempts: (p.attempts ?? 0) + 1, leaseOwner: owner, leaseUntil: new Date(now + TEARDOWN_RETRY_LEASE_MS).toISOString() };
    return (await storage.kvCompareAndSwap(key, raw, JSON.stringify(next), p.expiresAt !== undefined ? { expiresAt: p.expiresAt } : undefined)).swapped;
  } catch (err) {
    log.warn('teardown_retry_claim_failed', { error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

// ── the background trigger both lanes call ────────────────────────────────────

const inFlight = new Set<Promise<void>>();

/** One compare, logged and folded into the summary. Never throws. */
async function compareAndRecord(storage: Storage, tenantId: string, touched: TeardownTouched): Promise<void> {
  const started = Date.now();
  try {
    const r = await compareTenantTeardown(storage, tenantId, { touched });
    const line = {
      lane: r.lane, planned: r.planned, complete: r.complete, ...r.totals, ms: Date.now() - started,
      ...(r.truncated ? { stoppedBy: r.truncated } : {}),
      ...(r.leftover.length > 0 ? { leftover: r.leftover.slice(0, 50) } : {}),
      ...(r.undeclared.length > 0 ? { undeclared: r.undeclared } : {}),
    };
    // No tenant id in the line: it would outlive the tenant it names.
    if (r.leftover.length > 0) log.warn('teardown_compare', line);
    else log.info('teardown_compare', line);
    await recordTeardownCompare(storage, r);
  } catch (err) {
    log.warn('teardown_compare_failed', { lane: touched.lane, error: err instanceof Error ? err.message : String(err) });
  }
}

/** W3WF-2 — the compare as a host job of its own (`teardown-compare`), never
 *  in the request's tenant scope: under RLS it must read every tenant's rows to
 *  report honestly, and it outlives the response. Both lanes enter it here. */
function compareUnderJob(storage: Storage, tenantId: string, touched: TeardownTouched): Promise<void> {
  return runUnderWorkerContract(() => compareAndRecord(storage, tenantId, touched), { job: 'teardown-compare' });
}

/**
 * Called by the account-delete lane AFTER it has finished. Starts the compare
 * in the background (a person is waiting on that response), never throws. At
 * most one runs per instance; a teardown arriving while one runs is skipped
 * and counted.
 */
export function runTeardownCompare(storage: Storage, tenantId: string, touched: TeardownTouched): void {
  try {
    if (!teardownCompareEnabled()) return;
    if (inFlight.size >= MAX_IN_FLIGHT) {
      log.info('teardown_compare_skipped', { lane: touched.lane, inFlight: inFlight.size });
      void recordTeardownCompare(storage, null).catch(() => undefined);
      return;
    }
    const p: Promise<void> = compareUnderJob(storage, tenantId, touched).finally(() => { inFlight.delete(p); });
    inFlight.add(p);
  } catch { /* compare mode must never affect a teardown */ }
}

/**
 * ADR 1191 review (LOW) — the anonymous-tenant sweep's compare: AWAITED, never
 * skipped. Nobody waits on that lane, so it pays the compare's (bounded) time
 * rather than dropping the evidence when another compare is running. Never throws.
 */
export async function compareTeardownNow(storage: Storage, tenantId: string, touched: TeardownTouched): Promise<void> {
  try {
    if (!teardownCompareEnabled()) return;
    await compareUnderJob(storage, tenantId, touched);
  } catch { /* compare mode must never affect a teardown */ }
}

/** Test seam: wait for every background compare started so far. */
export async function __drainTeardownCompares(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}
