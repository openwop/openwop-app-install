/**
 * ADR 1181 — report-only orphan scan over the data catalog's declared references
 * (Data A+ plan Wave 3, WS12 REF-7).
 *
 * ADR 1169 made every collection declare what it points at:
 * `references: [{ field, target, onDelete }]`. This module reads those
 * declarations and, for each reference it can resolve, counts the source rows
 * whose referenced id has no target row. It DELETES NOTHING: the delete engine
 * (REF-2) and the cleanup of what this finds (REF-8) are later, separate phases.
 *
 * Bounded by construction:
 *  - each source namespace is read at most `rowsPerSource` rows, a page at a
 *    time through `kvListPage` (an ordered index scan), never a whole-namespace
 *    `list()`; every reference from that source is evaluated over the same rows;
 *  - each reference looks up at most `rowsPerSource` referenced ids, by point
 *    read four at a time (runs through the `getRunsByIds` multi-key read), with
 *    a per-run cache;
 *  - one pass stops at a wall-clock budget (`OPENWOP_ORPHAN_SCAN_BUDGET_MS`,
 *    60 s) or a read budget (`OPENWOP_ORPHAN_SCAN_MAX_READS`, 20000), says
 *    `truncated: 'budget'`, and the next pass resumes from a stored cursor.
 *  A capped reference says `truncated: true`, so its count is a floor.
 *
 * Never guesses a key. How a referenced id maps to the target's row key is
 * derived from the target's declaration only:
 *  - `indexed`, `field`, `host-global` targets key rows by the bare entity id
 *    (their declared keying says the tenant is NOT in the key);
 *  - an `id-prefix` target leads its key with the tenant, and the declaration
 *    must say how (`rowKey: { kind: 'tenant-id', separator }`). Without that hint
 *    the reference is `unresolvable` and the target is listed in `needsRowKey`;
 *  - `run` (the runs table) is a point read on its own store. `wfreg` (the
 *    workflow registry) resolves the way the runtime resolves a workflow id
 *    (ADR 1181, grade-workflows): the in-memory chain-backed registry first,
 *    then the stored `wfreg:` row, then the host workflow catalog when one is
 *    passed (its host-pinned and fixture ids). Chain-backed workflows have no
 *    stored row, so a stored-row-only read would report their revisions,
 *    budgets and ownership rows as orphans; `sql:<table>` targets are `unsupported` (no generic
 *    accessor); a field declared against several targets is `unresolvable`
 *    (polymorphic — a value missing from one target may live in another).
 *  A resolvable reference whose ids NEVER resolve while the target holds rows is
 *  reported `suspect` (the derived key scheme is probably wrong), not as orphans.
 *  This applies to `wfreg` too: the registry "holds rows" when either a stored
 *  row or a chain-backed workflow exists.
 *
 *  The report is evidence, never a delete list: a delete engine (REF-2) must
 *  re-check each id through this same resolver at delete time.
 *
 * `onDelete: 'keep'` references allow dangling ids by declaration: they are
 * scanned and their dangling count reported separately (`dangling`), never in
 * the orphan totals.
 *
 * Output carries ids only (source row ids, at most five per reference, with any
 * tenant prefix cut off), never row content or a tenant id. It runs once per UTC
 * day from the retention daemon's tick, AFTER the retention sweep (a short
 * in-progress lease across instances; the day is marked done only once the
 * report is stored), logs one `orphan_scan_report` line of totals, and keeps the
 * last report in one kv row for Data Health and the doctor script.
 */
import { randomUUID } from 'node:crypto';
import type { Storage } from '../storage/storage.js';
import { createLogger } from '../observability/logger.js';
import { TARGET_RESOLVERS } from './referenceTargetResolvers.js';
import { buildDataCatalog, referencesDiscriminated, type CollectionDeclaration, type ReferenceDeclaration } from './dataCatalog.js';
import { getChainBackedWorkflow, listChainBackedWorkflows } from './chainBackedWorkflows.js';
import { isSharedWorkflowId, isSingleOwnerWorkflowId } from './workflowId.js';

/** The host workflow catalog's by-id read (`HostAdapterSuite.workflowCatalog`). */
export interface OrphanScanWorkflowCatalog {
  getWorkflow(workflowId: string): Promise<{ workflowId: string } | null>;
}

const log = createLogger('host.orphanScan');

const DAY_MS = 86_400_000;
/** The UTC day whose pass completed (written only after its report is stored). */
const DAY_DONE_KEY = 'orphan-scan:day';
/** A short in-progress lease, so two instances never scan at once. */
const LEASE_KEY = 'orphan-scan:lease';
const LEASE_MS = 30 * 60_000;
/** Where the next pass starts in the scannable-reference list (coverage rotates). */
const CURSOR_KEY = 'orphan-scan:cursor';
/** The last report, one kv row (read by Data Health). */
export const ORPHAN_SCAN_REPORT_KEY = 'orphan-scan:last';
const DEFAULT_ROWS_PER_SOURCE = 2000;
const DEFAULT_BUDGET_MS = 60_000;
const DEFAULT_MAX_READS = 20_000;
const PAGE = 500;
/** Point reads in flight at once: the scan shares a small Postgres pool with requests. */
const LOOKUP_CONCURRENCY = 4;
/** Ids per multi-key read (`getRunsByIds`, one query per batch). */
const RUNS_BATCH = 25;
const SAMPLE_MAX = 5;
/** Below this many checked ids, "none resolved" is not evidence of a wrong key scheme. */
const SUSPECT_MIN_CHECKED = 20;
/** ORS-5 — the most keys `targetHoldsRows` reads past nested-namespace rows. */
const TARGET_HOLDS_ROWS_PAGE = 50;
const TARGET_HOLDS_ROWS_MAX_PAGES = 4;
/** The stored report stays one modest kv row; past this the per-reference list is dropped. */
const STORED_MAX_BYTES = 256 * 1024;
/** DEL-1: the most `verified` reference keys a stored report carries. */
const VERIFIED_MAX = 4000;

/** The key a reference is known by in `OrphanScanReport.verified`.
 *  ORS-N2: the declared `valuePrefix` is part of it, so a declaration change
 *  (a prefix added or changed) resets trust instead of inheriting it; the
 *  field already was. The `v2|` head drops every entry granted under the old
 *  rule (verified on `checked === 0`), which the next passes re-earn. */
export const referenceTrustKey = (source: string, field: string, target: string, valuePrefix?: string): string =>
  `v2|${source}|${field}|${target}|${valuePrefix ?? ''}`;

const positiveInt = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

/** `OPENWOP_ORPHAN_SCAN_ROWS_PER_REF` — rows read per source namespace, and ids
 *  looked up per reference (default 2000). */
export function orphanScanRowsPerSource(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env.OPENWOP_ORPHAN_SCAN_ROWS_PER_REF, DEFAULT_ROWS_PER_SOURCE);
}

/** `OPENWOP_ORPHAN_SCAN_BUDGET_MS` — wall-clock budget of one pass (default 60 s). */
export function orphanScanBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env.OPENWOP_ORPHAN_SCAN_BUDGET_MS, DEFAULT_BUDGET_MS);
}

/** `OPENWOP_ORPHAN_SCAN_MAX_READS` — storage reads one pass may issue (default 20000). */
export function orphanScanMaxReads(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env.OPENWOP_ORPHAN_SCAN_MAX_READS, DEFAULT_MAX_READS);
}

export type ReferencePlan =
  | { kind: 'hostext'; target: string; keying: 'id' | 'tenant-id' | 'resolver'; separator?: ':' | '::'; retiredField?: string }
  | { kind: 'run' }
  | { kind: 'wfreg' }
  | { kind: 'unsupported'; reason: string }
  | { kind: 'unresolvable'; reason: string; needsRowKey?: string };

export interface CatalogEntryLike {
  namespace: string;
  declaration?: CollectionDeclaration;
}

/**
 * How a reference resolves, from the declarations alone. Exported so the plan
 * can be listed with no data present (the ADR's resolvable/unresolvable counts).
 */
export function planReference(
  source: string,
  ref: ReferenceDeclaration,
  declOf: (namespace: string) => CollectionDeclaration | undefined,
  known: (namespace: string) => boolean,
): ReferencePlan {
  const siblings = (declOf(source)?.references ?? []).filter((r) => r.field === ref.field);
  // ADR 1222 D7 — a polymorphic field whose declarations each carry a disjoint `when`
  // on one discriminator is checked row by row against the declaration that applies.
  if (siblings.length > 1 && !referencesDiscriminated(siblings)) return { kind: 'unresolvable', reason: `polymorphic: field "${ref.field}" is declared against ${siblings.length} targets` };
  if (ref.target.startsWith('sql:')) return { kind: 'unsupported', reason: `SQL table ${ref.target.slice(4)} has no generic point read` };
  if (ref.target === 'run') return { kind: 'run' };
  if (ref.target === 'wfreg') return { kind: 'wfreg' };
  if (!known(ref.target)) return { kind: 'unresolvable', reason: `target "${ref.target}" is not a registered collection` };
  const target = declOf(ref.target);
  if (!target) return { kind: 'unresolvable', reason: `target "${ref.target}" is not declared` };
  // ADR 1222 D8 — a registered resolver answers for the namespace, in the row's tenant.
  if (TARGET_RESOLVERS.has(ref.target)) return { kind: 'hostext', target: ref.target, keying: 'resolver' };
  const retired = target.retiredField !== undefined ? { retiredField: target.retiredField } : {};
  if (target.tenantKey !== 'id-prefix') return { kind: 'hostext', target: ref.target, keying: 'id', ...retired };
  if (target.rowKey) return { kind: 'hostext', target: ref.target, keying: 'tenant-id', separator: target.rowKey.separator, ...retired };
  return { kind: 'unresolvable', reason: `target "${ref.target}" keys rows by tenant prefix and declares no rowKey`, needsRowKey: ref.target };
}

/** `cross-tenant`: no missing ids, but some referenced rows belong to another
 *  tenant than the source row. A tenant-isolation signal, never `clean`. A
 *  reference with orphans stays `orphans` and still carries its `crossTenant`. */
/** `unchecked` (ORS-N2 / ORS-2): the source holds rows, but none yielded a
 *  checkable id (objects, numbers, or tenant-keyed rows with no tenant), so the
 *  pass says nothing about the reference either way. Never verified. */
export type OrphanReferenceStatus = 'clean' | 'orphans' | 'kept' | 'cross-tenant' | 'suspect' | 'no-rows' | 'unchecked' | 'unresolvable' | 'unsupported';

export interface OrphanReferenceResult {
  source: string;
  field: string;
  target: string;
  onDelete: ReferenceDeclaration['onDelete'];
  status: OrphanReferenceStatus;
  /** The declared prefix the field's values carry (DEL-1), part of the trust key. */
  valuePrefix?: string;
  /** Source rows read for this reference. */
  scanned: number;
  /** Referenced ids looked up. */
  checked: number;
  /** ORS-N2 — referenced ids that resolved. Optional: absent on reports stored
   *  before it existed. */
  found?: number;
  /** Source rows with at least one missing referenced id (0 for `keep`). */
  orphans: number;
  /** For `onDelete: 'keep'`: source rows with a missing id (allowed). */
  dangling: number;
  /** Referenced rows found, but in a different tenant than the source row. */
  crossTenant: number;
  /** Values that were not a string id (objects, numbers), or rows with no tenant
   *  for a tenant-prefixed key. Not counted either way. */
  skipped: number;
  /** ADR 1222 D7 — rows whose discriminator names another target of the same field. */
  notApplicable?: number;
  /** Source row ids (never content), at most five, with no tenant in them: a
   *  tenant-prefixed key is cut to the id after the prefix, and an id that still
   *  embeds the row's tenant is dropped (the stored report holds no tenant id). */
  sampleIds: string[];
  /** The row or lookup bound was hit: counts are a floor. */
  truncated: boolean;
  reason?: string;
}

export interface OrphanScanReport {
  version: 1;
  generatedAt: string;
  rowsPerSource: number;
  totals: {
    references: number;
    resolvable: number;
    unresolvable: number;
    unsupported: number;
    rowsRead: number;
    orphans: number;
    referencesWithOrphans: number;
    keptDangling: number;
    crossTenant: number;
    /** References with at least one cross-tenant hit (any status). Absent on a
     *  report stored before it existed. */
    referencesCrossTenant?: number;
    suspect: number;
    /** ORS-N2 — references whose rows yielded no checkable id. Optional: absent
     *  on reports stored before it existed. */
    unchecked?: number;
    truncated: number;
  };
  references: OrphanReferenceResult[];
  /** Id-prefix targets that need a `rowKey` hint before references to them resolve. */
  needsRowKey: string[];
  /**
   * ADR 1188 grade fix DEL-1 — POSITIVE trust for the delete engine: the
   * references (`source|field|target`) some pass has read and found sound (rows
   * read and at least one referenced id resolved, or no rows at all), not since
   * marked `suspect`, `unresolvable` or `unsupported`. Accumulated across the
   * rotating passes (`runOrphanScanOnce` merges it with the prior report). Kept
   * by `compactOrphanReport` even when the per-reference list is dropped. A
   * reference absent from it is `unverified` to the delete engine, never clean.
   * Absent on a report stored before it existed.
   */
  verified?: string[];
  /**
   * ADR 1188 P2 / REF-2b (2026-12-03) — the CENSUS the switch-over bar reads:
   * per reference trust key, when a pass last read that reference IN FULL (not
   * sampled, no value skipped) and found no orphan (`clean` or `no-rows`).
   * Accumulated across the rotating passes like `verified` (`mergeCleanAt`): a
   * pass that reads the reference and finds anything else removes its entry, a
   * pass that does not reach it leaves it. Needed because the stored report is
   * ONE pass and drops its clean references (`compactOrphanReport`), so "clean"
   * could not be told from "not reached" or "sampled". Absent on a report stored
   * before it existed (every reference then reads as not yet read).
   */
  cleanAt?: Record<string, string>;
  /**
   * ADR 1235 A1 (EVB-1) — the `cleanAt` keys whose last full clean read found
   * ROWS (status `clean`, not `no-rows`). An empty source cannot leave an
   * orphan, so it is clean, but it is no evidence that a delete handles the
   * reference: the REF-2b bar counts only a reference listed here as evidence,
   * and a seam with none reads `ready-vacuous`. The list is POSITIVE so that a
   * missing, capped or unreadable list fails closed (vacuous, never ready).
   * Merged with `cleanAt` (`mergeCleanWithRows`), always a subset of its keys.
   * Absent on a report stored before it existed.
   */
  cleanWithRows?: string[];
  /** Set when the time or read budget stopped the pass before every scannable
   *  reference was reached. Unreached references are absent from `references`
   *  and from the totals; the next pass starts at `coverage.nextAt`. */
  truncated?: 'budget';
  coverage?: {
    /** Resolvable references in catalog order (the list the cursor indexes). */
    scannable: number;
    /** Where this pass started. */
    startAt: number;
    /** Where the next pass starts (0 after a complete pass). */
    nextAt: number;
    /** Scannable references this pass did not reach. */
    notReached: number;
    /** Storage reads this pass issued. */
    reads: number;
  };
}

/** Issue 7217 — `related.id` when `related.kind`: the two fields sit on one object, which
 *  may be an item of a list. Each item is then judged by its OWN discriminator: the items
 *  that match, with the id's field name. Null when the fields have no shared parent. */
function matchingItems(ref: Pick<ReferenceDeclaration, 'field' | 'when'>, row: unknown): { items: unknown[]; leaf: string } | null {
  if (!ref.when) return null;
  const cut = ref.field.lastIndexOf('.');
  const parent = ref.field.slice(0, Math.max(cut, 0));
  if (!parent || parent !== ref.when.field.slice(0, Math.max(ref.when.field.lastIndexOf('.'), 0))) return null;
  let nodes: unknown[] = [row];
  for (const part of parent.split('.')) {
    nodes = nodes.map((n) => (n !== null && typeof n === 'object' ? (n as Record<string, unknown>)[part] : undefined)).flat(Infinity);
  }
  const kind = ref.when.field.slice(parent.length + 1);
  const allowed = ref.when.in;
  return { leaf: ref.field.slice(cut + 1), items: nodes.filter((n) => valuesAt(n, kind).values.some((v) => allowed.includes(v))) };
}

/** ADR 1222 D7 — whether `ref` applies to `row` (no `when`: every row). */
export function referenceApplies(ref: Pick<ReferenceDeclaration, 'field' | 'when'>, row: unknown): boolean {
  if (!ref.when) return true;
  const matched = matchingItems(ref, row);
  if (matched) return matched.items.length > 0;
  const { values } = valuesAt(row, ref.when.field);
  return values.length === 1 && ref.when.in.includes(values[0]!);
}

/** ADR 1222 D7 — the referenced ids `ref` reads from `row`: the field's strings,
 *  the `valuePrefix` stripped, then cut before `idBefore`. */
export function referenceIdsOf(ref: Pick<ReferenceDeclaration, 'field' | 'when' | 'valuePrefix' | 'idBefore'>, row: unknown): { values: string[]; skipped: number } {
  const matched = matchingItems(ref, row);
  const { values: raw, skipped } = matched ? valuesAt(matched.items, matched.leaf) : valuesAt(row, ref.field);
  const stripped = ref.valuePrefix === undefined ? raw : stripValuePrefix(raw, ref.valuePrefix);
  const sep = ref.idBefore;
  const values = sep === undefined ? stripped : stripped.map((v) => v.split(sep)[0] ?? '').filter((v) => v.length > 0);
  return { values, skipped };
}

/** DEL-1 — the values that carry `prefix`, with it removed (`conn:c1` → `c1`). */
export function stripValuePrefix(values: readonly string[], prefix: string): string[] {
  return values.filter((v) => v.startsWith(prefix) && v.length > prefix.length).map((v) => v.slice(prefix.length));
}

/** Every string at a dotted path; arrays are flattened at any depth. */
export function valuesAt(row: unknown, path: string): { values: string[]; skipped: number } {
  const values: string[] = [];
  let skipped = 0;
  const walk = (node: unknown, parts: string[]): void => {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) { for (const n of node) walk(n, parts); return; }
    if (parts.length === 0) {
      if (typeof node === 'string') { if (node.length > 0) values.push(node); } else skipped += 1;
      return;
    }
    if (typeof node !== 'object') { skipped += 1; return; }
    walk((node as Record<string, unknown>)[parts[0]!], parts.slice(1));
  };
  walk(row, path.split('.'));
  return { values, skipped };
}

export const tenantOfRow = (row: unknown): string | undefined => {
  if (row === null || typeof row !== 'object') return undefined;
  const t = (row as { tenantId?: unknown }).tenantId;
  return typeof t === 'string' && t.length > 0 ? t : undefined;
};

/**
 * The id a report may carry for a source row: never a tenant id (ADR 1181
 * review). The report row is host-global and tenant teardown never clears it, so
 * it holds no tenant-scoped data at all:
 *  - an `id-prefix` source with a `rowKey` hint is cut to the id after
 *    `<tenant><sep>`; one without a hint (scheme unknown) gives no sample;
 *  - any id that still contains the row's tenant id gives no sample.
 */
export function sampleIdFor(id: string, tenant: string | undefined, source: CollectionDeclaration | undefined): string | undefined {
  let out = id;
  if (source?.tenantKey === 'id-prefix') {
    if (!source.rowKey || !tenant) return undefined;
    const prefix = `${tenant}${source.rowKey.separator}`;
    if (!id.startsWith(prefix)) return undefined;
    out = id.slice(prefix.length);
  }
  if (out.length === 0 || (tenant && out.includes(tenant))) return undefined;
  return out;
}

/** Read up to `cap` rows of one namespace, excluding rows of longer namespaces
 *  nested under it (`approval` vs `approval:…`). `onRead` counts each query. */
export async function readSource(storage: Storage, namespace: string, children: string[], cap: number, onRead: () => void): Promise<{ rows: Array<{ id: string; row: unknown }>; read: number; truncated: boolean }> {
  const prefix = `hostext:${namespace}:`;
  const childPrefixes = children.map((c) => `hostext:${c}:`);
  const rows: Array<{ id: string; row: unknown }> = [];
  let read = 0;
  let after: string | undefined;
  let truncated = false;
  const take = (page: ReadonlyArray<{ key: string; value: string }>): void => {
    for (const r of page) {
      read += 1;
      if (childPrefixes.some((p) => r.key.startsWith(p))) continue;
      let row: unknown;
      try { row = JSON.parse(r.value); } catch { continue; }
      rows.push({ id: r.key.slice(prefix.length), row });
    }
  };
  if (!storage.kvListPage) {
    // A backend without a paged read: one full prefix read, then the bound.
    onRead();
    const all = await storage.kvList(prefix);
    take(all.slice(0, cap));
    return { rows, read, truncated: all.length > cap };
  }
  while (read < cap) {
    const limit = Math.min(PAGE, cap - read);
    onRead();
    const page = await storage.kvListPage(prefix, { ...(after !== undefined ? { after } : {}), limit });
    take(page);
    if (page.length < limit) return { rows, read, truncated: false };
    after = page[page.length - 1]!.key;
  }
  onRead();
  const more = await storage.kvListPage(prefix, { ...(after !== undefined ? { after } : {}), limit: 1 });
  truncated = more.length > 0;
  return { rows, read, truncated };
}

export type Lookup = { exists: boolean; tenantId?: string; owners?: readonly string[] };

/**
 * ORS-4 — whether a `wfreg` id is another tenant's workflow for `tenant`, from
 * its ownership rows. The same rule as `isWorkflowForeignTo` (ADR 0823 D1), so
 * the scan calls foreign what the runtime refuses to run: a shared id never; a
 * single-owner id when any other tenant holds a row; otherwise when the tenant
 * holds none and another does. An id nobody owns (host and catalog workflows)
 * is open to every tenant.
 */
export function workflowForeignTo(workflowId: string, owners: readonly string[], tenant: string): boolean {
  if (isSharedWorkflowId(workflowId)) return false;
  const other = owners.some((t) => t !== tenant);
  if (isSingleOwnerWorkflowId(workflowId)) return other;
  return other && !owners.includes(tenant);
}

/** A plan the scan (and the ADR 1188 delete engine) can look a key up through. */
export type ResolvablePlan = ReferencePlan & { kind: 'hostext' | 'run' | 'wfreg' };

/** The row key a referenced id maps to under a plan (ADR 1181 D3): the bare id,
 *  or `<tenant><sep><id>` for a tenant-prefixed target. `undefined` when the
 *  target is tenant-prefixed and no tenant is known (never guessed). */
export function referenceKeyFor(plan: ResolvablePlan, id: string, tenant: string | undefined): string | undefined {
  if (plan.kind === 'hostext' && plan.keying === 'tenant-id') return tenant ? `${tenant}${plan.separator}${id}` : undefined;
  // ADR 1222 D8 — a resolver needs the tenant; the NUL never occurs in either part.
  if (plan.kind === 'hostext' && plan.keying === 'resolver') return tenant ? `${tenant}\u0000${id}` : undefined;
  return id;
}

/**
 * Whether one referenced KEY (already mapped from the id by the plan's keying)
 * resolves, the way the runtime resolves it. ONE resolver for the orphan scan and
 * the ADR 1188 delete engine (ADR 1181 D6 correction: "REF-2 must re-check every
 * id at delete time through this same resolver"). A `wfreg` id resolves, in
 * order, through the in-memory chain-backed registry (no read), the stored
 * `wfreg:` row, then the host workflow catalog when one is passed. `onRead`
 * counts each storage read.
 */
export async function resolveReferencedKey(
  storage: Storage,
  plan: ResolvablePlan,
  key: string,
  opts: { onRead?: () => void; workflowCatalog?: OrphanScanWorkflowCatalog; tombstoneIsGone?: boolean } = {},
): Promise<Lookup> {
  const onRead = opts.onRead ?? ((): void => undefined);
  onRead();
  if (plan.kind === 'run') {
    const r = await storage.getRun(key);
    return r ? { exists: true, tenantId: r.tenantId } : { exists: false };
  }
  // ADR 1222 D8 — the registered resolver, in the tenant the key carries.
  if (plan.kind === 'hostext' && plan.keying === 'resolver') {
    const resolver = TARGET_RESOLVERS.get(plan.target);
    const cut = key.indexOf('\u0000');
    if (!resolver || cut < 0) return { exists: false };
    const hit = await resolver.resolve(key.slice(cut + 1), key.slice(0, cut));
    return hit.exists ? { exists: true, ...(hit.tenantId ? { tenantId: hit.tenantId } : {}) } : { exists: false };
  }
  // In memory only, never stored: the runtime resolves it first.
  if (plan.kind === 'wfreg' && getChainBackedWorkflow(key)) return { exists: true };
  const raw = await storage.kvGet(plan.kind === 'wfreg' ? `wfreg:${key}` : `hostext:${plan.target}:${key}`);
  if (raw === null && plan.kind === 'wfreg' && opts.workflowCatalog) {
    onRead();
    return { exists: (await opts.workflowCatalog.getWorkflow(key)) !== null };
  }
  if (raw === null) return { exists: false };
  let tenantId: string | undefined;
  let tombstone = false;
  try {
    const parsed: unknown = JSON.parse(raw);
    tenantId = tenantOfRow(parsed);
    tombstone = typeof parsed === 'object' && parsed !== null && (parsed as { retired?: unknown }).retired === true;
    // ADR 1222 D8 — a declared `retiredField`: a marker row is gone for the scan AND the engine.
    if (plan.kind === 'hostext' && plan.retiredField !== undefined && typeof parsed === 'object' && parsed !== null
      && (parsed as Record<string, unknown>)[plan.retiredField] === true) return { exists: false };
  } catch { /* exists, tenant unknown */ }
  // ADR 1188 grade fix DEL-5 — the delete engine only: a delete that leaves a
  // retired marker in place of the row (`campaign-orchestration:campaign`) has
  // deleted the entity. The orphan scan keeps reading a marker as present.
  if (tombstone && opts.tombstoneIsGone) return { exists: false };
  return { exists: true, ...(tenantId ? { tenantId } : {}) };
}

export interface OrphanScanOptions {
  rowsPerSource?: number;
  now?: number;
  /** Defaults to the live catalog (`buildDataCatalog`). */
  entries?: readonly CatalogEntryLike[];
  /** Wall-clock budget (default `OPENWOP_ORPHAN_SCAN_BUDGET_MS`, 60 s). */
  budgetMs?: number;
  /** Storage-read budget (default `OPENWOP_ORPHAN_SCAN_MAX_READS`, 20000). */
  maxReads?: number;
  /** Index into the scannable-reference list to start at (the stored cursor). */
  startAt?: number;
  /** The budget's clock (tests). */
  clock?: () => number;
  /** The runtime workflow catalog, consulted for a `wfreg` id that is neither
   *  chain-backed nor a stored row (host-pinned and fixture ids). */
  workflowCatalog?: OrphanScanWorkflowCatalog;
  /** ORS-4 — every tenant holding an ownership row for a workflow id
   *  (`workflowOwnerTenants`). A `wfreg` row has no tenant of its own, so without
   *  this a reference to another tenant's workflow cannot read as cross-tenant.
   *  One read per found, non-shared id. */
  workflowOwners?: (workflowId: string) => Promise<readonly string[]>;
}

type Scannable = { entry: CatalogEntryLike; ref: ReferenceDeclaration; plan: ResolvablePlan; children: string[] };

/**
 * One scan. Read-only: it never writes or deletes a row.
 *
 * Budgeted: before each scannable reference it checks the wall clock and the
 * read count, and stops when either is spent (`truncated: 'budget'`). A pass can
 * overrun by at most the one reference in flight (its source pages plus at most
 * `rowsPerSource` lookups). References are visited in catalog order starting at
 * `startAt` and wrapping, so successive passes rotate coverage instead of always
 * scanning the first N.
 */
export async function scanOrphans(storage: Storage, opts: OrphanScanOptions = {}): Promise<OrphanScanReport> {
  const cap = opts.rowsPerSource ?? orphanScanRowsPerSource();
  const budgetMs = opts.budgetMs ?? orphanScanBudgetMs();
  const maxReads = opts.maxReads ?? orphanScanMaxReads();
  const clock = opts.clock ?? Date.now;
  const started = clock();
  const entries = opts.entries ?? buildDataCatalog().entries;
  const decls = new Map(entries.filter((e) => e.declaration).map((e) => [e.namespace, e.declaration!]));
  const names = new Set(entries.map((e) => e.namespace));
  const cache = new Map<string, Lookup>();
  const results: OrphanReferenceResult[] = [];
  const needsRowKey = new Set<string>();
  const verified = new Set<string>();
  let rowsRead = 0;
  let reads = 0;
  const onRead = (): void => { reads += 1; };

  const base = (source: string, ref: ReferenceDeclaration): Omit<OrphanReferenceResult, 'status'> => ({
    source, field: ref.field, target: ref.target, onDelete: ref.onDelete,
    ...(ref.valuePrefix !== undefined ? { valuePrefix: ref.valuePrefix } : {}),
    scanned: 0, checked: 0, orphans: 0, dangling: 0, crossTenant: 0, skipped: 0, sampleIds: [], truncated: false,
  });

  // The plan, from declarations alone: unresolvable/unsupported references cost
  // no read and are reported every pass; the rest form the rotating list.
  const scannable: Scannable[] = [];
  for (const entry of entries) {
    const refs = entry.declaration?.references ?? [];
    if (refs.length === 0) continue;
    const children = [...names].filter((n) => n.startsWith(`${entry.namespace}:`));
    for (const ref of refs) {
      const plan = planReference(entry.namespace, ref, (n) => decls.get(n), (n) => names.has(n));
      if (plan.kind === 'unsupported' || plan.kind === 'unresolvable') {
        if (plan.kind === 'unresolvable' && plan.needsRowKey) needsRowKey.add(plan.needsRowKey);
        results.push({ ...base(entry.namespace, ref), status: plan.kind, reason: plan.reason });
      } else {
        scannable.push({ entry, ref, plan, children });
      }
    }
  }

  const lookup = async (plan: Scannable['plan'], keys: string[]): Promise<void> => {
    const ck = (k: string): string => `${plan.kind === 'hostext' ? plan.target : plan.kind}|${k}`;
    const todo = [...new Set(keys)].filter((k) => !cache.has(ck(k)));
    if (plan.kind === 'run' && storage.getRunsByIds) {
      // The one multi-key read Storage offers: one query per batch.
      for (let i = 0; i < todo.length; i += RUNS_BATCH) {
        const batch = todo.slice(i, i + RUNS_BATCH);
        onRead();
        const runs = await storage.getRunsByIds(batch);
        const byId = new Map(runs.map((r) => [r.runId, r]));
        for (const k of batch) { const r = byId.get(k); cache.set(ck(k), r ? { exists: true, tenantId: r.tenantId } : { exists: false }); }
      }
      return;
    }
    // kv has no multi-key read: point reads, a few in flight at a time.
    for (let i = 0; i < todo.length; i += LOOKUP_CONCURRENCY) {
      await Promise.all(todo.slice(i, i + LOOKUP_CONCURRENCY).map(async (k) => {
        const hit = await resolveReferencedKey(storage, plan, k, { onRead, ...(opts.workflowCatalog ? { workflowCatalog: opts.workflowCatalog } : {}) });
        if (hit.exists && plan.kind === 'wfreg' && opts.workflowOwners && !isSharedWorkflowId(k)) {
          onRead();
          hit.owners = await opts.workflowOwners(k);
        }
        cache.set(ck(k), hit);
      }));
    }
  };

  const targetHoldsRows = async (plan: Scannable['plan']): Promise<boolean> => {
    if (plan.kind === 'run') return false;
    if (plan.kind === 'hostext' && plan.keying === 'resolver') {
      onRead();
      return (await TARGET_RESOLVERS.get(plan.target)?.holdsRows?.()) ?? false;
    }
    if (plan.kind === 'wfreg' && listChainBackedWorkflows().length > 0) return true;
    if (!storage.kvListPage) return false;
    const prefix = plan.kind === 'wfreg' ? 'wfreg:' : `hostext:${plan.target}:`;
    // ORS-5 — rows of a namespace nested under the target (`t:order:line` under
    // `t:order`) share its key prefix and are not the target's rows. Read a few
    // bounded pages for one of its own; if they run out unanswered, say it holds
    // rows, which keeps the reference out of cleanup (suspect), never in.
    const nested = plan.kind === 'wfreg' ? [] : [...names].filter((n) => n.startsWith(`${plan.target}:`)).map((n) => `hostext:${n}:`);
    let after: string | undefined;
    for (let page = 0; page < TARGET_HOLDS_ROWS_MAX_PAGES; page += 1) {
      onRead();
      const rows = await storage.kvListPage(prefix, { limit: TARGET_HOLDS_ROWS_PAGE, ...(after !== undefined ? { after } : {}) });
      if (rows.some((r) => !nested.some((n) => r.key.startsWith(n)))) return true;
      if (rows.length < TARGET_HOLDS_ROWS_PAGE) return false;
      after = rows[rows.length - 1]!.key;
    }
    return true;
  };

  const total = scannable.length;
  const startAt = total > 0 ? (((opts.startAt ?? 0) % total) + total) % total : 0;
  let nextAt = 0;
  let notReached = 0;
  let source: { namespace: string; data: Awaited<ReturnType<typeof readSource>> } | undefined;
  for (let n = 0; n < total; n += 1) {
    const idx = (startAt + n) % total;
    if (clock() - started >= budgetMs || reads >= maxReads) {
      notReached = total - n;
      nextAt = idx;
      break;
    }
    const { entry, ref, plan, children } = scannable[idx]!;
    if (source?.namespace !== entry.namespace) {
      const data = await readSource(storage, entry.namespace, children, cap, onRead);
      rowsRead += data.read;
      source = { namespace: entry.namespace, data };
    }
    const src = source.data;
    const r: OrphanReferenceResult = { ...base(entry.namespace, ref), status: 'clean', scanned: src.rows.length, truncated: src.truncated };
    // Each row's keys, bounded by the lookup cap across the reference.
    const perRow: Array<{ id: string; tenant?: string; keys: string[] }> = [];
    let budget = cap;
    for (const { id, row } of src.rows) {
      // ADR 1222 D7 — a row whose discriminator names another target is not this reference's.
      if (!referenceApplies(ref, row)) { r.notApplicable = (r.notApplicable ?? 0) + 1; continue; }
      // DEL-1 — a prefixed field (`conn:<id>`): a value without the prefix
      // points at something else and is not this reference's; strip it off the rest.
      // ADR 1222 D7 — a composite value (`<id>#<anchor>`) is cut to its id.
      const { values, skipped } = referenceIdsOf(ref, row);
      r.skipped += skipped;
      if (values.length === 0) continue;
      const tenant = tenantOfRow(row);
      let keys = values;
      if (plan.kind === 'hostext' && (plan.keying === 'tenant-id' || plan.keying === 'resolver')) {
        if (!tenant) { r.skipped += values.length; continue; }
        keys = values.map((v) => referenceKeyFor(plan, v, tenant)!);
      }
      if (keys.length > budget) { keys = keys.slice(0, budget); r.truncated = true; }
      budget -= keys.length;
      perRow.push({ id, ...(tenant ? { tenant } : {}), keys });
      if (budget <= 0) { r.truncated = true; break; }
    }
    await lookup(plan, perRow.flatMap((p) => p.keys));
    const ck = (k: string): string => `${plan.kind === 'hostext' ? plan.target : plan.kind}|${k}`;
    let found = 0;
    let missingRows = 0;
    for (const p of perRow) {
      let missing = false;
      for (const k of p.keys) {
        r.checked += 1;
        const hit = cache.get(ck(k));
        if (!hit?.exists) { missing = true; continue; }
        found += 1;
        if (p.tenant && hit.tenantId && hit.tenantId !== p.tenant) r.crossTenant += 1;
        else if (p.tenant && hit.owners && workflowForeignTo(k, hit.owners, p.tenant)) r.crossTenant += 1;
      }
      if (missing) {
        missingRows += 1;
        const sample = sampleIdFor(p.id, p.tenant, entry.declaration);
        if (sample !== undefined && r.sampleIds.length < SAMPLE_MAX) r.sampleIds.push(sample);
      }
    }
    r.found = found;
    if (src.rows.length === 0) r.status = 'no-rows';
    else if (r.checked === 0 && r.skipped > 0) {
      r.status = 'unchecked';
      r.reason = `${r.skipped} value(s) could not be checked and none could: nothing shows how "${ref.field}" stores the id`;
    } else if (r.checked >= SUSPECT_MIN_CHECKED && found === 0 && plan.kind !== 'run' && await targetHoldsRows(plan)) {
      r.status = 'suspect';
      r.reason = `none of ${r.checked} referenced ids resolved while "${ref.target}" holds rows: the derived key scheme is probably wrong`;
      r.sampleIds = [];
    } else if (ref.onDelete === 'keep') {
      r.dangling = missingRows;
      r.status = 'kept';
    } else {
      r.orphans = missingRows;
      r.status = missingRows > 0 ? 'orphans' : 'clean';
    }
    if (r.status === 'kept' && r.dangling === 0) r.sampleIds = [];
    if (r.crossTenant > 0 && (r.status === 'clean' || (r.status === 'kept' && r.dangling === 0))) r.status = 'cross-tenant';
    // DEL-1 — positive evidence: the source holds no rows at all, or at least
    // one id it holds resolved, so the value form matches the target key.
    // ORS-N2 — rows that yielded no checked id are NOT evidence: a wrong field
    // name, an object value, a value without the prefix, or tenant-keyed rows
    // with no tenant all look like that, and were verified forever.
    if (r.status === 'no-rows' || (r.status !== 'suspect' && r.checked > 0 && found > 0)) verified.add(referenceTrustKey(entry.namespace, ref.field, ref.target, ref.valuePrefix));
    results.push(r);
  }

  results.sort((a, b) => a.source.localeCompare(b.source) || a.field.localeCompare(b.field) || a.target.localeCompare(b.target));
  const count = (s: OrphanReferenceStatus): number => results.filter((x) => x.status === s).length;
  return {
    version: 1,
    generatedAt: new Date(opts.now ?? Date.now()).toISOString(),
    rowsPerSource: cap,
    totals: {
      references: results.length,
      resolvable: results.length - count('unresolvable') - count('unsupported'),
      unresolvable: count('unresolvable'),
      unsupported: count('unsupported'),
      rowsRead,
      orphans: results.reduce((a, x) => a + x.orphans, 0),
      referencesWithOrphans: count('orphans'),
      keptDangling: results.reduce((a, x) => a + x.dangling, 0),
      crossTenant: results.reduce((a, x) => a + x.crossTenant, 0),
      referencesCrossTenant: results.filter((x) => x.crossTenant > 0).length,
      suspect: count('suspect'),
      unchecked: count('unchecked'),
      truncated: results.filter((x) => x.truncated).length,
    },
    references: results,
    needsRowKey: [...needsRowKey].sort(),
    verified: [...verified].sort(),
    ...(notReached > 0 ? { truncated: 'budget' as const } : {}),
    coverage: { scannable: total, startAt, nextAt, notReached, reads },
  };
}

/** The stored form: totals, every reference that is not clean, and the hint list.
 *  Clean and empty references are counted in the totals only. */
export function compactOrphanReport(r: OrphanScanReport): OrphanScanReport {
  const kept: OrphanScanReport = { ...r, references: r.references.filter((x) => x.status !== 'clean' && x.status !== 'no-rows' && !(x.status === 'kept' && x.dangling === 0)) };
  return JSON.stringify(kept).length <= STORED_MAX_BYTES ? kept : { ...r, references: [] };
}

/**
 * DEL-1 — the `verified` list a new pass stores: the prior report's, plus what
 * this pass found sound, minus every reference this pass did NOT find sound
 * (read and suspect, unresolvable or unsupported). A reference this pass did
 * not reach keeps its earlier verdict (coverage rotates). Bounded.
 *
 * ORS-N2 — a pass that checked ids and resolved NONE also revokes: below the
 * suspect floor (20 ids) that read is `orphans`, not `suspect`, and a trust
 * earned earlier on an empty source stayed, so a mis-shaped value read clean
 * in the delete engine for ever. `unchecked` revokes too.
 *
 * DEL-12 — so does a pass that read rows and could check NO id (`readNoId`):
 * trust granted on an empty source says nothing about rows written since, and
 * rows that carry no value for the field show nothing about how it is stored.
 */
export function mergeVerified(prior: OrphanScanReport | null, next: OrphanScanReport): string[] {
  // Review (PR #6455): only `v2|` keys carry over. An entry granted under the
  // old rule (no head) never matches a v2 revocation key, so seeding it would
  // keep it in the stored list for ever instead of dropping it as the key's
  // head intends.
  const out = new Set((prior?.verified ?? []).filter((k) => k.startsWith('v2|')));
  for (const r of next.references) {
    const k = referenceTrustKey(r.source, r.field, r.target, r.valuePrefix);
    const noneResolved = r.checked > 0 && r.found === 0;
    if (r.status === 'suspect' || r.status === 'unresolvable' || r.status === 'unsupported' || r.status === 'unchecked' || noneResolved || readNoId(r)) out.delete(k);
  }
  for (const k of next.verified ?? []) out.add(k);
  return capLogged('verified', [...out].sort());
}

/** The stored lists are bounded at `VERIFIED_MAX`. An entry past the cap is
 *  dropped (and must be earned again by a later pass), so the drop is logged
 *  with how many went, never silent. Exported for the test. */
export function capLogged<T>(list: 'verified' | 'cleanAt' | 'cleanWithRows', sorted: readonly T[], max: number = VERIFIED_MAX): T[] {
  if (sorted.length > max) log.warn('orphan_scan_list_capped', { list, kept: max, dropped: sorted.length - max });
  return sorted.slice(0, max);
}

/** DEL-12 — the pass read source rows and looked up no id at all: the field is
 *  absent from every row, or no value was usable. Nothing was checked, so it is
 *  neither trust nor a clean read. */
export const readNoId = (r: Pick<OrphanReferenceResult, 'scanned' | 'checked'>): boolean => r.scanned > 0 && r.checked === 0;

/** A `cleanAt` entry no pass has renewed for this long is dropped (a reference
 *  removed from the catalog would otherwise stay for ever). */
const CLEAN_AT_KEEP_MS = 30 * DAY_MS;

/** Whether one pass's read of a reference is census evidence: every row of the
 *  source was read (not `truncated`), no value was skipped, and no id was
 *  missing. `cross-tenant`, `kept`, `orphans`, `suspect` and `unchecked` are not.
 *  DEL-12 — nor is a read of rows that looked up no id (`readNoId`): only an
 *  EMPTY source (`no-rows`) is clean without a lookup. */
export function censusCleanRead(r: OrphanReferenceResult): boolean {
  return (r.status === 'clean' || r.status === 'no-rows') && !r.truncated && r.skipped === 0 && r.orphans === 0 && !readNoId(r);
}

/**
 * ADR 1188 P2 / REF-2b — the `cleanAt` map a new pass stores. `next` must be the
 * pass's FULL report (before `compactOrphanReport` drops the clean references):
 * every reference it read either renews its entry (`censusCleanRead`) or loses
 * it; a reference the pass did not reach keeps the prior entry. Entries older
 * than 30 days are dropped. Bounded like `verified`.
 */
export function mergeCleanAt(prior: OrphanScanReport | null, next: OrphanScanReport): Record<string, string> {
  const at = Date.parse(next.generatedAt);
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(prior?.cleanAt ?? {})) {
    if (typeof v === 'string' && k.startsWith('v2|') && at - Date.parse(v) <= CLEAN_AT_KEEP_MS) out.set(k, v);
  }
  for (const r of next.references) {
    const k = referenceTrustKey(r.source, r.field, r.target, r.valuePrefix);
    if (censusCleanRead(r)) out.set(k, next.generatedAt); else out.delete(k);
  }
  return Object.fromEntries(capLogged('cleanAt', [...out.entries()].sort(([a], [b]) => a.localeCompare(b))));
}

/**
 * ADR 1235 A1 — the `cleanWithRows` list a new pass stores, beside
 * `mergeCleanAt`'s map (`cleanAt`, already merged). A reference this pass read
 * cleanly is listed when the read found rows and removed when it found none;
 * any other read removes it (its `cleanAt` entry is gone too). A reference the
 * pass did not reach keeps its prior entry while its `cleanAt` entry stands.
 * Bounded; a non-array prior value is ignored (read as no evidence).
 */
export function mergeCleanWithRows(prior: OrphanScanReport | null, next: OrphanScanReport, cleanAt: Readonly<Record<string, string>>): string[] {
  const priorList: unknown = prior?.cleanWithRows;
  const out = new Set((Array.isArray(priorList) ? priorList : []).filter((k): k is string => typeof k === 'string' && Object.hasOwn(cleanAt, k)));
  for (const r of next.references) {
    const k = referenceTrustKey(r.source, r.field, r.target, r.valuePrefix);
    if (censusCleanRead(r) && r.status === 'clean') out.add(k); else out.delete(k);
  }
  return capLogged('cleanWithRows', [...out].filter((k) => Object.hasOwn(cleanAt, k)).sort());
}

/** The last stored report, or null when the scan has not run on this install. */
export async function readLastOrphanReport(storage: Storage): Promise<OrphanScanReport | null> {
  const raw = await storage.kvGet(ORPHAN_SCAN_REPORT_KEY);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<OrphanScanReport>;
    return parsed.version === 1 && parsed.totals ? (parsed as OrphanScanReport) : null;
  } catch {
    return null;
  }
}

const dayDone = async (storage: Storage, slot: number): Promise<boolean> => {
  const done = await storage.kvGet(DAY_DONE_KEY);
  return done !== null && Number(done) >= slot;
};

/** Take the in-progress lease, or null while another instance holds a live one.
 *  A lease left by a crashed instance expires after `LEASE_MS`. */
async function acquireLease(storage: Storage, now: number): Promise<string | null> {
  const current = await storage.kvGet(LEASE_KEY);
  if (current !== null) {
    let until = 0;
    try { until = Number((JSON.parse(current) as { until?: unknown }).until) || 0; } catch { /* unreadable: treat as expired */ }
    if (until > now) return null;
  }
  const next = JSON.stringify({ until: now + LEASE_MS, token: randomUUID() });
  return (await storage.kvCompareAndSwap(LEASE_KEY, current, next)).swapped ? next : null;
}

async function readCursor(storage: Storage): Promise<number> {
  const n = Number(await storage.kvGet(CURSOR_KEY));
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

export type OrphanScanRunOptions = Pick<OrphanScanOptions, 'budgetMs' | 'maxReads' | 'clock' | 'entries' | 'rowsPerSource' | 'workflowCatalog' | 'workflowOwners'>;

/**
 * The nightly pass: once per UTC day across instances. Logs totals only and
 * stores the compact report. `OPENWOP_ORPHAN_SCAN=false` turns it off. Returns
 * the report, or null when this instance did not run it.
 *
 * The day is marked done only AFTER the report and cursor are stored. A 30-minute
 * in-progress lease keeps a second instance out meanwhile; a pass that throws
 * releases it and marks nothing, so a later tick the same day retries.
 */
export async function runOrphanScanOnce(storage: Storage, now: number = Date.now(), opts: OrphanScanRunOptions = {}): Promise<OrphanScanReport | null> {
  if (process.env.OPENWOP_ORPHAN_SCAN === 'false') return null;
  const slot = Math.floor(now / DAY_MS);
  if (await dayDone(storage, slot)) return null;
  const lease = await acquireLease(storage, now);
  if (lease === null) return null;
  try {
    // Another instance may have finished between the check above and the lease.
    if (await dayDone(storage, slot)) return null;
    const started = Date.now();
    const report = await scanOrphans(storage, { now, startAt: await readCursor(storage), ...opts });
    log.info('orphan_scan_report', {
      ...report.totals, needsRowKey: report.needsRowKey.length, rowsPerSource: report.rowsPerSource, ms: Date.now() - started,
      ...(report.coverage ? { reads: report.coverage.reads, notReached: report.coverage.notReached, startAt: report.coverage.startAt, nextAt: report.coverage.nextAt } : {}),
      ...(report.truncated ? { stoppedBy: report.truncated } : {}),
    });
    // DEL-1 — merge, not replace, the positive-trust list (coverage rotates).
    const prior = await readLastOrphanReport(storage).catch(() => null);
    // ADR 1188 P2 / REF-2b — and the census map, from the FULL report (the
    // compact form drops the clean references it is made of).
    // ADR 1235 A1 — and which of those clean reads found rows.
    const cleanAt = mergeCleanAt(prior, report);
    await storage.kvSet(ORPHAN_SCAN_REPORT_KEY, JSON.stringify(compactOrphanReport({ ...report, verified: mergeVerified(prior, report), cleanAt, cleanWithRows: mergeCleanWithRows(prior, report, cleanAt) })));
    await storage.kvSet(CURSOR_KEY, String(report.coverage?.nextAt ?? 0));
    await storage.kvSet(DAY_DONE_KEY, String(slot));
    return report;
  } finally {
    await storage.kvCompareAndDelete(LEASE_KEY, lease).catch(() => false);
  }
}
