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
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { CollectionDeclaration, ReferenceDeclaration } from '../src/host/dataCatalog.js';
import { declareCollection } from '../src/host/dataCatalog.js';
import { registerReferenceTargetResolver, __unregisterReferenceTargetResolver } from '../src/host/referenceTargetResolvers.js';
import {
  scanOrphans, runOrphanScanOnce, readLastOrphanReport, valuesAt, compactOrphanReport, workflowForeignTo,
  type CatalogEntryLike, type OrphanScanReport,
} from '../src/host/orphanScan.js';
import { buildDataHealthReport } from '../src/features/data-health/service.js';
import {
  orphanCleanability, previewOrphanCleanup, readOrphanCleanupPlan, ORPHAN_CLEANUP_PLAN_KEY, ORPHAN_CLEANUP_PLAN_TTL_MS, OrphanCleanupDisabledError,
  confirmOrphanCleanup, runOrphanCleanupBatch, readOrphanCleanupConfirmation, readOrphanCleanupResult, OrphanCleanupConfirmError,
  RUN_CHILD_SOURCE_PREFIX,
} from '../src/host/orphanCleanup.js';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

  it('ORS-4: a workflow reference reads cross-tenant when only other tenants own the workflow', async () => {
    // o1 (tenant A) points at w1, a stored registry row with no tenant of its own.
    const none = await scanOrphans(storage, { entries: entries(true), rowsPerSource: 100 });
    expect(ref(none, 't:order', 'workflowId')).toMatchObject({ crossTenant: 0 });
    const asked: string[] = [];
    const owners = (map: Record<string, string[]>) => async (id: string): Promise<string[]> => { asked.push(id); return map[id] ?? []; };
    const foreign = await scanOrphans(storage, { entries: entries(true), rowsPerSource: 100, workflowOwners: owners({ w1: ['B'] }) });
    expect(ref(foreign, 't:order', 'workflowId')).toMatchObject({ status: 'kept', crossTenant: 1, dangling: 1 });
    // Only found ids are asked about: w-gone is dangling, not foreign.
    expect(asked).toEqual(['w1']);
    const shared = await scanOrphans(storage, { entries: entries(true), rowsPerSource: 100, workflowOwners: owners({ w1: ['A', 'B'] }) });
    expect(ref(shared, 't:order', 'workflowId')).toMatchObject({ crossTenant: 0 });
    const unowned = await scanOrphans(storage, { entries: entries(true), rowsPerSource: 100, workflowOwners: owners({}) });
    expect(ref(unowned, 't:order', 'workflowId')).toMatchObject({ crossTenant: 0 });
    // The rule is the runtime's (isWorkflowForeignTo): a single-owner id is foreign
    // beside the caller's own row; a shared id never is.
    expect(workflowForeignTo('kb.reindex:k1', ['A', 'B'], 'A')).toBe(true);
    expect(workflowForeignTo('kb.reindex:k1', ['A'], 'A')).toBe(false);
    expect(workflowForeignTo('wf.seed.demo', ['B'], 'A')).toBe(false);
    expect(workflowForeignTo('w1', ['B'], 'A')).toBe(true);
    expect(workflowForeignTo('w1', [], 'A')).toBe(false);
  });

  it('4b. ADR 1222 D7: a discriminated field is scanned per row against the declaration its type names', async () => {
    const s = await openStorage('memory://');
    await put(s, 't:customer', 'c1', { id: 'c1', tenantId: 'A' });
    await put(s, 't:tag', 'tag1', { id: 'tag1', tenantId: 'A' });
    const disc: CatalogEntryLike[] = [
      { namespace: 't:customer', declaration: decl('indexed') },
      { namespace: 't:tag', declaration: decl('field') },
      {
        namespace: 't:comment',
        declaration: decl('field', [
          { field: 'resourceId', target: 't:customer', onDelete: 'cascade', when: { field: 'resourceType', in: ['customer'] }, idBefore: '#' },
          { field: 'resourceId', target: 't:tag', onDelete: 'cascade', when: { field: 'resourceType', in: ['tag'] } },
        ]),
      },
    ];
    await put(s, 't:comment', 'k1', { id: 'k1', tenantId: 'A', resourceType: 'customer', resourceId: 'c1#anchor' });
    await put(s, 't:comment', 'k2', { id: 'k2', tenantId: 'A', resourceType: 'customer', resourceId: 'c-gone#x' });
    await put(s, 't:comment', 'k3', { id: 'k3', tenantId: 'A', resourceType: 'tag', resourceId: 'tag1' });
    const r = await scanOrphans(s, { entries: disc, rowsPerSource: 100 });
    expect(ref(r, 't:comment', 'resourceId', 't:customer')).toMatchObject({ status: 'orphans', checked: 2, found: 1, orphans: 1, notApplicable: 1, sampleIds: ['k2'] });
    expect(ref(r, 't:comment', 'resourceId', 't:tag')).toMatchObject({ status: 'clean', checked: 1, found: 1, orphans: 0, notApplicable: 2 });
    expect(r.totals.unresolvable).toBe(0);
    // Overlapping `in` sets are not told apart: both stay unresolvable.
    const overlap: CatalogEntryLike[] = [disc[0]!, disc[1]!, {
      namespace: 't:comment',
      declaration: decl('field', [
        { field: 'resourceId', target: 't:customer', onDelete: 'cascade', when: { field: 'resourceType', in: ['customer', 'tag'] } },
        { field: 'resourceId', target: 't:tag', onDelete: 'cascade', when: { field: 'resourceType', in: ['tag'] } },
      ]),
    }];
    expect((await scanOrphans(s, { entries: overlap, rowsPerSource: 100 })).totals.unresolvable).toBe(2);
    await s.close();
  });

  it('4c. ADR 1222 D8: a registered resolver answers for its namespace, in the row\'s tenant; a declared retired marker is gone', async () => {
    const s = await openStorage('memory://');
    const live = new Set(['A|k1', 'B|k2']);
    const resolved: string[] = [];
    registerReferenceTargetResolver('t:kernel', { resolve: async (id, tenant) => { resolved.push(`${tenant}|${id}`); return live.has(`${tenant}|${id}`) ? { exists: true, tenantId: tenant } : { exists: false }; } });
    try {
      const plan: CatalogEntryLike[] = [
        { namespace: 't:kernel', declaration: decl('indexed') },
        { namespace: 't:camp', declaration: decl('field', [], { retiredField: 'retired' }) },
        { namespace: 't:ref', declaration: decl('field', [{ field: 'kernelId', target: 't:kernel', onDelete: 'cascade' }, { field: 'campId', target: 't:camp', onDelete: 'cascade' }]) },
      ];
      // The legacy namespace holds nothing: only the resolver knows k1 and k2.
      await put(s, 't:camp', 'c-live', { id: 'c-live', tenantId: 'A' });
      await put(s, 't:camp', 'c-gone', { id: 'c-gone', tenantId: 'A', retired: true });
      await put(s, 't:ref', 'r1', { id: 'r1', tenantId: 'A', kernelId: 'k1', campId: 'c-live' });
      await put(s, 't:ref', 'r2', { id: 'r2', tenantId: 'A', kernelId: 'k2', campId: 'c-gone' }); // k2 lives in tenant B only
      await put(s, 't:ref', 'r3', { id: 'r3', kernelId: 'k1' }); // no tenant: skipped, never guessed
      const r = await scanOrphans(s, { entries: plan, rowsPerSource: 100 });
      expect(ref(r, 't:ref', 'kernelId')).toMatchObject({ status: 'orphans', checked: 2, found: 1, orphans: 1, skipped: 1, sampleIds: ['r2'] });
      expect(resolved.sort()).toEqual(['A|k1', 'A|k2']);
      expect(ref(r, 't:ref', 'campId')).toMatchObject({ status: 'orphans', checked: 2, found: 1, orphans: 1, sampleIds: ['r2'] });
      // The sabotage the ADR names: without the resolver, a live kernel row reads as gone
      // (and the tenantless row is looked up by bare id in the empty legacy namespace).
      __unregisterReferenceTargetResolver('t:kernel');
      const without = await scanOrphans(s, { entries: plan, rowsPerSource: 100 });
      expect(ref(without, 't:ref', 'kernelId')).toMatchObject({ status: 'orphans', orphans: 3, found: 0, skipped: 0 });
    } finally {
      __unregisterReferenceTargetResolver('t:kernel');
      await s.close();
    }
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

  it('ORS-5: a target whose only rows are a nested namespace\'s is empty, not populated', async () => {
    const s = await openStorage('memory://');
    // `t:order` holds no row of its own; the 25 lines under `t:order:line` share its prefix.
    for (let i = 0; i < 25; i += 1) await put(s, 't:order:line', `l${i}`, { orderId: `o${i}` });
    const r = await scanOrphans(s, { entries: entries(true), rowsPerSource: 100 });
    expect(ref(r, 't:order:line', 'orderId')).toMatchObject({ status: 'orphans', checked: 25, orphans: 25 });
    expect(r.totals.suspect).toBe(0);
    await s.close();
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

/**
 * ADR 1222 D5 (REF-8), P7a — the cleanup PREVIEW over the same fixture: which
 * references can be cleaned, a full re-resolving read, holds, and the stored plan.
 * Red when: a reference the scan could not verify, or a census-blind target, is
 * offered for cleanup; a cross-tenant hit or a `keep` row is counted; a held
 * tenant's row (or a tenant-less row while any hold exists) is counted as
 * cleanable; a target that reappeared since the scan is still counted; the plan
 * carries a row id; an expired plan is read back; the off switch is ignored.
 */
describe('ADR 1222 D5 — orphan cleanup preview (P7a)', () => {
  const scan = (): Promise<OrphanScanReport> => scanOrphans(storage, { entries: entries(true), rowsPerSource: 100 });
  const byRef = (plan: { references: Array<{ source: string; field: string; orphans: number; held: number }> }) =>
    Object.fromEntries(plan.references.map((r) => [`${r.source}.${r.field}`, { orphans: r.orphans, held: r.held }]));
  afterEach(async () => { await storage.kvDelete(ORPHAN_CLEANUP_PLAN_KEY); });

  it('counts orphans now, from a full read, for every verified single-target reference, and stores counts only', async () => {
    const report = await scan();
    const t0 = Date.parse('2026-12-23T00:00:00Z');
    const plan = await previewOrphanCleanup(storage, { entries: entries(true), report, now: t0 });
    // o2's customer, tag and meta owner; o3's project (tenant-keyed: B::p1 is gone); line l2's order.
    // o3's customer resolves in tenant A: a cross-tenant hit is a found row, never an orphan.
    // noteId (keep), subjectId (two targets), ghostId and agentId (no resolvable target) are not offered.
    expect(byRef(plan)).toEqual({
      't:order.customerId': { orphans: 1, held: 0 }, 't:order.meta.ownerId': { orphans: 1, held: 0 },
      't:order.projectId': { orphans: 1, held: 0 }, 't:order.tagIds': { orphans: 1, held: 0 }, 't:order:line.orderId': { orphans: 1, held: 0 },
    });
    expect(plan.references.find((r) => r.field === 'customerId')).toMatchObject({ onDelete: 'cascade', rowsRead: 3 });
    expect(plan).toMatchObject({ total: 5, held: 0, createdAt: new Date(t0).toISOString(), expiresAt: new Date(t0 + ORPHAN_CLEANUP_PLAN_TTL_MS).toISOString() });
    // Counts only: no row id reaches the stored plan.
    const stored = await storage.kvGet(ORPHAN_CLEANUP_PLAN_KEY);
    for (const id of ['o2', 'o3', 'l2', 'c-gone', 'tag-gone']) expect(stored).not.toContain(`"${id}"`);
    expect((await readOrphanCleanupPlan(storage, t0 + 1000))?.planId).toBe(plan.planId);
    expect(await readOrphanCleanupPlan(storage, t0 + ORPHAN_CLEANUP_PLAN_TTL_MS + 1)).toBeNull();
  });

  it('a held tenant\'s rows, and rows with no tenant while any hold exists, are counted held, not cleanable', async () => {
    const report = await scan();
    await storage.kvSet('hostext:retention-hold:A', JSON.stringify({ tenantId: 'A', reason: 'litigation', createdAt: '2026-12-01T00:00:00Z' }));
    try {
      const plan = await previewOrphanCleanup(storage, { entries: entries(true), report });
      // o2 is tenant A (held); o3 is tenant B (not held); l2 carries no tenant (held while any hold exists).
      expect(byRef(plan)).toMatchObject({
        't:order.customerId': { orphans: 0, held: 1 }, 't:order.projectId': { orphans: 1, held: 0 }, 't:order:line.orderId': { orphans: 0, held: 1 },
      });
      expect(plan.total).toBe(1);
    } finally {
      await storage.kvDelete('hostext:retention-hold:A');
    }
  });

  it('re-resolves every id: a target that came back after the scan is not counted', async () => {
    const report = await scan();
    await put(storage, 't:customer', 'c-gone', { id: 'c-gone', tenantId: 'A' });
    try {
      const plan = await previewOrphanCleanup(storage, { entries: entries(true), report });
      expect(byRef(plan)['t:order.customerId']).toEqual({ orphans: 0, held: 0 });
      expect(byRef(plan)['t:order.meta.ownerId']).toEqual({ orphans: 0, held: 0 });
    } finally {
      await storage.kvDelete('hostext:t:customer:c-gone');
    }
  });

  it('an unverified reference, a census-blind target and a suspect read are listed as cannot be cleaned, with the reason', async () => {
    const report = await scan();
    const unverified = orphanCleanability({ ...report, verified: [] }, entries(true));
    expect(unverified.cleanable).toEqual([]);
    expect(unverified.cannotClean.map((r) => `${r.source}.${r.field}`)).toContain('t:order.customerId');
    expect(unverified.cannotClean[0]!.reason).toMatch(/no scan has yet resolved/);
    const odd = orphanCleanability({
      ...report,
      references: [
        { ...ref(report, 't:order', 'customerId'), target: 'campaign-orchestration:campaign' },
        { ...ref(report, 't:order', 'tagIds'), status: 'suspect', reason: 'none of 40 referenced ids resolved' },
      ],
    }, entries(true));
    expect(odd.cleanable).toEqual([]);
    expect(odd.cannotClean.map((r) => r.reason)).toEqual([expect.stringMatching(/cannot see this target/), expect.stringMatching(/suspect: none of 40/)]);
    expect(orphanCleanability(null, entries(true))).toEqual({ cleanable: [], cannotClean: [] });
  });

  it('OPENWOP_ORPHAN_CLEANUP=off refuses the preview and stores nothing', async () => {
    process.env.OPENWOP_ORPHAN_CLEANUP = 'off';
    try {
      await expect(previewOrphanCleanup(storage, { entries: entries(true), report: await scan() })).rejects.toBeInstanceOf(OrphanCleanupDisabledError);
      expect(await storage.kvGet(ORPHAN_CLEANUP_PLAN_KEY)).toBeNull();
    } finally {
      delete process.env.OPENWOP_ORPHAN_CLEANUP;
    }
  });
});

/**
 * ADR 1222 D5 (REF-8), P7b — confirm, then the delete job, on a store of its own.
 * Red when: a confirm goes through without the current plan id, the typed total
 * or the backup tick, or a plan confirms twice; a refuse reference is acted on
 * without the operator choosing; a row whose target came back after the preview
 * is deleted (the re-resolve is skipped); a held tenant's row is touched; the job
 * acts on more rows than were confirmed; an unlink drops a live id beside an
 * orphan one; the job leaves its confirmation behind, or writes no result.
 */
describe('ADR 1222 D5 — orphan cleanup confirm and delete (P7b)', () => {
  let s7: Storage;
  const scan7 = (): Promise<OrphanScanReport> => scanOrphans(s7, { entries: entries(true), rowsPerSource: 100 });
  const row = async (ns: string, id: string): Promise<Record<string, unknown> | null> => {
    const raw = await s7.kvGet(`hostext:${ns}:${id}`);
    return raw === null ? null : (JSON.parse(raw) as Record<string, unknown>);
  };
  const drain = async (): Promise<void> => {
    let cursor: string | null = null;
    for (let i = 0; i < 100; i += 1) {
      cursor = (await runOrphanCleanupBatch(s7, cursor, { batchSize: 2, entries: entries(true) })).cursor;
      if (cursor === null) return;
    }
    throw new Error('the job did not finish in 100 batches');
  };
  const previewAndConfirm = async (actions?: Record<string, string>) => {
    const plan = await previewOrphanCleanup(s7, { entries: entries(true), report: await scan7() });
    return { plan, confirmation: await confirmOrphanCleanup(s7, { planId: plan.planId, total: plan.total, backup: true, ...(actions ? { actions } : {}) }) };
  };

  beforeEach(async () => {
    s7 = await openStorage('memory://');
    await put(s7, 't:customer', 'c1', { id: 'c1', tenantId: 'A' });
    await put(s7, 't:tag', 'tag1', { id: 'tag1', tenantId: 'A' });
    await put(s7, 't:proj', 'A::p1', { id: 'p1', tenantId: 'A' });
    // o1: a live tag beside a gone one (unlink keeps tag1), a gone owner (unlink drops the field).
    await put(s7, 't:order', 'o1', { id: 'o1', tenantId: 'A', customerId: 'c1', tagIds: ['tag1', 'tag-gone'], meta: { ownerId: 'c-gone2', note: 'kept' } });
    await put(s7, 't:order', 'o2', { id: 'o2', tenantId: 'A', customerId: 'c-gone' }); // cascade: deleted
    await put(s7, 't:order', 'o3', { id: 'o3', tenantId: 'B', customerId: 'c1', projectId: 'p1' }); // refuse: B::p1 is gone
    await put(s7, 't:order', 'o4', { id: 'o4', tenantId: 'A', meta: { ownerId: 'c1' }, projectId: 'p1' }); // live, and verifies both fields
    await put(s7, 't:order:line', 'l1', { id: 'l1', orderId: 'o1' });
    await put(s7, 't:order:line', 'l2', { id: 'l2', orderId: 'o-gone' }); // cascade, no tenant
  });
  afterEach(async () => { await s7.close(); });

  it('a confirm needs the current plan id, the typed total and the backup tick; refuse actions are closed-world; a plan confirms once', async () => {
    const plan = await previewOrphanCleanup(s7, { entries: entries(true), report: await scan7() });
    const code = async (input: Parameters<typeof confirmOrphanCleanup>[1]): Promise<string | undefined> => {
      try { await confirmOrphanCleanup(s7, input); return undefined; } catch (err) { return err instanceof OrphanCleanupConfirmError ? err.code : String(err); }
    };
    expect(await code({ planId: 'other', total: plan.total, backup: true })).toBe('orphan_cleanup_plan_changed');
    expect(await code({ planId: plan.planId, total: plan.total })).toBe('orphan_cleanup_backup_required');
    expect(await code({ planId: plan.planId, total: plan.total + 1, backup: true })).toBe('orphan_cleanup_total_mismatch');
    expect(await code({ planId: plan.planId, total: plan.total, backup: true, actions: { 't:order|customerId|t:customer': 'leave' } })).toBe('validation_error');
    expect(await code({ planId: plan.planId, total: plan.total, backup: true, actions: { 't:order|projectId|t:proj': 'burn' } })).toBe('validation_error');
    expect(await readOrphanCleanupConfirmation(s7)).toBeNull();
    const c = await confirmOrphanCleanup(s7, { planId: plan.planId, total: plan.total, backup: true });
    expect(Object.fromEntries(c.references.map((r) => [`${r.source}.${r.field}`, r.action]))).toEqual({
      't:order.customerId': 'delete', 't:order.meta.ownerId': 'unlink', 't:order.projectId': 'leave', 't:order.tagIds': 'unlink', 't:order:line.orderId': 'delete',
    });
    expect(await code({ planId: plan.planId, total: plan.total, backup: true })).toBe('orphan_cleanup_no_plan');
  });

  it('deletes and unlinks only orphans, acts on a refuse reference only as chosen, then records the result and clears the confirmation', async () => {
    await previewAndConfirm({ 't:order|projectId|t:proj': 'unlink' });
    await drain();
    expect(await row('t:order', 'o2')).toBeNull();
    expect(await row('t:order:line', 'l2')).toBeNull();
    expect(await row('t:order', 'o1')).toEqual({ id: 'o1', tenantId: 'A', customerId: 'c1', tagIds: ['tag1'], meta: { note: 'kept' } });
    expect(await row('t:order', 'o3')).toEqual({ id: 'o3', tenantId: 'B', customerId: 'c1' });
    expect(await row('t:order', 'o4')).toEqual({ id: 'o4', tenantId: 'A', meta: { ownerId: 'c1' }, projectId: 'p1' });
    expect(await row('t:order:line', 'l1')).not.toBeNull();
    const result = await readOrphanCleanupResult(s7);
    expect(Object.fromEntries(result!.references.map((r) => [`${r.source}.${r.field}`, r.acted]))).toEqual({
      't:order.customerId': 1, 't:order.meta.ownerId': 1, 't:order.projectId': 1, 't:order.tagIds': 1, 't:order:line.orderId': 1,
    });
    expect(await readOrphanCleanupConfirmation(s7)).toBeNull();
    const audit = (await s7.listAudit({ limit: 50 })).filter((a) => a.action === 'data_health.orphan_cleanup_finished');
    expect(audit).toHaveLength(1);
    for (const id of ['o2', 'l2', 'c-gone', 'tag-gone']) expect(JSON.stringify(audit[0]!.payload)).not.toContain(`"${id}"`);
  });

  it('re-resolves at delete time: a row whose target came back after the confirm survives', async () => {
    await previewAndConfirm();
    await put(s7, 't:customer', 'c-gone', { id: 'c-gone', tenantId: 'A' }); // o2's customer reappears
    await drain();
    expect(await row('t:order', 'o2')).not.toBeNull();
    expect(await row('t:order:line', 'l2')).toBeNull(); // the rest of the plan still ran
    expect((await readOrphanCleanupResult(s7))!.references.find((r) => r.field === 'customerId')).toMatchObject({ acted: 0 });
  });

  it('a held tenant\'s orphan rows, and rows with no tenant while any hold exists, are left alone', async () => {
    await previewAndConfirm();
    await s7.kvSet('hostext:retention-hold:A', JSON.stringify({ tenantId: 'A', reason: 'litigation', createdAt: '2026-12-01T00:00:00Z' }));
    await drain();
    expect(await row('t:order', 'o2')).not.toBeNull();
    expect((await row('t:order', 'o1'))!.tagIds).toEqual(['tag1', 'tag-gone']);
    expect(await row('t:order:line', 'l2')).not.toBeNull();
    expect((await readOrphanCleanupResult(s7))!.references.find((r) => r.field === 'tagIds')).toMatchObject({ acted: 0, held: 1 });
  });

  it('stops a reference whose live orphans outnumber the confirmed count', async () => {
    await previewAndConfirm();
    await put(s7, 't:order', 'o9', { id: 'o9', tenantId: 'A', customerId: 'c-gone-later' }); // a new orphan after the preview
    await drain();
    // Keys are read in order: o2 is deleted (1 of 1 confirmed), o9 stops the reference.
    expect(await row('t:order', 'o2')).toBeNull();
    expect(await row('t:order', 'o9')).not.toBeNull();
    expect((await readOrphanCleanupResult(s7))!.references.find((r) => r.field === 'customerId')).toMatchObject({ acted: 1, stopped: 'count-above-confirmed' });
  });

  it('OPENWOP_ORPHAN_CLEANUP=off refuses the confirm', async () => {
    const plan = await previewOrphanCleanup(s7, { entries: entries(true), report: await scan7() });
    process.env.OPENWOP_ORPHAN_CLEANUP = 'off';
    try {
      await expect(confirmOrphanCleanup(s7, { planId: plan.planId, total: plan.total, backup: true })).rejects.toBeInstanceOf(OrphanCleanupDisabledError);
      expect(await readOrphanCleanupConfirmation(s7)).toBeNull();
    } finally {
      delete process.env.OPENWOP_ORPHAN_CLEANUP;
    }
  });
});

/**
 * ADR 1222 D5, P7c — the run-children lane, on a SQLite file so a test can plant
 * child rows whose run is gone (the adapter refuses to write them itself).
 * Red when: the preview misses a run-child table's orphan rows or counts a live
 * run's; a held tenant's row, or a row of a table with no tenant column while
 * any hold exists, is deleted; a run that came back after the preview is
 * touched; the job deletes more rows than were confirmed. Every run-child table
 * has a tenant column, so a hold keeps only held and tenant-less rows.
 */
describe('ADR 1222 D5 — orphan cleanup, the run-children lane (P7c)', () => {
  let dir = '';
  let s8: Storage;
  let raw: Database.Database;
  const evt = (runId: string, seq: number, tenant: string | null): void => {
    raw.prepare(`INSERT INTO events (event_id, run_id, sequence, type, payload, timestamp, tenant_id) VALUES (?, ?, ?, 'x', '{}', '2026-12-01T00:00:00Z', ?)`).run(`${runId}-${seq}`, runId, seq, tenant);
  };
  const ann = (runId: string, n: number): void => {
    raw.prepare(`INSERT INTO annotations (annotation_id, run_id, tenant_id, payload, created_at) VALUES (?, ?, 'A', '{}', '2026-12-01T00:00:00Z')`).run(`${runId}-a${n}`, runId);
  };
  const count = (table: string, runId: string): number => (raw.prepare(`SELECT count(*) AS n FROM ${table} WHERE run_id = ?`).get(runId) as { n: number }).n;
  const drain = async (batchSize = 2): Promise<void> => {
    let cursor: string | null = null;
    for (let i = 0; i < 200; i += 1) {
      cursor = (await runOrphanCleanupBatch(s8, cursor, { batchSize, entries: [] })).cursor;
      if (cursor === null) return;
    }
    throw new Error('the job did not finish in 200 batches');
  };
  const runChildRefs = (plan: { references: Array<{ source: string; orphans: number; held: number }> }) =>
    Object.fromEntries(plan.references.filter((r) => r.source.startsWith(RUN_CHILD_SOURCE_PREFIX)).map((r) => [r.source.slice(RUN_CHILD_SOURCE_PREFIX.length), { orphans: r.orphans, held: r.held }]));

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'adr1222-p7c-'));
    const path = join(dir, 'run.db');
    s8 = await openStorage(`sqlite://${path}`);
    raw = new Database(path);
    raw.prepare(`INSERT INTO runs (run_id, workflow_id, status, created_at, updated_at, tenant_id) VALUES ('run-live', 'wf', 'completed', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', 'A')`).run();
    evt('run-live', 1, 'A');
    for (const r of ['run-gone-1', 'run-gone-2']) { evt(r, 1, 'A'); evt(r, 2, 'A'); }
    evt('run-gone-b', 1, 'B');
    evt('run-gone-null', 1, null);
    ann('run-gone-1', 1);
  });
  afterEach(async () => {
    raw.close();
    await s8.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('the preview counts each table\'s rows whose run is gone, never a live run\'s; the job deletes exactly those and finishes', async () => {
    const plan = await previewOrphanCleanup(s8, { entries: [], report: null });
    expect(runChildRefs(plan)).toEqual({ events: { orphans: 6, held: 0 }, annotations: { orphans: 1, held: 0 } });
    expect(plan.total).toBe(7);
    await confirmOrphanCleanup(s8, { planId: plan.planId, total: plan.total, backup: true });
    await drain();
    for (const r of ['run-gone-1', 'run-gone-2', 'run-gone-b', 'run-gone-null']) expect(count('events', r)).toBe(0);
    expect(count('annotations', 'run-gone-1')).toBe(0);
    expect(count('events', 'run-live')).toBe(1);
    const result = await readOrphanCleanupResult(s8);
    expect(result?.references.find((r) => r.source === `${RUN_CHILD_SOURCE_PREFIX}events`)).toMatchObject({ action: 'delete', confirmed: 6, acted: 6, held: 0, changed: 0 });
    expect(await readOrphanCleanupConfirmation(s8)).toBeNull();
  });

  it('a hold keeps the held tenant\'s rows and the tenant-less rows, and deletes the rest; a run that came back is not touched', async () => {
    await s8.kvSet('hostext:retention-hold:B', JSON.stringify({ tenantId: 'B', reason: 'litigation', createdAt: '2026-12-01T00:00:00Z' }));
    const plan = await previewOrphanCleanup(s8, { entries: [], report: null });
    // events: 4 of tenant A go; B's row and the NULL-tenant row are held. The annotation is tenant A's: it goes.
    expect(runChildRefs(plan)).toEqual({ events: { orphans: 4, held: 2 }, annotations: { orphans: 1, held: 0 } });
    await confirmOrphanCleanup(s8, { planId: plan.planId, total: plan.total, backup: true });
    // run-gone-2 comes back between the preview and the job.
    raw.prepare(`INSERT INTO runs (run_id, workflow_id, status, created_at, updated_at, tenant_id) VALUES ('run-gone-2', 'wf', 'completed', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', 'A')`).run();
    await drain();
    expect(count('events', 'run-gone-1')).toBe(0);
    expect(count('events', 'run-gone-2')).toBe(2);
    expect(count('events', 'run-gone-b')).toBe(1);
    expect(count('events', 'run-gone-null')).toBe(1);
    expect(count('annotations', 'run-gone-1')).toBe(0);
    expect((await readOrphanCleanupResult(s8))?.references.find((r) => r.source === `${RUN_CHILD_SOURCE_PREFIX}events`)).toMatchObject({ acted: 2, held: 2 });
  });

  it('the job stops a table rather than delete more rows than were confirmed', async () => {
    const plan = await previewOrphanCleanup(s8, { entries: [], report: null });
    await confirmOrphanCleanup(s8, { planId: plan.planId, total: plan.total, backup: true });
    for (let i = 3; i < 6; i += 1) evt('run-gone-1', i, 'A'); // three more orphan rows after the preview
    await drain(100);
    const tally = (await readOrphanCleanupResult(s8))?.references.find((r) => r.source === `${RUN_CHILD_SOURCE_PREFIX}events`);
    expect(tally?.stopped).toBe('count-above-confirmed');
    expect(tally!.acted).toBeLessThanOrEqual(6);
  });
});
