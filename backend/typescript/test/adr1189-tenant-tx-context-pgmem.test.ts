/**
 * ADR 1189 (ISO-5) — the REAL Postgres adapter on pg-mem: its transactions send
 * the tenant setting, a worker's send the bypass marker in the BEGIN message,
 * the switch removes both, and autocommit statements are counted by scope with
 * the untenanted ones named by call site.
 *
 * pg-mem has `set_config` but no `current_setting`, so the values are read back
 * only on real Postgres (`adr1189-tenant-tx-context-postgres-live.test.ts`).
 * Here the statements pg-mem received are the evidence.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { pgMemAdapters, seen } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { newDb } = require('pg-mem') as typeof import('pg-mem');
  const db = newDb();
  const seen: string[] = [];
  db.on('query', (q: string) => { seen.push(q); });
  return { pgMemAdapters: db.adapters.createPg(), seen };
});
vi.mock('pg', () => ({ default: pgMemAdapters, ...pgMemAdapters }));

import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { PROBE_SQL, resetTenantTxCountsForTests, tenantContextLatch, tenantTxCounts } from '../src/storage/tenantTxContext.js';
import { runUnderContract, runUnderWorkerContract } from '../src/storage/eventEraAdapter.js';
import type { Storage } from '../src/storage/storage.js';
import { lastRunChildFkReconcile } from '../src/storage/postgres/runChildFks.js';

const ENV = 'OPENWOP_DB_TENANT_CONTEXT';
let storage: Storage;
let saved: string | undefined;

let bootQueries: string[] = [];
beforeAll(async () => {
  storage = await openPostgresStorage('postgres://test/test');
  // ADR 1222 D3 — boot starts the run-child FK reconciler without awaiting it. It runs on its own
  // connection under the bypass marker (a host job), so let it finish before any case reads the
  // shared query log: its statements are not the transaction under test.
  await vi.waitFor(() => expect(lastRunChildFkReconcile()).not.toBeNull(), { timeout: 10_000 });
  bootQueries = [...seen];
});
beforeEach(() => { saved = process.env[ENV]; delete process.env[ENV]; seen.length = 0; resetTenantTxCountsForTests(); });
afterEach(() => { if (saved === undefined) delete process.env[ENV]; else process.env[ENV] = saved; });

const setConfigs = (): string[] => seen.filter((q) => /set_config\('app\./.test(q));

describe('ADR 1189 review — the boot probe', () => {
  it('runs once after migrations, rolls back, and leaves the feature on when set_config works', () => {
    const isProbe = (q: string): boolean => q.includes(PROBE_SQL);
    const at = bootQueries.findIndex(isProbe);
    expect(at).toBeGreaterThan(0);
    expect(bootQueries[at - 1]?.trim()).toMatch(/^begin;?$/i);
    expect(bootQueries[at + 1]?.trim()).toMatch(/^rollback;?$/i);
    expect(bootQueries.filter(isProbe)).toHaveLength(1);
    expect(tenantContextLatch()).toBeNull();
  });
});

describe('ADR 1189 — postgres adapter transactions (pg-mem)', () => {
  it('a request tenant reaches the transaction (deleteRun of a missing run: a real BEGIN/COMMIT, no rows)', async () => {
    await expect(runUnderContract(2, () => storage.deleteRun('adr1189-missing'), () => 'tenant-a')).resolves.toBe(false);
    const sets = setConfigs();
    expect(sets.some((q) => q.includes(`'app.tenant_id'`) && q.includes('tenant-a'))).toBe(true);
    expect(sets.some((q) => q.includes('app.tenant_bypass'))).toBe(false);
    expect(tenantTxCounts().transactions).toMatchObject({ tenant: 1, none: 0 });
  });

  it('a worker transaction carries the bypass marker and its job', async () => {
    await runUnderWorkerContract(() => storage.deleteRun('adr1189-missing'), { job: 'adr1189-job' });
    const sets = setConfigs();
    expect(sets.some((q) => q.includes(`'app.tenant_bypass'`) && q.includes('adr1189-job'))).toBe(true);
    expect(sets.some((q) => q.includes(`'app.tenant_id'`))).toBe(false);
    expect(tenantTxCounts().transactions.bypass).toBe(1);
  });

  it('a transaction with no scope sends no setting and is counted by method', async () => {
    await storage.deleteRun('adr1189-missing');
    expect(setConfigs()).toEqual([]);
    expect(tenantTxCounts().untenantedTxSites).toEqual([{ site: 'deleteRun', count: 1 }]);
  });

  it('off: no setting is sent and nothing is counted', async () => {
    process.env[ENV] = 'off';
    await runUnderContract(2, () => storage.deleteRun('adr1189-missing'), () => 'tenant-a');
    await storage.getRun('adr1189-missing');
    expect(setConfigs()).toEqual([]);
    const c = tenantTxCounts();
    expect(c.transactions).toEqual({ tenant: 0, bypass: 0, none: 0 });
    expect(c.statements).toEqual({ tenant: 0, bypass: 0, none: 0 });
  });

  it('the untenanted autocommit counter names the storage method, and a scoped statement is not in it', async () => {
    await storage.getRun('adr1189-missing');
    await storage.getRun('adr1189-missing');
    await runUnderContract(2, () => storage.getRun('adr1189-missing'), () => 'tenant-a');
    const c = tenantTxCounts();
    expect(c.statements.none).toBeGreaterThanOrEqual(2);
    expect(c.statements.tenant).toBeGreaterThanOrEqual(1);
    expect(c.untenantedStatementSites.find((s) => s.site === 'getRun')?.count).toBe(2);
    // Counting adds no statement: an autocommit read sends no set_config.
    expect(setConfigs()).toEqual([]);
  });

  it('no query result changes: the same read answers the same with and without a tenant', async () => {
    const bare = await storage.getRun('adr1189-missing');
    const scoped = await runUnderContract(2, () => storage.getRun('adr1189-missing'), () => 'tenant-a');
    expect(scoped).toEqual(bare);
  });
});
