/**
 * ADR 1235 A1 (EVB-1) and A3 (EVB-6) — the REF-2b bar's words must be exact,
 * because the verdict will gate an irreversible switch.
 *
 * WHY THIS EXISTS. An empty source is a whole clean read: nothing can point at a
 * deleted record, so it is right that it does not block. But it is no evidence
 * that a delete handles the reference. Before A1, an install whose sources were
 * all empty and that never compared a delete read `ready`. Now:
 *
 *  1. a seam none of whose clean reads found rows reads `ready-vacuous`, never
 *     `ready`;
 *  2. one clean read WITH rows makes it `ready`; a complete compare does not
 *     (review: it cannot tell rows removed from rows never there), and a
 *     missing or corrupt `cleanWithRows` list reads as no evidence;
 *  3. the stored `cleanWithRows` list follows the reads: rows going away drop
 *     the key, a reference the pass did not reach keeps it while its `cleanAt`
 *     entry stands, and it is never wider than `cleanAt`;
 *  4. the switch rule: `ready`, or `ready-vacuous` plus the operator's
 *     `OPENWOP_DELETE_ENGINE_ACCEPT_VACUOUS` list;
 *  5. (A3) a switched seam that no longer meets the bar is a regression: Data
 *     Health turns the delete-engine check to attention (`owned-regressed`),
 *     names the flag to turn off, marks the seam, and logs
 *     `delete_engine_owned_regressed` with names only; an unswitched seam in
 *     the same state is not one, nor is a switched seam that only went vacuous,
 *     nor one whose census is only missing or stale (not known is not wrong).
 *
 * Sabotage witnesses: `ready: passes` (dropping the evidence term) reds 1, 2
 * and 5; `mergeCleanWithRows` listing an empty read reds 2 and 3;
 * `ref2bSwitchPermitted` ignoring the env list (or accepting any vacuous seam)
 * reds 4; alarming on any reason (not only REF2B_REGRESSION_CODES) reds 5.
 */
import { describe, expect, it, vi } from 'vitest';

const warns: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
vi.mock('../src/observability/logger.js', async (orig) => {
  const actual = await orig<typeof import('../src/observability/logger.js')>();
  return {
    ...actual,
    createLogger: (component: string) => {
      const real = actual.createLogger(component);
      return { ...real, warn: (msg: string, fields?: Record<string, unknown>) => { warns.push({ msg, fields }); real.warn(msg, fields); } };
    },
  };
});

import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { CollectionDeclaration, ReferenceDeclaration } from '../src/host/dataCatalog.js';
import {
  mergeCleanAt, mergeCleanWithRows, readLastOrphanReport, referenceTrustKey, runOrphanScanOnce, ORPHAN_SCAN_REPORT_KEY,
  type CatalogEntryLike, type OrphanReferenceResult, type OrphanScanReport,
} from '../src/host/orphanScan.js';
import {
  buildReverseIndex, ref2bReadiness, ref2bState, ref2bSwitchPermitted, ref2bOwnedRegressions, acceptedVacuousSeams, recordDeleteCompare, readDeleteEngineSummary,
  type DeleteCompareResult, type Ref2bCollectionReadiness, type Ref2bReadiness,
} from '../src/host/deleteEngine.js';
import { buildDataHealthReport } from '../src/features/data-health/service.js';
import { buildDataCatalog } from '../src/host/dataCatalog.js';

const T = 'tenant-a';
const DAY = 86_400_000;
const HOUR = 3_600_000;
const SCAN_AT = 20_500 * DAY + 12 * HOUR;

const decl = (references: ReferenceDeclaration[] = []): CollectionDeclaration => ({
  owner: 'test', description: 'a test store', tenantKey: 'field', pii: [], erasure: 'not-subject-keyed',
  retention: { kind: 'operational', days: 30 }, references,
});

/** `v:parent` has two cascade sources; `v:lone` has one. */
const entries: CatalogEntryLike[] = [
  { namespace: 'v:parent', declaration: decl() },
  { namespace: 'v:line', declaration: decl([{ field: 'parentId', target: 'v:parent', onDelete: 'cascade' }]) },
  { namespace: 'v:note', declaration: decl([{ field: 'parentId', target: 'v:parent', onDelete: 'cascade' }]) },
];
const COLLECTIONS = ['v:parent'];
const LINE = referenceTrustKey('v:line', 'parentId', 'v:parent');
const NOTE = referenceTrustKey('v:note', 'parentId', 'v:parent');

const put = (s: Storage, ns: string, id: string, row: Record<string, unknown>): Promise<void> => s.kvSet(`hostext:${ns}:${id}`, JSON.stringify(row));
const nightly = (s: Storage, at: number): Promise<OrphanScanReport | null> => runOrphanScanOnce(s, at, { entries });
const of = (r: Ref2bReadiness, c: string): Ref2bCollectionReadiness => {
  const hit = r.collections.find((x) => x.collection === c);
  if (!hit) throw new Error(`no readiness for ${c}`);
  return hit;
};
async function readiness(s: Storage, now: number): Promise<Ref2bReadiness> {
  return ref2bReadiness(entries, await readLastOrphanReport(s), await readDeleteEngineSummary(s), now, true, COLLECTIONS);
}
const compare = (collection: string): DeleteCompareResult => ({
  version: 1, collection, id: 'x', target: 'gone', complete: true, orphanReport: 'ok', references: [],
  totals: { references: 2, diffs: 0, missed: 0, refuseViolated: 0, kept: 0, ambiguous: 0, suspect: 0, notReached: 0, incomplete: 0, unverified: 0, reads: 1 },
});

describe('ADR 1235 A1 — ready-vacuous', () => {
  it('1. every clean read empty and no compare: ready-vacuous, never ready', async () => {
    const s = await openStorage('memory://');
    await put(s, 'v:parent', 'p1', { tenantId: T, id: 'p1' });
    await nightly(s, SCAN_AT);
    const stored = await readLastOrphanReport(s);
    expect(stored?.cleanWithRows).toEqual([]);
    expect(Object.keys(stored?.cleanAt ?? {}).sort()).toEqual([LINE, NOTE].sort());
    const r = await readiness(s, SCAN_AT + HOUR);
    expect(of(r, 'v:parent')).toMatchObject({ ready: false, vacuous: true, reasons: [], census: { required: 2, clean: 2, withRows: 0 } });
    expect(ref2bState(of(r, 'v:parent'))).toBe('ready-vacuous');
    expect(r.ready).toEqual([]);
    expect(r.vacuous).toEqual(['v:parent']);
    await s.close();
  });

  it('2. one clean read with rows is evidence; a complete compare is not; a missing or corrupt list is no evidence', async () => {
    const s = await openStorage('memory://');
    await put(s, 'v:parent', 'p1', { tenantId: T, id: 'p1' });
    await nightly(s, SCAN_AT);
    // A complete compare after the census proves nothing about an empty source.
    await recordDeleteCompare(s, compare('v:parent'), SCAN_AT + HOUR);
    expect(of(await readiness(s, SCAN_AT + 2 * HOUR), 'v:parent')).toMatchObject({ ready: false, vacuous: true });

    // Rows on one reference make it ready.
    const s2 = await openStorage('memory://');
    await put(s2, 'v:parent', 'p1', { tenantId: T, id: 'p1' });
    await put(s2, 'v:line', 'l1', { tenantId: T, parentId: 'p1' });
    await nightly(s2, SCAN_AT);
    const stored = await readLastOrphanReport(s2);
    expect(stored?.cleanWithRows).toEqual([LINE]);
    expect(of(await readiness(s2, SCAN_AT + HOUR), 'v:parent')).toMatchObject({ ready: true, vacuous: false, census: { withRows: 1 } });
    if (!stored) throw new Error('no report');
    // A report from before the list existed, or with a corrupt value, is no evidence and never throws.
    const { cleanWithRows: _dropped, ...older } = stored;
    expect(_dropped).toEqual([LINE]);
    expect(of(ref2bReadiness(entries, older, null, SCAN_AT + HOUR, true, COLLECTIONS), 'v:parent').vacuous).toBe(true);
    const corrupt = JSON.parse(JSON.stringify({ ...stored, cleanWithRows: { not: 'an array' } })) as OrphanScanReport;
    expect(of(ref2bReadiness(entries, corrupt, null, SCAN_AT + HOUR, true, COLLECTIONS), 'v:parent').vacuous).toBe(true);
    expect(mergeCleanWithRows(corrupt, { ...stored, references: [] }, stored.cleanAt ?? {})).toEqual([]);
    await s.close();
    await s2.close();
  });

  it('3. the stored cleanWithRows list follows the reads and never outgrows cleanAt', () => {
    const at = new Date(SCAN_AT).toISOString();
    const ref = (field: string, source: string, over: Partial<OrphanReferenceResult>): OrphanReferenceResult => ({
      source, field, target: 'v:parent', onDelete: 'cascade', status: 'clean', scanned: 0, checked: 0, found: 0, orphans: 0, skipped: 0, truncated: false, dangling: 0, crossTenant: 0, sampleIds: [], ...over,
    });
    const base = (refs: OrphanReferenceResult[], generatedAt = at): OrphanScanReport => ({
      version: 1, generatedAt, rowsPerSource: 2000, needsRowKey: [], references: refs,
      totals: { references: refs.length, resolvable: refs.length, unresolvable: 0, unsupported: 0, rowsRead: 0, orphans: 0, referencesWithOrphans: 0, keptDangling: 0, crossTenant: 0, suspect: 0, truncated: 0 },
    });
    // Pass 1: both read with rows.
    const rows = { status: 'clean' as const, scanned: 3, checked: 3, found: 3 };
    const p1 = base([ref('parentId', 'v:line', rows), ref('parentId', 'v:note', rows)]);
    const c1 = mergeCleanAt(null, p1);
    const w1 = mergeCleanWithRows(null, p1, c1);
    expect(w1).toEqual([LINE, NOTE].sort());
    const prior1: OrphanScanReport = { ...p1, cleanAt: c1, cleanWithRows: w1 };
    // Pass 2 reaches only v:line, which is now empty: its key leaves; v:note's stays.
    const p2 = base([ref('parentId', 'v:line', { status: 'no-rows' })], new Date(SCAN_AT + DAY).toISOString());
    const c2 = mergeCleanAt(prior1, p2);
    expect(mergeCleanWithRows(prior1, p2, c2)).toEqual([NOTE]);
    // A dirty read drops both its cleanAt entry and its cleanWithRows entry.
    const p3 = base([ref('parentId', 'v:note', { status: 'orphans', scanned: 1, checked: 1, orphans: 1 })], new Date(SCAN_AT + DAY).toISOString());
    const c3 = mergeCleanAt(prior1, p3);
    expect(mergeCleanWithRows(prior1, p3, c3)).toEqual([LINE]);
    // A prior key with no cleanAt entry is dropped.
    expect(mergeCleanWithRows({ ...prior1, cleanWithRows: [...w1, 'v2|stray'] }, base([]), c1)).toEqual(w1);
  });

  it('4. the switch rule: ready, or ready-vacuous on the operator list only', () => {
    const vac = { collection: 'v:parent', ready: false, vacuous: true };
    expect(ref2bSwitchPermitted({ collection: 'v:parent', ready: true, vacuous: false }, {})).toBe(true);
    expect(ref2bSwitchPermitted(vac, {})).toBe(false);
    expect(ref2bSwitchPermitted(vac, { OPENWOP_DELETE_ENGINE_ACCEPT_VACUOUS: 'crm:contact' })).toBe(false);
    expect(ref2bSwitchPermitted(vac, { OPENWOP_DELETE_ENGINE_ACCEPT_VACUOUS: ' crm:contact , v:parent ' })).toBe(true);
    // The list does not lift a seam that is not ready at all.
    expect(ref2bSwitchPermitted({ collection: 'v:parent', ready: false, vacuous: false }, { OPENWOP_DELETE_ENGINE_ACCEPT_VACUOUS: 'v:parent' })).toBe(false);
    expect([...acceptedVacuousSeams({ OPENWOP_DELETE_ENGINE_ACCEPT_VACUOUS: ',,a,' })]).toEqual(['a']);
  });
});

describe('ADR 1235 A3 — a switched seam that regresses', () => {
  it('5. raises attention on Data Health, names the flag, and logs names only; an unswitched seam does not', async () => {
    const s = await openStorage('memory://');
    // Not known is not wrong: no orphan report (census-missing) is no regression.
    const unknown = ref2bReadiness(entries, null, null, SCAN_AT, true, COLLECTIONS);
    expect(ref2bOwnedRegressions(unknown, ['v:parent'], {})).toEqual([]);
    // Orphans in the census are: the reason is kept, the "waiting" ones dropped.
    const at = new Date(SCAN_AT).toISOString();
    const orphaned: OrphanScanReport = {
      version: 1, generatedAt: at, rowsPerSource: 2000, needsRowKey: [], verified: [LINE, NOTE], cleanAt: { [NOTE]: at }, cleanWithRows: [NOTE],
      references: [{ source: 'v:line', field: 'parentId', target: 'v:parent', onDelete: 'cascade', status: 'orphans', scanned: 2, checked: 2, found: 1, orphans: 1, skipped: 0, truncated: false, dangling: 0, crossTenant: 0, sampleIds: [] }],
      totals: { references: 2, resolvable: 2, unresolvable: 0, unsupported: 0, rowsRead: 2, orphans: 1, referencesWithOrphans: 1, keptDangling: 0, crossTenant: 0, suspect: 0, truncated: 0 },
    };
    const wrong = ref2bReadiness(entries, orphaned, null, SCAN_AT + HOUR, true, COLLECTIONS);
    expect(ref2bOwnedRegressions(wrong, ['v:parent'], {})).toEqual([{ collection: 'v:parent', reasons: [{ code: 'census-orphans', references: ['v:line.parentId'] }] }]);
    expect(ref2bOwnedRegressions(wrong, [], {})).toEqual([]);
    // A switched seam that only went vacuous has no reason against it: not a regression.
    const vacuousNow = ref2bReadiness(entries.slice(0, 1), null, null, SCAN_AT, true, COLLECTIONS);
    expect(of(vacuousNow, 'v:parent').vacuous).toBe(true);
    expect(ref2bOwnedRegressions(vacuousNow, ['v:parent'], {})).toEqual([]);

    // Through Data Health, against a real seam whose stored census shows orphans.
    const ref = (buildReverseIndex(buildDataCatalog().entries).get('roster') ?? []).find((r) => r.onDelete !== 'keep' && !r.polymorphic);
    if (!ref) throw new Error('roster has no required reference');
    await s.kvSet(ORPHAN_SCAN_REPORT_KEY, JSON.stringify({
      ...orphaned, verified: [], cleanAt: {}, cleanWithRows: [],
      references: [{ ...orphaned.references[0], source: ref.source, field: ref.field, target: 'roster', ...(ref.valuePrefix ? { valuePrefix: ref.valuePrefix } : {}) }],
    }));
    warns.length = 0;
    const report = await buildDataHealthReport({ storage: s, env: {}, now: () => new Date(SCAN_AT + HOUR), deleteEngineSwitched: ['roster'] });
    const check = report.checks.find((c) => c.id === 'delete-engine');
    expect(check).toMatchObject({ status: 'attention', code: 'owned-regressed', params: { regressed: 1 } });
    expect(check?.action).toContain('OPENWOP_DELETE_ENGINE_OWNS');
    expect(check?.seams?.filter((x) => x.regressed).map((x) => x.collection)).toEqual(['roster']);
    const line = warns.find((w) => w.msg === 'delete_engine_owned_regressed');
    expect(line?.fields).toMatchObject({ collection: 'roster', reasons: ['census-orphans'], references: [`${ref.source}.${ref.field}`] });
    expect(JSON.stringify(line?.fields)).not.toMatch(/tenant-|"id"/);
    const plain = (await buildDataHealthReport({ storage: s, env: {}, now: () => new Date(SCAN_AT) })).checks.find((c) => c.id === 'delete-engine');
    expect(plain).toMatchObject({ status: 'info', code: 'not-run' });
    // A switched seam with only "waiting" reasons (no report) is not alarmed.
    await s.kvDelete(ORPHAN_SCAN_REPORT_KEY);
    const quiet = (await buildDataHealthReport({ storage: s, env: {}, now: () => new Date(SCAN_AT), deleteEngineSwitched: ['roster'] })).checks.find((c) => c.id === 'delete-engine');
    expect(quiet).toMatchObject({ status: 'info', code: 'not-run' });
    await s.close();
  });
});
