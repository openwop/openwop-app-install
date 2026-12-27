/**
 * ADR 1222 D5 (REF-8), phases P7a and P7b — the orphan-cleanup PREVIEW, the
 * operator's CONFIRM and the DELETE job.
 *
 * The nightly orphan scan (ADR 1181) counts rows whose referenced id has no
 * target, from a bounded sample. Cleanup is three steps: preview, confirm,
 * delete. This module is the first: it decides which references can be cleaned
 * at all, reads every row of each one (not the scan's sample), re-resolves each
 * referenced id now, and stores the counts as a plan that expires in 24 hours.
 * The confirm step (an operator typing the total) and the delete job come in
 * later phases; nothing here writes or deletes a row other than the plan itself.
 *
 * Rules (ADR 1222 D5):
 *  - **Cleanable** = the last scan's status is `orphans`, the reference is in
 *    the scan's `verified` list, the plan resolves to one target, and the
 *    target is not census-blind (`REF2B_CENSUS_BLIND`). Everything else with
 *    orphans or doubt is listed as "cannot be cleaned yet", with the reason.
 *  - `keep` references and cross-tenant hits are never counted: a value that
 *    resolves in ANOTHER tenant is a found row, not an orphan.
 *  - **Holds** use the retention sweep's own read (`listHeldTenantsFrom`): a
 *    row of a held tenant counts `held`, and a row with no known tenant counts
 *    `held` while any hold exists on the install. If the hold read fails, the
 *    preview fails: a count that would include held rows is worse than none.
 *  - The plan holds counts only: no row id and no tenant id.
 *  - `OPENWOP_ORPHAN_CLEANUP=off` turns the whole flow off.
 */
import { randomUUID } from 'node:crypto';
import type { Storage } from '../storage/storage.js';
import type { ReferenceDeclaration } from './dataCatalog.js';
import { buildDataCatalog } from './dataCatalog.js';
import {
  planReference, readLastOrphanReport, referenceKeyFor, referenceTrustKey, resolveReferencedKey, stripValuePrefix, tenantOfRow, valuesAt,
  type CatalogEntryLike, type Lookup, type OrphanScanReport, type ResolvablePlan,
} from './orphanScan.js';
import { REF2B_CENSUS_BLIND } from './deleteEngine.js';
import { listHeldTenantsFrom } from './retentionHold.js';
import { hostExtNamespaceIndexed } from './hostExtPersistence.js';
import { listRegisteredBackfills, registerBackfill, runBackfillSlice, type BackfillJob } from './backfill/backfillRunner.js';
import { runUnderWorkerContract } from '../storage/eventEraAdapter.js';
import { RUN_CHILD_CLEAN_MAX_IDS, RUN_CHILD_TABLES, isRunChildTable, type RunChildTable } from '../storage/runChildren.js';

/** The raw kv key the preview stores its plan under (one plan per install). */
export const ORPHAN_CLEANUP_PLAN_KEY = 'orphan-cleanup:plan';
/** A plan expires this long after its preview (ADR 1222 D5). */
export const ORPHAN_CLEANUP_PLAN_TTL_MS = 24 * 60 * 60 * 1000;
const PAGE = 500;

/**
 * ADR 1222 D5 (P7c) — the run-children lane. Each run-child table is one more
 * reference in the plan, `run-child:<table>` → `runs`, `cascade`: its count is
 * of ROWS whose run is missing now, found through the table's own index walk
 * (`walkRunChildRuns`) and counted per 100 run ids. The scan report does not
 * list these; the D2 gauge does, and the preview reads the table itself.
 */
export const RUN_CHILD_SOURCE_PREFIX = 'run-child:';
const RUN_WALK_PAGE = 5_000;

export function runChildTableOfSource(source: string): RunChildTable | null {
  if (!source.startsWith(RUN_CHILD_SOURCE_PREFIX)) return null;
  const t = source.slice(RUN_CHILD_SOURCE_PREFIX.length);
  return isRunChildTable(t) ? t : null;
}

/** Orphan run ids of `table` after `after`, at most `limit` runs walked. */
async function walkOrphanRuns(storage: Storage, table: RunChildTable, after: string, limit: number): Promise<{ walked: number; last: string | null; orphans: string[] }> {
  const rows = await storage.walkRunChildRuns(table, after, limit);
  return { walked: rows.length, last: rows.length > 0 ? rows[rows.length - 1]!.runId : null, orphans: rows.filter((r) => !r.live).map((r) => r.runId) };
}

function* chunks<T>(xs: readonly T[], n: number): Generator<T[]> {
  for (let i = 0; i < xs.length; i += n) yield xs.slice(i, i + n);
}
const LOOKUP_CONCURRENCY = 8;

export function orphanCleanupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.OPENWOP_ORPHAN_CLEANUP ?? '').trim().toLowerCase() !== 'off';
}

export interface CleanableReference {
  source: string;
  field: string;
  target: string;
  onDelete: Exclude<ReferenceDeclaration['onDelete'], 'keep'>;
  valuePrefix?: string;
}

export interface UncleanableReference {
  source: string;
  field: string;
  target: string;
  reason: string;
}

/**
 * Which references the last scan found orphans on, split into the ones the
 * preview may count and the ones it must list as "cannot be cleaned yet".
 * Only references the scan reported as having orphans, or could not judge
 * (`suspect`, `unchecked`), are listed: a clean reference needs nothing.
 */
export function orphanCleanability(
  report: OrphanScanReport | null,
  entries: readonly CatalogEntryLike[],
): { cleanable: CleanableReference[]; cannotClean: UncleanableReference[] } {
  const cleanable: CleanableReference[] = [];
  const cannotClean: UncleanableReference[] = [];
  if (!report) return { cleanable, cannotClean };
  const decls = new Map(entries.filter((e) => e.declaration).map((e) => [e.namespace, e.declaration!]));
  const names = new Set(entries.map((e) => e.namespace));
  const verified = new Set(report.verified ?? []);
  for (const r of report.references) {
    const id = { source: r.source, field: r.field, target: r.target };
    if (r.status === 'suspect' || r.status === 'unchecked') {
      cannotClean.push({ ...id, reason: `the scan reads this reference as ${r.status}: ${r.reason ?? 'its ids could not be checked'}` });
      continue;
    }
    if (r.status !== 'orphans' || r.onDelete === 'keep') continue;
    if (r.target in REF2B_CENSUS_BLIND) {
      cannotClean.push({ ...id, reason: `the scan cannot see this target's live rows: ${REF2B_CENSUS_BLIND[r.target]}` });
      continue;
    }
    if (!verified.has(referenceTrustKey(r.source, r.field, r.target, r.valuePrefix))) {
      cannotClean.push({ ...id, reason: 'no scan has yet resolved one of its stored ids, so nothing shows the search matches how the field stores the id' });
      continue;
    }
    const declared = decls.get(r.source)?.references?.find((x) => x.field === r.field && x.target === r.target);
    if (!declared) {
      cannotClean.push({ ...id, reason: 'the catalog no longer declares this reference' });
      continue;
    }
    const plan = planReference(r.source, declared, (n) => decls.get(n), (n) => names.has(n));
    if (plan.kind === 'unresolvable' || plan.kind === 'unsupported') {
      cannotClean.push({ ...id, reason: plan.reason });
      continue;
    }
    cleanable.push({ ...id, onDelete: r.onDelete, ...(r.valuePrefix !== undefined ? { valuePrefix: r.valuePrefix } : {}) });
  }
  const order = (a: { source: string; field: string; target: string }, b: typeof a): number =>
    a.source.localeCompare(b.source) || a.field.localeCompare(b.field) || a.target.localeCompare(b.target);
  return { cleanable: cleanable.sort(order), cannotClean: cannotClean.sort(order) };
}

export interface OrphanCleanupPlanReference extends CleanableReference {
  /** Rows read in full for this reference. */
  rowsRead: number;
  /** Rows with at least one referenced id that does not resolve now. */
  orphans: number;
  /** Orphan rows left alone because their tenant is held, or unknown while any hold exists. */
  held: number;
}

export interface OrphanCleanupPlan {
  version: 1;
  planId: string;
  createdAt: string;
  expiresAt: string;
  /** The scan report the cleanable list came from. */
  scanGeneratedAt: string | null;
  references: OrphanCleanupPlanReference[];
  cannotClean: UncleanableReference[];
  /** Orphan rows across every reference, held rows excluded: the number the operator types to confirm. */
  total: number;
  held: number;
}

export interface OrphanCleanupPreviewOptions {
  entries?: readonly CatalogEntryLike[];
  now?: number;
  /** Read the last scan report from here instead of storage (tests). */
  report?: OrphanScanReport | null;
}

export class OrphanCleanupDisabledError extends Error {
  readonly code = 'orphan_cleanup_disabled';
  constructor() { super('orphan cleanup is turned off (OPENWOP_ORPHAN_CLEANUP=off)'); }
}

/**
 * Preview: count, per cleanable reference, the rows that are orphans NOW, from
 * a full read of the source. Stores and returns the plan. Off the request path:
 * a caller runs it in the background and reads the stored plan.
 */
export async function previewOrphanCleanup(storage: Storage, opts: OrphanCleanupPreviewOptions = {}): Promise<OrphanCleanupPlan> {
  if (!orphanCleanupEnabled()) throw new OrphanCleanupDisabledError();
  const now = opts.now ?? Date.now();
  const entries = opts.entries ?? buildDataCatalog().entries;
  const report = opts.report !== undefined ? opts.report : await readLastOrphanReport(storage);
  const { cleanable, cannotClean } = orphanCleanability(report, entries);
  // Read once, before any row: a failure here fails the preview (D5, ADR 1221 D4).
  const holds = await listHeldTenantsFrom(storage);
  const decls = new Map(entries.filter((e) => e.declaration).map((e) => [e.namespace, e.declaration!]));
  const names = new Set(entries.map((e) => e.namespace));
  const cache = new Map<string, Lookup>();
  const references: OrphanCleanupPlanReference[] = [];
  for (const ref of cleanable) {
    const declared = decls.get(ref.source)?.references?.find((x) => x.field === ref.field && x.target === ref.target);
    const plan = declared ? planReference(ref.source, declared, (n) => decls.get(n), (n) => names.has(n)) : null;
    const out: OrphanCleanupPlanReference = { ...ref, rowsRead: 0, orphans: 0, held: 0 };
    references.push(out);
    if (!plan || plan.kind === 'unresolvable' || plan.kind === 'unsupported') continue; // orphanCleanability already filtered these
    const children = [...names].filter((n) => n.startsWith(`${ref.source}:`)).map((n) => `hostext:${n}:`);
    for await (const row of everyRow(storage, ref.source, children)) {
      out.rowsRead += 1;
      const orphan = await rowIsOrphan(storage, plan, ref, row, cache);
      if (!orphan) continue;
      const tenant = tenantOfRow(row);
      if (tenant ? holds.has(tenant) : holds.size > 0) out.held += 1;
      else out.orphans += 1;
    }
  }
  // P7c — the run-children lane: every run-child table, read whole through its index walk.
  if (storage.cleanRunChildOrphans) {
    const held = [...holds];
    for (const table of RUN_CHILD_TABLES) {
      const out: OrphanCleanupPlanReference = { source: `${RUN_CHILD_SOURCE_PREFIX}${table}`, field: 'run_id', target: 'runs', onDelete: 'cascade', rowsRead: 0, orphans: 0, held: 0 };
      let after = '';
      for (;;) {
        const w = await walkOrphanRuns(storage, table, after, RUN_WALK_PAGE);
        out.rowsRead += w.walked;
        for (const ids of chunks(w.orphans, RUN_CHILD_CLEAN_MAX_IDS)) {
          const c = await storage.cleanRunChildOrphans(table, ids, { heldTenants: held, dryRun: true });
          out.orphans += c.rows;
          out.held += c.held;
        }
        if (w.walked < RUN_WALK_PAGE || w.last === null) break;
        after = w.last;
      }
      if (out.orphans + out.held > 0) references.push(out);
    }
  }
  const plan: OrphanCleanupPlan = {
    version: 1,
    planId: randomUUID(),
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ORPHAN_CLEANUP_PLAN_TTL_MS).toISOString(),
    scanGeneratedAt: report?.generatedAt ?? null,
    references,
    cannotClean,
    total: references.reduce((a, r) => a + r.orphans, 0),
    held: references.reduce((a, r) => a + r.held, 0),
  };
  await storage.kvSet(ORPHAN_CLEANUP_PLAN_KEY, JSON.stringify(plan));
  return plan;
}

/** The stored plan, or null when there is none, it is unreadable, or it has expired. */
export async function readOrphanCleanupPlan(storage: Storage, now: number = Date.now()): Promise<OrphanCleanupPlan | null> {
  const raw = await storage.kvGet(ORPHAN_CLEANUP_PLAN_KEY);
  if (!raw) return null;
  let plan: OrphanCleanupPlan;
  try { plan = JSON.parse(raw) as OrphanCleanupPlan; } catch { return null; }
  if (plan?.version !== 1 || typeof plan.expiresAt !== 'string') return null;
  return Date.parse(plan.expiresAt) > now ? plan : null;
}

/** Every row of `namespace` (never a nested namespace's), page by page. */
async function* everyRow(storage: Storage, namespace: string, childPrefixes: readonly string[]): AsyncGenerator<unknown> {
  const prefix = `hostext:${namespace}:`;
  const parse = (value: string): unknown => { try { return JSON.parse(value); } catch { return undefined; } };
  if (!storage.kvListPage) {
    for (const r of await storage.kvList(prefix)) {
      if (childPrefixes.some((c) => r.key.startsWith(c))) continue;
      const row = parse(r.value);
      if (row !== undefined) yield row;
    }
    return;
  }
  let after: string | undefined;
  for (;;) {
    const page = await storage.kvListPage(prefix, { ...(after !== undefined ? { after } : {}), limit: PAGE });
    for (const r of page) {
      if (childPrefixes.some((c) => r.key.startsWith(c))) continue;
      const row = parse(r.value);
      if (row !== undefined) yield row;
    }
    if (page.length < PAGE) return;
    after = page[page.length - 1]!.key;
  }
}

/**
 * True when at least one id the row holds on this reference does not resolve
 * now. The same reading the scan does (`valuesAt`, the declared prefix, a
 * tenant-keyed target read in the row's own tenant), with no sample bound. A
 * row whose ids cannot be checked (no tenant for a tenant-keyed target, a
 * non-string value) is not an orphan: the preview only counts what it can prove.
 */
async function rowIsOrphan(storage: Storage, plan: ResolvablePlan, ref: CleanableReference, row: unknown, cache: Map<string, Lookup>): Promise<boolean> {
  const { values: raw } = valuesAt(row, ref.field);
  const values = ref.valuePrefix === undefined ? raw : stripValuePrefix(raw, ref.valuePrefix);
  if (values.length === 0) return false;
  const tenant = tenantOfRow(row);
  const keys: string[] = [];
  for (const v of values) {
    const k = referenceKeyFor(plan, v, tenant);
    if (k === undefined) return false;
    keys.push(k);
  }
  const ck = (k: string): string => `${plan.kind === 'hostext' ? plan.target : plan.kind}|${k}`;
  const todo = [...new Set(keys)].filter((k) => !cache.has(ck(k)));
  for (let i = 0; i < todo.length; i += LOOKUP_CONCURRENCY) {
    await Promise.all(todo.slice(i, i + LOOKUP_CONCURRENCY).map(async (k) => { cache.set(ck(k), await resolveReferencedKey(storage, plan, k)); }));
  }
  return keys.some((k) => !cache.get(ck(k))?.exists);
}

// ── P7b — confirm, then the delete job (ADR 1222 D5 steps 2 and 3) ──────────

/** The confirmed plan the delete job works from. Counts and declarations only. */
export const ORPHAN_CLEANUP_CONFIRMED_KEY = 'orphan-cleanup:confirmed';
/** The job's running tallies for the confirmed plan. */
export const ORPHAN_CLEANUP_PROGRESS_KEY = 'orphan-cleanup:progress';
/** The last finished cleanup (P7d reads it for the `attention` raise). */
export const ORPHAN_CLEANUP_RESULT_KEY = 'orphan-cleanup:last-result';
/** The backfill id of the delete job. NEVER rename (ADR 1164: the done marker is keyed on it). */
export const ORPHAN_CLEANUP_JOB_ID = 'orphan-cleanup-delete';

/** What the job does to a confirmed reference's orphan rows. */
export type OrphanCleanupAction = 'delete' | 'unlink' | 'leave';

export interface ConfirmedOrphanReference extends CleanableReference {
  action: OrphanCleanupAction;
  /** The preview's orphan count: the job stops this reference rather than act on more. */
  confirmed: number;
}

export interface OrphanCleanupConfirmation {
  version: 1;
  planId: string;
  confirmedAt: string;
  total: number;
  references: ConfirmedOrphanReference[];
}

export interface OrphanCleanupTally {
  source: string;
  field: string;
  target: string;
  action: OrphanCleanupAction;
  confirmed: number;
  /** Rows deleted (`delete`) or rows whose orphan ids were cleared (`unlink`). */
  acted: number;
  /** Orphan rows left alone: their tenant is held, or unknown while any hold exists. */
  held: number;
  /** Orphan rows that changed between the read and the write (the compare lost): left alone. */
  changed: number;
  /** Set when the job stopped this reference early. */
  stopped?: 'count-above-confirmed' | 'no-longer-resolvable';
}

export interface OrphanCleanupProgress {
  version: 1;
  planId: string;
  references: OrphanCleanupTally[];
}

export interface OrphanCleanupResult extends OrphanCleanupProgress {
  finishedAt: string;
}

/** `<source>|<field>|<target>`: how a confirm request names a reference. */
export const orphanReferenceId = (r: { source: string; field: string; target: string }): string => `${r.source}|${r.field}|${r.target}`;

export class OrphanCleanupConfirmError extends Error {
  constructor(readonly code: 'orphan_cleanup_no_plan' | 'orphan_cleanup_plan_changed' | 'orphan_cleanup_total_mismatch' | 'orphan_cleanup_backup_required' | 'orphan_cleanup_nothing_to_clean' | 'orphan_cleanup_in_progress' | 'validation_error', message: string, readonly status: number) {
    super(message);
  }
}

const readJson = async <T>(storage: Storage, key: string): Promise<T | null> => {
  const raw = await storage.kvGet(key);
  if (!raw) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
};

export const readOrphanCleanupConfirmation = (storage: Storage): Promise<OrphanCleanupConfirmation | null> => readJson(storage, ORPHAN_CLEANUP_CONFIRMED_KEY);
export const readOrphanCleanupProgress = (storage: Storage): Promise<OrphanCleanupProgress | null> => readJson(storage, ORPHAN_CLEANUP_PROGRESS_KEY);
export const readOrphanCleanupResult = (storage: Storage): Promise<OrphanCleanupResult | null> => readJson(storage, ORPHAN_CLEANUP_RESULT_KEY);

/**
 * Step 2: the operator confirms the stored plan by its id and the total they
 * typed, having ticked that they hold a backup from the last 24 hours. For each
 * `refuse` reference they may choose `delete`, `unlink` or `leave` (default
 * `leave`); `cascade` deletes and `unlink` unlinks. The plan is consumed: a
 * plan confirms once. Nothing is deleted here; the job does that.
 */
export async function confirmOrphanCleanup(
  storage: Storage,
  input: { planId?: unknown; total?: unknown; backup?: unknown; actions?: unknown },
  now: number = Date.now(),
): Promise<OrphanCleanupConfirmation> {
  if (!orphanCleanupEnabled()) throw new OrphanCleanupDisabledError();
  const plan = await readOrphanCleanupPlan(storage, now);
  if (!plan) throw new OrphanCleanupConfirmError('orphan_cleanup_no_plan', 'There is no current cleanup preview. Run a preview first; a preview expires after 24 hours.', 409);
  if (typeof input.planId !== 'string' || input.planId !== plan.planId) {
    throw new OrphanCleanupConfirmError('orphan_cleanup_plan_changed', 'The preview you confirmed is not the current one. Read the current preview and confirm that.', 409);
  }
  if (input.backup !== true) throw new OrphanCleanupConfirmError('orphan_cleanup_backup_required', 'Confirm that you have a backup from the last 24 hours.', 400);
  if (typeof input.total !== 'number' || !Number.isInteger(input.total) || input.total !== plan.total) {
    throw new OrphanCleanupConfirmError('orphan_cleanup_total_mismatch', 'The total you typed does not match the preview.', 400);
  }
  if (plan.total === 0) throw new OrphanCleanupConfirmError('orphan_cleanup_nothing_to_clean', 'The preview found nothing to clean.', 409);
  const pending = await readOrphanCleanupConfirmation(storage);
  if (pending) throw new OrphanCleanupConfirmError('orphan_cleanup_in_progress', 'A confirmed cleanup is still running. Wait for it to finish.', 409);

  const refuseIds = new Set(plan.references.filter((r) => r.onDelete === 'refuse').map(orphanReferenceId));
  const chosen = new Map<string, OrphanCleanupAction>();
  if (input.actions !== undefined) {
    if (input.actions === null || typeof input.actions !== 'object' || Array.isArray(input.actions)) {
      throw new OrphanCleanupConfirmError('validation_error', '`actions` must be an object of reference id to delete, unlink or leave.', 400);
    }
    for (const [id, a] of Object.entries(input.actions as Record<string, unknown>)) {
      if (!refuseIds.has(id)) throw new OrphanCleanupConfirmError('validation_error', `\`actions\` names a reference that is not a refuse reference in this preview: ${id}`, 400);
      if (a !== 'delete' && a !== 'unlink' && a !== 'leave') throw new OrphanCleanupConfirmError('validation_error', `\`actions\` for ${id} must be delete, unlink or leave.`, 400);
      chosen.set(id, a);
    }
  }
  const confirmation: OrphanCleanupConfirmation = {
    version: 1,
    planId: plan.planId,
    confirmedAt: new Date(now).toISOString(),
    total: plan.total,
    references: plan.references.filter((r) => r.orphans > 0).map((r) => ({
      source: r.source, field: r.field, target: r.target, onDelete: r.onDelete,
      ...(r.valuePrefix !== undefined ? { valuePrefix: r.valuePrefix } : {}),
      action: r.onDelete === 'cascade' ? 'delete' : r.onDelete === 'unlink' ? 'unlink' : (chosen.get(orphanReferenceId(r)) ?? 'leave'),
      confirmed: r.orphans,
    })),
  };
  // Insert-if-absent: two operators confirming at once cannot both start a job.
  const { swapped } = await storage.kvCompareAndSwap(ORPHAN_CLEANUP_CONFIRMED_KEY, null, JSON.stringify(confirmation));
  if (!swapped) throw new OrphanCleanupConfirmError('orphan_cleanup_in_progress', 'A confirmed cleanup is still running. Wait for it to finish.', 409);
  await storage.kvSet(ORPHAN_CLEANUP_PROGRESS_KEY, JSON.stringify(freshProgress(confirmation)));
  await storage.kvDelete(ORPHAN_CLEANUP_PLAN_KEY);
  return confirmation;
}

const freshProgress = (c: OrphanCleanupConfirmation): OrphanCleanupProgress => ({
  version: 1,
  planId: c.planId,
  references: c.references.map((r) => ({ source: r.source, field: r.field, target: r.target, action: r.action, confirmed: r.confirmed, acted: 0, held: 0, changed: 0 })),
});

interface JobCursor { p: string; i: number; a: string | null }

const parseCursor = (raw: string | null, planId: string): JobCursor => {
  if (raw) {
    try {
      const c = JSON.parse(raw) as JobCursor;
      if (c.p === planId && Number.isInteger(c.i) && c.i >= 0) return c;
    } catch { /* a malformed cursor starts over; the job is idempotent */ }
  }
  return { p: planId, i: 0, a: null };
};

/**
 * Remove the orphan ids from a row's field. A string at the path is deleted
 * from its object; an array element is filtered out. Only values in `drop` are
 * touched, so a live id beside an orphan survives.
 */
function unlinkValues(row: unknown, path: string, drop: ReadonlySet<string>): unknown {
  const walk = (node: unknown, parts: string[]): unknown => {
    if (node === null || node === undefined) return node;
    if (Array.isArray(node)) {
      if (parts.length === 0) return node.filter((v) => !(typeof v === 'string' && drop.has(v)));
      return node.map((n) => walk(n, parts));
    }
    if (typeof node !== 'object' || parts.length === 0) return node;
    const [head, ...rest] = parts as [string, ...string[]];
    const obj = { ...(node as Record<string, unknown>) };
    if (rest.length === 0 && typeof obj[head] === 'string' && drop.has(obj[head] as string)) { delete obj[head]; return obj; }
    if (head in obj) obj[head] = walk(obj[head], rest);
    return obj;
  };
  return walk(row, path.split('.'));
}

/** The raw values at the field whose referenced id does not resolve now. */
async function orphanValues(storage: Storage, plan: ResolvablePlan, ref: CleanableReference, row: unknown, cache: Map<string, Lookup>): Promise<Set<string> | null> {
  const tenant = tenantOfRow(row);
  const out = new Set<string>();
  for (const raw of valuesAt(row, ref.field).values) {
    const stripped = ref.valuePrefix === undefined ? [raw] : stripValuePrefix([raw], ref.valuePrefix);
    if (stripped.length === 0) continue;
    const k = referenceKeyFor(plan, stripped[0]!, tenant);
    if (k === undefined) return null; // cannot be checked: never touched (D5 "only what it can prove")
    const ck = `${plan.kind === 'hostext' ? plan.target : plan.kind}|${k}`;
    if (!cache.has(ck)) cache.set(ck, await resolveReferencedKey(storage, plan, k));
    if (!cache.get(ck)!.exists) out.add(raw);
  }
  return out;
}

/**
 * Step 3, one batch: the backfill runner (ADR 1164) calls this with its lease
 * held, `batchSize` rows at a time. Every row is re-read and re-resolved NOW,
 * and only rows that are orphans at this moment are touched, by a compare on
 * their exact text and version. Holds are read once per batch, and a failed
 * hold read fails the batch, so nothing is deleted without them (ADR 1221 D4).
 * A reference whose acted count would pass its confirmed count stops and needs
 * a new preview. Feature `onDeleted` hooks are not fired (D5): the next scan
 * finds any children, and the flow repeats until a preview is empty.
 */
export async function runOrphanCleanupBatch(
  storage: Storage,
  cursorRaw: string | null,
  ctx: { batchSize: number; entries?: readonly CatalogEntryLike[]; now?: number },
): Promise<{ cursor: string | null; processed: number }> {
  const confirmation = await readOrphanCleanupConfirmation(storage);
  if (!confirmation) return { cursor: null, processed: 0 };
  const holds = await listHeldTenantsFrom(storage);
  const stored = await readOrphanCleanupProgress(storage);
  const progress = stored?.planId === confirmation.planId ? stored : freshProgress(confirmation);
  const cursor = parseCursor(cursorRaw, confirmation.planId);
  const save = (): Promise<void> => storage.kvSet(ORPHAN_CLEANUP_PROGRESS_KEY, JSON.stringify(progress));

  if (cursor.i >= confirmation.references.length) {
    const result: OrphanCleanupResult = { ...progress, finishedAt: new Date(ctx.now ?? Date.now()).toISOString() };
    await storage.kvSet(ORPHAN_CLEANUP_RESULT_KEY, JSON.stringify(result));
    await storage.appendAudit({
      timestamp: result.finishedAt,
      principalId: 'system:orphan-cleanup',
      action: 'data_health.orphan_cleanup_finished',
      resource: 'orphan-cleanup',
      outcome: 'success',
      payload: { planId: result.planId, references: result.references.map((r) => ({ id: orphanReferenceId(r), action: r.action, confirmed: r.confirmed, acted: r.acted, held: r.held, changed: r.changed, ...(r.stopped ? { stopped: r.stopped } : {}) })) },
    });
    await storage.kvDelete(ORPHAN_CLEANUP_PROGRESS_KEY);
    await storage.kvDelete(ORPHAN_CLEANUP_CONFIRMED_KEY);
    return { cursor: null, processed: 0 };
  }

  const ref = confirmation.references[cursor.i]!;
  const tally = progress.references[cursor.i]!;
  const next = (): string => JSON.stringify({ p: confirmation.planId, i: cursor.i + 1, a: null } satisfies JobCursor);
  if (ref.action === 'leave' || tally.stopped) return { cursor: next(), processed: 0 };

  const runTable = runChildTableOfSource(ref.source);
  if (runTable !== null) {
    if (!storage.cleanRunChildOrphans) {
      tally.stopped = 'no-longer-resolvable';
      await save();
      return { cursor: next(), processed: 0 };
    }
    // Walk the next run ids from the cursor; for each 100 orphan runs, count
    // first, stop before acting on more than the preview confirmed, then
    // delete. The statement re-checks that each run is still missing.
    const held = [...holds];
    const w = await walkOrphanRuns(storage, runTable, cursor.a ?? '', Math.max(RUN_CHILD_CLEAN_MAX_IDS, ctx.batchSize));
    for (const ids of chunks(w.orphans, RUN_CHILD_CLEAN_MAX_IDS)) {
      const c = await storage.cleanRunChildOrphans(runTable, ids, { heldTenants: held, dryRun: true });
      tally.held += c.held;
      if (tally.acted + c.rows > ref.confirmed) {
        tally.stopped = 'count-above-confirmed';
        await save();
        return { cursor: next(), processed: w.walked };
      }
      const d = await storage.cleanRunChildOrphans(runTable, ids, { heldTenants: held, dryRun: false });
      tally.acted += d.rows;
      if (d.rows < c.rows) tally.changed += c.rows - d.rows;
    }
    await save();
    if (w.walked < Math.max(RUN_CHILD_CLEAN_MAX_IDS, ctx.batchSize) || w.last === null) return { cursor: next(), processed: w.walked };
    return { cursor: JSON.stringify({ p: confirmation.planId, i: cursor.i, a: w.last } satisfies JobCursor), processed: w.walked };
  }

  const entries = ctx.entries ?? buildDataCatalog().entries;
  const decls = new Map(entries.filter((e) => e.declaration).map((e) => [e.namespace, e.declaration!]));
  const names = new Set(entries.map((e) => e.namespace));
  const declared = decls.get(ref.source)?.references?.find((x) => x.field === ref.field && x.target === ref.target);
  const plan = declared ? planReference(ref.source, declared, (n) => decls.get(n), (n) => names.has(n)) : null;
  if (!plan || plan.kind === 'unresolvable' || plan.kind === 'unsupported') {
    tally.stopped = 'no-longer-resolvable';
    await save();
    return { cursor: next(), processed: 0 };
  }

  const prefix = `hostext:${ref.source}:`;
  const children = [...names].filter((n) => n.startsWith(`${ref.source}:`)).map((n) => `hostext:${n}:`);
  const page = storage.kvListPage
    ? await storage.kvListPage(prefix, { ...(cursor.a !== null ? { after: cursor.a } : {}), limit: ctx.batchSize })
    : (await storage.kvList(prefix)).filter((r) => cursor.a === null || r.key > cursor.a).sort((x, y) => (x.key < y.key ? -1 : 1)).slice(0, ctx.batchSize);
  const indexed = hostExtNamespaceIndexed(ref.source) === true;
  const cache = new Map<string, Lookup>();
  let processed = 0;
  for (const listed of page) {
    if (children.some((c) => listed.key.startsWith(c))) continue;
    processed += 1;
    let version: number | undefined;
    const value = await storage.kvGet(listed.key, (v) => { version = v; });
    if (value === null) continue;
    let row: unknown;
    try { row = JSON.parse(value); } catch { continue; }
    const drop = await orphanValues(storage, plan, ref, row, cache);
    if (drop === null || drop.size === 0) continue; // not an orphan now: the target came back, or it cannot be proven
    const tenant = tenantOfRow(row);
    if (tenant ? holds.has(tenant) : holds.size > 0) { tally.held += 1; continue; }
    if (tally.acted + 1 > ref.confirmed) {
      tally.stopped = 'count-above-confirmed';
      await save();
      return { cursor: next(), processed };
    }
    let ok: boolean;
    if (ref.action === 'delete') {
      ok = await storage.kvCompareAndDelete(listed.key, value, version);
      if (ok && indexed && tenant) await storage.kvDelete(`hostextidx:${ref.source}:${tenant}:${listed.key.slice(prefix.length)}`);
    } else {
      ok = (await storage.kvCompareAndSwap(listed.key, value, JSON.stringify(unlinkValues(row, ref.field, drop)), undefined, version)).swapped;
    }
    if (ok) tally.acted += 1; else tally.changed += 1;
  }
  await save();
  if (page.length < ctx.batchSize) return { cursor: next(), processed };
  return { cursor: JSON.stringify({ p: confirmation.planId, i: cursor.i, a: page[page.length - 1]!.key } satisfies JobCursor), processed };
}

/**
 * The delete job on the backfill runner: batches, the pause switch, a lease and
 * a cursor (ADR 1164). It applies only while a confirmed cleanup is waiting, and
 * reopens when a new one is confirmed after an earlier finished.
 */
export const orphanCleanupJob: BackfillJob = {
  id: ORPHAN_CLEANUP_JOB_ID,
  description: 'Remove the orphan rows an operator confirmed (ADR 1222 D5)',
  runBatch: (storage, cursor, ctx) => runOrphanCleanupBatch(storage, cursor, { batchSize: ctx.batchSize }),
  async applies(storage) {
    return orphanCleanupEnabled() && (await readOrphanCleanupConfirmation(storage)) !== null;
  },
  notApplicableReason: 'No orphan cleanup is confirmed. An operator confirms one from Data Health.',
  async reopen(storage) {
    return orphanCleanupEnabled() && (await readOrphanCleanupConfirmation(storage)) !== null;
  },
};

/** Register the delete job. Idempotent. Called at boot beside the other backfills. */
export function registerOrphanCleanupJob(): void {
  if (!listRegisteredBackfills().includes(orphanCleanupJob)) registerBackfill(orphanCleanupJob);
}

let kicking: Promise<void> | null = null;

/**
 * Run the job now instead of waiting for the runner's next slow tick (up to an
 * hour once every conversion is done). Slices until it is done or stops.
 * In-process only; a peer holding the lease makes this a no-op.
 */
export function kickOrphanCleanup(storage: Storage): void {
  if (kicking) return;
  kicking = runUnderWorkerContract(async () => {
    for (let i = 0; i < 1000; i += 1) {
      const r = await runBackfillSlice(storage, orphanCleanupJob, { checkReopen: true });
      if (r.outcome !== 'yielded') return;
    }
  }, { job: 'orphan-cleanup' }).catch(() => { /* the runner's own timer retries */ }).finally(() => { kicking = null; });
}
