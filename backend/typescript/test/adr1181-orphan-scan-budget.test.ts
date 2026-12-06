/**
 * ADR 1181 (review) — the nightly orphan scan is budgeted, rotates its coverage,
 * marks a day done only on success, runs on one instance at a time, and stores
 * no tenant id.
 *
 * WHY THIS EXISTS. The first cut bounded each source (2000 rows) but not the
 * pass: 263 resolvable references × up to 2000 point reads is hundreds of
 * thousands of queries against a small Postgres pool. It also claimed the day
 * BEFORE scanning, so a crash mid-scan skipped the day silently, and its
 * `sampleIds` could carry a tenant-prefixed key into a host-global row that
 * tenant teardown never clears.
 *
 * Red when: the read or time budget does not stop the pass, or a stopped pass
 * does not say `truncated: 'budget'` with the unreached count (1, 2); the next
 * pass restarts at reference 0 instead of the stored cursor (1); a failed pass
 * marks the day done or keeps the lease, so the same-day retry does not run (3);
 * two concurrent ticks both scan (4); a sample carries a tenant id (5, 6).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { CollectionDeclaration, ReferenceDeclaration } from '../src/host/dataCatalog.js';
import { scanOrphans, runOrphanScanOnce, sampleIdFor, type CatalogEntryLike } from '../src/host/orphanScan.js';

const DAY = 86_400_000;
const T0 = 20_200 * DAY + 5_000;

const decl = (tenantKey: CollectionDeclaration['tenantKey'], references: ReferenceDeclaration[] = [], extra: Partial<CollectionDeclaration> = {}): CollectionDeclaration => ({
  owner: 'test', description: 'a test store', tenantKey, pii: [], erasure: 'not-subject-keyed',
  retention: { kind: 'operational', days: 30 }, references, ...extra,
});
const put = (s: Storage, ns: string, id: string, row: Record<string, unknown>): Promise<void> => s.kvSet(`hostext:${ns}:${id}`, JSON.stringify(row));

/** Four sources, one resolvable reference each, every one with an orphan. */
const SOURCES = ['b:s0', 'b:s1', 'b:s2', 'b:s3'];
const entries: CatalogEntryLike[] = [
  { namespace: 'b:target', declaration: decl('indexed') },
  ...SOURCES.map((ns) => ({ namespace: ns, declaration: decl('field', [{ field: 'targetId', target: 'b:target', onDelete: 'cascade' }]) })),
];
async function seeded(): Promise<Storage> {
  const s = await openStorage('memory://');
  await put(s, 'b:target', 't1', { id: 't1' });
  for (const [i, ns] of SOURCES.entries()) {
    await put(s, ns, 'live', { targetId: 't1' });
    await put(s, ns, 'dead', { targetId: `gone-${i}` }); // distinct, so the lookup cache does not hide reads
  }
  return s;
}
const sourcesOf = (r: { references: Array<{ source: string }> }): string[] => r.references.map((x) => x.source).sort();

afterEach(() => { vi.restoreAllMocks(); delete process.env.OPENWOP_ORPHAN_SCAN; });

describe('ADR 1181 review — budget and rotation', () => {
  it('1. the read budget stops the pass, says so, and the next night resumes from the cursor', async () => {
    const s = await seeded();
    // The first reference costs 1 source page + 2 point reads; the second 1 page +
    // 1 read (`t1` is cached). A budget of 5 is spent after two, so the pass stops.
    const first = await runOrphanScanOnce(s, T0, { entries, maxReads: 5, budgetMs: 60_000 });
    expect(first?.truncated).toBe('budget');
    expect(first?.coverage).toMatchObject({ scannable: 4, startAt: 0, nextAt: 2, notReached: 2 });
    expect(sourcesOf(first!)).toEqual(['b:s0', 'b:s1']);
    expect(first?.totals.references).toBe(2);

    const second = await runOrphanScanOnce(s, T0 + DAY, { entries, maxReads: 5, budgetMs: 60_000 });
    expect(second?.coverage).toMatchObject({ startAt: 2, nextAt: 0, notReached: 2 });
    expect(sourcesOf(second!)).toEqual(['b:s2', 'b:s3']);

    // An unbounded pass covers everything, is not truncated, and resets the cursor.
    const full = await runOrphanScanOnce(s, T0 + 2 * DAY, { entries, maxReads: 1_000, budgetMs: 60_000 });
    expect(full?.truncated).toBeUndefined();
    expect(full?.coverage).toMatchObject({ startAt: 0, nextAt: 0, notReached: 0 });
    expect(full?.totals.orphans).toBe(4);
    await s.close();
  });

  it('2. the wall-clock budget stops the pass', async () => {
    const s = await seeded();
    let t = 0;
    const clock = (): number => { t += 400; return t; }; // every check advances 400 ms
    const r = await scanOrphans(s, { entries, budgetMs: 1_000, maxReads: 1_000, clock, startAt: 1 });
    expect(r.truncated).toBe('budget');
    expect(r.coverage?.startAt).toBe(1);
    expect(r.coverage?.notReached).toBeGreaterThan(0);
    expect(r.coverage!.notReached + r.references.length).toBe(4);
    expect(sourcesOf(r)[0]).toBe('b:s1');
    await s.close();
  });
});

describe('ADR 1181 review — the day marker and the lease', () => {
  it('3. a failure mid-scan marks nothing, and a retry the same day runs', async () => {
    const s = await seeded();
    const orig = s.kvGet.bind(s);
    const spy = vi.spyOn(s, 'kvGet').mockImplementation(async (key: string) => {
      if (key.startsWith('hostext:b:target:')) throw new Error('pool exhausted');
      return orig(key);
    });
    await expect(runOrphanScanOnce(s, T0, { entries })).rejects.toThrow(/pool exhausted/);
    spy.mockRestore();
    expect(await s.kvGet('orphan-scan:day')).toBeNull();
    expect(await s.kvGet('orphan-scan:last')).toBeNull();
    expect(await s.kvGet('orphan-scan:lease')).toBeNull(); // released, not left to expire

    const retry = await runOrphanScanOnce(s, T0 + 3_600_000, { entries });
    expect(retry).not.toBeNull();
    expect(retry?.totals.orphans).toBe(4);
    expect(await s.kvGet('orphan-scan:day')).toBe(String(Math.floor(T0 / DAY)));
    expect(await runOrphanScanOnce(s, T0 + 7_200_000, { entries })).toBeNull(); // done for the day
    await s.close();
  });

  it('4. two concurrent ticks run one scan', async () => {
    const s = await seeded();
    const results = await Promise.all([runOrphanScanOnce(s, T0, { entries }), runOrphanScanOnce(s, T0, { entries })]);
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    await s.close();
  });

  it('a live lease from another instance keeps this one out; an expired one does not', async () => {
    const s = await seeded();
    await s.kvSet('orphan-scan:lease', JSON.stringify({ until: T0 + 60_000, token: 'other' }));
    expect(await runOrphanScanOnce(s, T0, { entries })).toBeNull();
    expect(await runOrphanScanOnce(s, T0 + 120_000, { entries })).not.toBeNull();
    await s.close();
  });
});

describe('ADR 1181 review — samples carry no tenant id', () => {
  it('5. an id-prefix source is cut to the id; without a rowKey, or still embedding the tenant, there is no sample', async () => {
    const s = await openStorage('memory://');
    const refs: ReferenceDeclaration[] = [{ field: 'targetId', target: 'b:target', onDelete: 'cascade' }];
    const cat: CatalogEntryLike[] = [
      { namespace: 'b:target', declaration: decl('indexed') },
      { namespace: 'b:keyed', declaration: decl('id-prefix', refs, { rowKey: { kind: 'tenant-id', separator: '::' } }) },
      { namespace: 'b:unkeyed', declaration: decl('id-prefix', refs) },
      { namespace: 'b:bare', declaration: decl('field', refs) },
    ];
    await put(s, 'b:keyed', 'tenant-secret::o1', { tenantId: 'tenant-secret', targetId: 'gone' });
    await put(s, 'b:unkeyed', 'tenant-secret:o2', { tenantId: 'tenant-secret', targetId: 'gone' });
    await put(s, 'b:bare', 'tenant-secret-o3', { tenantId: 'tenant-secret', targetId: 'gone' });
    await put(s, 'b:bare', 'o4', { tenantId: 'tenant-secret', targetId: 'gone' });
    const r = await scanOrphans(s, { entries: cat, rowsPerSource: 100 });
    const by = (ns: string) => r.references.find((x) => x.source === ns)!;
    expect(by('b:keyed')).toMatchObject({ orphans: 1, sampleIds: ['o1'] });
    expect(by('b:unkeyed')).toMatchObject({ orphans: 1, sampleIds: [] });
    expect(by('b:bare')).toMatchObject({ orphans: 2, sampleIds: ['o4'] });
    expect(JSON.stringify(r)).not.toContain('tenant-secret');
    await s.close();
  });

  it('6. sampleIdFor', () => {
    const keyed = decl('id-prefix', [], { rowKey: { kind: 'tenant-id', separator: ':' } });
    expect(sampleIdFor('A1:x', 'A1', keyed)).toBe('x');
    expect(sampleIdFor('B2:x', 'A1', keyed)).toBeUndefined(); // prefix is not the row's tenant
    expect(sampleIdFor('A1:x', undefined, keyed)).toBeUndefined();
    expect(sampleIdFor('A1:x', 'A1', decl('id-prefix'))).toBeUndefined();
    expect(sampleIdFor('x', 'A1', decl('field'))).toBe('x');
    expect(sampleIdFor('x-A1', 'A1', decl('field'))).toBeUndefined();
  });
});
