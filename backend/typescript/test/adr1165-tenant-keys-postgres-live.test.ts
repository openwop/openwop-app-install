/**
 * ADR 1165 — tenant keys, on a REAL Postgres server through the real adapter.
 *
 * `adr1165-tenant-keys.test.ts` covers the SQLite adapter. The Postgres adapter
 * has its own SQL for every statement this ADR touched (the `$n` subqueries, the
 * multi-row batch insert, `payload->>'tenantId'`, `UPDATE … FROM`), and pg-mem
 * cannot run most of it. This file boots the real adapter against a fresh
 * database, which also runs EVERY real schema migration through the ADR 1163
 * per-step runner on a real server.
 *
 * Runs against `OPENWOP_PG_TEST_DSN` (a fresh database is created beside it and
 * dropped afterwards), else skips, as the other `*-postgres-live` files do.
 *
 * Red when: a Postgres write stops filling `tenant_id`; the batch insert's
 * parameter numbering drifts (1, 2); the conversions miss rows (3, 4); the audit
 * filter or its COALESCE fallback breaks (5); `audit_log` loses its teardown
 * exemption (6); the fold or teardown addresses a run child table by its
 * UNINDEXED `tenant_id`, or the fold re-stamps the children before the runs
 * move so an event committed mid-fold keeps the old tenant (7, 8); migration 53
 * loses its lock bound or stops being re-runnable (9).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord, InterruptRecord } from '../src/types.js';
import { RUN_CHILD_TENANT_TABLES } from '../src/storage/auditTenant.js';
import { LATEST_SCHEMA_VERSION, MIGRATIONS } from '../src/storage/postgres/schema.js';
import { runBackfillSlice, __resetBackfillsForTests } from '../src/host/backfill/backfillRunner.js';
import { auditTenantBackfill, runChildrenTenantBackfill } from '../src/host/backfill/tenantKeyBackfills.js';

/** A unique event id; the storage input type requires one. */
let eidN = 0;
const eid = (): string => `ev-1165-${process.pid}-${Date.now().toString(36)}-${++eidN}`;

const envDsn = process.env.OPENWOP_PG_TEST_DSN;
const T0 = '2026-11-26T12:00:00.000Z';
const mkRun = (runId: string, tenantId: string): RunRecord => ({
  runId, workflowId: `wf.${runId}`, tenantId, status: 'pending', inputs: {}, metadata: {}, configurable: {}, createdAt: T0, updatedAt: T0,
});
const mkInterrupt = (runId: string): InterruptRecord => ({
  interruptId: `int-${runId}`, runId, nodeId: 'gate', kind: 'approval', token: `tok-${runId}`, data: { prompt: 'go?' }, createdAt: T0,
});

describe.skipIf(!envDsn)('ADR 1165 — tenant keys (real Postgres adapter)', () => {
  const dbName = `adr1165_${Date.now().toString(36)}`;
  let storage: Storage;
  let raw: Client;
  const dsnFor = (name: string): string => {
    const u = new URL(envDsn!);
    u.pathname = `/${name}`;
    return u.toString();
  };
  const tenantOf = async (table: string, runId: string): Promise<Array<string | null>> =>
    (await raw.query<{ tenant_id: string | null }>(`SELECT tenant_id FROM ${table} WHERE run_id = $1`, [runId])).rows.map((r) => r.tenant_id);

  async function seedRun(runId: string, tenantId: string): Promise<void> {
    await storage.insertRun(mkRun(runId, tenantId));
    await storage.appendEvent({ eventId: eid(), runId, type: 'run.started', payload: {}, timestamp: T0 });
    await storage.appendEventsBatch([
      { eventId: eid(), runId, type: 'node.started', nodeId: 'a', payload: {}, timestamp: T0 },
      { eventId: eid(), runId, type: 'node.completed', nodeId: 'a', payload: {}, timestamp: T0 },
    ]);
    await storage.insertInterrupt(mkInterrupt(runId));
    await storage.putInvocation({ runId, nodeId: 'a', attempt: 1, invocationId: 'inv-1' }, { ok: true });
    await storage.claimInvocation({ runId, nodeId: 'a', invocationId: 'inv-1' }, { nowMs: 1_000, staleAfterMs: 60_000 });
  }

  beforeAll(async () => {
    __resetBackfillsForTests();
    const admin = new Client({ connectionString: envDsn });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    storage = await openStorage(dsnFor(dbName));
    raw = new Client({ connectionString: dsnFor(dbName) });
    await raw.connect();
  }, 120_000);

  afterAll(async () => {
    await raw?.end().catch(() => { /* already closed */ });
    await storage?.close().catch(() => { /* already closed */ });
    const admin = new Client({ connectionString: envDsn });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
    __resetBackfillsForTests();
  });

  it('0. every real migration applied, step by step, on a real server', async () => {
    const v = await raw.query<{ version: number }>(`SELECT version FROM __schema_version WHERE id = 1`);
    expect(v.rows[0]?.version).toBe(LATEST_SCHEMA_VERSION);
    const idx = (await raw.query<{ indexname: string }>(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`)).rows.map((r) => r.indexname);
    expect(idx).not.toContain('idx_events_run_seq');
    expect(idx).not.toContain('idx_workspace_files_owner');
    expect(idx).toContain('idx_audit_tenant_ts');
  });

  it('1. every child row written for a run carries that run\'s tenant (single and batch insert)', async () => {
    await seedRun('pg-run-a', 'tenant-a');
    await seedRun('pg-run-b', 'tenant-b');
    expect(await tenantOf('events', 'pg-run-a')).toEqual(['tenant-a', 'tenant-a', 'tenant-a']);
    expect(await tenantOf('events', 'pg-run-b')).toEqual(['tenant-b', 'tenant-b', 'tenant-b']);
    for (const table of ['interrupts', 'invocation_log', 'invocation_claim']) {
      expect(await tenantOf(table, 'pg-run-a'), table).toEqual(['tenant-a']);
    }
  });

  it('2. one batch across two runs gives each row ITS run\'s tenant, with gapless sequences', async () => {
    await storage.insertRun(mkRun('pg-mix-1', 'tenant-m1'));
    await storage.insertRun(mkRun('pg-mix-2', 'tenant-m2'));
    // Interleaved, and named in reverse order: the lock order is sorted inside.
    await storage.appendEventsBatch([
      { eventId: eid(), runId: 'pg-mix-2', type: 'e', payload: { n: 1 }, timestamp: T0 },
      { eventId: eid(), runId: 'pg-mix-1', type: 'e', payload: { n: 2 }, timestamp: T0 },
      { eventId: eid(), runId: 'pg-mix-2', type: 'e', payload: { n: 3 }, timestamp: T0 },
    ]);
    expect(await tenantOf('events', 'pg-mix-1')).toEqual(['tenant-m1']);
    expect(await tenantOf('events', 'pg-mix-2')).toEqual(['tenant-m2', 'tenant-m2']);
    expect((await storage.listEvents('pg-mix-2')).map((e) => e.sequence)).toEqual([0, 1]);
    // Two opposite-order batches at once must both commit (no deadlock).
    await Promise.all([
      storage.appendEventsBatch([{ eventId: eid(), runId: 'pg-mix-1', type: 'x', payload: {}, timestamp: T0 }, { eventId: eid(), runId: 'pg-mix-2', type: 'x', payload: {}, timestamp: T0 }]),
      storage.appendEventsBatch([{ eventId: eid(), runId: 'pg-mix-2', type: 'y', payload: {}, timestamp: T0 }, { eventId: eid(), runId: 'pg-mix-1', type: 'y', payload: {}, timestamp: T0 }]),
    ]);
    expect((await storage.listEvents('pg-mix-1')).map((e) => e.sequence)).toEqual([0, 1, 2]);
  });

  it('3. the run-children conversion fills pre-upgrade rows and leaves orphans NULL', async () => {
    for (const table of RUN_CHILD_TENANT_TABLES) await raw.query(`UPDATE ${table} SET tenant_id = NULL`);
    await raw.query(`INSERT INTO events (event_id, run_id, sequence, type, payload, timestamp) VALUES ('pg-orphan', 'pg-run-gone', 0, 'x', '{}', $1)`, [T0]);
    const before = await storage.countRowsMissingTenant();
    expect(before.events).toBeGreaterThan(0);
    const out = await runBackfillSlice(storage, runChildrenTenantBackfill, { batchSize: 20, batchDelayMs: 0, sleep: async () => {} });
    expect(out.outcome).toBe('done');
    expect(out.processed).toBe(before.events! + before.interrupts! + before.invocation_log! + before.invocation_claim!);
    expect(await tenantOf('events', 'pg-run-a')).toEqual(['tenant-a', 'tenant-a', 'tenant-a']);
    expect(await tenantOf('events', 'pg-run-gone')).toEqual([null]);
    expect(await storage.countRowsMissingTenant()).toMatchObject({ events: 0, interrupts: 0, invocation_log: 0, invocation_claim: 0 });
  });

  it('4. the audit conversion fills from the payload and leaves host-level rows NULL', async () => {
    await storage.appendAudit({ timestamp: T0, action: 'pg.one', payload: { tenantId: 'tenant-a' } });
    await storage.appendAudit({ timestamp: T0, action: 'pg.host', payload: { note: 'x' } });
    await storage.appendAudit({ timestamp: T0, action: 'pg.explicit', tenantId: 'tenant-x', payload: { tenantId: 'other' } });
    await storage.appendAudit({ timestamp: T0, action: 'pg.nopayload' });
    await raw.query(`INSERT INTO audit_log (audit_id, timestamp, action, payload) VALUES ('pg-legacy-num', $1, 'pg.numtenant', '{"tenantId":7}'::jsonb)`, [T0]);
    await raw.query(`INSERT INTO audit_log (audit_id, timestamp, action, payload) VALUES ('pg-legacy-arr', $1, 'pg.arr', '["tenantId"]'::jsonb)`, [T0]);
    await raw.query(`UPDATE audit_log SET tenant_id = NULL WHERE action = 'pg.one'`);
    const col = async (action: string): Promise<string | null> =>
      (await raw.query<{ tenant_id: string | null }>(`SELECT tenant_id FROM audit_log WHERE action = $1`, [action])).rows[0]!.tenant_id;

    const out = await runBackfillSlice(storage, auditTenantBackfill, { batchSize: 2, batchDelayMs: 0, sleep: async () => {} });
    expect(out.outcome).toBe('done');
    expect(await col('pg.one')).toBe('tenant-a');
    expect(await col('pg.host')).toBeNull();
    expect(await col('pg.explicit')).toBe('tenant-x');
    expect(await col('pg.nopayload')).toBeNull();
    expect(await col('pg.arr')).toBeNull();
    // Only a STRING payload tenant is a tenant, as in SQLite and as the
    // pre-column filter (`p.tenantId === tenantId`) always read it. `->>` alone
    // would have turned the number 7 into the tenant '7'.
    expect(await col('pg.numtenant')).toBeNull();
    expect((await storage.listAudit({ actionPrefix: 'pg.numtenant', tenantId: '7' })).length).toBe(0);
  });

  it('5. listAudit filters by tenant in the query, including rows not yet converted', async () => {
    await storage.appendAudit({ timestamp: '2026-11-26T13:00:01.000Z', action: 'pgov.a', payload: { tenantId: 'tenant-a' } });
    await storage.appendAudit({ timestamp: '2026-11-26T13:00:02.000Z', action: 'pgov.b', payload: { tenantId: 'tenant-b' } });
    await storage.appendAudit({ timestamp: '2026-11-26T13:00:03.000Z', action: 'pgov.host', payload: {} });
    await raw.query(`INSERT INTO audit_log (audit_id, timestamp, action, payload) VALUES ('pg-legacy-a', '2026-11-26T13:00:04.000Z', 'pgov.legacy', '{"tenantId":"tenant-a"}'::jsonb)`);
    const actions = async (tenantId?: string): Promise<string[]> =>
      (await storage.listAudit({ actionPrefix: 'pgov.', ...(tenantId !== undefined ? { tenantId } : {}) })).map((r) => r.action).sort();
    expect(await actions('tenant-a')).toEqual(['pgov.a', 'pgov.legacy']);
    expect(await actions('tenant-b')).toEqual(['pgov.b']);
    expect(await actions('tenant-none')).toEqual([]);
    expect(await actions()).toEqual(['pgov.a', 'pgov.b', 'pgov.host', 'pgov.legacy']);
    // The tenant filter composes with the since/before clauses (parameter order).
    const windowed = await storage.listAudit({ actionPrefix: 'pgov.', tenantId: 'tenant-a', sinceIso: '2026-11-26T13:00:02.000Z', beforeIso: '2026-11-26T13:00:05.000Z' });
    expect(windowed.map((r) => r.action)).toEqual(['pgov.legacy']);
  });

  it('6. tenant teardown keeps the audit trail and removes the run\'s rows', async () => {
    const auditBefore = (await raw.query<{ n: string }>(`SELECT count(*) AS n FROM audit_log WHERE tenant_id = 'tenant-a'`)).rows[0]!.n;
    expect(Number(auditBefore)).toBeGreaterThan(0);
    await storage.deleteAllTenantData('tenant-a');
    const auditAfter = (await raw.query<{ n: string }>(`SELECT count(*) AS n FROM audit_log WHERE tenant_id = 'tenant-a'`)).rows[0]!.n;
    expect(auditAfter).toBe(auditBefore);
    expect(await tenantOf('events', 'pg-run-a')).toEqual([]);
    expect(await tenantOf('events', 'pg-run-b')).toEqual(['tenant-b', 'tenant-b', 'tenant-b']);
  });

  /** A statement that addresses a run child table BY tenant_id (the full scan). */
  const childByTenant = (sql: string): boolean =>
    RUN_CHILD_TENANT_TABLES.some((t) => new RegExp(`\\b(UPDATE|DELETE\\s+FROM)\\s+"?${t}"?\\b[^;]*\\bWHERE\\s+tenant_id\\b`, 'i').test(sql));
  const sqlOf = (arg: unknown): string =>
    typeof arg === 'string' ? arg : (arg !== null && typeof arg === 'object' && typeof (arg as { text?: unknown }).text === 'string' ? (arg as { text: string }).text : '');

  it('7. the fold moves every child BY run_id after the runs, and catches an event COMMITTED between the two', async () => {
    await seedRun('pg-fold-1', 'anon:pg1');
    await seedRun('pg-fold-2', 'anon:pg1');
    await seedRun('pg-fold-user', 'user:pg1');
    await raw.query(`UPDATE interrupts SET tenant_id = NULL WHERE run_id = 'pg-fold-2'`); // not yet backfilled

    const seen: string[] = [];
    let injected = false;
    const realQuery = Client.prototype.query;
    const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(async function (this: Client, ...args: unknown[]) {
      const text = sqlOf(args[0]);
      seen.push(text);
      const out = await (realQuery as (...a: unknown[]) => Promise<unknown>).apply(this, args);
      if (!injected && /^UPDATE runs SET tenant_id = \$1 WHERE tenant_id = \$2 RETURNING run_id/.test(text)) {
        injected = true;
        // STO-2: a REAL append on another pooled connection while the fold's
        // transaction holds the moved runs. It reads the run's last COMMITTED
        // tenant (the old one) and commits before the re-stamp starts.
        await storage.appendEvent({ eventId: eid(), runId: 'pg-fold-1', type: 'node.started', nodeId: 'mid', payload: {}, timestamp: T0 });
        const mid = await raw.query<{ tenant_id: string }>(`SELECT tenant_id FROM events WHERE run_id = 'pg-fold-1' AND node_id = 'mid'`);
        expect(mid.rows.map((r) => r.tenant_id)).toEqual(['anon:pg1']);
      }
      return out;
    } as typeof Client.prototype.query);

    const result = await storage.reassignTenant('anon:pg1', 'user:pg1');
    spy.mockRestore();

    expect(injected).toBe(true);
    for (const runId of ['pg-fold-1', 'pg-fold-2', 'pg-fold-user']) {
      for (const table of RUN_CHILD_TENANT_TABLES) {
        const tenants = await tenantOf(table, runId);
        expect(tenants.length, `${table}/${runId}`).toBeGreaterThan(0);
        expect(new Set(tenants), `${table}/${runId}`).toEqual(new Set(['user:pg1']));
      }
    }
    expect(await tenantOf('events', 'pg-fold-1')).toHaveLength(4);
    expect(result.runs).toBe(2);
    expect(result.tables.events).toBe(7); // 3 + 3 seeded + the mid-fold one
    expect(seen.filter(childByTenant), 'a run child table was addressed by tenant_id').toEqual([]);
  });

  it('8. teardown still removes every run child (the run cascade), never by tenant_id', async () => {
    await seedRun('pg-td-a', 'tenant-td');
    await seedRun('pg-td-b', 'tenant-keep');
    const seen: string[] = [];
    const realQuery = Client.prototype.query;
    const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: unknown[]) {
      seen.push(sqlOf(args[0]));
      return (realQuery as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof Client.prototype.query);
    const out = await storage.deleteAllTenantData('tenant-td');
    spy.mockRestore();
    for (const table of RUN_CHILD_TENANT_TABLES) {
      expect(await tenantOf(table, 'pg-td-a'), table).toEqual([]);
      expect((await tenantOf(table, 'pg-td-b')).length, table).toBeGreaterThan(0);
    }
    expect(out.events).toBe(3);
    expect(out.interrupts).toBe(1);
    expect(seen.filter(childByTenant), 'a run child table was addressed by tenant_id').toEqual([]);
  });

  it('9. migration 53 is lock-bounded inside its step\'s transaction and re-runnable', async () => {
    const c = new Client({ connectionString: dsnFor(dbName) });
    await c.connect();
    try {
      const before = (await c.query<{ lock_timeout: string }>(`SHOW lock_timeout`)).rows[0]!.lock_timeout;
      await c.query('BEGIN');
      await MIGRATIONS[53]!(c); // a second run on a migrated database: a no-op
      expect((await c.query<{ lock_timeout: string }>(`SHOW lock_timeout`)).rows[0]!.lock_timeout).toBe('5s');
      await c.query('COMMIT');
      // SET LOCAL ends with the step; it never leaks into the session.
      expect((await c.query<{ lock_timeout: string }>(`SHOW lock_timeout`)).rows[0]!.lock_timeout).toBe(before);

      // The bound bites: with `events` locked elsewhere the step fails fast
      // instead of queueing every writer behind it.
      await c.query(`ALTER TABLE events DROP COLUMN tenant_id`);
      await raw.query('BEGIN');
      await raw.query('LOCK TABLE events IN ACCESS SHARE MODE');
      const t0 = Date.now();
      await c.query('BEGIN');
      await expect(MIGRATIONS[53]!(c)).rejects.toThrow(/lock timeout/i);
      await c.query('ROLLBACK');
      expect(Date.now() - t0).toBeLessThan(15_000);
      await raw.query('ROLLBACK');
      await c.query('BEGIN');
      await MIGRATIONS[53]!(c);
      await c.query('COMMIT');
      const cols = await raw.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'events' AND column_name = 'tenant_id'`);
      expect(cols.rowCount).toBe(1);
    } finally {
      await c.end();
    }
  }, 30_000);
});
