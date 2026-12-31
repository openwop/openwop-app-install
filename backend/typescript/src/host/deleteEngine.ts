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
 * with generated subscribers, one at a time, once the collection meets the
 * EVIDENCE bar (`ref2bReadiness`, ADR 1188 correction 2026-12-03): the orphan
 * scan's census has read every reference to it in full and found it clean, no
 * compare since has differed or stayed incomplete, and the CI edge-coverage
 * test is green. The first bar was 14 days of clean compares (`daysWithoutDiff`,
 * still exported for display); it is no longer the bar.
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
 * `not-reached`, `suspect` or `incomplete`, and the calendar count
 * (`daysWithoutDiff`, display only since 2026-12-03) needs
 * `REF2B_MIN_COMPLETE_COMPARES` complete compares in its window, which restarts
 * at the last diff OR the last incomplete compare.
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
import { buildDataCatalog, referencesDiscriminated, type CollectionDeclaration, type ReferenceDeclaration } from './dataCatalog.js';
import { hostExtStorage, isHostExtPersistenceInitialized } from './hostExtPersistence.js';
import { setEntityDeletedListener } from './entityDeleted.js';
import { runUnderWorkerContract } from '../storage/eventEraAdapter.js';
import { countAlertLogEvent } from '../observability/alertSignalWindow.js';
import {
  planReference, readLastOrphanReport, readSource, referenceApplies, referenceIdsOf, referenceKeyFor, referenceTrustKey, resolveReferencedKey, sampleIdFor, tenantOfRow, valuesAt,
  type CatalogEntryLike, type OrphanReferenceResult, type OrphanScanReport, type OrphanScanWorkflowCatalog,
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
  /** ADR 1222 D7 — applies only to rows whose discriminator is in `when.in`. */
  when?: { field: string; in: readonly string[] };
  /** ADR 1222 D7 — the field stores `<id><idBefore><suffix>` or the bare id. */
  idBefore?: string;
}

/** The catalog's reverse index: for each target, every reference that points at it. */
export function buildReverseIndex(entries: readonly CatalogEntryLike[]): Map<string, InboundReference[]> {
  const out = new Map<string, InboundReference[]>();
  for (const e of entries) {
    const refs = e.declaration?.references ?? [];
    for (const r of refs) {
      // ADR 1222 D7 — a field whose declarations each carry a disjoint `when` is
      // matched row by row, so it is no longer polymorphic to the engine.
      const polymorphic = !referencesDiscriminated(refs.filter((x) => x.field === r.field));
      const list = out.get(r.target) ?? [];
      list.push({
        source: e.namespace, field: r.field, target: r.target, onDelete: r.onDelete, polymorphic,
        ...(r.valuePrefix !== undefined ? { valuePrefix: r.valuePrefix } : {}),
        ...(r.when ? { when: r.when } : {}), ...(r.idBefore !== undefined ? { idBefore: r.idBefore } : {}),
      });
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
    // ADR 1222 D7 — a composite field (`<id>#<anchor>`) is searched by its opening
    // quote and the id only, so both `"<id>"` and `"<id>#…"` match; the row check
    // below keeps only rows whose parsed id IS this one (the ADR's `"<id>#` needle
    // would have missed a bare-id row: corrected in the ADR).
    const needle = ref.idBefore !== undefined ? JSON.stringify(stored).slice(0, -1) : JSON.stringify(stored);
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
      if (ref.when || ref.idBefore !== undefined) {
        if (!referenceApplies(ref, row) || !referenceIdsOf(ref, row).values.includes(id)) continue;
      } else if (!valuesAt(row, ref.field).values.includes(stored)) continue;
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
 * Whole days the scope (the install, or one deleted collection) has gone with
 * no diff AND no incomplete compare, counted from the later of the last diff,
 * the last incomplete compare, and the first compare. It is 0 until at least
 * `REF2B_MIN_COMPLETE_COMPARES` complete compares have landed in that window:
 * days with nothing actually checked are not evidence.
 *
 * CORRECTED 2026-12-03 (ADR 1188 P2 / REF-2b, user direction): this was the
 * REF-2b bar (14 of these days). It no longer is; the bar is `ref2bReadiness`,
 * which needs no waiting. Kept exported, for display.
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
 *  for display only; NOT the REF-2b bar (that is `ref2bReadiness`). */
export function daysSinceLastDiff(s: DeleteEngineSummary, now: number): number {
  return Math.max(0, Math.floor((now - Date.parse(s.lastDiffAt ?? s.since)) / DAY_MS));
}

// ── the REF-2b evidence bar (ADR 1188 P2, correction 2026-12-03) ──────────────

/** The namespaces the eight bespoke seams report to `afterEntityDeleted` (the
 *  CRM seam reports one of three). P2 switches these over one at a time. */
export const REF2B_SEAM_COLLECTIONS: readonly string[] = [
  'crm:contact', 'crm:company', 'crm:deal', 'commerce:product', 'roster', 'connections:connection',
  'chat:conversation', 'access-orgs', 'wfreg', 'campaign-orchestration:campaign',
];

/** How old a reference's last full clean read may be and still count. The scan
 *  runs once a day, so 48 hours tolerates one missed night and no more. */
export const REF2B_CENSUS_MAX_AGE_MS = 48 * 3_600_000;

/**
 * Collections the census cannot speak for, each with why. The orphan scan reads
 * a retired marker as a present row (only the engine reads it as gone, DEL-5),
 * so a child row a campaign delete missed is NOT an orphan to the scan while the
 * marker stays. Until the scan can tell, a clean census says nothing here.
 */
export const REF2B_CENSUS_BLIND: Readonly<Record<string, string>> = {
  // ADR 1222 D8: the declaration now names `retiredField`, so the scan reads the marker as gone. Per D8 the seam leaves this
  // list in its own PR, once its edge fixtures show the census clean; until then the census is not taken as its word.
  'campaign-orchestration:campaign': 'its delete leaves a retired marker in place of the row; the scan reads it as gone since ADR 1222 D8, but no census of this seam has been shown clean yet',
  // ADR 1222 D8 — crm:company, crm:deal and commerce:product left this list: their
  // live rows are kernel `entity:record`s, and a registered resolver now answers there.
};

/**
 * Part 2 of the bar: the seam collections whose every inbound reference the CI
 * test `test/adr1188-ref2b-edge-coverage.test.ts` shows the REAL bespoke delete
 * handling (each edge `clean` or `refused`, the compare complete). That test
 * fails when this list and what it observes differ, so the value in a build is
 * that build's CI result. A running install cannot recompute it.
 */
export const REF2B_EDGE_COVERED: readonly string[] = ['crm:contact', 'roster', 'connections:connection', 'access-orgs', 'wfreg', 'chat:conversation', 'crm:company', 'crm:deal', 'commerce:product'];

/**
 * Seams whose bespoke delete does something the catalog engine would NOT do,
 * each with what. The edge-coverage test shows every edge handled, so the seam
 * reads edge-covered, but switching it changes behaviour. It reads
 * `behaviour-change` (not ready) until the change is decided and its entry is
 * removed here in the same change that switches the seam. The edge-coverage
 * test pins these keys to the seams whose decoy rows it sees deleted.
 */
export const REF2B_BEHAVIOUR_CHANGE: Readonly<Record<string, string>> = {
  'access-orgs': 'deleteOrg deletes teams, members, groups and custom roles by orgId in ANY tenant; the engine scopes to the deleted org\'s tenant and would leave another tenant\'s row',
  // ADR 1235 A2 — found by the edge-coverage test's keep rows and whole-store diff.
  // ADR 1222 D9 declared `cdp:contact-ident` as a cascade, so its rows left this entry.
  'crm:contact': 'deleteContact also writes an erasure tombstone, keeps the contact\'s refusals under its address and closes its lead-profile binding; the engine would do none of these',
  // ADR 1222 D7: the engine now matches the comments (`<conversationId>#<messageId>`); the SQL step is what remains.
  'chat:conversation': 'the bespoke delete removes the conversation\'s messages in SQL (chat_messages); the catalog engine has no SQL step and would leave them',
  'connections:connection': 'revokeConnection deletes the connection\'s stored secret in SQL (byok_secrets); the catalog engine has no SQL step and would leave the credential behind',
  'campaign-orchestration:campaign': 'deleteCampaign writes a brief-id reservation row (campaign-orchestration:brief-index), which no reference declares; the engine would write none',
};

export type Ref2bReasonCode =
  /** No stored orphan report (the nightly scan has not run, or its row is unreadable). */
  | 'census-missing'
  /** The field is declared against several targets, so neither the scan nor the
   *  engine can check it. Blocks until the declaration can tell the targets apart. */
  | 'census-polymorphic'
  /** No pass has shown the field stores the id in the form searched for (`verified`). */
  | 'census-unverified'
  /** The last pass found rows pointing at a missing record. */
  | 'census-orphans'
  /** The last pass could not check it: `suspect`, `unchecked`, `unresolvable`,
   *  `unsupported`, or its ids resolve in another tenant. */
  | 'census-unchecked'
  /** The last pass read only a sample of the source (`truncated`), or skipped values. */
  | 'census-sampled'
  /** No full clean read on record: not reached yet, or read only in part. */
  | 'census-not-read'
  /** Its last full clean read is older than `REF2B_CENSUS_MAX_AGE_MS`. */
  | 'census-stale'
  /** The census cannot see this collection's missed rows (`REF2B_CENSUS_BLIND`). */
  | 'census-blind'
  /** The CI edge-coverage test does not show this seam's bespoke delete handling
   *  every inbound reference (`REF2B_EDGE_COVERED`). */
  | 'edge-uncovered'
  /** A compared delete left rows after the census this readiness stands on. */
  | 'live-diff'
  /** A compared delete could not be fully checked after that census. */
  | 'live-incomplete'
  /** Compare mode is off (`OPENWOP_DELETE_ENGINE_COMPARE=false`), so no delete
   *  is being compared: "no diff" would mean "nobody looked". */
  | 'live-unobserved'
  /** The bespoke delete does something the engine would not (`REF2B_BEHAVIOUR_CHANGE`). */
  | 'behaviour-change';

/** What a not-ready reason asks for. `blocked`: cannot pass until the code
 *  changes. `needs-action`: an operator can act. `waiting`: the next scan or
 *  compares settle it. */
export type Ref2bReasonKind = 'blocked' | 'needs-action' | 'waiting';

/** ONE table for Data Health's counts, the page's chip and the doctor's text. */
export const REF2B_REASON_KIND: Readonly<Record<Ref2bReasonCode, Ref2bReasonKind>> = {
  'census-blind': 'blocked',
  'census-polymorphic': 'blocked',
  'edge-uncovered': 'blocked',
  'behaviour-change': 'blocked',
  'census-orphans': 'needs-action',
  'census-sampled': 'needs-action',
  'census-unchecked': 'needs-action',
  'live-unobserved': 'needs-action',
  'census-missing': 'waiting',
  'census-not-read': 'waiting',
  'census-stale': 'waiting',
  'census-unverified': 'waiting',
  'live-diff': 'waiting',
  'live-incomplete': 'waiting',
};

/** A collection's overall state: `ready`, `ready-vacuous` (ADR 1235 A1), or the
 *  most blocking kind among its reasons. */
export function ref2bState(c: { ready: boolean; vacuous?: boolean; reasons: readonly { code: Ref2bReasonCode }[] }): 'ready' | 'ready-vacuous' | Ref2bReasonKind {
  if (c.ready) return 'ready';
  if (c.vacuous === true) return 'ready-vacuous';
  const kinds = new Set(c.reasons.map((r) => REF2B_REASON_KIND[r.code]));
  return kinds.has('blocked') ? 'blocked' : kinds.has('needs-action') ? 'needs-action' : 'waiting';
}

export interface Ref2bReason {
  code: Ref2bReasonCode;
  /** `source.field` of each reference the reason is about (empty for the
   *  collection-wide reasons). Collection and field names only, never an id. */
  references: string[];
}

export interface Ref2bCollectionReadiness {
  collection: string;
  /** All three parts of the bar hold. Part 2 (edge coverage) is read from
   *  `REF2B_EDGE_COVERED`, which CI pins; it is not measured on the install. */
  ready: boolean;
  /**
   * ADR 1235 A1 (EVB-1) — no reason holds it back, but no evidence from this
   * install says the delete handles a reference: no required reference's
   * clean read found rows (or none is required; a report from before
   * `cleanWithRows` existed counts as none). Ready on the CI edge coverage
   * alone. A complete compare is not evidence (it cannot tell rows removed from
   * rows never there). Never true
   * together with `ready`. The switch may use it only when the operator lists
   * the seam in `OPENWOP_DELETE_ENGINE_ACCEPT_VACUOUS` (`ref2bSwitchPermitted`).
   */
  vacuous: boolean;
  reasons: Ref2bReason[];
  census: {
    /** Inbound references the bar requires: every one that is not `keep`. */
    required: number;
    /** Of those, read in full, clean, verified and fresh. */
    clean: number;
    /** ADR 1235 A1 — of the clean ones, those whose clean read found rows
     *  (`OrphanScanReport.cleanWithRows`). */
    withRows: number;
    /** The oldest full clean read among them: the census this readiness stands
     *  on. Absent until every required reference has one. */
    at?: string;
  };
  /** Compares after `census.at` (all of them when there is no census yet). */
  live: { diffAfterCensus: boolean; incompleteAfterCensus: boolean };
}

export interface Ref2bReadiness {
  version: 1;
  at: string;
  censusMaxAgeHours: number;
  /** Part 2 of the bar cannot be MEASURED on a running install: it is the CI test
   *  `test/adr1188-ref2b-edge-coverage.test.ts`, whose result this build carries
   *  as `REF2B_EDGE_COVERED`. */
  edgeCoverage: { source: 'ci'; covered: readonly string[] };
  collections: Ref2bCollectionReadiness[];
  /** The collections with `ready: true`. */
  ready: string[];
  /** ADR 1235 A1 — the collections with `vacuous: true`. */
  vacuous: string[];
}

/** The last pass's verdict on one reference, when the stored report lists it
 *  (it lists every reference that was not clean). */
function lastVerdict(report: OrphanScanReport, ref: InboundReference): OrphanReferenceResult | undefined {
  return report.references.find((r) => r.source === ref.source && r.field === ref.field && r.target === ref.target && (r.valuePrefix ?? '') === (ref.valuePrefix ?? ''));
}

function censusReason(report: OrphanScanReport, ref: InboundReference, now: number): Ref2bReasonCode | null {
  if (ref.polymorphic) return 'census-polymorphic';
  const listed = lastVerdict(report, ref);
  if (listed) {
    if (listed.status === 'orphans') return 'census-orphans';
    if (listed.status === 'suspect' || listed.status === 'unchecked' || listed.status === 'unresolvable' || listed.status === 'unsupported' || listed.status === 'cross-tenant') return 'census-unchecked';
    if (listed.truncated || listed.skipped > 0) return 'census-sampled';
  }
  const key = referenceTrustKey(ref.source, ref.field, ref.target, ref.valuePrefix);
  const cleanAt = report.cleanAt?.[key];
  if (cleanAt === undefined) return 'census-not-read';
  // A timestamp that does not parse is no read on record (never "fresh": every
  // comparison with NaN is false, which would pass the age test).
  const readAt = Date.parse(cleanAt);
  if (!Number.isFinite(readAt)) return 'census-not-read';
  if (now - readAt > REF2B_CENSUS_MAX_AGE_MS) return 'census-stale';
  if (!(report.verified ?? []).includes(key)) return 'census-unverified';
  return null;
}

/**
 * The REF-2b bar (ADR 1188 P2, correction 2026-12-03): whether a seam's delete
 * path may be switched to the catalog engine, from evidence that exists now.
 * Pure: the catalog, the stored orphan report and the compare summary in, a
 * verdict per collection out.
 *
 *  1. CENSUS — every inbound reference that is not `keep` has a full clean read
 *     by the orphan scan no older than 48 hours (`OrphanScanReport.cleanAt`) and
 *     is `verified`. A row a bespoke delete ever missed is an orphan today, so a
 *     full clean read covers every past delete of that collection at once.
 *  2. EDGE COVERAGE — the seam is in `REF2B_EDGE_COVERED`, the list the CI
 *     edge-coverage test pins. Read here, measured only in CI. It applies to the
 *     seam collections; any other collection passed in is judged on 1 and 3.
 *  3. NO LIVE DIFF — no compare of the collection differed or stayed incomplete
 *     AFTER that census. A diff before it is covered by it (the rows it left
 *     would be orphans); the summary's lifetime counters never reset, so they
 *     cannot be the test. BEST-EFFORT between scans: a delete nobody compared
 *     (a skipped compare still held in memory, a collection with no delete yet)
 *     shows nothing here, and the next census is what covers it. With compare
 *     mode off (`compareEnabled: false`) nothing is observed at all, which
 *     reads `live-unobserved`, never ready.
 *
 * A seam in `REF2B_BEHAVIOUR_CHANGE` reads `behaviour-change` whatever the
 * evidence. Never throws: a timestamp that does not parse counts against ready.
 *
 * `keep` references are not required: a dangling id is allowed there by
 * declaration, and the engine never reads them.
 */
export function ref2bReadiness(
  entries: readonly CatalogEntryLike[], report: OrphanScanReport | null, summary: DeleteEngineSummary | null, now: number,
  /** `deleteEngineCompareEnabled()` of the install the evidence is from. Required:
   *  a default would let "nobody looked" pass as "no diff". */
  compareEnabled: boolean,
  collections: readonly string[] = REF2B_SEAM_COLLECTIONS,
): Ref2bReadiness {
  const reverse = buildReverseIndex(entries);
  const out: Ref2bCollectionReadiness[] = collections.map((collection) => {
    const required = (reverse.get(collection) ?? []).filter((r) => r.onDelete !== 'keep');
    const byCode = new Map<Ref2bReasonCode, string[]>();
    const add = (code: Ref2bReasonCode, ref?: InboundReference): void => {
      const list = byCode.get(code) ?? [];
      if (ref) list.push(`${ref.source}.${ref.field}`);
      byCode.set(code, list);
    };
    let clean = 0;
    let withRows = 0;
    let oldest: number | undefined;
    const withRowsList: unknown = report?.cleanWithRows;
    const hadRows = new Set(Array.isArray(withRowsList) ? withRowsList.filter((k): k is string => typeof k === 'string') : []);
    if (report === null) {
      if (required.length > 0) add('census-missing');
    } else {
      for (const ref of required) {
        const why = censusReason(report, ref, now);
        if (why !== null) { add(why, ref); continue; }
        clean += 1;
        const key = referenceTrustKey(ref.source, ref.field, ref.target, ref.valuePrefix);
        if (hadRows.has(key)) withRows += 1;
        // Finite: `censusReason` returned null, so the entry exists and parses.
        const at = Date.parse(report.cleanAt?.[key] ?? '');
        oldest = oldest === undefined ? at : Math.min(oldest, at);
      }
    }
    if (collection in REF2B_CENSUS_BLIND && required.length > 0) add('census-blind');
    const censusOk = clean === required.length && !byCode.has('census-blind');
    // With no whole census to stand on, any diff or incomplete compare counts.
    const since = censusOk && oldest !== undefined ? oldest : Number.NEGATIVE_INFINITY;
    const w = summary?.byCollection[collection];
    // A stamp that does not parse counts as AFTER the census (NaN > x is false,
    // which would hide the diff). So does a missing one (EVB-2): the count says a
    // diff or incomplete compare was recorded, and with no time on it nothing
    // shows it came before the census.
    const after = (iso: string | undefined): boolean => {
      if (iso === undefined) return true;
      const at = Date.parse(iso);
      return !Number.isFinite(at) || at > since;
    };
    const diffAfterCensus = w !== undefined && w.withDiff > 0 && after(w.lastDiffAt);
    const incompleteAfterCensus = w !== undefined && w.incomplete > 0 && after(w.lastIncompleteAt);
    if (REF2B_SEAM_COLLECTIONS.includes(collection) && !REF2B_EDGE_COVERED.includes(collection)) add('edge-uncovered');
    if (collection in REF2B_BEHAVIOUR_CHANGE) add('behaviour-change');
    if (diffAfterCensus) add('live-diff');
    if (incompleteAfterCensus) add('live-incomplete');
    if (!compareEnabled) add('live-unobserved');
    const passes = byCode.size === 0;
    // ADR 1235 A1 (review): only a clean read WITH rows is evidence. A complete
    // compare is not: it shows nothing points at the deleted id afterwards, which
    // an empty source shows too, so it cannot tell "removed" from "never there".
    const evidenced = withRows > 0;
    return {
      collection,
      ready: passes && evidenced,
      vacuous: passes && !evidenced,
      reasons: [...byCode.entries()].map(([code, references]) => ({ code, references })),
      census: { required: required.length, clean, withRows, ...(censusOk && oldest !== undefined && Number.isFinite(oldest) ? { at: new Date(oldest).toISOString() } : {}) },
      live: { diffAfterCensus, incompleteAfterCensus },
    };
  });
  return {
    version: 1, at: new Date(Number.isFinite(now) ? now : Date.now()).toISOString(), censusMaxAgeHours: REF2B_CENSUS_MAX_AGE_MS / 3_600_000, edgeCoverage: { source: 'ci', covered: REF2B_EDGE_COVERED },
    collections: out, ready: out.filter((c) => c.ready).map((c) => c.collection), vacuous: out.filter((c) => c.vacuous).map((c) => c.collection),
  };
}

/** ADR 1235 A1 — the seams the operator accepts as `ready-vacuous` for the
 *  switch: `OPENWOP_DELETE_ENGINE_ACCEPT_VACUOUS=<collection>[,<collection>…]`. */
export function acceptedVacuousSeams(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  return new Set((env.OPENWOP_DELETE_ENGINE_ACCEPT_VACUOUS ?? '').split(',').map((x) => x.trim()).filter((x) => x.length > 0));
}

/**
 * ADR 1235 A1 / ADR 1188 P2 switch rule: a seam's delete may move to the engine
 * when it reads `ready`, or `ready-vacuous` AND the operator listed it in
 * `OPENWOP_DELETE_ENGINE_ACCEPT_VACUOUS` (the evidence is then the CI edge
 * coverage alone, and the operator has said so). The P2 switch PR calls this;
 * nothing switches on it yet.
 */
export function ref2bSwitchPermitted(c: Pick<Ref2bCollectionReadiness, 'collection' | 'ready' | 'vacuous'>, env: NodeJS.ProcessEnv = process.env): boolean {
  return c.ready || (c.vacuous && acceptedVacuousSeams(env).has(c.collection));
}

/**
 * ADR 1235 A3 (EVB-6) — the seams whose delete already runs through the engine.
 * EMPTY until the P2 switch PR makes a delete path honour
 * `OPENWOP_DELETE_ENGINE_OWNS` (ADR 1188 correction); that PR replaces this
 * with the parsed flag. Reading the flag before any path honours it would report
 * a switch that did not happen.
 */
export const DELETE_ENGINE_SWITCHED_SEAMS: readonly string[] = [];

/** ADR 1235 A3 — the reasons that are evidence a switched delete went wrong. */
export const REF2B_REGRESSION_CODES: ReadonlySet<Ref2bReasonCode> = new Set<Ref2bReasonCode>(['census-orphans', 'census-unchecked', 'live-diff', 'live-incomplete']);

/** One switched seam that no longer meets the bar (ADR 1235 A3). */
export interface Ref2bOwnedRegression {
  collection: string;
  /** The reasons, as in the readiness (codes and `source.field` names, never ids). */
  reasons: Ref2bReason[];
}

/**
 * ADR 1235 A3 — after a seam switches, a regression of its evidence is the
 * mismatch signal: the nightly census shows orphans or loses a clean read
 * (signal 2), or a compare of the engine's own delete reports `missed` or
 * `incomplete`, an EXECUTION check (signal 3, `live-diff` / `live-incomplete`).
 * Each switched seam the switch rule no longer permits is returned. There is no
 * automatic revert: the response is to turn the seam's flag off.
 */
export function ref2bOwnedRegressions(readiness: Ref2bReadiness, switched: readonly string[], env: NodeJS.ProcessEnv = process.env): Ref2bOwnedRegression[] {
  // Review: a regression is EVIDENCE that the switched delete went wrong:
  // orphans or unreadable references in the census (signal 2), or a compare of
  // the engine's own delete that differed or could not finish (signal 3). A scan
  // that has not run or is stale, compare mode off, or a seam that only went
  // ready-vacuous is not: it says "not known", and turning the flag off would
  // answer a missing scan with a change.
  return readiness.collections
    .filter((c) => switched.includes(c.collection) && !ref2bSwitchPermitted(c, env))
    .map((c) => ({ collection: c.collection, reasons: c.reasons.filter((r) => REF2B_REGRESSION_CODES.has(r.code)) }))
    .filter((r) => r.reasons.length > 0);
}

/** ADR 1235 A3 — log each regression once per call as
 *  `delete_engine_owned_regressed` (collection and reference names, never ids). */
export function logOwnedRegressions(regressions: readonly Ref2bOwnedRegression[]): void {
  for (const r of regressions) {
    log.warn('delete_engine_owned_regressed', {
      collection: r.collection,
      reasons: r.reasons.map((x) => x.code),
      references: [...new Set(r.reasons.flatMap((x) => x.references))],
      action: `turn ${r.collection} off in OPENWOP_DELETE_ENGINE_OWNS`,
    });
  }
}

/** `ref2bReadiness` over the live catalog, the two stored rows and this
 *  process's compare switch. An orphan report that cannot be read counts as
 *  missing (never as clean). Data Health builds the same verdict from the rows
 *  it has already read; this is the one-call form for a caller that has not. */
export async function readRef2bReadiness(
  storage: Storage, now: number = Date.now(), entries: readonly CatalogEntryLike[] = buildDataCatalog().entries, env: NodeJS.ProcessEnv = process.env,
): Promise<Ref2bReadiness> {
  const report = await readLastOrphanReport(storage).catch(() => null);
  return ref2bReadiness(entries, report, await readDeleteEngineSummary(storage), now, deleteEngineCompareEnabled(env));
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
  if (c.firstAt === undefined) next.firstAt = nowIso; // DEL-2; DEL-N5: also a pre-firstAt row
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
/** Skips a fold has taken off `pendingSkips` and not yet written (shutdown log). */
let foldingSkips = 0;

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

/** `r`: a compare, `null` for one skip, or `'skips-only'` to fold just the held skips (DEL-N3). */
function fold(prior: DeleteEngineSummary | null, r: DeleteCompareResult | null | 'skips-only', nowIso: string, skips: ReadonlyMap<string, number> = new Map()): DeleteEngineSummary {
  const s: DeleteEngineSummary = prior
    ? { ...prior, byCollection: { ...prior.byCollection }, byReference: { ...prior.byReference } }
    : { version: 1, since: nowIso, updatedAt: nowIso, skipped: 0, withUnverified: 0, ...EMPTY_WINDOW, byCollection: {}, byReference: {} };
  s.updatedAt = nowIso;
  foldSkips(s, skips, nowIso);
  if (r === 'skips-only') return s;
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
  await foldIntoSummary(storage, r, now);
}

/** DEL-N3 — fold the held skips with no compare to carry them. Called when the
 *  last in-flight compare settles and on shutdown, so a scale-down or a deploy
 *  does not take them with the instance (the bar would overstate coverage).
 *  No-op when nothing is held. Never throws. */
export async function flushHeldDeleteEngineSkips(storage?: Storage, now: number = Date.now()): Promise<void> {
  if (pendingSkips.size === 0) return;
  let s: Storage | undefined = storage;
  if (s === undefined) {
    if (!isHostExtPersistenceInitialized()) return;
    try { s = hostExtStorage(); } catch { return; }
  }
  const target = s;
  // Review M2 — a host job of its own, like the compare (W3WF-2): the drain
  // trigger runs in the settling request's async context, and the global
  // summary key must not be written under that request's tenant scope.
  try { await runUnderWorkerContract(() => foldIntoSummary(target, 'skips-only', now), { job: 'delete-engine-skip-flush' }); } catch (err) {
    log.warn('delete_engine_held_skips_flush_failed', { held: pendingSkips.size, error: err instanceof Error ? err.message : String(err) });
  }
}

async function foldIntoSummary(storage: Storage, r: DeleteCompareResult | null | 'skips-only', now: number): Promise<void> {
  // DEL-N4 — snapshot AND take the held skips before the CAS loop, so two
  // concurrent folds cannot both count the same skips. A lost CAS puts them back.
  const skips = new Map(pendingSkips);
  pendingSkips.clear();
  let taken = 0;
  for (const n of skips.values()) taken += n;
  foldingSkips += taken;
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const raw = await storage.kvGet(DELETE_ENGINE_SUMMARY_KEY);
      const prior = raw === null ? null : parseSummary(raw); // unreadable: rebuilt below
      const next = JSON.stringify(fold(prior, r, new Date(now).toISOString(), skips));
      if ((await storage.kvCompareAndSwap(DELETE_ENGINE_SUMMARY_KEY, raw, next)).swapped) return;
    }
  } catch (err) {
    // A storage error must not drop what was held. If the CAS did commit and only
    // the reply was lost, the next fold counts these skips twice: that overstates
    // `skipped` (less coverage claimed), never the evidence.
    restoreSkips(skips);
    throw err;
  } finally {
    foldingSkips -= taken;
  }
  // DEL-9 — three lost CAS rounds: the count is lost (the held skips are not:
  // they go back on the tally for the next fold).
  restoreSkips(skips);
  log.warn('delete_engine_summary_cas_lost', { collection: r !== null && r !== 'skips-only' ? r.collection : null, attempts: 3 });
}

function restoreSkips(skips: ReadonlyMap<string, number>): void {
  for (const [k, n] of skips) pendingSkips.set(k, (pendingSkips.get(k) ?? 0) + n);
}

/** DEL-3 — what an in-flight skip or a thrown compare adds: one in-memory
 *  count, no write. Exported for the tests and the doctor. */
export function pendingDeleteEngineSkips(): ReadonlyMap<string, number> {
  return new Map(pendingSkips);
}

/** Test seam: hold one skip, as a skipped or thrown compare would. */
export function __holdDeleteEngineSkip(collection: string): void {
  notePendingSkip(collection);
}

/** Test seam. */
export function __resetPendingDeleteEngineSkips(): void {
  pendingSkips.clear();
  foldingSkips = 0;
}

// ── the one call every bespoke delete seam makes ──────────────────────────────

let workflowCatalog: OrphanScanWorkflowCatalog | undefined;
/** Boot wiring: the runtime workflow catalog, so a host-pinned workflow id counts as live. */
export function configureDeleteEngine(opts: { workflowCatalog?: OrphanScanWorkflowCatalog }): void {
  workflowCatalog = opts.workflowCatalog;
}

const inFlight = new Set<Promise<void>>();
/** DEL-N3 — the one held-skip flush running, if any. */
let heldFlush: Promise<void> | null = null;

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
  }, { job: 'delete-engine-compare' }).finally(() => {
    inFlight.delete(p);
    // DEL-N3 — the burst is over: fold what it held now, not at some later
    // compare this instance may never run.
    // Tracked apart from `inFlight` so it never takes a compare's slot.
    if (inFlight.size === 0 && pendingSkips.size > 0 && heldFlush === null) {
      heldFlush = flushHeldDeleteEngineSkips(storage).finally(() => { heldFlush = null; });
    }
  });
  inFlight.add(p);
}

setEntityDeletedListener(runDeleteCompare);

/** DEL-N3 (review M1) — shutdown: wait for the compares and the held-skip flush
 *  already running, then fold whatever they left held. A plain flush at SIGTERM
 *  would find `pendingSkips` empty while a drain flush holds them, return, and
 *  let the pool close under that flush. The caller bounds this with a timer.
 *  Never throws. */
export async function drainDeleteEngineForShutdown(now: number = Date.now()): Promise<void> {
  while (inFlight.size > 0 || heldFlush !== null) await Promise.allSettled([...inFlight, ...(heldFlush ? [heldFlush] : [])]);
  await flushHeldDeleteEngineSkips(undefined, now);
}

/** Shutdown: {@link drainDeleteEngineForShutdown} bounded by `capMs`. When the
 *  cap wins, the skips still held or mid-fold leave with the instance, so the
 *  count is logged (`delete_engine_shutdown_cap_hit`) instead of vanishing
 *  silently. A drain that rejects is logged the same way
 *  (`delete_engine_shutdown_drain_failed`, with the error) and reported as
 *  `failed`, never as `drained`. Returns what happened. Never throws.
 *  `drain` is a test seam; production passes nothing. */
export async function drainDeleteEngineWithin(
  capMs: number,
  now: number = Date.now(),
  drain: (now: number) => Promise<void> = drainDeleteEngineForShutdown,
): Promise<{ outcome: 'drained' | 'capped' | 'failed'; heldSkips: number }> {
  let timer: NodeJS.Timeout | undefined;
  const cap = new Promise<{ kind: 'capped' }>((resolve) => { timer = setTimeout(() => resolve({ kind: 'capped' }), capMs); timer.unref(); });
  const settled = await Promise.race([
    drain(now).then(
      () => ({ kind: 'drained' as const }),
      (err: unknown) => ({ kind: 'failed' as const, error: err instanceof Error ? err.message : String(err) }),
    ),
    cap,
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (settled.kind === 'drained') return { outcome: 'drained', heldSkips: 0 };
  let heldSkips = foldingSkips;
  for (const n of pendingSkips.values()) heldSkips += n;
  const fields = { capMs, heldSkips, inFlight: inFlight.size, flushRunning: heldFlush !== null };
  if (settled.kind === 'failed') {
    log.warn('delete_engine_shutdown_drain_failed', { ...fields, error: settled.error });
    return { outcome: 'failed', heldSkips };
  }
  countAlertLogEvent('delete_engine_shutdown_cap_hit');
  log.warn('delete_engine_shutdown_cap_hit', fields);
  return { outcome: 'capped', heldSkips };
}

/** Test seam: wait for every background compare started so far. */
export async function __drainDeleteEngineCompares(): Promise<void> {
  while (inFlight.size > 0 || heldFlush !== null) await Promise.allSettled([...inFlight, ...(heldFlush ? [heldFlush] : [])]);
}
