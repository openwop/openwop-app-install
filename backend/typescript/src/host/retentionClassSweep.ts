/**
 * ADR 1221 D1, D4, D5 / P3 — the retention-class sweep: one leg of the hourly
 * retention loop that deletes rows whose `expires_at` has passed, in the
 * declared non-permanent namespaces, through each namespace's collection.
 *
 * It deletes in a namespace only when a confirmation covers that exact
 * `(namespace, window)` (D2). P3 shipped it with nothing covered; P4's
 * `classCoverage` (`retentionClassConfirm.ts`) is the predicate the daemon
 * passes: an operator's class confirmation, or a system cover (first seen
 * empty, row-declared expiry), never with a keep override. The default here
 * stays `NOTHING_COVERED`. The operator's pause (`isClassSweepPaused`) turns a
 * tick into a count.
 *
 * The rules, in the order a row meets them:
 *  - **Mode** (`OPENWOP_RETENTION_CLASS_SWEEP=auto|report|off`, default `auto`):
 *    `report` never deletes, `off` does nothing, and
 *    `OPENWOP_RETENTION_SWEEP_DRY_RUN=true` forces `report` (D3).
 *  - **One instance per hour**: a CAS'd hour lease, the `claimHour` pattern.
 *    Deletes are idempotent, so the lease saves work, not correctness.
 *  - **Readiness**: until the `kv-expiry-stamp` conversion (ADR 1220 P4) is done,
 *    older rows have no `expires_at`, so every namespace is `not-ready`:
 *    counted, never swept.
 *  - **Holds** (D4): the held set is read once per tick; if that read throws,
 *    the tick deletes nothing. Held tenants are excluded in the database. While
 *    any hold exists, a row with no `tenant_id` (outside a `host-global`
 *    namespace) is resolved from its value: held → kept, unresolvable → kept
 *    and counted `unresolvedKept`.
 *  - **Re-checked at delete time** (D1): the namespace's CURRENT class must
 *    still be non-permanent and `updated_at` older than its CURRENT window, so a
 *    stale stamp after a window change can only delete late, never early.
 *  - **Unchanged since the page**: the row's version must still be the one the
 *    page read, and the delete is a compare-and-delete on that text and version,
 *    so a row rewritten after the page is never deleted on the stale reading.
 *  - **Through the collection**: a namespace with no live collection is kept
 *    (`noCollection`); the collection's cascade runs after a real removal.
 *
 * Batches (D5), all `OPENWOP_RETENTION_CLASS_*`: `BATCH` 200, `BATCH_DELAY_MS`
 * 250, `MAX_PER_NS_PER_TICK` 1,000, `MAX_PER_TICK` 10,000, `TICK_BUDGET_MS`
 * 120,000. Namespaces are visited round-robin from a stored cursor, so one large
 * backlog cannot starve the rest. The figures are D5's starting values; they
 * are not yet measured on a small Postgres (P3's timing measurement is owed).
 *
 * A namespace with a row-declared expiry (`expiresOf`, ADR 1219 D4) is swept
 * here only if it also has a class, and then by the class re-check (late, never
 * early). Its own rule is ADR 1219 P6.
 */
import type { KvExpiredRow, Storage } from '../storage/storage.js';
import { buildDataCatalog, type RetentionClass } from './dataCatalog.js';
import { hostExtCollectionForPrefix, hostExtTenantOfRaw, rowExpiryHandlers } from './hostExtPersistence.js';
import { listHeldTenantsFrom } from './retentionHold.js';
import { retentionWindowMs } from './retentionClassReport.js';
import { isBackfillDone } from './backfill/backfillRunner.js';
import { appendAudit } from './auditChainService.js';
import { declareFoldedAgeOut, isClassSweepPaused } from './retentionClassConfirm.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('retention.class-sweep');

const HOUR_MS = 3_600_000;
/** The conversion that stamps `expires_at` on rows written before the writer did
 *  (ADR 1220 P4). Named here, not imported: the sweep only reads its done mark. */
export const EXPIRY_STAMP_CONVERSION_ID = 'kv-expiry-stamp';
export const CLASS_SWEEP_HOUR_LEASE_KEY = 'retention-class-sweep:hour';
export const CLASS_SWEEP_CURSOR_KEY = 'retention-class-sweep:cursor';

export type ClassSweepMode = 'auto' | 'report' | 'off';

/** D3 — the mode. The dry-run flag forces `report` (it cannot turn `off` on). */
export function classSweepMode(env: NodeJS.ProcessEnv = process.env): ClassSweepMode {
  const raw = (env.OPENWOP_RETENTION_CLASS_SWEEP ?? '').trim().toLowerCase();
  const mode: ClassSweepMode = raw === 'off' ? 'off' : raw === 'report' ? 'report' : 'auto';
  if (mode === 'auto' && env.OPENWOP_RETENTION_SWEEP_DRY_RUN === 'true') return 'report';
  return mode;
}

function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 1): number {
  const raw = env[name];
  const n = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

/** D5 — the batch knobs. */
export function classSweepKnobs(env: NodeJS.ProcessEnv = process.env): { batch: number; batchDelayMs: number; maxPerNs: number; maxPerTick: number; tickBudgetMs: number } {
  return {
    batch: envInt(env, 'OPENWOP_RETENTION_CLASS_BATCH', 200),
    batchDelayMs: envInt(env, 'OPENWOP_RETENTION_CLASS_BATCH_DELAY_MS', 250, 0),
    maxPerNs: envInt(env, 'OPENWOP_RETENTION_CLASS_MAX_PER_NS_PER_TICK', 1_000),
    maxPerTick: envInt(env, 'OPENWOP_RETENTION_CLASS_MAX_PER_TICK', 10_000),
    tickBudgetMs: envInt(env, 'OPENWOP_RETENTION_CLASS_TICK_BUDGET_MS', 120_000),
  };
}

/** D2 — whether a confirmation covers `(ns, windowMs)`. P4 supplies the real
 *  one; until then nothing is covered and the sweep only counts. */
export type ClassSweepCoverage = (ns: string, windowMs: number) => boolean | Promise<boolean>;
export const NOTHING_COVERED: ClassSweepCoverage = () => false;

/** D1 — the namespaces where a plain delete of an expired row leaves nothing behind.
 *  The sweep deletes only in these. A namespace whose row points at content outside kv
 *  (blobs, companion rows, subject pointers: `analytics:replay`, media) needs an expiry
 *  handler, which this phase does not build; such a namespace is reported
 *  `needsExpiryHandler` and never swept, even when covered (review of #7484). An owner
 *  declares one here only after checking its rows hold no outside reference. */
const PLAIN_EXPIRY = new Set<string>();
export function declarePlainClassExpiry(ns: string): void { PLAIN_EXPIRY.add(ns); }

/**
 * ADR 1221 D7 (P7a) — fold a store from `kvAgeOut` into this sweep. Call it in
 * place of the `registerKvAgeOut` it replaces, with the same TTL. The store's
 * declared class window must equal that TTL (the steward ratchet checks it),
 * its rows must be written with the age-out field equal to the write time (so
 * `updated_at` ages them as the field did), and a plain delete must leave
 * nothing behind. It is then plain-delete-safe and covered by D2's third rule.
 */
export function foldAgeOutIntoClassSweep(ns: string, ttl: { days: number } | { hours: number }): void {
  declarePlainClassExpiry(ns);
  declareFoldedAgeOut(ns, 'days' in ttl ? ttl.days * 24 * HOUR_MS : ttl.hours * HOUR_MS);
}

export interface ClassSweepNamespace {
  ns: string;
  kind: Exclude<RetentionClass, { kind: 'permanent' }>['kind'];
  windowMs: number;
  ready: boolean;
  covered: boolean;
  /** Covered, but not declared plain-delete-safe (`declarePlainClassExpiry`): never swept. */
  needsExpiryHandler?: true;
  /** Expired rows no hold excludes (the selection), counted once per tick. */
  selected: number;
  deleted: number;
  heldKept: number;
  unresolvedKept: number;
  /** Kept by the delete-time re-check (reclassified, or written inside the window). */
  recheckKept: number;
  /** Changed or removed after the page read it; the next tick sees it fresh. */
  changed: number;
  noCollection: number;
  failed: number;
}

export interface ClassSweepResult {
  mode: ClassSweepMode;
  /** False when another instance holds this hour, or the mode is `off`. */
  ran: boolean;
  holdsUnreadable?: true;
  /** The backend has no `kvExpiredPage` / `kvCountExpired`. */
  unsupported?: true;
  /** ADR 1221 P4 — paused by the operator (or the pause flag could not be read): counted only. */
  paused?: true;
  namespaces: ClassSweepNamespace[];
  deleted: number;
  /** The tick stopped on `MAX_PER_TICK` or `TICK_BUDGET_MS`; the next continues. */
  yielded: boolean;
}

export interface ClassSweepDeps {
  storage: Storage;
  now?: number;
  env?: NodeJS.ProcessEnv;
  covered?: ClassSweepCoverage;
  sleep?: (ms: number) => Promise<void>;
  /** For tests: skip the hour lease. */
  ignoreLease?: boolean;
}

async function claimHour(storage: Storage, hour: number): Promise<boolean> {
  const current = await storage.kvGet(CLASS_SWEEP_HOUR_LEASE_KEY);
  if (current !== null && Number(current) >= hour) return false;
  return (await storage.kvCompareAndSwap(CLASS_SWEEP_HOUR_LEASE_KEY, current, String(hour))).swapped;
}

/** D4 — a row's tenant from its value: the collection's `tenantOf`, then a
 *  top-level JSON `tenantId`. Null when neither yields one. */
function tenantFromValue(prefix: string, raw: string): string | null {
  const viaCollection = hostExtTenantOfRaw(prefix, raw);
  if (viaCollection) return viaCollection;
  try {
    const v = JSON.parse(raw) as { tenantId?: unknown };
    return typeof v?.tenantId === 'string' && v.tenantId.length > 0 ? v.tenantId : null;
  } catch {
    return null;
  }
}

interface ClassTarget { ns: string; kind: ClassSweepNamespace['kind']; windowMs: number; hostGlobal: boolean }

/** The declared non-permanent namespaces with their CURRENT windows, sorted. */
function classTargets(): ClassTarget[] {
  const out: ClassTarget[] = [];
  for (const e of buildDataCatalog().entries) {
    const d = e.declaration;
    if (!d || d.retention.kind === 'permanent') continue;
    out.push({ ns: e.namespace, kind: d.retention.kind, windowMs: retentionWindowMs(d.retention), hostGlobal: d.tenantKey === 'host-global' });
  }
  return out.sort((a, b) => (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : 0));
}

/** Round-robin: the namespaces after the stored cursor first, then the rest. */
function rotate(targets: ClassTarget[], cursor: string | null): ClassTarget[] {
  if (cursor === null) return targets;
  const i = targets.findIndex((t) => t.ns > cursor);
  return i <= 0 ? targets : [...targets.slice(i), ...targets.slice(0, i)];
}

/**
 * One tick of the class sweep. Never throws for a namespace's failure: it is
 * counted `failed` and the tick moves on.
 */
export async function runRetentionClassSweepOnce(deps: ClassSweepDeps): Promise<ClassSweepResult> {
  const env = deps.env ?? process.env;
  const mode = classSweepMode(env);
  const now = deps.now ?? Date.now();
  const result: ClassSweepResult = { mode, ran: false, namespaces: [], deleted: 0, yielded: false };
  if (mode === 'off') return result;
  const { storage } = deps;
  if (!storage.kvExpiredPage || !storage.kvCountExpired) { result.unsupported = true; return result; }
  if (!deps.ignoreLease && !(await claimHour(storage, Math.floor(now / HOUR_MS)))) return result;
  result.ran = true;
  // ADR 1221 D3 / P4 — the operator's pause: count, delete nothing, from the next tick.
  const paused = mode === 'auto' && await isClassSweepPaused(storage).catch(() => true);
  if (paused) result.paused = true;
  const effective: ClassSweepMode = paused ? 'report' : mode;

  let held: Set<string>;
  try {
    held = await listHeldTenantsFrom(storage);
  } catch (err) {
    // D4 — a hold that cannot be read deletes nothing this tick.
    log.error('retention_class_sweep_hold_read_failed', { error: err instanceof Error ? err.message : String(err) });
    result.holdsUnreadable = true;
    return result;
  }
  const heldList = [...held];
  const ready = await isBackfillDone(storage, EXPIRY_STAMP_CONVERSION_ID).catch(() => false);
  const covered = deps.covered ?? NOTHING_COVERED;
  const knobs = classSweepKnobs(env);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const nowIso = new Date(now).toISOString();
  const started = Date.now();
  const targets = rotate(classTargets(), await storage.kvGet(CLASS_SWEEP_CURSOR_KEY).catch(() => null));

  for (const t of targets) {
    if (result.deleted >= knobs.maxPerTick || Date.now() - started >= knobs.tickBudgetMs) { result.yielded = true; break; }
    const q = { ns: t.ns, beforeIso: nowIso, excludeTenants: heldList };
    const row: ClassSweepNamespace = {
      ns: t.ns, kind: t.kind, windowMs: t.windowMs, ready, covered: false,
      selected: 0, deleted: 0, heldKept: 0, unresolvedKept: 0, recheckKept: 0, changed: 0, noCollection: 0, failed: 0,
    };
    result.namespaces.push(row);
    try {
      row.selected = await storage.kvCountExpired(q);
      if (heldList.length > 0) row.heldKept = (await storage.kvCountExpired({ ...q, excludeTenants: [] })) - row.selected;
      row.covered = await covered(t.ns, t.windowMs);
      if (effective !== 'auto' || !ready || !row.covered || row.selected === 0) continue;
      if (!PLAIN_EXPIRY.has(t.ns)) {
        row.needsExpiryHandler = true;
        log.warn('retention_class_sweep_needs_expiry_handler', { ns: t.ns, selected: row.selected });
        continue;
      }
      await sweepNamespace(storage, t, q, row, { held, now, knobs, sleep, started, tickDeleted: () => result.deleted });
      result.deleted += row.deleted;
      if (row.unresolvedKept > 0) log.warn('retention_class_sweep_unresolved_kept', { ns: t.ns, unresolvedKept: row.unresolvedKept, holds: held.size });
    } catch (err) {
      row.failed += 1;
      log.warn('retention_class_sweep_ns_failed', { ns: t.ns, error: err instanceof Error ? err.message : String(err) });
    } finally {
      await storage.kvSet(CLASS_SWEEP_CURSOR_KEY, t.ns).catch(() => undefined);
    }
    if (row.deleted > 0 || row.failed > 0) {
      // D3 — the audit row is the tombstone: counts, no row content, no tenant id.
      await appendAudit('__host__', 'retention.class.swept', {
        ns: t.ns, class: t.kind, cutoff: new Date(now - t.windowMs).toISOString(),
        deleted: row.deleted, heldKept: row.heldKept, unresolvedKept: row.unresolvedKept, failed: row.failed,
      }).catch((err) => log.warn('retention_class_sweep_audit_failed', { ns: t.ns, error: err instanceof Error ? err.message : String(err) }));
    }
  }
  log.info('retention_class_sweep', {
    mode, ready, holds: heldList.length, namespaces: result.namespaces.length,
    selected: result.namespaces.reduce((a, r) => a + r.selected, 0),
    covered: result.namespaces.filter((r) => r.covered).length,
    deleted: result.deleted, yielded: result.yielded,
  });
  return result;
}

async function sweepNamespace(
  storage: Storage,
  t: ClassTarget,
  q: { ns: string; beforeIso: string; excludeTenants: string[] },
  row: ClassSweepNamespace,
  ctx: { held: Set<string>; now: number; knobs: ReturnType<typeof classSweepKnobs>; sleep: (ms: number) => Promise<void>; started: number; tickDeleted: () => number },
): Promise<void> {
  const prefix = `hostext:${t.ns}:`;
  const col = hostExtCollectionForPrefix(prefix);
  const cutoff = ctx.now - t.windowMs;
  let after: { expiresAt: string; key: string } | undefined;
  for (;;) {
    if (row.deleted >= ctx.knobs.maxPerNs) return;
    if (ctx.tickDeleted() + row.deleted >= ctx.knobs.maxPerTick || Date.now() - ctx.started >= ctx.knobs.tickBudgetMs) return;
    const page: ReadonlyArray<KvExpiredRow> = await storage.kvExpiredPage!({ ...q, after, limit: ctx.knobs.batch });
    if (page.length === 0) return;
    for (const r of page) {
      if (row.deleted >= ctx.knobs.maxPerNs) return;
      // D1 — the current class and window, not the stamp, decide.
      const written = Date.parse(r.updatedAt);
      if (!Number.isFinite(written) || written >= cutoff) { row.recheckKept += 1; continue; }
      let version: number | undefined;
      const value = await storage.kvGet(r.key, (v) => { version = v; });
      if (value === null || version !== r.version) { row.changed += 1; continue; }
      // D4 — while a hold exists, a row with no tenant column is resolved first.
      if (r.tenantId === null && ctx.held.size > 0 && !t.hostGlobal) {
        const tenant = tenantFromValue(prefix, value);
        if (tenant === null) { row.unresolvedKept += 1; continue; }
        if (ctx.held.has(tenant)) { row.heldKept += 1; continue; }
      }
      if (!col) { row.noCollection += 1; continue; }
      try {
        if (await col.compareAndDeleteRaw(r.key.slice(prefix.length), value, r.version)) row.deleted += 1;
        else row.changed += 1;
      } catch (err) {
        row.failed += 1;
        log.warn('retention_class_sweep_delete_failed', { ns: t.ns, error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (page.length < ctx.knobs.batch) return;
    const last = page[page.length - 1]!;
    after = { expiresAt: last.expiresAt, key: last.key };
    if (ctx.knobs.batchDelayMs > 0) await ctx.sleep(ctx.knobs.batchDelayMs);
  }
}

// ── ADR 1219 D4 / P6 — the row-expiry sweep ─────────────────────────────────
//
// For a namespace whose rows carry their own expiry and whose owner registered a
// handler (`registerRowExpiryHandler`): media's bytes today. It is not a class
// sweep. Such expiry is existing default-on behaviour, so no confirmation gates
// it (ADR 1221 D2 lists it as row-declared expiry). What it shares with the
// class sweep:
//  - holds: the held set is read once per tick, a failed read deletes nothing,
//    held tenants are excluded in the database;
//  - a row with no `tenant_id` (media stores none) is not excluded there, so the
//    handler gets the held set and refuses a row whose own tenant is held;
//  - the dry-run flag forces `report`.
// What differs: the handler re-reads the row and removes it only when its
// CURRENT expiry has passed, so a stale page can never remove an extended row.
// There is no hour lease. Each instance may run the tick, and a second removal
// of the same row finds it gone and returns false.

export type RowExpiryMode = 'auto' | 'report' | 'off';

/** `OPENWOP_ROW_EXPIRY_SWEEP=auto|report|off`, default `auto`; the dry-run flag
 *  forces `report`. */
export function rowExpirySweepMode(env: NodeJS.ProcessEnv = process.env): RowExpiryMode {
  const raw = (env.OPENWOP_ROW_EXPIRY_SWEEP ?? '').trim().toLowerCase();
  const mode: RowExpiryMode = raw === 'off' ? 'off' : raw === 'report' ? 'report' : 'auto';
  if (mode === 'auto' && env.OPENWOP_RETENTION_SWEEP_DRY_RUN === 'true') return 'report';
  return mode;
}

export interface RowExpiryNamespace {
  ns: string;
  /** Expired rows no hold excludes, counted once per tick. */
  selected: number;
  removed: number;
  /** The handler kept the row: gone, no longer expired, or its tenant is held. */
  kept: number;
  failed: number;
}

export interface RowExpirySweepResult {
  mode: RowExpiryMode;
  ran: boolean;
  holdsUnreadable?: true;
  /** The backend has no `kvExpiredPage` / `kvCountExpired`. */
  unsupported?: true;
  namespaces: RowExpiryNamespace[];
}

export async function runRowExpirySweepOnce(deps: {
  storage: Storage;
  now?: number;
  env?: NodeJS.ProcessEnv;
  /** Rows handed to handlers per tick, over every namespace. */
  maxPerTick?: number;
}): Promise<RowExpirySweepResult> {
  const env = deps.env ?? process.env;
  const mode = rowExpirySweepMode(env);
  const handlers = rowExpiryHandlers();
  const out: RowExpirySweepResult = { mode, ran: false, namespaces: [] };
  if (mode === 'off' || handlers.size === 0) return out;
  const { storage } = deps;
  if (!storage.kvExpiredPage || !storage.kvCountExpired) return { ...out, unsupported: true };
  let held: Set<string>;
  try {
    held = await listHeldTenantsFrom(storage);
  } catch {
    log.warn('row_expiry_holds_unreadable', { note: 'deleting nothing this tick' });
    return { ...out, holdsUnreadable: true };
  }
  out.ran = true;
  const now = deps.now ?? Date.now();
  const beforeIso = new Date(now).toISOString();
  const excludeTenants = [...held];
  const batch = envInt(env, 'OPENWOP_RETENTION_CLASS_BATCH', 200);
  let budget = deps.maxPerTick ?? envInt(env, 'OPENWOP_ROW_EXPIRY_MAX_PER_TICK', 5_000);
  for (const [ns, handler] of handlers) {
    const row: RowExpiryNamespace = { ns, selected: 0, removed: 0, kept: 0, failed: 0 };
    out.namespaces.push(row);
    try {
      row.selected = await storage.kvCountExpired({ ns, beforeIso, excludeTenants });
    } catch (err) {
      row.failed += 1;
      log.warn('row_expiry_count_failed', { ns, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    if (mode === 'report' || row.selected === 0) continue;
    let after: { expiresAt: string; key: string } | undefined;
    while (budget > 0) {
      const page = await storage.kvExpiredPage({ ns, beforeIso, excludeTenants, limit: Math.min(batch, budget), ...(after ? { after } : {}) });
      if (page.length === 0) break;
      for (const r of page) {
        budget -= 1;
        try {
          // A row with no tenant column is not excluded by `excludeTenants`;
          // the handler checks the row's own tenant against `held`.
          if (await handler(r.key, now, held)) row.removed += 1;
          else row.kept += 1;
        } catch (err) {
          row.failed += 1;
          log.warn('row_expiry_handler_failed', { ns, error: err instanceof Error ? err.message : String(err) });
        }
      }
      const last = page[page.length - 1]!;
      after = { expiresAt: last.expiresAt, key: last.key };
    }
  }
  const removed = out.namespaces.reduce((n, r) => n + r.removed, 0);
  if (removed > 0 || mode === 'report') log.info('row_expiry_sweep', { mode, namespaces: out.namespaces });
  return out;
}
