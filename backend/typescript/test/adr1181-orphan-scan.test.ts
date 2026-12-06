/**
 * ADR 1181 — report-only orphan scan over the catalog's declared references.
 *
 * WHY THIS EXISTS. ADR 1169 made every store declare what it points at. This
 * scan is the first thing that reads those declarations against the data: it
 * counts rows whose referenced id has no target row. It must stay honest (never
 * guess a key scheme, never count a `keep` reference as an orphan), bounded
 * (never read a namespace whole), and harmless (never delete).
 *
 * Red when: an orphan is missed or a live reference is counted (1); a reference
 * to another tenant's row is counted as live through a tenant-prefixed key, or
 * a found cross-tenant row is not reported (1, 3); a `keep` reference reaches
 * the orphan totals (2); an id-prefix target without a `rowKey` is guessed
 * instead of reported unresolvable (3); SQL, polymorphic or unknown targets are
 * scanned (4); the row bound is ignored (5); the scan writes or deletes a row
 * (6); rows of a nested namespace are read as the parent's (7); the nightly
 * pass runs twice a day, logs an id, or stops storing the report Data Health
 * reads (8).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { CollectionDeclaration, ReferenceDeclaration } from '../src/host/dataCatalog.js';
import { declareCollection } from '../src/host/dataCatalog.js';
import {
  scanOrphans, runOrphanScanOnce, readLastOrphanReport, valuesAt, compactOrphanReport,
  type CatalogEntryLike, type OrphanScanReport,
} from '../src/host/orphanScan.js';
import { buildDataHealthReport } from '../src/features/data-health/service.js';

const DAY = 86_400_000;

const decl = (tenantKey: CollectionDeclaration['tenantKey'], references: ReferenceDeclaration[] = [], extra: Partial<CollectionDeclaration> = {}): CollectionDeclaration => ({
  owner: 'test', description: 'a test store', tenantKey, pii: [], erasure: 'not-subject-keyed',
  retention: { kind: 'operational', days: 30 }, references, ...extra,
});

const put = (s: Storage, ns: string, id: string, row: Record<string, unknown>): Promise<void> => s.kvSet(`hostext:${ns}:${id}`, JSON.stringify(row));

const ref = (r: OrphanScanReport, source: string, field: string, target?: string) => {
  const hit = r.references.find((x) => x.source === source && x.field === field && (target === undefined || x.target === target));
  if (!hit) throw new Error(`no result for ${source}.${field}`);
  return hit;
};

/** A small catalog: orders point at customers (bare-id keys), tags (array field),
 *  notes (keep), projects (tenant-prefixed keys), and some targets the scan must
 *  refuse to guess at. */
const entries = (projRowKey: boolean): CatalogEntryLike[] => [
  { namespace: 't:customer', declaration: decl('indexed') },
  { namespace: 't:tag', declaration: decl('field') },
  { namespace: 't:note', declaration: decl('field') },
  { namespace: 't:proj', declaration: decl('id-prefix', [], projRowKey ? { rowKey: { kind: 'tenant-id', separator: '::' } } : {}) },
  { namespace: 't:order:line', declaration: decl('field', [{ field: 'orderId', target: 't:order', onDelete: 'cascade' }]) },
  {
    namespace: 't:order',
    declaration: decl('field', [
      { field: 'customerId', target: 't:customer', onDelete: 'cascade' },
      { field: 'tagIds', target: 't:tag', onDelete: 'unlink' },
      { field: 'noteId', target: 't:note', onDelete: 'keep' },
      { field: 'projectId', target: 't:proj', onDelete: 'refuse' },
      { field: 'agentId', target: 'sql:user_agents', onDelete: 'keep' },
      { field: 'subjectId', target: 't:customer', onDelete: 'unlink' },
      { field: 'subjectId', target: 't:tag', onDelete: 'unlink' },
      { field: 'ghostId', target: 't:nowhere', onDelete: 'cascade' },
      { field: 'workflowId', target: 'wfreg', onDelete: 'keep' },
      { field: 'meta.ownerId', target: 't:customer', onDelete: 'unlink' },
    ]),
  },
];

let storage: Storage;
beforeAll(async () => {
  storage = await openStorage('memory://');
  await put(storage, 't:customer', 'c1', { id: 'c1', tenantId: 'A' });
  await put(storage, 't:customer', 'c2', { id: 'c2', tenantId: 'B' });
  await put(storage, 't:tag', 'tag1', { id: 'tag1', tenantId: 'A' });
  await put(storage, 't:proj', 'A::p1', { id: 'p1', tenantId: 'A' });
  await storage.kvSet('wfreg:w1', JSON.stringify({ workflowId: 'w1' }));
  // o1: everything live. o2: missing customer + one missing tag + a dangling note.
  // o3: tenant B pointing at tenant A's customer (bare-id key: found, cross-tenant)
  //     and at project p1, which exists only under tenant A (tenant key: orphan).
  await put(storage, 't:order', 'o1', { id: 'o1', tenantId: 'A', customerId: 'c1', tagIds: ['tag1'], projectId: 'p1', workflowId: 'w1', meta: { ownerId: 'c1' } });
  await put(storage, 't:order', 'o2', { id: 'o2', tenantId: 'A', customerId: 'c-gone', tagIds: ['tag1', 'tag-gone', { not: 'an id' }], noteId: 'n-gone', workflowId: 'w-gone', meta: { ownerId: 'c-gone' } });
  await put(storage, 't:order', 'o3', { id: 'o3', tenantId: 'B', customerId: 'c1', projectId: 'p1' });
  // A nested namespace's rows sit under the parent's key prefix.
  await put(storage, 't:order:line', 'l1', { id: 'l1', orderId: 'o1' });
  await put(storage, 't:order:line', 'l2', { id: 'l2', orderId: 'o-gone' });
});
afterAll(async () => { await storage.close(); });

describe('ADR 1181 — scanOrphans', () => {
  it('1. counts rows with a missing target, ids only, and reports cross-tenant hits', async () => {
    const r = await scanOrphans(storage, { entries: entries(true), rowsPerSource: 100 });
    const cust = ref(r, 't:order', 'customerId');
    expect(cust).toMatchObject({ status: 'orphans', scanned: 3, checked: 3, orphans: 1, crossTenant: 1, sampleIds: ['o2'], truncated: false });
    const tags = ref(r, 't:order', 'tagIds');
    expect(tags).toMatchObject({ status: 'orphans', orphans: 1, checked: 3, skipped: 1, sampleIds: ['o2'] });
    expect(ref(r, 't:order', 'meta.ownerId')).toMatchObject({ status: 'orphans', orphans: 1, sampleIds: ['o2'] });
    // Ids only: no row content reaches the report.
    expect(JSON.stringify(r)).not.toContain('an id');
  });

  it('2. a keep reference is scanned and reported as dangling, never as an orphan', async () => {
    const r = await scanOrphans(storage, { entries: entries(true), rowsPerSource: 100 });
    expect(ref(r, 't:order', 'noteId')).toMatchObject({ status: 'kept', orphans: 0, dangling: 1, sampleIds: ['o2'] });
    expect(ref(r, 't:order', 'workflowId')).toMatchObject({ status: 'kept', orphans: 0, dangling: 1 });
    const orphanSum = r.references.filter((x) => x.onDelete !== 'keep').reduce((a, x) => a + x.orphans, 0);
    expect(r.totals.orphans).toBe(orphanSum);
    expect(r.totals.keptDangling).toBe(2);
  });

  it('3. an id-prefix target resolves only with a rowKey, and then within the source tenant', async () => {
    const without = await scanOrphans(storage, { entries: entries(false), rowsPerSource: 100 });
    expect(ref(without, 't:order', 'projectId')).toMatchObject({ status: 'unresolvable', scanned: 0 });
    expect(ref(without, 't:order', 'projectId').reason).toMatch(/rowKey/);
    expect(without.needsRowKey).toEqual(['t:proj']);
    const withKey = await scanOrphans(storage, { entries: entries(true), rowsPerSource: 100 });
    // o1 (tenant A) finds A::p1; o3 (tenant B) looks for B::p1, which does not exist.
    expect(ref(withKey, 't:order', 'projectId')).toMatchObject({ status: 'orphans', orphans: 1, sampleIds: ['o3'], crossTenant: 0 });
    expect(withKey.needsRowKey).toEqual([]);
  });

  it('4. SQL, polymorphic and unknown targets are reported, not scanned', async () => {
    const r = await scanOrphans(storage, { entries: entries(true), rowsPerSource: 100 });
    expect(ref(r, 't:order', 'agentId')).toMatchObject({ status: 'unsupported', scanned: 0 });
    expect(ref(r, 't:order', 'subjectId', 't:customer')).toMatchObject({ status: 'unresolvable' });
    expect(ref(r, 't:order', 'subjectId', 't:customer').reason).toMatch(/polymorphic/);
    expect(ref(r, 't:order', 'ghostId')).toMatchObject({ status: 'unresolvable' });
    expect(r.totals.unsupported).toBe(1);
    expect(r.totals.unresolvable).toBe(3);
    expect(r.totals.references).toBe(11);
    expect(r.totals.resolvable).toBe(7);
  });

  it('5. the row bound is honoured and a capped count says it is a floor', async () => {
    const s = await openStorage('memory://');
    await put(s, 't:customer', 'c1', { id: 'c1' });
    for (let i = 0; i < 40; i += 1) await put(s, 't:order', `o${String(i).padStart(2, '0')}`, { tenantId: 'A', customerId: i % 2 ? 'c1' : 'gone' });
    const r = await scanOrphans(s, { entries: entries(true), rowsPerSource: 10 });
    const cust = ref(r, 't:order', 'customerId');
    expect(cust.scanned).toBe(10);
    expect(cust.checked).toBe(10);
    expect(cust.truncated).toBe(true);
    expect(cust.orphans).toBe(5);
    expect(cust.sampleIds).toHaveLength(5);
    expect(r.totals.truncated).toBeGreaterThan(0);
    await s.close();
  });

  it('6. it deletes and writes nothing', async () => {
    const before = await storage.kvList('');
    await scanOrphans(storage, { entries: entries(true), rowsPerSource: 100 });
    expect(await storage.kvList('')).toEqual(before);
  });

  it('7. rows of a nested namespace are not read as the parent\'s', async () => {
    const r = await scanOrphans(storage, { entries: entries(true), rowsPerSource: 100 });
    expect(ref(r, 't:order', 'customerId').scanned).toBe(3);
    expect(ref(r, 't:order:line', 'orderId')).toMatchObject({ scanned: 2, orphans: 1, sampleIds: ['l2'] });
  });

  it('flags a reference whose ids never resolve against a populated target as suspect', async () => {
    const s = await openStorage('memory://');
    await put(s, 't:customer', 'A:c1', { id: 'c1' }); // keyed in a way the declaration does not say
    for (let i = 0; i < 25; i += 1) await put(s, 't:order', `o${i}`, { customerId: `c${i}` });
    const r = await scanOrphans(s, { entries: entries(true), rowsPerSource: 100 });
    expect(ref(r, 't:order', 'customerId')).toMatchObject({ status: 'suspect', orphans: 0, sampleIds: [] });
    expect(r.totals.suspect).toBe(1);
    await s.close();
  });

  it('valuesAt walks dotted paths through arrays', () => {
    expect(valuesAt({ steps: [{ offer: { productIds: ['a', 'b'] } }, { offer: { productIds: 'c' } }, {}] }, 'steps.offer.productIds')).toEqual({ values: ['a', 'b', 'c'], skipped: 0 });
    expect(valuesAt({ x: [1, 'y', null] }, 'x')).toEqual({ values: ['y'], skipped: 1 });
  });

  it('a rowKey is refused on a collection that is not id-prefix', () => {
    expect(() => declareCollection('adr1181:bad-rowkey', decl('field', [], { rowKey: { kind: 'tenant-id', separator: ':' } }))).toThrow(/rowKey/);
  });
});

describe('ADR 1181 — the nightly pass', () => {
  afterEach(() => { vi.restoreAllMocks(); delete process.env.OPENWOP_ORPHAN_SCAN; });

  it('8. runs once per UTC day, logs totals only, and stores the report Data Health reads', async () => {
    const s = await openStorage('memory://');
    // The live catalog (nothing declared in this process except what tests
    // declare) — so seed through a declared pair in the global registry.
    declareCollection('adr1181:cust', decl('indexed'));
    declareCollection('adr1181:order', decl('field', [{ field: 'customerId', target: 'adr1181:cust', onDelete: 'cascade' }]));
    await put(s, 'adr1181:order', 'secret-order-id', { tenantId: 'tenant-secret', customerId: 'gone' });
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => { out.push(String(c)); return true; }) as typeof process.stdout.write);

    const before = await buildDataHealthReport({ storage: s, env: {} });
    expect(before.checks.find((c) => c.id === 'orphans')).toMatchObject({ status: 'info', code: 'not-run' });

    const t0 = 20_100 * DAY + 5_000;
    const report = await runOrphanScanOnce(s, t0);
    expect(report).not.toBeNull();
    expect(await runOrphanScanOnce(s, t0 + 3_600_000)).toBeNull(); // same day, another instance
    const line = out.find((l) => l.includes('orphan_scan_report'));
    expect(line).toBeDefined();
    expect(line).not.toContain('secret-order-id');
    expect(line).not.toContain('tenant-secret');

    const stored = await readLastOrphanReport(s);
    expect(stored?.totals.orphans).toBeGreaterThanOrEqual(1);
    expect(stored?.references.some((x) => x.source === 'adr1181:order' && x.orphans === 1)).toBe(true);
    // Clean references are counted, not stored.
    expect(stored?.references.every((x) => x.status !== 'clean')).toBe(true);

    const after = await buildDataHealthReport({ storage: s, env: {} });
    expect(after.checks.find((c) => c.id === 'orphans')).toMatchObject({ status: 'info', code: 'found' });

    process.env.OPENWOP_ORPHAN_SCAN = 'false';
    expect(await runOrphanScanOnce(s, t0 + DAY)).toBeNull();
    await s.close();
  });

  it('the stored compact form drops clean references', () => {
    const r: OrphanScanReport = {
      version: 1, generatedAt: 'x', rowsPerSource: 1, needsRowKey: [],
      totals: { references: 1, resolvable: 1, unresolvable: 0, unsupported: 0, rowsRead: 1, orphans: 0, referencesWithOrphans: 0, keptDangling: 0, crossTenant: 0, suspect: 0, truncated: 0 },
      references: [{ source: 'a', field: 'b', target: 'c', onDelete: 'cascade', status: 'clean', scanned: 1, checked: 1, orphans: 0, dangling: 0, crossTenant: 0, skipped: 0, sampleIds: [], truncated: false }],
    };
    expect(compactOrphanReport(r).references).toEqual([]);
  });
});
