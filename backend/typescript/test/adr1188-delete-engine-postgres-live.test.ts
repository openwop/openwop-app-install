/**
 * ADR 1188 grade fix DEL-8 (2026-11-29) — the delete engine's reference read on
 * REAL Postgres. The main suite runs on `memory://` (in-memory SQLite) only, so
 * the Postgres SQL (`ORDER BY k USING ~<~`, the scan cap, the `tenant_id`
 * narrowing, the excluded child ranges, `beginTenantTx`) was never executed by a
 * test. pg-mem does not implement the `~<~` operator class, so this lane needs a
 * real server.
 *
 * Runs against `OPENWOP_PG_TEST_DSN` when set, else skips with a notice. It
 * writes rows under a unique `hostext:adr1188live<ts>:` prefix and deletes them.
 *
 * Pins case (13)'s contract on Postgres: LIMIT cap+1 in key order, the scan cap
 * reported through `scanned`, another tenant's stamped rows outside the range,
 * a child namespace excluded; and a compare over those rows finds the miss.
 *
 * Written while a peer's merge train held the shared heavy slot: NOT YET RUN.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Storage } from '../src/storage/storage.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { compareDelete } from '../src/host/deleteEngine.js';
import { ORPHAN_SCAN_REPORT_KEY, referenceTrustKey, type CatalogEntryLike } from '../src/host/orphanScan.js';
import type { CollectionDeclaration, ReferenceDeclaration } from '../src/host/dataCatalog.js';

const dsn = process.env.OPENWOP_PG_TEST_DSN;
const NS = `adr1188live${Date.now()}`;
let storage: Storage | null = null;
let savedReport: string | null = null;

const decl = (tenantKey: CollectionDeclaration['tenantKey'], references: ReferenceDeclaration[] = []): CollectionDeclaration => ({
  owner: 'test', description: 'a test store', tenantKey, pii: [], erasure: 'not-subject-keyed', retention: { kind: 'operational', days: 1 }, references,
});

beforeAll(async () => {
  if (!dsn) {
    console.warn('[adr1188-delete-engine-postgres-live] no OPENWOP_PG_TEST_DSN — skipping.');
    return;
  }
  storage = await openPostgresStorage(dsn);
  savedReport = await storage.kvGet(ORPHAN_SCAN_REPORT_KEY);
});

afterAll(async () => {
  if (!storage) return;
  for (const r of await storage.kvList(`hostext:${NS}`)) await storage.kvDelete(r.key);
  if (savedReport === null) await storage.kvDelete(ORPHAN_SCAN_REPORT_KEY); else await storage.kvSet(ORPHAN_SCAN_REPORT_KEY, savedReport);
  await storage.close();
});

describe.skipIf(!dsn)('ADR 1188 DEL-8 — the reference read on real Postgres', () => {
  it('kvScanContaining: LIMIT in key order, the scan cap, the tenant stamp and an excluded child range', async () => {
    const s = storage!;
    const base = `hostext:${NS}:line:`;
    for (let i = 0; i < 4; i += 1) await s.kvSet(`${base}k${i}`, JSON.stringify({ tenantId: 'ta', parentId: 'p13' }));
    await s.kvSet(`${base}k8`, JSON.stringify({ tenantId: 'tb', parentId: 'p13' }), { ns: `${NS}:line`, tenantId: 'tb' });
    await s.kvSet(`hostext:${NS}:line:sub:k0`, JSON.stringify({ tenantId: 'ta', parentId: 'p13' }));
    const limited = await s.kvScanContaining!(base, '"p13"', { limit: 2, scanCap: 50, timeoutMs: 5000 });
    expect(limited.rows.map((x) => x.key)).toEqual([`${base}k0`, `${base}k1`]);
    const capped = await s.kvScanContaining!(base, '"p13"', { limit: 50, scanCap: 2, timeoutMs: 5000 });
    expect(capped.scanned).toBe(3); // read to cap + 1: the range was cut
    const mine = await s.kvScanContaining!(base, '"p13"', { limit: 50, scanCap: 50, timeoutMs: 5000, tenantId: 'ta', excludePrefixes: [`hostext:${NS}:line:sub:`] });
    expect(mine.rows.map((x) => x.key)).toEqual([`${base}k0`, `${base}k1`, `${base}k2`, `${base}k3`]);
    expect(mine.scanned).toBe(4);
  });

  it('compareDelete over Postgres finds the miss and trusts only a verified reference', async () => {
    const s = storage!;
    const entries: CatalogEntryLike[] = [
      { namespace: `${NS}:parent`, declaration: decl('field') },
      { namespace: `${NS}:line`, declaration: decl('field', [{ field: 'parentId', target: `${NS}:parent`, onDelete: 'cascade' }]) },
      { namespace: `${NS}:line:sub` }, // a child namespace: its rows are its own, excluded in SQL
    ];
    await s.kvSet(ORPHAN_SCAN_REPORT_KEY, JSON.stringify({
      version: 1, generatedAt: new Date().toISOString(), rowsPerSource: 1,
      totals: { references: 1, resolvable: 1, unresolvable: 0, unsupported: 0, rowsRead: 0, orphans: 0, referencesWithOrphans: 0, keptDangling: 0, crossTenant: 0, suspect: 0, truncated: 0 },
      references: [], needsRowKey: [], verified: [referenceTrustKey(`${NS}:line`, 'parentId', `${NS}:parent`)],
    }));
    const r = await compareDelete(s, `${NS}:parent`, 'ta', 'p13', { entries, rowsPerRef: 10 });
    expect(r.target).toBe('gone');
    expect(r.references[0]).toMatchObject({ status: 'missed', remaining: 4, truncated: false });
    const none = await compareDelete(s, `${NS}:parent`, 'ta', 'p-none', { entries, rowsPerRef: 10 });
    expect(none.references[0]?.status).toBe('clean');
    expect(none.complete).toBe(true);
  });
});
