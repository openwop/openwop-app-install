/**
 * ADR 1188 P2 / REF-2b — the EVIDENCE bar that replaced "14 days of clean
 * compares" (correction 2026-12-03, user direction).
 *
 * WHY THIS EXISTS. A seam's delete path may move to the catalog engine once
 * (1) the orphan scan's census has read every non-`keep` reference to the
 * collection in full, found it clean, within 48 hours, and the reference is
 * `verified`; and (3) no compare since that census differed or stayed
 * incomplete. (Part 2, edge coverage, is the CI test
 * `adr1188-ref2b-edge-coverage.test.ts`.) The bar must be met by evidence that
 * exists now, and must never read ready on a scan that did not look.
 *
 * Red when: a collection reads ready with no orphan report (1); the real nightly
 * pass does not store the census, or a `keep` reference blocks (2); a row a
 * delete missed does not block, or does not name its reference (3); a census
 * older than 48 hours counts (4); a sampled read, a reference no row uses, or a
 * polymorphic reference counts as clean (5); the census map forgets a reference
 * the pass did not reach, keeps one the pass found dirty, or keeps one for ever
 * (6); a diff or incomplete compare AFTER the census does not block, or one
 * BEFORE it does (7); a census-blind collection reads ready (8); a seam the CI
 * edge-coverage test does not show covered reads ready (8b); Data Health stops
 * carrying the readiness (9).
 *
 * Review fixes (2026-12-03). Red when: a source that was empty and then holds
 * rows with no id to check keeps `verified` or renews its clean read (10, DEL-12);
 * "no live diff" passes with compare mode off (11); a timestamp that does not
 * parse reads fresh, hides a diff, or throws and takes Data Health down (12); a
 * seam whose bespoke delete behaves differently from the engine reads ready
 * (13); Data Health says a seam no scan can clear is "waiting for the scan", or
 * stops sending the per-seam result as structured data (14).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

// The orphan scan's capped-list warning is asserted (orphan_scan_list_capped).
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
  censusCleanRead, mergeCleanAt, readLastOrphanReport, referenceTrustKey, runOrphanScanOnce, ORPHAN_SCAN_REPORT_KEY,
  type CatalogEntryLike, type OrphanReferenceResult, type OrphanScanReport,
} from '../src/host/orphanScan.js';
import {
  buildReverseIndex, ref2bReadiness, ref2bState, readRef2bReadiness, recordDeleteCompare, readDeleteEngineSummary,
  REF2B_BEHAVIOUR_CHANGE, REF2B_CENSUS_BLIND, REF2B_CENSUS_MAX_AGE_MS, REF2B_EDGE_COVERED, REF2B_REASON_KIND, REF2B_SEAM_COLLECTIONS,
  type DeleteCompareResult, type DeleteEngineSummary, type Ref2bCollectionReadiness, type Ref2bReadiness,
} from '../src/host/deleteEngine.js';
import { buildDataHealthReport, censusBuckets, type DataHealthSeam } from '../src/features/data-health/service.js';
import { buildDataCatalog } from '../src/host/dataCatalog.js';
// Case (14) reads the live data catalog, which holds only the declarations of the
// modules this file loads. It used to get the CRM and commerce declarations
// (including the required references to `crm:contact`) by accident, through
// data-health → host/appVersion → host/appMigrations, which imported crm and
// commerce migration bodies. ADR 1241 S4 (#6746) moved those bodies into their
// features, so the host no longer imports them; load the same modules explicitly.
import '../src/features/crm/entities/companies.js';
import '../src/features/crm/entities/deals.js';
import '../src/features/commerce/commerceService.js';

const T = 'tenant-a';
const DAY = 86_400_000;
const HOUR = 3_600_000;
/** A fixed scan time, mid-day so `+ 49 h` and `- 1 h` stay unambiguous. */
const SCAN_AT = 20_500 * DAY + 12 * HOUR;

const decl = (tenantKey: CollectionDeclaration['tenantKey'], references: ReferenceDeclaration[] = []): CollectionDeclaration => ({
  owner: 'test', description: 'a test store', tenantKey, pii: [], erasure: 'not-subject-keyed',
  retention: { kind: 'operational', days: 30 }, references,
});

/** `r2:parent` with a cascade, an unlink, a refuse and a keep reference; a
 *  second target with a polymorphic and an unused reference. */
const entries: CatalogEntryLike[] = [
  { namespace: 'r2:parent', declaration: decl('field') },
  { namespace: 'r2:line', declaration: decl('field', [{ field: 'parentId', target: 'r2:parent', onDelete: 'cascade' }]) },
  { namespace: 'r2:tagging', declaration: decl('field', [{ field: 'parentIds', target: 'r2:parent', onDelete: 'unlink' }]) },
  { namespace: 'r2:invoice', declaration: decl('field', [{ field: 'parentId', target: 'r2:parent', onDelete: 'refuse' }]) },
  { namespace: 'r2:audit', declaration: decl('field', [{ field: 'parentId', target: 'r2:parent', onDelete: 'keep' }]) },
  { namespace: 'r2:empty', declaration: decl('field', [{ field: 'parentId', target: 'r2:parent', onDelete: 'cascade' }]) },
  { namespace: 'r2:polytarget', declaration: decl('field') },
  { namespace: 'r2:other', declaration: decl('field') },
  {
    namespace: 'r2:poly',
    declaration: decl('field', [
      { field: 'subjectId', target: 'r2:polytarget', onDelete: 'cascade' },
      { field: 'subjectId', target: 'r2:other', onDelete: 'cascade' },
    ]),
  },
  { namespace: 'r2:unusedtarget', declaration: decl('field') },
  { namespace: 'r2:unused', declaration: decl('field', [{ field: 'targetId', target: 'r2:unusedtarget', onDelete: 'cascade' }]) },
];
const COLLECTIONS = ['r2:parent', 'r2:polytarget', 'r2:unusedtarget'];

const put = (s: Storage, ns: string, id: string, row: Record<string, unknown>): Promise<void> => s.kvSet(`hostext:${ns}:${id}`, JSON.stringify(row));
const del = (s: Storage, ns: string, id: string): Promise<boolean> => s.kvDelete(`hostext:${ns}:${id}`);

/** A parent with one child on every reference; the `keep` child points at a parent that is gone. */
async function seed(s: Storage): Promise<void> {
  await put(s, 'r2:parent', 'p1', { tenantId: T, id: 'p1' });
  await put(s, 'r2:line', 'l1', { tenantId: T, parentId: 'p1' });
  await put(s, 'r2:tagging', 'g1', { tenantId: T, parentIds: ['p1'] });
  await put(s, 'r2:invoice', 'i1', { tenantId: T, parentId: 'p1' });
  await put(s, 'r2:audit', 'a1', { tenantId: T, parentId: 'long-gone' });
}

/** The REAL nightly pass (lease, cursor, merge, compact, store) over the test catalog. */
const nightly = (s: Storage, at: number): Promise<OrphanScanReport | null> => runOrphanScanOnce(s, at, { entries });

const of = (r: Ref2bReadiness, collection: string): Ref2bCollectionReadiness => {
  const hit = r.collections.find((c) => c.collection === collection);
  if (!hit) throw new Error(`no readiness for ${collection}`);
  return hit;
};
const codes = (c: Ref2bCollectionReadiness): string[] => c.reasons.map((x) => x.code).sort();

async function readiness(s: Storage, now: number): Promise<Ref2bReadiness> {
  return ref2bReadiness(entries, await readLastOrphanReport(s), await readDeleteEngineSummary(s), now, true, COLLECTIONS);
}

const compare = (collection: string, over: Partial<DeleteCompareResult> = {}, totals: Partial<DeleteCompareResult['totals']> = {}): DeleteCompareResult => ({
  version: 1, collection, id: 'x', target: 'gone', complete: true, orphanReport: 'ok', references: [],
  totals: { references: 3, diffs: 0, missed: 0, refuseViolated: 0, kept: 0, ambiguous: 0, suspect: 0, notReached: 0, incomplete: 0, unverified: 0, reads: 1, ...totals },
  ...over,
});

const prevScan = process.env.OPENWOP_ORPHAN_SCAN;
afterEach(() => { if (prevScan === undefined) delete process.env.OPENWOP_ORPHAN_SCAN; else process.env.OPENWOP_ORPHAN_SCAN = prevScan; });

describe('ADR 1188 P2 / REF-2b — the evidence bar', () => {
  it('(1) with no orphan report nothing is ready: a scan that never ran is not a clean census', async () => {
    const s = await openStorage('memory://');
    await seed(s);
    const r = await readiness(s, SCAN_AT);
    expect(of(r, 'r2:parent')).toMatchObject({ ready: false, census: { required: 4, clean: 0 } });
    expect(codes(of(r, 'r2:parent'))).toEqual(['census-missing']);
    expect(r.ready).toEqual([]);
    // Part 2 is carried from CI, never measured here; it applies to the seam collections only.
    expect(r.edgeCoverage).toEqual({ source: 'ci', covered: REF2B_EDGE_COVERED });
    await s.close();
  });

  it('(2) one real nightly pass is enough: every required reference read in full and clean makes the collection ready, the same day', async () => {
    const s = await openStorage('memory://');
    await seed(s);
    expect(await nightly(s, SCAN_AT)).not.toBeNull();
    const stored = await readLastOrphanReport(s);
    // The census survives the compact form, which drops the clean references themselves.
    expect(stored?.references.every((x) => x.status !== 'clean')).toBe(true);
    for (const [source, field] of [['r2:line', 'parentId'], ['r2:tagging', 'parentIds'], ['r2:invoice', 'parentId'], ['r2:empty', 'parentId']] as const) {
      expect(stored?.cleanAt?.[referenceTrustKey(source, field, 'r2:parent')]).toBe(new Date(SCAN_AT).toISOString());
    }
    const r = await readiness(s, SCAN_AT + HOUR);
    // `keep` is not required: its dangling id is allowed by declaration.
    expect(of(r, 'r2:parent')).toMatchObject({ ready: true, reasons: [], census: { required: 4, clean: 4, at: new Date(SCAN_AT).toISOString() } });
    // `r2:unusedtarget`'s one source holds no rows at all: a whole clean read
    // (nothing can point at a deleted target), but no evidence that a delete
    // handles it, so it reads `ready-vacuous`, not ready (ADR 1235 A1). The
    // polymorphic one is neither.
    expect(r.ready).toEqual(['r2:parent']);
    expect(r.vacuous).toEqual(['r2:unusedtarget']);
    await s.close();
  });

  it('(3) a row a past delete missed is an orphan today, blocks, and names its reference; cleaning it and one more pass restores ready', async () => {
    const s = await openStorage('memory://');
    await seed(s);
    // A bespoke delete that forgot the line and deleted through the refusing invoice.
    await del(s, 'r2:parent', 'p1');
    await del(s, 'r2:tagging', 'g1');
    // Another parent keeps both references resolving for other rows.
    await put(s, 'r2:parent', 'p2', { tenantId: T, id: 'p2' });
    await put(s, 'r2:line', 'l2', { tenantId: T, parentId: 'p2' });
    await nightly(s, SCAN_AT);
    const dirty = of(await readiness(s, SCAN_AT + HOUR), 'r2:parent');
    expect(dirty.ready).toBe(false);
    expect(dirty.reasons.find((x) => x.code === 'census-orphans')?.references.sort()).toEqual(['r2:invoice.parentId', 'r2:line.parentId']);
    expect(dirty.census.at).toBeUndefined();

    await del(s, 'r2:line', 'l1');
    await del(s, 'r2:invoice', 'i1');
    await put(s, 'r2:invoice', 'i2', { tenantId: T, parentId: 'p2' });
    await nightly(s, SCAN_AT + DAY);
    expect(of(await readiness(s, SCAN_AT + DAY + HOUR), 'r2:parent')).toMatchObject({ ready: true, census: { clean: 4 } });
    await s.close();
  });

  it('(4) a census older than 48 hours does not count', async () => {
    const s = await openStorage('memory://');
    await seed(s);
    await nightly(s, SCAN_AT);
    expect(of(await readiness(s, SCAN_AT + REF2B_CENSUS_MAX_AGE_MS), 'r2:parent').ready).toBe(true);
    const stale = of(await readiness(s, SCAN_AT + REF2B_CENSUS_MAX_AGE_MS + 1), 'r2:parent');
    expect(stale.ready).toBe(false);
    expect(codes(stale)).toEqual(['census-stale']);
    expect(stale.reasons[0]?.references).toHaveLength(4);
    await s.close();
  });

  it('(5) a sampled read, a reference no row uses, and a polymorphic reference are never a clean census', async () => {
    const s = await openStorage('memory://');
    await seed(s);
    await put(s, 'r2:line', 'l2', { tenantId: T, parentId: 'p1' });
    await put(s, 'r2:line', 'l3', { tenantId: T, parentId: 'p1' });
    // Rows exist, none holds the field: `clean` to the scan, but nothing shows how the id is stored.
    await put(s, 'r2:unusedtarget', 'u1', { tenantId: T, id: 'u1' });
    await put(s, 'r2:unused', 'n1', { tenantId: T, note: 'no targetId here' });
    await put(s, 'r2:polytarget', 'q1', { tenantId: T, id: 'q1' });
    await put(s, 'r2:poly', 'y1', { tenantId: T, subjectId: 'q1' });
    // Two rows per source: `r2:line` (three rows) is read in part.
    expect(await runOrphanScanOnce(s, SCAN_AT, { entries, rowsPerSource: 2 })).not.toBeNull();
    const r = await readiness(s, SCAN_AT + HOUR);
    const parent = of(r, 'r2:parent');
    expect(parent.ready).toBe(false);
    expect(parent.reasons.find((x) => x.code === 'census-not-read')?.references).toEqual(['r2:line.parentId']);
    // DEL-12: a read of rows that looked up no id is not a clean read either.
    expect(codes(of(r, 'r2:unusedtarget'))).toEqual(['census-not-read']);
    expect(codes(of(r, 'r2:polytarget'))).toEqual(['census-polymorphic']);
    expect(r.ready).toEqual([]);
    await s.close();
  });

  it('(6) the census map accumulates across rotating passes, drops what a pass found dirty, and forgets after 30 days', () => {
    const ref = (source: string, over: Partial<OrphanReferenceResult> = {}): OrphanReferenceResult => ({
      source, field: 'parentId', target: 'r2:parent', onDelete: 'cascade', status: 'clean', scanned: 1, checked: 1, found: 1,
      orphans: 0, dangling: 0, crossTenant: 0, skipped: 0, sampleIds: [], truncated: false, ...over,
    });
    const pass = (at: number, references: OrphanReferenceResult[], cleanAt?: Record<string, string>): OrphanScanReport => ({
      version: 1, generatedAt: new Date(at).toISOString(), rowsPerSource: 2000, needsRowKey: [], references,
      totals: { references: references.length, resolvable: references.length, unresolvable: 0, unsupported: 0, rowsRead: 0, orphans: 0, referencesWithOrphans: 0, keptDangling: 0, crossTenant: 0, suspect: 0, truncated: 0 },
      ...(cleanAt ? { cleanAt } : {}),
    });
    const k = (source: string): string => referenceTrustKey(source, 'parentId', 'r2:parent');
    const t0 = new Date(SCAN_AT).toISOString();
    const t1 = new Date(SCAN_AT + DAY).toISOString();

    // Night 1 reads A; night 2 reads only B: A keeps its night-1 entry.
    const night1 = mergeCleanAt(null, pass(SCAN_AT, [ref('a')]));
    expect(night1).toEqual({ [k('a')]: t0 });
    const night2 = mergeCleanAt(pass(SCAN_AT, [], night1), pass(SCAN_AT + DAY, [ref('b')]));
    expect(night2).toEqual({ [k('a')]: t0, [k('b')]: t1 });

    // A pass that reads a reference and finds it anything but whole-and-clean removes it.
    for (const dirty of [
      ref('a', { status: 'orphans', orphans: 1 }), ref('a', { status: 'suspect' }), ref('a', { status: 'unchecked' }),
      ref('a', { status: 'cross-tenant', crossTenant: 1 }), ref('a', { truncated: true }), ref('a', { skipped: 1 }),
      ref('a', { status: 'kept' }), ref('a', { status: 'unresolvable' }),
    ]) {
      expect(censusCleanRead(dirty)).toBe(false);
      expect(mergeCleanAt(pass(SCAN_AT, [], night2), pass(SCAN_AT + 2 * DAY, [dirty]))).toEqual({ [k('b')]: t1 });
    }
    expect(censusCleanRead(ref('a', { status: 'no-rows', scanned: 0, checked: 0, found: 0 }))).toBe(true);
    // DEL-12: rows read, no id looked up. Not a clean read, and it drops the entry.
    const noId = ref('a', { scanned: 3, checked: 0, found: 0 });
    expect(censusCleanRead(noId)).toBe(false);
    expect(mergeCleanAt(pass(SCAN_AT, [], night2), pass(SCAN_AT + 2 * DAY, [noId]))).toEqual({ [k('b')]: t1 });

    // An entry no pass renewed for 30 days goes (a reference removed from the catalog).
    expect(mergeCleanAt(pass(SCAN_AT, [], night2), pass(SCAN_AT + 31 * DAY, []))).toEqual({ [k('b')]: t1 });
    expect(mergeCleanAt(pass(SCAN_AT, [], night2), pass(SCAN_AT + 32 * DAY, []))).toEqual({});
    // A key granted under an older trust-key scheme is not carried.
    expect(mergeCleanAt(pass(SCAN_AT, [], { 'r2:line|parentId|r2:parent': t0 }), pass(SCAN_AT + DAY, []))).toEqual({});

    // The map is bounded at 4000 entries; what the cap drops is logged with its count, never silent.
    warns.length = 0;
    expect(Object.keys(mergeCleanAt(null, pass(SCAN_AT, [ref('a')])))).toHaveLength(1);
    expect(warns.filter((w) => w.msg === 'orphan_scan_list_capped')).toEqual([]);
    const many = Array.from({ length: 4003 }, (_, i) => ref(`src${String(i).padStart(5, '0')}`));
    expect(Object.keys(mergeCleanAt(null, pass(SCAN_AT, many)))).toHaveLength(4000);
    expect(warns.find((w) => w.msg === 'orphan_scan_list_capped')?.fields).toEqual({ list: 'cleanAt', kept: 4000, dropped: 3 });
  });

  it('(7) a diff or an incomplete compare AFTER the census blocks; one BEFORE it is covered by it', async () => {
    const s = await openStorage('memory://');
    await seed(s);
    // Before the census: a diff and an incomplete compare. Lifetime counters keep both for ever.
    await recordDeleteCompare(s, compare('r2:parent', { complete: false }, { diffs: 1, missed: 1 }), SCAN_AT - 2 * HOUR);
    await recordDeleteCompare(s, compare('r2:parent', { complete: false }, { unverified: 1 }), SCAN_AT - HOUR);
    const before = await readiness(s, SCAN_AT - HOUR / 2);
    expect(codes(of(before, 'r2:parent'))).toEqual(['census-missing', 'live-diff', 'live-incomplete']);

    await nightly(s, SCAN_AT);
    const covered = of(await readiness(s, SCAN_AT + HOUR), 'r2:parent');
    expect(covered).toMatchObject({ ready: true, live: { diffAfterCensus: false, incompleteAfterCensus: false } });
    expect((await readDeleteEngineSummary(s))?.byCollection['r2:parent']).toMatchObject({ withDiff: 1, incomplete: 2 });

    await recordDeleteCompare(s, compare('r2:parent', { complete: false }, { notReached: 1 }), SCAN_AT + 2 * HOUR);
    expect(codes(of(await readiness(s, SCAN_AT + 3 * HOUR), 'r2:parent'))).toEqual(['live-incomplete']);
    await recordDeleteCompare(s, compare('r2:parent', { complete: false }, { diffs: 1, missed: 1 }), SCAN_AT + 4 * HOUR);
    expect(codes(of(await readiness(s, SCAN_AT + 5 * HOUR), 'r2:parent'))).toEqual(['live-diff', 'live-incomplete']);
    // A complete, clean compare after the census changes nothing.
    await s.close();
    const s2 = await openStorage('memory://');
    await seed(s2);
    await nightly(s2, SCAN_AT);
    await recordDeleteCompare(s2, compare('r2:parent'), SCAN_AT + HOUR);
    expect(of(await readiness(s2, SCAN_AT + 2 * HOUR), 'r2:parent').ready).toBe(true);
    await s2.close();
  });

  it('(8) a collection the census cannot speak for is never ready on it (the campaign retired marker)', () => {
    const camp: CatalogEntryLike[] = [
      { namespace: 'campaign-orchestration:campaign', declaration: decl('field') },
      { namespace: 'r2:campchild', declaration: decl('field', [{ field: 'campaignId', target: 'campaign-orchestration:campaign', onDelete: 'cascade' }]) },
    ];
    const key = referenceTrustKey('r2:campchild', 'campaignId', 'campaign-orchestration:campaign');
    const at = new Date(SCAN_AT).toISOString();
    const report: OrphanScanReport = {
      version: 1, generatedAt: at, rowsPerSource: 2000, needsRowKey: [], references: [], verified: [key], cleanAt: { [key]: at },
      totals: { references: 1, resolvable: 1, unresolvable: 0, unsupported: 0, rowsRead: 0, orphans: 0, referencesWithOrphans: 0, keptDangling: 0, crossTenant: 0, suspect: 0, truncated: 0 },
    };
    const r = ref2bReadiness(camp, report, null, SCAN_AT + HOUR, true, ['campaign-orchestration:campaign']);
    expect(r.collections[0]).toMatchObject({ ready: false, census: { required: 1, clean: 1 } });
    // Not edge-covered either (its `unlink` reference is left pointing at the id).
    // ADR 1235 A2: its delete also writes a brief-index reservation (behaviour change).
    expect(r.collections[0]?.reasons.map((x) => x.code).sort()).toEqual(['behaviour-change', 'census-blind', 'edge-uncovered']);
    for (const blind of Object.keys(REF2B_CENSUS_BLIND)) expect(REF2B_EDGE_COVERED).not.toContain(blind);
  });

  it('(8b) a seam the CI edge-coverage test does not show covered is never ready, however clean its census', () => {
    const at = new Date(SCAN_AT).toISOString();
    const seams: CatalogEntryLike[] = [
      { namespace: 'campaign-orchestration:campaign', declaration: decl('field') },
      { namespace: 'roster', declaration: decl('field') },
      { namespace: 'r2:convchild', declaration: decl('field', [{ field: 'conversationId', target: 'campaign-orchestration:campaign', onDelete: 'cascade' }]) },
      { namespace: 'r2:rosterchild', declaration: decl('field', [{ field: 'rosterId', target: 'roster', onDelete: 'cascade' }]) },
    ];
    const keys = [referenceTrustKey('r2:convchild', 'conversationId', 'campaign-orchestration:campaign'), referenceTrustKey('r2:rosterchild', 'rosterId', 'roster')];
    const report: OrphanScanReport = {
      version: 1, generatedAt: at, rowsPerSource: 2000, needsRowKey: [], references: [], verified: keys, cleanAt: Object.fromEntries(keys.map((k) => [k, at])), cleanWithRows: keys,
      totals: { references: 2, resolvable: 2, unresolvable: 0, unsupported: 0, rowsRead: 0, orphans: 0, referencesWithOrphans: 0, keptDangling: 0, crossTenant: 0, suspect: 0, truncated: 0 },
    };
    const r = ref2bReadiness(seams, report, null, SCAN_AT + HOUR, true, ['campaign-orchestration:campaign', 'roster']);
    expect(REF2B_EDGE_COVERED).toContain('roster');
    expect(REF2B_BEHAVIOUR_CHANGE).not.toHaveProperty('roster');
    expect(REF2B_EDGE_COVERED).not.toContain('campaign-orchestration:campaign');
    expect(of(r, 'roster')).toMatchObject({ ready: true, reasons: [] });
    expect(of(r, 'campaign-orchestration:campaign')).toMatchObject({ ready: false, census: { required: 1, clean: 1 } });
    // ADR 1235 A2: the campaign's bespoke delete also changes behaviour (ADR 1222 D7 made chat:conversation covered, so it no longer serves as the example).
    // Every seam still uncovered is also census-blind (REF2B_CENSUS_BLIND), so a third code rides along.
    expect(codes(of(r, 'campaign-orchestration:campaign'))).toEqual(expect.arrayContaining(['behaviour-change', 'edge-uncovered']));
    expect(codes(of(r, 'campaign-orchestration:campaign'))).toHaveLength(3);
  });

  it('(9) Data Health carries the readiness on the delete-engine check, before and after the first compare', async () => {
    const s = await openStorage('memory://');
    const notRun = (await buildDataHealthReport({ storage: s, env: {}, now: () => new Date(SCAN_AT) })).checks.find((c) => c.id === 'delete-engine');
    expect(notRun).toMatchObject({ code: 'not-run', params: { seams: REF2B_SEAM_COLLECTIONS.length, censusMaxAgeHours: 48 } });
    expect(notRun?.detail).toContain('Ready to move to the catalog delete engine:');
    await recordDeleteCompare(s, compare('crm:contact'), SCAN_AT);
    const ran = (await buildDataHealthReport({ storage: s, env: {}, now: () => new Date(SCAN_AT + HOUR) })).checks.find((c) => c.id === 'delete-engine');
    const live = await readRef2bReadiness(s, SCAN_AT + HOUR, undefined, {});
    expect(ran?.params).toMatchObject({ seams: REF2B_SEAM_COLLECTIONS.length, ready: live.ready.length, compares: 1 });
    expect(live.collections.map((c) => c.collection)).toEqual([...REF2B_SEAM_COLLECTIONS]);
    // No orphan report: every seam that has a required reference waits on the
    // scan. One with none passes every check, but with no clean read that found
    // rows it is ready on CI evidence alone (ADR 1235 A1), never ready: a
    // compare is not evidence.
    for (const c of live.collections) {
      const passes = c.census.required === 0 && REF2B_EDGE_COVERED.includes(c.collection) && !(c.collection in REF2B_BEHAVIOUR_CHANGE);
      expect({ c: c.collection, vacuous: c.vacuous, ready: c.ready }).toEqual({ c: c.collection, vacuous: passes, ready: false });
    }
    await s.close();
  });

  it('(10) DEL-12: a source that was empty, then holds rows with no id to check, loses `verified` and its clean read', async () => {
    const s = await openStorage('memory://');
    await put(s, 'r2:unusedtarget', 'u1', { tenantId: T, id: 'u1' });
    // Night 1: `r2:unused` holds no rows. Verified and clean: nothing can point anywhere.
    await nightly(s, SCAN_AT);
    const key = referenceTrustKey('r2:unused', 'targetId', 'r2:unusedtarget');
    const first = await readLastOrphanReport(s);
    expect(first?.verified).toContain(key);
    expect(first?.cleanAt?.[key]).toBe(new Date(SCAN_AT).toISOString());
    expect(of(await readiness(s, SCAN_AT + HOUR), 'r2:unusedtarget')).toMatchObject({ ready: false, vacuous: true });
    // Rows arrive, none with the field: no pass has resolved an id through it.
    await put(s, 'r2:unused', 'n1', { tenantId: T, note: 'no targetId here' });
    await nightly(s, SCAN_AT + DAY);
    const second = await readLastOrphanReport(s);
    expect(second?.verified ?? []).not.toContain(key);
    expect(Object.keys(second?.cleanAt ?? {})).not.toContain(key);
    const after = of(await readiness(s, SCAN_AT + DAY + HOUR), 'r2:unusedtarget');
    expect(after.ready).toBe(false);
    expect(codes(after)).toEqual(['census-not-read']);
    await s.close();
  });

  it('(11) with compare mode off nothing is ready: "no diff" would mean nobody looked', async () => {
    const s = await openStorage('memory://');
    await seed(s);
    await nightly(s, SCAN_AT);
    const report = await readLastOrphanReport(s);
    expect(of(ref2bReadiness(entries, report, null, SCAN_AT + HOUR, true, COLLECTIONS), 'r2:parent').ready).toBe(true);
    const off = ref2bReadiness(entries, report, null, SCAN_AT + HOUR, false, COLLECTIONS);
    expect(off.ready).toEqual([]);
    expect(codes(of(off, 'r2:parent'))).toEqual(['live-unobserved']);
    expect(ref2bState(of(off, 'r2:parent'))).toBe('needs-action');
    // Data Health reads the switch from the environment it reports on.
    const env = { OPENWOP_DELETE_ENGINE_COMPARE: 'false' };
    const check = (await buildDataHealthReport({ storage: s, env, now: () => new Date(SCAN_AT + HOUR) })).checks.find((c) => c.id === 'delete-engine');
    expect(check?.params).toMatchObject({ ready: 0, compareEnabled: false });
    expect(check?.seams?.every((x) => x.reasons.some((r) => r.code === 'live-unobserved'))).toBe(true);
    expect(check?.detail).toContain('Delete comparing is off');
    const on = (await buildDataHealthReport({ storage: s, env: {}, now: () => new Date(SCAN_AT + HOUR) })).checks.find((c) => c.id === 'delete-engine');
    expect(on?.params).toMatchObject({ compareEnabled: true });
    expect((await readRef2bReadiness(s, SCAN_AT + HOUR, entries, env)).ready).toEqual([]);
    await s.close();
  });

  it('(12) a timestamp that does not parse never reads fresh, never hides a diff, and never throws', async () => {
    const one: CatalogEntryLike[] = [
      { namespace: 'r2:parent', declaration: decl('field') },
      { namespace: 'r2:line', declaration: decl('field', [{ field: 'parentId', target: 'r2:parent', onDelete: 'cascade' }]) },
    ];
    const key = referenceTrustKey('r2:line', 'parentId', 'r2:parent');
    const at = new Date(SCAN_AT).toISOString();
    const report = (cleanAt: string): OrphanScanReport => ({
      version: 1, generatedAt: at, rowsPerSource: 2000, needsRowKey: [], references: [], verified: [key], cleanAt: { [key]: cleanAt },
      totals: { references: 1, resolvable: 1, unresolvable: 0, unsupported: 0, rowsRead: 0, orphans: 0, referencesWithOrphans: 0, keptDangling: 0, crossTenant: 0, suspect: 0, truncated: 0 },
    });
    const bad = ref2bReadiness(one, report('not a date'), null, SCAN_AT + HOUR, true, ['r2:parent']).collections[0]!;
    expect(bad).toMatchObject({ ready: false, census: { required: 1, clean: 0 } });
    expect(codes(bad)).toEqual(['census-not-read']);
    expect(bad.census.at).toBeUndefined();

    // A diff whose stamp does not parse counts as after the census.
    const mem = await openStorage('memory://');
    await recordDeleteCompare(mem, compare('r2:parent', { complete: false }, { diffs: 1, missed: 1 }), SCAN_AT - HOUR);
    const recorded = await readDeleteEngineSummary(mem);
    await mem.close();
    const window = recorded?.byCollection['r2:parent'];
    if (!recorded || !window) throw new Error('no summary');
    // Recorded BEFORE the census, so with a readable stamp it would be covered.
    expect(codes(ref2bReadiness(one, report(at), recorded, SCAN_AT + HOUR, true, ['r2:parent']).collections[0]!)).toEqual([]);
    const summary: DeleteEngineSummary = { ...recorded, byCollection: { ...recorded.byCollection, 'r2:parent': { ...window, lastDiffAt: 'garbage', lastIncompleteAt: 'garbage' } } };
    const diff = ref2bReadiness(one, report(at), summary, SCAN_AT + HOUR, true, ['r2:parent']).collections[0]!;
    expect(codes(diff)).toEqual(['live-diff', 'live-incomplete']);
    // EVB-2 — a recorded diff with no stamp at all is not hidden either.
    const unstampedWindow = { ...window };
    delete unstampedWindow.lastDiffAt;
    delete unstampedWindow.lastIncompleteAt;
    const unstamped: DeleteEngineSummary = { ...recorded, byCollection: { ...recorded.byCollection, 'r2:parent': unstampedWindow } };
    expect(codes(ref2bReadiness(one, report(at), unstamped, SCAN_AT + HOUR, true, ['r2:parent']).collections[0]!)).toEqual(['live-diff', 'live-incomplete']);

    // Data Health over a stored report whose every stamp is garbage still answers.
    const s = await openStorage('memory://');
    const catalog = buildDataCatalog().entries;
    const keys = (buildReverseIndex(catalog).get('roster') ?? []).filter((r) => r.onDelete !== 'keep').map((r) => referenceTrustKey(r.source, r.field, r.target, r.valuePrefix));
    expect(keys.length).toBeGreaterThan(0);
    // Every required reference "verified" with a clean read whose stamp is garbage.
    await s.kvSet(ORPHAN_SCAN_REPORT_KEY, JSON.stringify({ ...report('not a date'), verified: keys, cleanAt: Object.fromEntries(keys.map((x) => [x, 'not a date'])) }));
    const check = (await buildDataHealthReport({ storage: s, env: {}, now: () => new Date(SCAN_AT + HOUR) })).checks.find((c) => c.id === 'delete-engine');
    expect(check?.seams?.find((x) => x.collection === 'roster')?.state).toBe('waiting');
    await s.close();
  });

  it('(13) a seam whose bespoke delete does what the engine would not is never ready on evidence alone (access-orgs)', () => {
    const at = new Date(SCAN_AT).toISOString();
    const orgs: CatalogEntryLike[] = [
      { namespace: 'access-orgs', declaration: decl('field') },
      { namespace: 'r2:orgchild', declaration: decl('field', [{ field: 'orgId', target: 'access-orgs', onDelete: 'cascade' }]) },
    ];
    const key = referenceTrustKey('r2:orgchild', 'orgId', 'access-orgs');
    const report: OrphanScanReport = {
      version: 1, generatedAt: at, rowsPerSource: 2000, needsRowKey: [], references: [], verified: [key], cleanAt: { [key]: at },
      totals: { references: 1, resolvable: 1, unresolvable: 0, unsupported: 0, rowsRead: 0, orphans: 0, referencesWithOrphans: 0, keptDangling: 0, crossTenant: 0, suspect: 0, truncated: 0 },
    };
    // Census whole and clean, edge-covered, compare on: only the caveat stands.
    expect(REF2B_EDGE_COVERED).toContain('access-orgs');
    const c = ref2bReadiness(orgs, report, null, SCAN_AT + HOUR, true, ['access-orgs']).collections[0]!;
    expect(c).toMatchObject({ ready: false, census: { required: 1, clean: 1 } });
    expect(codes(c)).toEqual(['behaviour-change']);
    expect(ref2bState(c)).toBe('blocked');
    // ADR 1235 A2 added the three the edge-coverage test's whole-store diff found.
    expect(Object.keys(REF2B_BEHAVIOUR_CHANGE).sort()).toEqual(['access-orgs', 'campaign-orchestration:campaign', 'chat:conversation', 'connections:connection', 'crm:contact']);
    for (const k of Object.keys(REF2B_BEHAVIOUR_CHANGE)) expect(REF2B_SEAM_COLLECTIONS).toContain(k);
  });

  it('(14) Data Health sorts each seam into one census sentence and sends the per-seam result as data', async () => {
    const s = await openStorage('memory://');
    const catalog = buildDataCatalog().entries;
    const ref = (buildReverseIndex(catalog).get('crm:contact') ?? []).find((r) => r.onDelete !== 'keep' && !r.polymorphic);
    if (!ref) throw new Error('crm:contact has no required reference');
    const at = new Date(SCAN_AT).toISOString();
    // A stored report with no clean read on record, and orphans on one crm:contact reference.
    const stored: OrphanScanReport = {
      version: 1, generatedAt: at, rowsPerSource: 2000, needsRowKey: [], verified: [], cleanAt: {},
      references: [{ source: ref.source, field: ref.field, target: ref.target, onDelete: ref.onDelete, ...(ref.valuePrefix !== undefined ? { valuePrefix: ref.valuePrefix } : {}), status: 'orphans', scanned: 2, checked: 2, found: 1, orphans: 1, dangling: 0, crossTenant: 0, skipped: 0, sampleIds: [], truncated: false }],
      totals: { references: 1, resolvable: 1, unresolvable: 0, unsupported: 0, rowsRead: 2, orphans: 1, referencesWithOrphans: 1, keptDangling: 0, crossTenant: 0, suspect: 0, truncated: 0 },
    };
    await s.kvSet(ORPHAN_SCAN_REPORT_KEY, JSON.stringify(stored));
    const check = (await buildDataHealthReport({ storage: s, env: {}, now: () => new Date(SCAN_AT + HOUR) })).checks.find((c) => c.id === 'delete-engine');
    const live = await readRef2bReadiness(s, SCAN_AT + HOUR, undefined, {});
    const has = (c: Ref2bCollectionReadiness, list: readonly string[]): boolean => c.reasons.some((r) => list.includes(r.code));
    const BLOCKED = ['census-blind', 'census-polymorphic'];
    const ACTION = ['census-orphans', 'census-sampled', 'census-unchecked'];
    const WAIT = ['census-missing', 'census-not-read', 'census-stale', 'census-unverified'];
    const blocked = live.collections.filter((c) => has(c, BLOCKED));
    const action = live.collections.filter((c) => !has(c, BLOCKED) && has(c, ACTION));
    const waiting = live.collections.filter((c) => !has(c, BLOCKED) && !has(c, ACTION) && has(c, WAIT));
    // (Which seams have references depends on the features this file loads, so
    // the fixed cases are the pure ones below.)
    expect(action.map((c) => c.collection)).toContain('crm:contact');
    expect(check?.params).toMatchObject({ blocked: blocked.length, needsAction: action.length, waitingOnScan: waiting.length });
    // One census sentence per seam, the most blocking first. A blind seam that
    // also lacks a read is blocked, never "waiting for the scan"; so is one with orphans.
    const seam = (collection: string, ...codes: Array<DataHealthSeam['reasons'][number]['code']>): DataHealthSeam => ({
      collection, state: codes.length === 0 ? 'ready' : 'waiting', reasons: codes.map((code) => ({ code, kind: REF2B_REASON_KIND[code], references: [] })),
    });
    expect(censusBuckets([
      seam('a', 'census-blind', 'census-not-read', 'census-orphans'),
      seam('b', 'census-polymorphic', 'census-missing'),
      seam('c', 'census-orphans', 'census-stale'),
      seam('d', 'census-sampled'),
      seam('e', 'census-unchecked', 'census-unverified'),
      seam('f', 'census-missing'), seam('g', 'census-not-read'), seam('h', 'census-stale'), seam('i', 'census-unverified'),
      seam('j', 'edge-uncovered', 'live-diff'),
      seam('k'),
    ])).toEqual({ blocked: 2, needsAction: 3, waitingOnScan: 4 });
    expect(check?.params).not.toHaveProperty('notReady');
    // The per-seam result is structured: names and codes, each code with its kind.
    expect(check?.seams?.map((x) => x.collection)).toEqual([...REF2B_SEAM_COLLECTIONS]);
    const contact = check?.seams?.find((x) => x.collection === 'crm:contact');
    // Blocked, not needs-action: its bespoke delete changes behaviour (ADR 1235 A2),
    // which outranks the orphans; the orphans are still reported.
    expect(contact?.state).toBe('blocked');
    expect(contact?.reasons.find((r) => r.code === 'census-orphans')).toEqual({ code: 'census-orphans', kind: 'needs-action', references: [`${ref.source}.${ref.field}`] });
    for (const seam of check?.seams ?? []) for (const r of seam.reasons) expect(r.kind).toBe(REF2B_REASON_KIND[r.code]);
    // Not edge-covered and a behaviour change: blocked whatever this file's catalog holds.
    expect(check?.seams?.find((x) => x.collection === 'campaign-orchestration:campaign')?.state).toBe('blocked');
    // ADR 1222 D8: crm:company is edge-covered and no longer census-blind. D9 declared
    // its inbound references (crm:activity.companyId, crm:task.companyId), so with no
    // scan read yet it waits on the census, and is never blocked.
    const company = check?.seams?.find((x) => x.collection === 'crm:company');
    expect(company?.state).toBe('waiting');
    expect(company?.reasons.map((r) => r.code)).toEqual(['census-not-read']);
    expect(company?.reasons[0]?.references).toEqual(expect.arrayContaining(['crm:activity.companyId', 'crm:task.companyId']));
    // The doctor prints `detail`: it names each path that is not ready.
    expect(check?.detail).toContain('need(s) action:');
    expect(check?.detail).toContain('Not ready: ');
    expect(check?.detail).toContain('campaign-orchestration:campaign (blocked: ');
    await s.close();
  });
});
