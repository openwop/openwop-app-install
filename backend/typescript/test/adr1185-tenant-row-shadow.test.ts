/**
 * ADR 1185 ISO-6a — the app-side result-row tenant shadow (Wave 3 ruling §2.1).
 *
 * Both adapters in lockstep: the REAL Postgres adapter on pg-mem (its
 * `pool.query` pass-through and a transaction client through `beginTenantTx`)
 * and the REAL SQLite adapter (its `db.prepare` wrap). A row of another tenant
 * returned to a tenant's statement is counted by table; the host-job bypass, an
 * unscoped statement, and shared-read / host-only tables are not; off means no
 * inspection at all, no client wrapped and no `prepare` wrapped; the result the
 * caller sees is unchanged. The Data Health `rls-shadow` codes close it out.
 *
 * Sabotage witnesses (2026-11-30), each red with its fix removed:
 *  - countedQuery without the watchPgResult line → "postgres: a cross-tenant
 *    read is counted on runs" red;
 *  - `shadowJudges` without the hostJob test → "a host job is not stamped,
 *    even one carrying a tenant" red (tenant teardown runs as a host job FOR a
 *    tenant);
 *  - `shadowSkipsTable` returning false → "shared-read and host-only tables are
 *    skipped" red;
 *  - `tenantRowShadowOn` returning true regardless of the env → "off: nothing
 *    is inspected" red;
 *  - installSqliteRowShadow call removed from openSqliteStorage → "sqlite: a
 *    cross-tenant read is counted" red;
 *  - stampTxClient call removed from beginTenantTx → "a transaction client
 *    stamped by beginTenantTx" red (both cases);
 *  - frontend: the `rls-shadow/violations` case or the en `_one` form removed →
 *    dataHealthPage "the rls-shadow check is localized" red.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { pgMemAdapters } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { newDb } = require('pg-mem') as typeof import('pg-mem');
  return { pgMemAdapters: newDb().adapters.createPg() };
});
vi.mock('pg', () => ({ default: pgMemAdapters, ...pgMemAdapters }));

import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { runUnderContract, runUnderWorkerContract } from '../src/storage/eventEraAdapter.js';
import { beginTenantTx } from '../src/storage/tenantTxContext.js';
import {
  inspectRows, installSqliteRowShadow, resetTenantRowShadowForTests, statementFingerprint, statementTable,
  stampTxClient, tenantRowShadowSnapshot,
} from '../src/storage/tenantRowShadow.js';
import { rlsShadowCheck } from '../src/features/data-health/service.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';

const ENV = 'OPENWOP_TENANT_SHADOW';
let saved: string | undefined;

function setMode(v: 'log' | 'off'): void {
  process.env[ENV] = v;
  resetTenantRowShadowForTests();
}

const run = (runId: string, tenantId: string): RunRecord => ({
  runId, workflowId: 'wf-shadow', tenantId, status: 'pending', inputs: {}, metadata: {}, configurable: {},
  createdAt: '2026-11-30T00:00:00.000Z', updatedAt: '2026-11-30T00:00:00.000Z',
});

const asTenant = <T>(tenant: string, fn: () => T): T => runUnderContract(2, fn, () => tenant);
const tableCount = (table: string): number => tenantRowShadowSnapshot().tables.find((t) => t.table === table)?.crossTenant ?? 0;

beforeAll(() => { saved = process.env[ENV]; });
afterAll(() => { if (saved === undefined) delete process.env[ENV]; else process.env[ENV] = saved; resetTenantRowShadowForTests(); });

describe('ISO-6a — the row check itself', () => {
  beforeEach(() => setMode('log'));

  it('counts a row of another tenant by table, and the scope tenant\'s own rows not at all', () => {
    inspectRows([{ tenant_id: 'tenant-a' }, { tenant_id: 'tenant-b' }, { tenant_id: null }, { other: 1 }], 'tenant-a', 'SELECT * FROM runs WHERE status = \'pending\' LIMIT 50');
    const s = tenantRowShadowSnapshot();
    expect(s).toMatchObject({ mode: 'log', inspected: 1, crossTenant: 1, globalRead: 0 });
    expect(s.tables).toEqual([expect.objectContaining({ table: 'runs', crossTenant: 1 })]);
    // The sample is the statement's shape: no literal values, ever.
    expect(s.tables[0]?.samples).toEqual([{ statement: 'SELECT * FROM runs WHERE status = ? LIMIT ?', count: 1 }]);
    expect(s.lastCrossTenantAt).not.toBeNull();
  });

  it("counts '__global__' apart, as a global read, not a violation", () => {
    inspectRows([{ tenant_id: '__global__' }], 'tenant-a', 'SELECT * FROM byok_secrets WHERE ref = $1');
    expect(tenantRowShadowSnapshot()).toMatchObject({ crossTenant: 0, globalRead: 1, lastCrossTenantAt: null });
  });

  it('shared-read and host-only tables are skipped, a statement naming no mapped table is counted as unknown', () => {
    inspectRows([{ tenant_id: 'tenant-b' }], 'tenant-a', 'SELECT k, tenant_id FROM host_ext_kv WHERE k LIKE $1');
    inspectRows([{ tenant_id: 'tenant-b' }], 'tenant-a', 'SELECT * FROM idempotency WHERE key = $1');
    expect(tenantRowShadowSnapshot()).toMatchObject({ crossTenant: 0, skippedRows: 2, tables: [] });
    inspectRows([{ tenant_id: 'tenant-b' }], 'tenant-a', 'SELECT 1 AS tenant_id');
    expect(tableCount('unknown')).toBe(1);
  });

  it('reads the table from the statement: the first mapped FROM / JOIN / INTO / UPDATE target', () => {
    expect(statementTable('WITH x AS (SELECT run_id FROM runs) SELECT * FROM x')).toBe('runs');
    expect(statementTable('UPDATE chat_sessions SET title = $1 RETURNING *')).toBe('chat_sessions');
    expect(statementTable('INSERT INTO workspace_files (a) VALUES ($1) RETURNING *')).toBe('workspace_files');
    expect(statementTable('SELECT e.* FROM missing m JOIN events e ON e.run_id = m.run_id')).toBe('events');
    expect(statementFingerprint("SELECT *  FROM runs\n WHERE tenant_id = 'tenant-a''s' AND n > 42")).toBe('SELECT * FROM runs WHERE tenant_id = ? AND n > ?');
  });

  it('bounds its own cost: one compare per row (measured, generous bound for a contended machine)', () => {
    const rows = Array.from({ length: 100_000 }, () => ({ tenant_id: 'tenant-a', run_id: 'r' }));
    const t0 = performance.now();
    for (let i = 0; i < 10; i++) inspectRows(rows, 'tenant-a', 'SELECT * FROM runs');
    const perRowNs = ((performance.now() - t0) * 1e6) / 1_000_000;
    // Recorded 2026-11-30 on the 8 GB Mac under load: see the ADR 1185 implementation record.
    process.stderr.write(`[iso-6a] inspectRows: ${perRowNs.toFixed(1)} ns per row over 1,000,000 rows\n`);
    expect(perRowNs).toBeLessThan(2_000);
    expect(tenantRowShadowSnapshot().crossTenant).toBe(0);
  });
});

describe('ISO-6a — off means no work', () => {
  beforeEach(() => setMode('off'));

  it('an unset or unknown value is off', () => {
    delete process.env[ENV];
    resetTenantRowShadowForTests();
    expect(tenantRowShadowSnapshot().mode).toBe('off');
    process.env[ENV] = 'enforce';
    resetTenantRowShadowForTests();
    expect(tenantRowShadowSnapshot().mode).toBe('off');
  });

  it('a transaction client is never stamped or wrapped, and SQLite prepare is never wrapped', () => {
    const client = { query: async (_sql: string, _params?: unknown[]): Promise<unknown> => ({ rows: [] }) };
    const query = client.query;
    stampTxClient(client, 'site', { tenantId: 'tenant-a' });
    expect(client.query).toBe(query);
    const db = { prepare: (_sql: string): object => ({}) };
    const before = db.prepare;
    expect(installSqliteRowShadow(db, () => ({ tenantId: 'tenant-a' }))).toBe(false);
    expect(db.prepare).toBe(before);
  });
});

describe('ISO-6a — Postgres adapter (pg-mem)', () => {
  let pg: Storage;
  beforeAll(async () => {
    pg = await openPostgresStorage('postgres://test/test');
    await pg.insertRun(run('shadow-pg-a', 'tenant-a'));
  });
  afterAll(async () => { await pg.close(); });

  it('postgres: a cross-tenant read is counted on runs, and the caller gets the same row', async () => {
    setMode('log');
    const got = await asTenant('tenant-b', () => pg.getRun('shadow-pg-a'));
    expect(got?.tenantId).toBe('tenant-a'); // never changed, never blocked
    expect(tableCount('runs')).toBe(1);
    expect(tenantRowShadowSnapshot().tables[0]?.samples[0]?.statement).toBe('SELECT * FROM runs WHERE run_id = $?');
  });

  it('postgres: the own tenant, an unscoped statement and the host-job bypass are silent', async () => {
    setMode('log');
    await asTenant('tenant-a', () => pg.getRun('shadow-pg-a'));
    await pg.getRun('shadow-pg-a');
    await runUnderWorkerContract(() => pg.getRun('shadow-pg-a'), { job: 'retention-sweep' });
    const s = tenantRowShadowSnapshot();
    expect(s.crossTenant).toBe(0);
    expect(s.inspected).toBe(1); // only the own-tenant read was inspected
  });

  it('off: nothing is inspected', async () => {
    setMode('off');
    await asTenant('tenant-b', () => pg.getRun('shadow-pg-a'));
    expect(tenantRowShadowSnapshot()).toMatchObject({ inspected: 0, crossTenant: 0 });
  });
});

describe('ISO-6a — a transaction client stamped by beginTenantTx', () => {
  const fakeClient = () => {
    const sent: string[] = [];
    return {
      sent,
      async query(sql: string, _params?: unknown[]): Promise<unknown> {
        sent.push(sql);
        return /tenant_id/.test(sql) ? { rows: [{ tenant_id: 'tenant-a' }] } : { rows: [] };
      },
    };
  };

  it('watches the transaction for the scope tenant, attributed to its site, until COMMIT', async () => {
    setMode('log');
    const client = fakeClient();
    await asTenant('tenant-b', async () => {
      await beginTenantTx(client, 'putWorkspaceFile');
      await client.query('SELECT tenant_id FROM workspace_files WHERE path = $1');
      await client.query('COMMIT');
      await client.query('SELECT tenant_id FROM workspace_files WHERE path = $1'); // after COMMIT: not this tx
    });
    expect(tableCount('workspace_files')).toBe(1);
    expect(tenantRowShadowSnapshot().tables[0]?.samples[0]?.statement).toBe('putWorkspaceFile: SELECT tenant_id FROM workspace_files WHERE path = $?');
  });

  it('a declared tenant outranks the ambient one, and a host job is not stamped, even one carrying a tenant', async () => {
    setMode('log');
    const own = fakeClient();
    await asTenant('tenant-b', async () => {
      await beginTenantTx(own, 'insertRun', { tenantId: 'tenant-a' });
      await own.query('SELECT tenant_id FROM runs');
    });
    const host = fakeClient();
    await runUnderWorkerContract(async () => {
      await beginTenantTx(host, 'pruneTerminalRuns', { hostJob: 'retention-prune' });
      await host.query('SELECT tenant_id FROM runs');
    });
    // The bypass marker wins over a tenant: tenant teardown runs as a host job FOR tenant-b.
    const teardown = fakeClient();
    await beginTenantTx(teardown, 'deleteAllTenantData', { tenantId: 'tenant-b', hostJob: 'tenant-teardown' });
    await teardown.query('SELECT tenant_id FROM runs');
    expect(tenantRowShadowSnapshot()).toMatchObject({ crossTenant: 0, inspected: 1 });
  });
});

describe('ISO-6a — SQLite adapter (db.prepare wrap)', () => {
  let lite: Storage;
  beforeAll(async () => {
    setMode('log'); // installed at open
    lite = openSqliteStorage(':memory:');
    await lite.insertRun(run('shadow-lite-a', 'tenant-a'));
  });
  afterAll(async () => { await lite.close(); });
  beforeEach(() => resetTenantRowShadowForTests());

  it('sqlite: a cross-tenant read is counted, and the caller gets the same row', async () => {
    const got = await asTenant('tenant-b', () => lite.getRun('shadow-lite-a'));
    expect(got?.tenantId).toBe('tenant-a');
    expect(tableCount('runs')).toBe(1);
  });

  it('sqlite: the own tenant, an unscoped read and the host-job bypass are silent', async () => {
    await asTenant('tenant-a', () => lite.getRun('shadow-lite-a'));
    await lite.getRun('shadow-lite-a');
    await runUnderWorkerContract(() => lite.getRun('shadow-lite-a'), { job: 'retention-sweep' });
    expect(tenantRowShadowSnapshot()).toMatchObject({ crossTenant: 0, inspected: 1 });
  });
});

describe('ISO-6a — Data Health rls-shadow', () => {
  beforeEach(() => setMode('log'));

  it('off is info with the switch named; SQLite reports the database layer not applicable', () => {
    setMode('off');
    const c = rlsShadowCheck('sqlite');
    expect(c).toMatchObject({ id: 'rls-shadow', status: 'info', code: 'off', params: { appLayer: 'off', dbLayer: 'not-applicable' } });
    expect(c.action).toContain('OPENWOP_TENANT_SHADOW=log');
  });

  it('on and clean is info: shadow, with the inspected count', () => {
    inspectRows([{ tenant_id: 'tenant-a' }], 'tenant-a', 'SELECT * FROM runs');
    expect(rlsShadowCheck('postgres')).toMatchObject({ status: 'info', code: 'shadow', params: { appLayer: 'log', inspected: 1, crossTenant: 0 } });
  });

  it('one cross-tenant row is attention: violations, by table and statement shape', () => {
    inspectRows([{ tenant_id: 'tenant-b' }], 'tenant-a', "SELECT * FROM chat_sessions WHERE title = 'secret title'");
    const c = rlsShadowCheck('postgres');
    expect(c).toMatchObject({ status: 'attention', code: 'violations', params: { crossTenant: 1, tables: 'chat_sessions=1' } });
    expect(c.action).toContain('rls_shadow_violation');
    // Never row data, never a literal value, never a tenant id.
    expect(JSON.stringify(c)).not.toContain('secret title');
    expect(JSON.stringify(c)).not.toContain('tenant-b');
  });
});
