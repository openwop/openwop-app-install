/**
 * ADR 1181 (grade-data ORS-4 / OBS-2) — a cross-tenant hit is never `clean`, and
 * Data Health shows cross-tenant and suspect totals.
 *
 * WHY THIS EXISTS. A reference whose every id resolved, but to a row of another
 * tenant, reported `clean`, and the Data Health check said "no problems". That is
 * a tenant-isolation signal folded into a green answer.
 *
 * Red when: a reference with cross-tenant hits and no missing ids reports
 * `clean` (1); the report stops counting references with cross-tenant hits (1);
 * Data Health reports `clean` while the stored report has cross-tenant hits, or
 * drops the cross-tenant or suspect totals from its params (2, 3).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { CollectionDeclaration, ReferenceDeclaration } from '../src/host/dataCatalog.js';
import { scanOrphans, ORPHAN_SCAN_REPORT_KEY, type CatalogEntryLike, type OrphanScanReport } from '../src/host/orphanScan.js';
import { buildDataHealthReport } from '../src/features/data-health/service.js';

const decl = (tenantKey: CollectionDeclaration['tenantKey'], references: ReferenceDeclaration[] = []): CollectionDeclaration => ({
  owner: 'test', description: 'a test store', tenantKey, pii: [], erasure: 'not-subject-keyed',
  retention: { kind: 'operational', days: 30 }, references,
});
const put = (s: Storage, ns: string, id: string, row: Record<string, unknown>): Promise<void> => s.kvSet(`hostext:${ns}:${id}`, JSON.stringify(row));
const entries: CatalogEntryLike[] = [
  { namespace: 'x:cust', declaration: decl('indexed') },
  { namespace: 'x:order', declaration: decl('field', [{ field: 'customerId', target: 'x:cust', onDelete: 'cascade' }]) },
  { namespace: 'x:note', declaration: decl('field', [{ field: 'customerId', target: 'x:cust', onDelete: 'keep' }]) },
];

let storage: Storage;
beforeAll(async () => {
  storage = await openStorage('memory://');
  await put(storage, 'x:cust', 'c1', { id: 'c1', tenantId: 'A' });
  await put(storage, 'x:order', 'o1', { id: 'o1', tenantId: 'A', customerId: 'c1' });
  await put(storage, 'x:order', 'o2', { id: 'o2', tenantId: 'B', customerId: 'c1' });
  await put(storage, 'x:note', 'n1', { id: 'n1', tenantId: 'B', customerId: 'c1' });
});
afterAll(async () => { await storage.close(); });

const report = (totals: Partial<OrphanScanReport['totals']>): OrphanScanReport => ({
  version: 1, generatedAt: '2026-11-28T03:00:00.000Z', rowsPerSource: 100, needsRowKey: [], references: [],
  totals: { references: 3, resolvable: 3, unresolvable: 0, unsupported: 0, rowsRead: 3, orphans: 0, referencesWithOrphans: 0, keptDangling: 0, crossTenant: 0, referencesCrossTenant: 0, suspect: 0, truncated: 0, ...totals },
});

describe('ADR 1181 — cross-tenant hits are reported, never clean', () => {
  it('1. a reference with cross-tenant hits and no missing ids is `cross-tenant`', async () => {
    const r = await scanOrphans(storage, { entries, rowsPerSource: 100 });
    const order = r.references.find((x) => x.source === 'x:order')!;
    expect(order).toMatchObject({ status: 'cross-tenant', orphans: 0, crossTenant: 1 });
    // A keep reference with no dangling ids is cross-tenant too.
    expect(r.references.find((x) => x.source === 'x:note')).toMatchObject({ status: 'cross-tenant', dangling: 0, crossTenant: 1 });
    expect(r.totals).toMatchObject({ crossTenant: 2, referencesCrossTenant: 2, orphans: 0 });
  });

  it('2. Data Health shows a cross-tenant report as its own code with the totals in params', async () => {
    const s = await openStorage('memory://');
    await s.kvSet(ORPHAN_SCAN_REPORT_KEY, JSON.stringify(report({ crossTenant: 4, referencesCrossTenant: 2, suspect: 1 })));
    const dh = await buildDataHealthReport({ storage: s, env: {} });
    const c = dh.checks.find((x) => x.id === 'orphans');
    expect(c).toMatchObject({ status: 'info', code: 'cross-tenant', params: { crossTenant: 4, crossTenantReferences: 2, suspect: 1 } });
    expect(c?.detail).toContain('4 referenced row(s) belong to another tenant');
    await s.close();
  });

  it('3. a clean report still carries suspect and cross-tenant totals (an old stored report reads as 0)', async () => {
    const s = await openStorage('memory://');
    const old = report({ suspect: 2 });
    delete old.totals.referencesCrossTenant;
    await s.kvSet(ORPHAN_SCAN_REPORT_KEY, JSON.stringify(old));
    const c = (await buildDataHealthReport({ storage: s, env: {} })).checks.find((x) => x.id === 'orphans');
    expect(c).toMatchObject({ status: 'ok', code: 'clean', params: { crossTenant: 0, crossTenantReferences: 0, suspect: 2 } });
    expect(c?.detail).toContain('2 reference(s) look misdeclared');
    await s.close();
  });
});
