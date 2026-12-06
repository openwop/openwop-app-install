/**
 * ADR 1189 (ISO-5) — the tenant settings on REAL Postgres, read back with
 * `current_setting`.
 *
 * Runs against `OPENWOP_PG_TEST_DSN` when set, else skips with a notice (no
 * Docker fallback; this lane is run by hand with a local Postgres 15). It
 * creates no table and writes no row: it opens transactions, reads settings,
 * and deletes a run id that does not exist. Safe on a shared test database.
 *
 * Pins:
 *   1. inside a request-scoped transaction, `current_setting('app.tenant_id')`
 *      is the request tenant;
 *   2. a worker's transaction reads `app.tenant_bypass = 'on'` and its job;
 *   3. the setting does NOT survive COMMIT on the same pooled connection (a
 *      pool of ONE, so the next checkout is provably the same backend);
 *   4. the adapter counts untenanted statements by call site;
 *   5. TXC-N6: a surface-backend transaction (`foreignDb`) carries the tenant
 *      or the bypass, and its `alsoInBegin` SET LOCAL still applies.
 *
 * Live-infra: skipped in `npm run ci` (no DSN), so it is not sabotage-probed in
 * the gate.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { Storage } from '../src/storage/storage.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { beginTenantTx, beginTenantTxFolded, resetTenantTxCountsForTests, tenantTxCounts } from '../src/storage/tenantTxContext.js';
import { runUnderContract, runUnderWorkerContract } from '../src/storage/eventEraAdapter.js';

const dsn = process.env.OPENWOP_PG_TEST_DSN;
let pool: pg.Pool | null = null;
let storage: Storage | null = null;

beforeAll(async () => {
  if (!dsn) {
    console.warn('[adr1189-tenant-tx-context-postgres-live] no OPENWOP_PG_TEST_DSN — skipping.');
    return;
  }
  pool = new pg.Pool({ connectionString: dsn, max: 1 });
  storage = await openPostgresStorage(dsn);
});

afterAll(async () => {
  await pool?.end();
  await storage?.close();
});

beforeEach(() => { delete process.env.OPENWOP_DB_TENANT_CONTEXT; resetTenantTxCountsForTests(); });

/** Run `fn` in one transaction opened by `beginTenantTx`, then COMMIT. */
async function inTx<T>(site: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<{ value: T; pid: number }> {
  const c = await pool!.connect();
  try {
    await beginTenantTx(c, site);
    const value = await fn(c);
    const pid = (await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    await c.query('COMMIT');
    return { value, pid };
  } catch (err) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

const setting = async (c: pg.PoolClient, name: string): Promise<string | null> =>
  (await c.query<{ v: string | null }>(`SELECT current_setting($1, true) AS v`, [name])).rows[0]!.v;

describe.skipIf(!dsn)('ADR 1189 — tenant context on real Postgres', () => {
  it('a request transaction carries the request tenant', async () => {
    const { value } = await runUnderContract(2, () => inTx('live', (c) => setting(c, 'app.tenant_id')), () => 'tenant-live-a');
    expect(value).toBe('tenant-live-a');
  });

  it('a worker transaction carries the bypass marker and its job, and no tenant', async () => {
    const { value } = await runUnderWorkerContract(() => inTx('live', async (c) => ({
      bypass: await setting(c, 'app.tenant_bypass'),
      job: await setting(c, 'app.tenant_job'),
      tenant: await setting(c, 'app.tenant_id'),
    })), { job: 'adr1189-live' });
    expect(value.bypass).toBe('on');
    expect(value.job).toBe('adr1189-live');
    expect(value.tenant === null || value.tenant === '').toBe(true);
  });

  it('the setting does not leak to the next transaction on the same pooled connection', async () => {
    const first = await runUnderContract(2, () => inTx('live', (c) => setting(c, 'app.tenant_id')), () => 'tenant-live-leak');
    const second = await inTx('live', async (c) => ({ tenant: await setting(c, 'app.tenant_id'), bypass: await setting(c, 'app.tenant_bypass') }));
    expect(first.value).toBe('tenant-live-leak');
    expect(second.pid).toBe(first.pid); // the same backend: a pool of one
    // ADR 1185 D1 measured it: after a SET LOCAL ends, the session reads '' (not NULL).
    expect(second.value.tenant === null || second.value.tenant === '').toBe(true);
    expect(second.value.bypass === null || second.value.bypass === '').toBe(true);
    // And outside any transaction on that connection.
    const c = await pool!.connect();
    try {
      expect(['', null]).toContain(await setting(c, 'app.tenant_id'));
    } finally {
      c.release();
    }
  });

  it('a rolled-back transaction leaks nothing either', async () => {
    const c = await pool!.connect();
    try {
      await runUnderContract(2, () => beginTenantTx(c, 'live'), () => 'tenant-live-rb');
      expect(await setting(c, 'app.tenant_id')).toBe('tenant-live-rb');
      await c.query('ROLLBACK');
      expect(['', null]).toContain(await setting(c, 'app.tenant_id'));
    } finally {
      c.release();
    }
  });

  it('the adapter counts untenanted statements by call site, and its transactions by scope', async () => {
    await storage!.getRun('adr1189-live-missing');
    await runUnderContract(2, () => storage!.getRun('adr1189-live-missing'), () => 'tenant-live-a');
    await runUnderContract(2, () => storage!.deleteRun('adr1189-live-missing'), () => 'tenant-live-a');
    const counts = tenantTxCounts();
    expect(counts.untenantedStatementSites.find((s) => s.site === 'getRun')?.count).toBe(1);
    expect(counts.statements.tenant).toBeGreaterThanOrEqual(1);
    expect(counts.transactions.tenant).toBe(1);
  });

  // ADR 1189 grade fix TXC-5 (2026-11-29; written while a peer train held the heavy slot, NOT YET RUN).
  it('TXC-5: the FOLDED form sets the tenant in the advisory-lock statement, before any data statement', async () => {
    const c = await pool!.connect();
    try {
      const fold = await runUnderContract(2, () => beginTenantTxFolded(c, 'appendEvent'), () => 'tenant-live-fold');
      await c.query(`SELECT pg_advisory_xact_lock(hashtext($1), 1)${fold.sql(2)}`, ['adr1189-live-run', ...fold.params]);
      expect(await setting(c, 'app.tenant_id')).toBe('tenant-live-fold');
      await c.query('ROLLBACK');
      expect(['', null]).toContain(await setting(c, 'app.tenant_id'));
    } finally {
      c.release();
    }
  });

  it('TXC-4: kvScanContaining opens its transaction through beginTenantTx (a host job binds the bypass)', async () => {
    resetTenantTxCountsForTests();
    await runUnderWorkerContract(() => storage!.kvScanContaining!('hostext:adr1189-live-none:', '"x"', { limit: 1, scanCap: 1, timeoutMs: 1000 }), { job: 'adr1189-live-scan' });
    expect(tenantTxCounts().transactions.bypass).toBe(1);
  });

  it('TXC-N6: a surface-backend transaction (foreignDb) carries the tenant AND its BEGIN-message SET LOCAL', async () => {
    const c = await pool!.connect();
    try {
      await runUnderContract(2, () => beginTenantTx(c, 'live-foreign', undefined, { alsoInBegin: 'SET LOCAL statement_timeout = 4321', foreignDb: true }), () => 'tenant-live-f');
      expect(await setting(c, 'app.tenant_id')).toBe('tenant-live-f');
      expect(await setting(c, 'statement_timeout')).toBe('4321ms');
      await c.query('COMMIT');
      expect(await setting(c, 'app.tenant_id')).not.toBe('tenant-live-f');
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
  });

  it('TXC-N6: a host job on a surface backend binds the bypass in the same message as its SET LOCAL', async () => {
    const c = await pool!.connect();
    try {
      await beginTenantTx(c, 'live-foreign', { hostJob: 'adr1189-live-hnsw' }, { alsoInBegin: 'SET LOCAL statement_timeout = 4321', foreignDb: true });
      expect(await setting(c, 'app.tenant_bypass')).toBe('on');
      expect(await setting(c, 'app.tenant_job')).toBe('adr1189-live-hnsw');
      expect(await setting(c, 'statement_timeout')).toBe('4321ms');
      await c.query('COMMIT');
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
  });
});
