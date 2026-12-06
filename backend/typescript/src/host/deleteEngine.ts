/**
 * ADR 1188 — ONE delete engine driven by the data catalog's declared references
 * (Data A+ plan Wave 3, WS12 REF-2). COMPARE MODE ONLY.
 *
 * ADR 1169 made every collection declare what it points at
 * (`references: [{ field, target, onDelete }]`). Deletes are still carried out by
 * about a dozen bespoke cascades (CRM record, product, roster, connection,
 * conversation, org, workflow, campaign seams), each a hand-kept list of the
 * stores it remembers. This engine reads the catalog's REVERSE index (who points
 * at collection X) and, after a bespoke delete has finished, checks each declared
 * inbound reference for rows that still point at the deleted id:
 *
 *  - `cascade` / `unlink` with rows left: the bespoke path MISSED something the
 *    catalog says it must delete or clear (`missed`);
 *  - `refuse` with rows left: the bespoke path deleted THROUGH a reference the
 *    catalog says must block the delete (`refuse-violated`);
 *  - `keep`: allowed by declaration (`kept`), never a diff, so never read;
 *  - nothing left but the read was cut short or a match's tenant was unknown:
 *    `incomplete`, never `clean`.
 *
 * It DELETES NOTHING and writes no data row. Its only writes are one host-global
 * summary row (`delete-engine:summary`, counts and collection names only) for
 * Data Health and the doctor script. The REF-2b phase replaces the bespoke seams
 * with generated subscribers, one at a time, once compare mode has shown zero
 * diff for that collection for 14 days.
 *
 * Reuses the ADR 1181 orphan scan's machinery instead of re-deriving it:
 * `planReference` (how an id maps to a target key, polymorphic and unresolvable
 * guards), `resolveReferencedKey` (the ONE resolver, so a chain-backed workflow
 * counts as live), `valuesAt`, `sampleIdFor` (no tenant id in any sample),
 * `readSource` (the bounded paged read, as the fallback), and the last stored
 * report's `suspect` verdicts (a reference whose key scheme looks wrong is
 * reported, never counted).
 *
 * Bounded per delete: one reference at a time, each a single prefix read
 * narrowed in the database to rows containing the id (`kvListContaining`; a
 * tenant-prefixed source is narrowed to the tenant's key slice) and LIMITed in
 * the database to `OPENWOP_DELETE_ENGINE_ROWS_PER_REF` (200) + 1 rows, and a
 * per-delete read budget (`OPENWOP_DELETE_ENGINE_MAX_READS`, 64) and wall-clock
 * budget (`OPENWOP_DELETE_ENGINE_BUDGET_MS`, 2000), checked before each
 * reference AND before each per-row tenant read. References past the budget are
 * `not-reached`; a reference cut short mid-way is `truncated`. `keep`
 * references are never read (they cannot produce a diff). At most 2 compares run
 * at once per instance; a delete burst past that is skipped and counted, never
 * queued without bound.
 *
 * An unfinished check is never counted as clean (review HIGH-1): a reference
 * with nothing left but `truncated` or `skipped` rows is `incomplete`, a compare
 * is `complete` only when the target is confirmed gone and no reference is
 * `not-reached`, `suspect` or `incomplete`, and the REF-2b bar
 * (`daysWithoutDiff`) needs `REF2B_MIN_COMPLETE_COMPARES` complete compares in
 * its window, which restarts at the last diff OR the last incomplete compare.
 *
 * End-of-wave grade fixes (2026-11-29, ADR 1188 correction note):
 *  - DEL-1 POSITIVE trust: a reference with nothing left reads `clean` only when
 *    the stored orphan report lists it as `verified` (its value form matched the
 *    target key on a real pass). Otherwise it is `unverified`, and the compare is
 *    not complete. An unreadable report is logged, never an empty suspect set
 *    (DEL-7). A field that stores the id behind a prefix declares `valuePrefix`.
 *  - DEL-2: each collection's window opens at ITS first compare (`firstAt`).
 *  - DEL-3: a skipped or thrown compare is held in memory (`pendingSkips`) and
 *    folded into the next recorded compare as incomplete for its collection: no
 *    CAS per skip, and the bar restarts.
 *  - DEL-4: the reference read bounds the SCAN (`kvScanContaining`, an index
 *    range cut at `OPENWOP_DELETE_ENGINE_SCAN_CAP`, under a statement timeout set
 *    to the remaining budget), narrowed in SQL to the tenant (DEL-9) and with
 *    child namespaces excluded.
 *  - W3WF-2: the background compare runs under the named host job
 *    `delete-engine-compare`, never in the request's tenant scope.
 */
import type { Storage } from '../storage/storage.js';
import { createLogger } from '../observability/logger.js';
import { buildDataCatalog, type CollectionDeclaration, type ReferenceDeclaration } from './dataCatalog.js';
import { hostExtStorage, isHostExtPersistenceInitialized } from './hostExtPersistence.js';
import { setEntityDeletedListener } from './entityDeleted.js';
import { runUnderWorkerContract } from '../storage/eventEraAdapter.js';
import {
  planReference, readLastOrphanReport, readSource, referenceKeyFor, referenceTrustKey, resolveReferencedKey, sampleIdFor, tenantOfRow, valuesAt,
  type CatalogEntryLike, type OrphanScanReport, type OrphanScanWorkflowCatalog,
} from './orphanScan.js';

const log = createLogger('host.deleteEngine');

export const DELETE_ENGINE_SUMMARY_KEY = 'delete-engine:summary';
const DEFAULT_ROWS_PER_REF = 200;
const DEFAULT_MAX_READS = 64;
const DEFAULT_BUDGET_MS = 2000;
/** DEL-4: keys one reference read may scan, whatever it matches. */
const DEFAULT_SCAN_CAP = 5000;
const MAX_IN_FLIGHT = 2;
/** DEL-3: distinct collections the in-memory skip tally keeps (the rest count install-wide only). */
const PENDING_MAX_COLLECTIONS = 100;
const SAMPLE_MAX = 5;
/** The summary row keeps at most this many per-reference entries. */
const SUMMARY_MAX_REFERENCES = 200;
const SUMMARY_MAX_COLLECTIONS = 100;
const DAY_MS = 86_400_000;
/**
 * The REF-2b bar needs at least this many COMPLETE compares (target confirmed
 * gone, every reference fully read) since the window opened. Without it a
 * collection whose compares were all live, truncated or out of budget would pass
 * 14 days "without a diff" having checked nothing.
 */
export const REF2B_MIN_COMPLETE_COMPARES = 20;

const positiveInt = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

/**
 * `OPENWOP_DELETE_ENGINE_COMPARE`: `false` turns compare mode off, `true` turns
 * it on. Unset: on, except under `NODE_ENV=test`, where thousands of unrelated
 * test deletes would each start a background compare and write the summary row.
 * The engine's own tests call `compareDelete` directly or set the flag.
 */
export function deleteEngineCompareEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.OPENWOP_DELETE_ENGINE_COMPARE;
  if (v === 'false') return false;
  if (v === 'true') return true;
  return env.NODE_ENV !== 'test';
}

export interface InboundReference {
  /** The collection holding the pointer. */
  source: string;
  field: string;
  /** The collection pointed at (the deleted one). */
  target: string;
  onDelete: ReferenceDeclaration['onDelete'];
  /** The field is declared against more than one target: a match may belong to
   *  another target, so it is reported and never counted as a diff. */
  polymorphic: boolean;
  /** DEL-1: the field stores `valuePrefix + id` (`conn:<id>`), not the bare id. */
  valuePrefix?: string;
}

/** The catalog's reverse index: for each target, every reference that points at it. */
export function buildReverseIndex(entries: readonly CatalogEntryLike[]): Map<string, InboundReference[]> {
  const out = new Map<string, InboundReference[]>();
  for (const e of entries) {
    const refs = e.declaration?.references ?? [];
    for (const r of refs) {
      const polymorphic = refs.filter((x) => x.field === r.field).length > 1;
      const list = out.get(r.target) ?? [];
      list.push({ source: e.namespace, field: r.field, target: r.target, onDelete: r.onDelete, polymorphic, ...(r.valuePrefix !== undefined ? { valuePrefix: r.valuePrefix } : {}) });
      out.set(r.target, list);
    }
  }
  for (const list of out.values()) list.sort((a, b) => a.source.localeCompare(b.source) || a.field.localeCompare(b.field));
  return out;
}

export type CompareReferenceStatus =
  /** No row still points at the deleted id. */
  | 'clean'
  /** `cascade`/`unlink`: rows still point at it — the bespoke path missed them. */
  | 'missed'
  /** `refuse`: rows still point at it — the delete went through a refusing reference. */
  | 'refuse-violated'
  /** `keep`: allowed by declaration, so never read (it cannot be a diff). */
  | 'kept'
  /** A polymorphic field matched: the row may point at another target. Not a diff. */
  | 'ambiguous'
  /** The last orphan scan found this reference's key scheme suspect. Not scanned. */
  | 'suspect'
  /** The per-delete budget ran out before this reference. */
  | 'not-reached'
  /** No row was found still pointing at the id, but the read was cut short
   *  (`truncated`) or some matching rows' tenant could not be confirmed
   *  (`skipped > 0`). Not clean, and not a diff. */
  | 'incomplete'
  /** DEL-1 — read in full and nothing found, but nothing shows the field's
   *  stored value is the id in the form searched for: the stored orphan report
   *  does not list this reference as `verified` (or could not be read). A
   *  `conn:<id>` field searched for `<id>` would read like this. Not clean, and
   *  not a diff. */
  | 'unverified';

export interface CompareReferenceResult {
  source: string;
  field: string;
  onDelete: ReferenceDeclaration['onDelete'];
  status: CompareReferenceStatus;
  /** Rows (in the deleted row's tenant) still pointing at the deleted id. */
  remaining: number;
  /** Matching rows whose tenant could not be confirmed, so were not counted. */
  skipped: number;
  /** Source row ids, at most five, never carrying a tenant id (`sampleIdFor`). */
  sampleIds: string[];
  /** More rows matched than were examined, or the budget ran out mid-way:
   *  `remaining` is a floor. */
  truncated: boolean;
}

export interface DeleteCompareResult {
  version: 1;
  collection: string;
  id: string;
  /** `gone`: the resolver confirms the target is gone. `live`: it still resolves
   *  (soft delete, a chain-backed workflow, a seam that fired early) — nothing is
   *  compared. `unchecked`: the target's key scheme is not declared, so the
   *  engine cannot confirm it is gone. The references are still read, but the
   *  compare is never complete, so it never counts toward its collection's
   *  REF-2b bar (grade fix DEL-5 corrected the old wording, "the seam's word is
   *  taken": it never was, for the bar). */
  target: 'gone' | 'live' | 'unchecked';
  /** True only when `target === 'gone'`, no reference is `not-reached`,
   *  `suspect`, `incomplete` or `unverified`, and none was `truncated`: the only
   *  compares that count toward the REF-2b bar. */
  complete: boolean;
  /** DEL-1/DEL-7 — the stored orphan report the trust check read: `ok`,
   *  `absent` (no pass has run yet, so every reference is `unverified`), or
   *  `unreadable` (the read threw; logged, and every reference is `unverified`). */
  orphanReport: 'ok' | 'absent' | 'unreadable';
  references: CompareReferenceResult[];
  totals: {
    references: number;
    /** References whose outcome differs from the declaration (`missed` + `refuse-violated`). */
    diffs: number;
    missed: number;
    refuseViolated: number;
    kept: number;
    ambiguous: number;
    suspect: number;
    notReached: number;
    incomplete: number;
    unverified: number;
    reads: number;
  };
  truncated?: 'budget';
}

export interface CompareDeleteOptions {
  /** Defaults to the live catalog. */
  entries?: readonly CatalogEntryLike[];
  rowsPerRef?: number;
  maxReads?: number;
  budgetMs?: number;
  /** DEL-4: keys one reference read may scan. */
  scanCap?: number;
  clock?: () => number;
  workflowCatalog?: OrphanScanWorkflowCatalog;
}

/** Whether a matched source row belongs to `tenant`. `undefined` = cannot tell. */
async function rowInTenant(
  storage: Storage, source: string, decl: CollectionDeclaration | undefined, rowId: string, row: unknown, tenant: string | undefined, onRead: () => void,
): Promise<boolean | undefined> {
  if (tenant === undefined) return true; // a tenantless (global) delete: every pointer dangles
  const rowTenant = tenantOfRow(row);
  if (rowTenant !== undefined) return rowTenant === tenant;
  switch (decl?.tenantKey) {
    // Both declared separators start with ':' (ADR 1181 D3), and the read was
    // narrowed to the tenant's slice when a rowKey is declared.
    case 'id-prefix': return rowId.startsWith(`${tenant}:`);
    case 'indexed': {
      onRead();
      return (await storage.kvGet(`hostextidx:${source}:${tenant}:${rowId}`)) !== null;
    }
    case 'host-global': return true;
    default: return undefined;
  }
}

/**
 * Compute, for one deleted `(collection, tenant, id)`, what every declared
 * inbound reference still holds. Read-only: never writes or deletes a row.
 * `tenantId` undefined means the delete was global (a registry workflow with no
 * known owner), so rows in any tenant count.
 */
export async function compareDelete(
  storage: Storage, collection: string, tenantId: string | undefined, id: string, opts: CompareDeleteOptions = {},
): Promise<DeleteCompareResult> {
  const cap = opts.rowsPerRef ?? positiveInt(process.env.OPENWOP_DELETE_ENGINE_ROWS_PER_REF, DEFAULT_ROWS_PER_REF);
  const maxReads = opts.maxReads ?? positiveInt(process.env.OPENWOP_DELETE_ENGINE_MAX_READS, DEFAULT_MAX_READS);
  const budgetMs = opts.budgetMs ?? positiveInt(process.env.OPENWOP_DELETE_ENGINE_BUDGET_MS, DEFAULT_BUDGET_MS);
  const scanCap = opts.scanCap ?? positiveInt(process.env.OPENWOP_DELETE_ENGINE_SCAN_CAP, DEFAULT_SCAN_CAP);
  const clock = opts.clock ?? Date.now;
  const started = clock();
  const entries = opts.entries ?? buildDataCatalog().entries;
  const decls = new Map(entries.filter((e) => e.declaration).map((e) => [e.namespace, e.declaration!]));
  const names = new Set(entries.map((e) => e.namespace));
  let reads = 0;
  const onRead = (): void => { reads += 1; };

  const inbound = buildReverseIndex(entries).get(collection) ?? [];
  const result: DeleteCompareResult = {
    version: 1, collection, id, target: 'unchecked', complete: false, orphanReport: 'absent', references: [],
    totals: { references: inbound.length, diffs: 0, missed: 0, refuseViolated: 0, kept: 0, ambiguous: 0, suspect: 0, notReached: 0, incomplete: 0, unverified: 0, reads: 0 },
  };
  if (inbound.length === 0) return result;

  // Re-check the target through the SAME resolver the orphan scan uses (ADR 1181
  // D6): the engine never trusts a caller's word that something is gone when it
  // can look. A live target is compared against nothing.
  const plan = planReference('', { field: 'id', target: collection, onDelete: 'cascade' }, (n) => decls.get(n), (n) => names.has(n));
  if (plan.kind === 'hostext' || plan.kind === 'run' || plan.kind === 'wfreg') {
    const key = referenceKeyFor(plan, id, tenantId);
    if (key !== undefined) {
      const hit = await resolveReferencedKey(storage, plan, key, { onRead, tombstoneIsGone: true, ...(opts.workflowCatalog ? { workflowCatalog: opts.workflowCatalog } : {}) });
      result.target = hit.exists && (tenantId === undefined || hit.tenantId === undefined || hit.tenantId === tenantId) ? 'live' : 'gone';
    }
  }
  if (result.target === 'live') { result.totals.reads = reads; return result; }

  // The orphan scan's suspect guard: a reference whose ids never resolved while
  // its target held rows has a key scheme nobody trusts. Report, never count.
  // DEL-1 — and its POSITIVE list: only a reference a real pass found sound may
  // read `clean`. DEL-7 — a report that cannot be read is said, not swallowed.
  onRead();
  let last: OrphanScanReport | null = null;
  try {
    last = await readLastOrphanReport(storage);
    result.orphanReport = last ? 'ok' : 'absent';
  } catch (err) {
    result.orphanReport = 'unreadable';
    log.warn('delete_engine_orphan_report_unreadable', { collection, error: err instanceof Error ? err.message : String(err) });
  }
  const suspect = new Set((last?.references ?? []).filter((r) => r.status === 'suspect').map((r) => referenceTrustKey(r.source, r.field, r.target, r.valuePrefix)));
  const verified = new Set(last?.verified ?? []);

  const spent = (): boolean => clock() - started >= budgetMs || reads >= maxReads;
  let budgetHit = false;
  for (const ref of inbound) {
    const r: CompareReferenceResult = { source: ref.source, field: ref.field, onDelete: ref.onDelete, status: 'clean', remaining: 0, skipped: 0, sampleIds: [], truncated: false };
    result.references.push(r);
    // `keep` can never be a diff, so it costs no read (review HIGH-2).
    if (ref.onDelete === 'keep') { r.status = 'kept'; continue; }
    const trustKey = referenceTrustKey(ref.source, ref.field, ref.target, ref.valuePrefix);
    if (suspect.has(trustKey)) { r.status = 'suspect'; continue; }
    if (spent()) { r.status = 'not-reached'; budgetHit = true; continue; }
    // DEL-1 — the value as the field stores it (`conn:<id>` for a prefixed field).
    const stored = `${ref.valuePrefix ?? ''}${id}`;
    const needle = JSON.stringify(stored);
    const decl = decls.get(ref.source);
    const children = [...names].filter((n) => n.startsWith(`${ref.source}:`));
    const childPrefixes = children.map((c) => `hostext:${c}:`);
    const base = `hostext:${ref.source}:`;
    const narrowed = decl?.tenantKey === 'id-prefix' && decl.rowKey && tenantId !== undefined ? `${base}${tenantId}${decl.rowKey.separator}` : base;
    // DEL-9 — a `field` / `indexed` source is narrowed to the tenant in SQL (the
    // ADR 1180 `tenant_id` stamp; an unstamped row is kept), so other tenants'
    // matches never use up the LIMIT.
    const sqlTenant = tenantId !== undefined && (decl?.tenantKey === 'indexed' || decl?.tenantKey === 'field') ? tenantId : undefined;
    let rows: Array<{ id: string; row: unknown }> = [];
    const parseRows = (raw: ReadonlyArray<{ key: string; value: string }>): void => {
      for (const x of raw.slice(0, cap)) {
        if (childPrefixes.some((c) => x.key.startsWith(c))) continue;
        try { rows.push({ id: x.key.slice(base.length), row: JSON.parse(x.value) }); } catch { /* unreadable row: not a pointer we can read */ }
      }
    };
    if (storage.kvScanContaining) {
      onRead();
      // DEL-4 — the SCAN is bounded in the database (at most `scanCap` keys of
      // the range), not only the result, and the statement is timed out at the
      // remaining wall budget. LIMIT cap+1: `truncated` is the database's word.
      try {
        const scan = await storage.kvScanContaining(narrowed, needle, {
          limit: cap + 1, scanCap, timeoutMs: Math.max(1, budgetMs - (clock() - started)),
          ...(sqlTenant !== undefined ? { tenantId: sqlTenant } : {}),
          ...(childPrefixes.length > 0 ? { excludePrefixes: childPrefixes } : {}),
        });
        if (scan.rows.length > cap || scan.scanned > scanCap) r.truncated = true;
        parseRows(scan.rows);
      } catch (err) {
        // A timed-out or failed read leaves this reference unread, never clean.
        r.truncated = true;
        log.warn('delete_engine_reference_read_failed', { collection, source: ref.source, error: err instanceof Error ? err.message : String(err) });
      }
    } else if (storage.kvListContaining) {
      onRead();
      const raw = await storage.kvListContaining(narrowed, needle, cap + 1);
      if (raw.length > cap) r.truncated = true;
      parseRows(raw);
    } else {
      const src = await readSource(storage, ref.source, children, cap, onRead);
      rows = src.rows.filter((x) => x.id.startsWith(narrowed.slice(base.length)));
      r.truncated = src.truncated;
    }
    for (const { id: rowId, row } of rows) {
      if (!valuesAt(row, ref.field).values.includes(stored)) continue;
      // The budget holds per row too: an `indexed` row with no tenantId costs a
      // point read per match. The clock is checked on every row.
      const needsRead = tenantId !== undefined && tenantOfRow(row) === undefined && decl?.tenantKey === 'indexed';
      if (clock() - started >= budgetMs || (needsRead && reads >= maxReads)) { r.truncated = true; budgetHit = true; break; }
      const inTenant = await rowInTenant(storage, ref.source, decl, rowId, row, tenantId, onRead);
      if (inTenant === undefined) { r.skipped += 1; continue; }
      if (!inTenant) continue;
      r.remaining += 1;
      const sample = sampleIdFor(rowId, tenantOfRow(row) ?? tenantId, decl);
      if (sample !== undefined && r.sampleIds.length < SAMPLE_MAX) r.sampleIds.push(sample);
    }
    if (r.remaining === 0) {
      r.sampleIds = [];
      // Nothing found, but not everything was looked at: never `clean` (HIGH-1).
      if (r.truncated || r.skipped > 0) r.status = 'incomplete';
      // Nothing found, all of it read, but nothing shows the search matches how
      // the field stores the id: never `clean` either (DEL-1).
      else if (!verified.has(trustKey)) r.status = 'unverified';
      continue;
    }
    if (ref.polymorphic) r.status = 'ambiguous';
    else if (ref.onDelete === 'refuse') r.status = 'refuse-violated';
    else r.status = 'missed';
  }

  const count = (s: CompareReferenceStatus): number => result.references.filter((x) => x.status === s).length;
  result.totals = {
    references: inbound.length,
    diffs: count('missed') + count('refuse-violated'),
    missed: count('missed'),
    refuseViolated: count('refuse-violated'),
    kept: count('kept'),
    ambiguous: count('ambiguous'),
    suspect: count('suspect'),
    notReached: count('not-reached'),
    incomplete: count('incomplete'),
    unverified: count('unverified'),
    reads,
  };
  if (budgetHit) result.truncated = 'budget';
  // A reference cut short with rows found (a `missed` floor, an `ambiguous`
  // match) has unread rows too, so it also keeps the compare from being complete.
  // DEL-N1 — `ambiguous` (a polymorphic reference that still matched rows) is
  // not complete either: polymorphic references are never verified, so a
  // delete that removed every pointer read `unverified` while one that LEAKED
  // one read `ambiguous`, and only the leaky deletes filled the REF-2b bar.
  result.complete = result.target === 'gone' && result.totals.notReached === 0 && result.totals.suspect === 0
    && result.totals.incomplete === 0 && result.totals.unverified === 0 && result.totals.ambiguous === 0
    && !result.references.some((x) => x.truncated);
  return result;
}

// ── the rolling summary row (Data Health / doctor) ────────────────────────────

/** Counts kept per scope (the whole install, and each deleted collection). */
export interface DeleteEngineWindowCounts {
  compares: number;
  /** Compares with at least one diff. */
  withDiff: number;
  lastDiffAt?: string;
  /** Compares that fully checked a confirmed-gone target (`result.complete`). */
  complete: number;
  /** Compares that started checking but could not finish (a reference
   *  `not-reached`, `suspect` or `incomplete`, or the target unchecked). A
   *  `live` target is neither complete nor incomplete. */
  incomplete: number;
  lastIncompleteAt?: string;
  /** Complete compares since the window opened (the last diff or the last
   *  incomplete compare, whichever is later). The REF-2b bar reads this. */
  completeInWindow: number;
  /** DEL-2 — when this scope's FIRST compare landed. A collection's window
   *  opens no earlier than this, never at the install's `since`. */
  firstAt?: string;
}

export interface DeleteEngineSummary extends DeleteEngineWindowCounts {
  version: 1;
  /** When this install first ran a compare. */
  since: string;
  updatedAt: string;
  /** Deletes skipped because too many compares were already running, plus
   *  compares that threw (DEL-3). Each also counts as incomplete for its
   *  collection. */
  skipped: number;
  /** Compares with at least one `unverified` reference (its rows were not
   *  marked verified by the nightly orphan scan yet), and the last one. Such a
   *  compare is never complete. A row written before the counter existed
   *  reads 0. Install-wide only. */
  withUnverified: number;
  lastUnverifiedAt?: string;
  /** Per deleted collection. */
  byCollection: Record<string, DeleteEngineWindowCounts>;
  /** Per `source.field>target`: how often it differed. No ids. */
  byReference: Record<string, { onDelete: ReferenceDeclaration['onDelete']; missed: number; refuseViolated: number; lastAt: string }>;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** A window row as stored, with the counters an older row lacks filled with 0. */
function normalizeWindow(raw: unknown): DeleteEngineWindowCounts {
  const o = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const lastDiffAt = str(o.lastDiffAt);
  const lastIncompleteAt = str(o.lastIncompleteAt);
  const firstAt = str(o.firstAt);
  return {
    compares: num(o.compares), withDiff: num(o.withDiff), complete: num(o.complete), incomplete: num(o.incomplete),
    completeInWindow: num(o.completeInWindow),
    ...(lastDiffAt !== undefined ? { lastDiffAt } : {}), ...(lastIncompleteAt !== undefined ? { lastIncompleteAt } : {}),
    ...(firstAt !== undefined ? { firstAt } : {}),
  };
}

/** Parse the stored row; `null` when absent or not a version-1 summary. A row
 *  written before the complete/incomplete counters existed reads them as 0, so
 *  it can never pass the REF-2b bar on the strength of its old compares. */
function parseSummary(raw: string): DeleteEngineSummary | null {
  let p: unknown;
  try { p = JSON.parse(raw); } catch { return null; }
  if (typeof p !== 'object' || p === null) return null;
  const o = p as Record<string, unknown>;
  if (o.version !== 1 || typeof o.compares !== 'number') return null;
  const since = str(o.since) ?? new Date(0).toISOString();
  const byCollection: Record<string, DeleteEngineWindowCounts> = {};
  if (typeof o.byCollection === 'object' && o.byCollection !== null) {
    for (const [k, v] of Object.entries(o.byCollection)) byCollection[k] = normalizeWindow(v);
  }
  const byReference = (typeof o.byReference === 'object' && o.byReference !== null ? o.byReference : {}) as DeleteEngineSummary['byReference'];
  const lastUnverifiedAt = str(o.lastUnverifiedAt);
  return {
    ...normalizeWindow(o), version: 1, since, updatedAt: str(o.updatedAt) ?? since, skipped: num(o.skipped),
    withUnverified: num(o.withUnverified), ...(lastUnverifiedAt !== undefined ? { lastUnverifiedAt } : {}),
    byCollection, byReference,
  };
}

export async function readDeleteEngineSummary(storage: Storage): Promise<DeleteEngineSummary | null> {
  const raw = await storage.kvGet(DELETE_ENGINE_SUMMARY_KEY);
  return raw === null ? null : parseSummary(raw);
}

/**
 * The REF-2b bar, in whole days: how long the scope (the install, or one deleted
 * collection) has gone with no diff AND no incomplete compare, counted from the
 * later of the last diff, the last incomplete compare, and the first compare.
 * It is 0 until at least `REF2B_MIN_COMPLETE_COMPARES` complete compares have
 * landed in that window: days with nothing actually checked are not evidence.
 * The switch-over needs 14.
 */
export function daysWithoutDiff(s: DeleteEngineSummary, now: number, collection?: string): number {
  const w: DeleteEngineWindowCounts | undefined = collection ? s.byCollection[collection] : s;
  if (!w || w.completeInWindow < REF2B_MIN_COMPLETE_COMPARES) return 0;
  // DEL-2 — a collection's window opens at ITS first compare. A row written
  // before `firstAt` existed has no start to stand on, so it opens now (0 days).
  const opened = collection ? (w.firstAt ?? new Date(now).toISOString()) : s.since;
  const starts = [opened, w.lastDiffAt, w.lastIncompleteAt].filter((x): x is string => x !== undefined).map((x) => Date.parse(x));
  return Math.max(0, Math.floor((now - Math.max(...starts)) / DAY_MS));
}

/** Whole days since the last diff (or since the first compare when none),
 *  for display only; NOT the REF-2b bar (that is `daysWithoutDiff`). */
export function daysSinceLastDiff(s: DeleteEngineSummary, now: number): number {
  return Math.max(0, Math.floor((now - Date.parse(s.lastDiffAt ?? s.since)) / DAY_MS));
}

/** How one compare moves a scope's counters. `live` is neutral: nothing to check.
 *  DEL-5 — for the install-wide scope (`installWide`), `unchecked` is neutral
 *  too: a collection whose target the engine cannot re-check keeps its OWN
 *  window from passing, but does not zero every other collection's evidence. */
function foldWindow(c: DeleteEngineWindowCounts, r: DeleteCompareResult, nowIso: string, installWide = false): DeleteEngineWindowCounts {
  const diff = r.totals.diffs > 0;
  const neutral = r.target === 'live' || (installWide && r.target === 'unchecked');
  const incomplete = !r.complete && !neutral && r.totals.references > 0;
  const next: DeleteEngineWindowCounts = { ...c, compares: c.compares + 1 };
  if (c.compares === 0 && c.firstAt === undefined) next.firstAt = nowIso; // DEL-2
  if (diff) { next.withDiff += 1; next.lastDiffAt = nowIso; }
  if (r.complete) next.complete += 1;
  if (incomplete) { next.incomplete += 1; next.lastIncompleteAt = nowIso; }
  // The window restarts at a diff or an incomplete compare; a clean complete
  // compare is the only thing that counts inside it.
  next.completeInWindow = diff || incomplete ? 0 : c.completeInWindow + (r.complete ? 1 : 0);
  return next;
}

const EMPTY_WINDOW: DeleteEngineWindowCounts = { compares: 0, withDiff: 0, complete: 0, incomplete: 0, completeInWindow: 0 };

/** DEL-3 — skips and thrown compares not yet folded, by collection (`''` =
 *  install-wide only). In memory: a burst of skips costs no write; the next
 *  recorded compare carries them. Bounded. */
const pendingSkips = new Map<string, number>();

function notePendingSkip(collection: string): void {
  const key = pendingSkips.has(collection) || pendingSkips.size < PENDING_MAX_COLLECTIONS ? collection : '';
  pendingSkips.set(key, (pendingSkips.get(key) ?? 0) + 1);
}

/** Fold skipped / thrown compares: each is incomplete for its collection (the
 *  bar restarts there), and counted install-wide in `skipped`. */
function foldSkips(s: DeleteEngineSummary, skips: ReadonlyMap<string, number>, nowIso: string): void {
  for (const [collection, n] of skips) {
    if (n <= 0) continue;
    s.skipped += n;
    if (collection === '') continue;
    const c = s.byCollection[collection];
    if (!c && Object.keys(s.byCollection).length >= SUMMARY_MAX_COLLECTIONS) continue;
    const w = c ?? { ...EMPTY_WINDOW, firstAt: nowIso };
    s.byCollection[collection] = { ...w, incomplete: w.incomplete + n, lastIncompleteAt: nowIso, completeInWindow: 0 };
  }
}

function fold(prior: DeleteEngineSummary | null, r: DeleteCompareResult | null, nowIso: string, skips: ReadonlyMap<string, number> = new Map()): DeleteEngineSummary {
  const s: DeleteEngineSummary = prior
    ? { ...prior, byCollection: { ...prior.byCollection }, byReference: { ...prior.byReference } }
    : { version: 1, since: nowIso, updatedAt: nowIso, skipped: 0, withUnverified: 0, ...EMPTY_WINDOW, byCollection: {}, byReference: {} };
  s.updatedAt = nowIso;
  foldSkips(s, skips, nowIso);
  if (r === null) { s.skipped += 1; return s; }
  Object.assign(s, foldWindow(s, r, nowIso, true));
  if (r.totals.unverified > 0) { s.withUnverified += 1; s.lastUnverifiedAt = nowIso; }
  const c = s.byCollection[r.collection];
  if (c || Object.keys(s.byCollection).length < SUMMARY_MAX_COLLECTIONS) {
    s.byCollection[r.collection] = foldWindow(c ?? EMPTY_WINDOW, r, nowIso);
  }
  for (const x of r.references) {
    if (x.status !== 'missed' && x.status !== 'refuse-violated') continue;
    const k = `${x.source}.${x.field}>${r.collection}`;
    const e = s.byReference[k];
    if (!e && Object.keys(s.byReference).length >= SUMMARY_MAX_REFERENCES) continue;
    s.byReference[k] = {
      onDelete: x.onDelete,
      missed: (e?.missed ?? 0) + (x.status === 'missed' ? 1 : 0),
      refuseViolated: (e?.refuseViolated ?? 0) + (x.status === 'refuse-violated' ? 1 : 0),
      lastAt: nowIso,
    };
  }
  return s;
}

/** Fold one compare (or one skip, `null`) into the summary row, together with
 *  every skip and thrown compare held in memory since the last fold (DEL-3).
 *  CAS, a few tries; a lost update only loses a count, never data, and the
 *  held skips stay held for the next compare. */
export async function recordDeleteCompare(storage: Storage, r: DeleteCompareResult | null, now: number = Date.now()): Promise<void> {
  const skips = new Map(pendingSkips);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const raw = await storage.kvGet(DELETE_ENGINE_SUMMARY_KEY);
    const prior = raw === null ? null : parseSummary(raw); // unreadable: rebuilt below
    const next = JSON.stringify(fold(prior, r, new Date(now).toISOString(), skips));
    if ((await storage.kvCompareAndSwap(DELETE_ENGINE_SUMMARY_KEY, raw, next)).swapped) {
      // Folded: take exactly what was folded off the tally (more may have arrived).
      for (const [k, n] of skips) {
        const left = (pendingSkips.get(k) ?? 0) - n;
        if (left > 0) pendingSkips.set(k, left); else pendingSkips.delete(k);
      }
      return;
    }
  }
  // DEL-9 — three lost CAS rounds: the count is lost (the held skips are not).
  log.warn('delete_engine_summary_cas_lost', { collection: r?.collection ?? null, attempts: 3 });
}

/** DEL-3 — what an in-flight skip or a thrown compare adds: one in-memory
 *  count, no write. Exported for the tests and the doctor. */
export function pendingDeleteEngineSkips(): ReadonlyMap<string, number> {
  return new Map(pendingSkips);
}

/** Test seam. */
export function __resetPendingDeleteEngineSkips(): void {
  pendingSkips.clear();
}

// ── the one call every bespoke delete seam makes ──────────────────────────────

let workflowCatalog: OrphanScanWorkflowCatalog | undefined;
/** Boot wiring: the runtime workflow catalog, so a host-pinned workflow id counts as live. */
export function configureDeleteEngine(opts: { workflowCatalog?: OrphanScanWorkflowCatalog }): void {
  workflowCatalog = opts.workflowCatalog;
}

const inFlight = new Set<Promise<void>>();

/** Log the compare: counts, collection names and ids only, never row content. */
function logCompare(tenantId: string | undefined, r: DeleteCompareResult, ms: number): void {
  const diffs = r.references.filter((x) => x.status === 'missed' || x.status === 'refuse-violated')
    .map((x) => ({ source: x.source, field: x.field, onDelete: x.onDelete, status: x.status, remaining: x.remaining, truncated: x.truncated, sampleIds: x.sampleIds }));
  const line = {
    collection: r.collection, id: r.id, ...(tenantId !== undefined ? { tenantId } : {}), target: r.target, complete: r.complete, ...r.totals, ms,
    ...(r.truncated ? { stoppedBy: r.truncated } : {}), ...(diffs.length > 0 ? { diff: diffs } : {}),
  };
  if (diffs.length > 0) log.warn('delete_engine_compare', line);
  else log.info('delete_engine_compare', line);
}

/**
 * The listener behind `entityDeleted.afterEntityDeleted`, which each bespoke
 * delete seam calls AFTER its own cascade has finished. Starts
 * the compare in the background (the delete's response never waits on it),
 * never throws, writes no data row. Off when `deleteEngineCompareEnabled()` is
 * false or storage is not initialised.
 */
export function runDeleteCompare(collection: string, tenantId: string | undefined, id: string): void {
  if (!deleteEngineCompareEnabled() || !isHostExtPersistenceInitialized()) return;
  let storage: Storage;
  try { storage = hostExtStorage(); } catch { return; }
  if (inFlight.size >= MAX_IN_FLIGHT) {
    log.info('delete_engine_compare_skipped', { collection, id, inFlight: inFlight.size });
    // DEL-3 — held in memory and folded into the next recorded compare: a
    // 1,000-row bulk delete no longer starts 1,000 CAS loops on one hot key.
    notePendingSkip(collection);
    return;
  }
  const started = Date.now();
  // W3WF-2 — a host job of its own, never the request's tenant scope: the
  // compare outlives the response, and under RLS a tenantless (global) compare
  // must see every tenant's rows to report honestly.
  const p: Promise<void> = runUnderWorkerContract(async () => {
    try {
      const r = await compareDelete(storage, collection, tenantId, id, workflowCatalog ? { workflowCatalog } : {});
      logCompare(tenantId, r, Date.now() - started);
      await recordDeleteCompare(storage, r);
    } catch (err) {
      // DEL-3 — a thrown compare is incomplete evidence for its collection.
      notePendingSkip(collection);
      log.warn('delete_engine_compare_failed', { collection, id, error: err instanceof Error ? err.message : String(err) });
    }
  }, { job: 'delete-engine-compare' }).finally(() => { inFlight.delete(p); });
  inFlight.add(p);
}

setEntityDeletedListener(runDeleteCompare);

/** Test seam: wait for every background compare started so far. */
export async function __drainDeleteEngineCompares(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}
