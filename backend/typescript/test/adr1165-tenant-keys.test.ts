/**
 * ADR 1165 — tenant keys on the audit log and the run's child tables.
 *
 * WHY THIS EXISTS. `audit_log` had no tenant column, so the governance view
 * filtered by `payload.tenantId` AFTER reading the newest N rows of every
 * tenant: isolation depended on each reader remembering to filter, and a
 * tenant-scoped admin's own history was truncated behind other tenants' rows.
 * The run's child tables (`events`, `interrupts`, `invocation_log`,
 * `invocation_claim`) carried no tenant either, which blocks database-enforced
 * isolation.
 *
 * The trap this file pins hardest: tenant teardown and the anon→user fold find
 * their tables by INTROSPECTING for a `tenant_id` column. The audit trail
 * survived account deletion only because it had none. Adding the column without
 * an exemption would have made every account deletion erase that tenant's
 * security events — silently, with every existing test green.
 *
 * Everything runs on the REAL SQLite adapter against a file database, read back
 * with a second raw connection so the stored columns themselves are asserted.
 *
 * Red when: a write stops filling `tenant_id` (1, 2); a second invocation put
 * blanks it (2); the conversion misses a table or touches a row it must not (3,
 * 4); the audit filter leaves SQL (5, 6); `audit_log` loses its teardown / fold
 * exemption (7, 8); a duplicate index returns (9); the fold or teardown
 * addresses a run child table by its UNINDEXED `tenant_id` (a full scan of
 * `events` inside the transaction), or the fold re-stamps the children before
 * the runs move, so a row written mid-fold keeps the old tenant (11, 12).
 */
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord, InterruptRecord } from '../src/types.js';
import { auditTenantOf, TENANT_BULK_EXEMPT_TABLES, RUN_CHILD_TENANT_TABLES, isTenantBulkTable } from '../src/storage/auditTenant.js';
import { runBackfillSlice, isBackfillDone, __resetBackfillsForTests } from '../src/host/backfill/backfillRunner.js';
import { auditTenantBackfill, runChildrenTenantBackfill } from '../src/host/backfill/tenantKeyBackfills.js';

/** A unique event id; the storage input type requires one. */
let eidN = 0;
const eid = (): string => `ev-1165-${process.pid}-${Date.now().toString(36)}-${++eidN}`;

const T0 = '2026-11-26T12:00:00.000Z';
const mkRun = (runId: string, tenantId: string): RunRecord => ({
  runId, workflowId: `wf.${runId}`, tenantId, status: 'pending', inputs: {}, metadata: {}, configurable: {}, createdAt: T0, updatedAt: T0,
});
const mkInterrupt = (runId: string): InterruptRecord => ({
  interruptId: `int-${runId}`, runId, nodeId: 'gate', kind: 'approval', token: `tok-${runId}`, data: { prompt: 'go?' }, createdAt: T0,
});

describe('ADR 1165 — tenant keys (real SQLite adapter, file database)', () => {
  let dir: string;
  let storage: Storage;
  let raw: Database.Database;
  const tenantOf = (table: string, runId: string): Array<string | null> =>
    (raw.prepare(`SELECT tenant_id FROM ${table} WHERE run_id = ?`).all(runId) as Array<{ tenant_id: string | null }>).map((r) => r.tenant_id);

  beforeEach(async () => {
    __resetBackfillsForTests();
    dir = mkdtempSync(join(tmpdir(), 'adr1165-'));
    const file = join(dir, 'db.sqlite');
    storage = await openStorage(`sqlite://${file}`);
    raw = new Database(file);
  });
  afterEach(async () => {
    raw.close();
    await storage.close?.();
    rmSync(dir, { recursive: true, force: true });
    __resetBackfillsForTests();
  });

  /** One run with a row in every child table. */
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

  it('1. every child row written for a run carries that run\'s tenant', async () => {
    await seedRun('run-a', 'tenant-a');
    await seedRun('run-b', 'tenant-b');
    expect(tenantOf('events', 'run-a')).toEqual(['tenant-a', 'tenant-a', 'tenant-a']);
    expect(tenantOf('events', 'run-b')).toEqual(['tenant-b', 'tenant-b', 'tenant-b']);
    for (const table of ['interrupts', 'invocation_log', 'invocation_claim']) {
      expect(tenantOf(table, 'run-a'), table).toEqual(['tenant-a']);
      expect(tenantOf(table, 'run-b'), table).toEqual(['tenant-b']);
    }
    expect([...RUN_CHILD_TENANT_TABLES]).toEqual(['events', 'interrupts', 'invocation_log', 'invocation_claim']);
  });

  it('2. a second put of the same invocation keeps the tenant (INSERT OR REPLACE rewrites the row)', async () => {
    await seedRun('run-a', 'tenant-a');
    await storage.putInvocation({ runId: 'run-a', nodeId: 'a', attempt: 1, invocationId: 'inv-1' }, { ok: 'again' }, { presentedKey: 'k1' });
    expect(tenantOf('invocation_log', 'run-a')).toEqual(['tenant-a']);
    expect(await storage.getInvocation({ runId: 'run-a', nodeId: 'a', attempt: 1, invocationId: 'inv-1' })).toEqual({ ok: 'again' });
  });

  it('3. the conversion fills rows written before the upgrade, and nothing else', async () => {
    await seedRun('run-a', 'tenant-a');
    await seedRun('run-b', 'tenant-b');
    // Simulate rows that predate the columns.
    for (const table of RUN_CHILD_TENANT_TABLES) raw.exec(`UPDATE ${table} SET tenant_id = NULL`);
    // An orphan child row (no run): it has no tenant to derive and must stay NULL.
    raw.prepare(`INSERT INTO events (event_id, run_id, sequence, type, payload, timestamp) VALUES ('orphan-ev', 'run-gone', 0, 'x', '{}', ?)`).run(T0);

    expect(await storage.countRowsMissingTenant()).toMatchObject({ events: 6, interrupts: 2, invocation_log: 2, invocation_claim: 2 });
    expect(await runChildrenTenantBackfill.remaining!(storage)).toBe(12);

    // batchSize 20 ⇒ a window of ONE run per batch: proves the cursor walks runs.
    const out = await runBackfillSlice(storage, runChildrenTenantBackfill, { batchSize: 20, batchDelayMs: 0, sleep: async () => {} });
    expect(out.outcome).toBe('done');
    expect(out.processed).toBe(12);
    expect(out.batches).toBeGreaterThanOrEqual(2);
    expect(await isBackfillDone(storage, runChildrenTenantBackfill.id)).toBe(true);

    expect(tenantOf('events', 'run-a')).toEqual(['tenant-a', 'tenant-a', 'tenant-a']);
    expect(tenantOf('interrupts', 'run-b')).toEqual(['tenant-b']);
    expect(tenantOf('events', 'run-gone')).toEqual([null]);
    expect(await storage.countRowsMissingTenant()).toMatchObject({ events: 0, interrupts: 0, invocation_log: 0, invocation_claim: 0 });
  });

  it('4. the audit conversion fills from the payload, leaves host-level rows NULL, and never overwrites', async () => {
    await storage.appendAudit({ timestamp: T0, action: 'a.one', payload: { tenantId: 'tenant-a' } });
    await storage.appendAudit({ timestamp: T0, action: 'a.host', payload: { note: 'no tenant' } });
    await storage.appendAudit({ timestamp: T0, action: 'a.explicit', tenantId: 'tenant-x', payload: { tenantId: 'tenant-in-payload' } });
    await storage.appendAudit({ timestamp: T0, action: 'a.nopayload' });
    const col = (action: string): string | null => (raw.prepare(`SELECT tenant_id FROM audit_log WHERE action = ?`).get(action) as { tenant_id: string | null }).tenant_id;
    // Written correctly at append time.
    expect([col('a.one'), col('a.host'), col('a.explicit'), col('a.nopayload')]).toEqual(['tenant-a', null, 'tenant-x', null]);

    // Simulate a pre-upgrade row, plus rows the conversion must not touch.
    raw.exec(`UPDATE audit_log SET tenant_id = NULL WHERE action = 'a.one'`);
    raw.prepare(`INSERT INTO audit_log (audit_id, timestamp, action, payload) VALUES ('legacy-bad', ?, 'a.badjson', 'not json')`).run(T0);
    raw.prepare(`INSERT INTO audit_log (audit_id, timestamp, action, payload) VALUES ('legacy-num', ?, 'a.numtenant', '{"tenantId":7}')`).run(T0);
    expect(await auditTenantBackfill.remaining!(storage)).toBe(1);

    const out = await runBackfillSlice(storage, auditTenantBackfill, { batchSize: 2, batchDelayMs: 0, sleep: async () => {} });
    expect(out).toMatchObject({ outcome: 'done', processed: 1 });
    expect([col('a.one'), col('a.host'), col('a.explicit'), col('a.nopayload'), col('a.badjson'), col('a.numtenant')])
      .toEqual(['tenant-a', null, 'tenant-x', null, null, null]);
  });

  it('5. listAudit filters by tenant in the query, including rows not yet converted', async () => {
    await storage.appendAudit({ timestamp: '2026-11-26T12:00:01.000Z', action: 'gov.a', payload: { tenantId: 'tenant-a' } });
    await storage.appendAudit({ timestamp: '2026-11-26T12:00:02.000Z', action: 'gov.b', payload: { tenantId: 'tenant-b' } });
    await storage.appendAudit({ timestamp: '2026-11-26T12:00:03.000Z', action: 'gov.host', payload: {} });
    // A legacy row: column NULL, tenant only in the payload.
    raw.prepare(`INSERT INTO audit_log (audit_id, timestamp, action, payload) VALUES ('legacy-a', '2026-11-26T12:00:04.000Z', 'gov.legacy', '{"tenantId":"tenant-a"}')`).run();

    const actions = async (tenantId?: string): Promise<string[]> =>
      (await storage.listAudit({ actionPrefix: 'gov.', ...(tenantId !== undefined ? { tenantId } : {}) })).map((r) => r.action).sort();
    expect(await actions('tenant-a')).toEqual(['gov.a', 'gov.legacy']);
    expect(await actions('tenant-b')).toEqual(['gov.b']);
    expect(await actions('tenant-none')).toEqual([]);
    // No tenant filter = the wildcard admin's view: everything.
    expect(await actions()).toEqual(['gov.a', 'gov.b', 'gov.host', 'gov.legacy']);
    // The row's tenant comes back, so a reader can re-check it (review M3);
    // an explicit tenant with no payload stamp still reads as that tenant.
    await storage.appendAudit({ timestamp: '2026-11-26T12:00:05.000Z', action: 'gov.explicit', tenantId: 'tenant-a' });
    const mine = await storage.listAudit({ actionPrefix: 'gov.', tenantId: 'tenant-a' });
    expect(mine.find((r) => r.action === 'gov.explicit')).toMatchObject({ tenantId: 'tenant-a' });
    expect(mine.find((r) => r.action === 'gov.legacy')?.tenantId).toBeUndefined();
  });

  it('6. a tenant\'s rows are not truncated behind other tenants\' newer rows', async () => {
    // The old shape read the newest `limit` rows of EVERY tenant, then filtered.
    await storage.appendAudit({ timestamp: '2026-11-26T10:00:00.000Z', action: 'gov.mine', payload: { tenantId: 'tenant-a' } });
    for (let i = 0; i < 30; i++) {
      await storage.appendAudit({ timestamp: `2026-11-26T11:00:${String(i).padStart(2, '0')}.000Z`, action: 'gov.noise', payload: { tenantId: 'tenant-b' } });
    }
    const mine = await storage.listAudit({ actionPrefix: 'gov.', tenantId: 'tenant-a', limit: 10 });
    expect(mine.map((r) => r.action)).toEqual(['gov.mine']);
    // The control: without the pushdown, the newest 10 hold none of tenant-a's rows.
    const newest = await storage.listAudit({ actionPrefix: 'gov.', limit: 10 });
    expect(newest.some((r) => r.action === 'gov.mine')).toBe(false);
  });

  it('7. tenant teardown keeps the audit trail and removes the run\'s rows', async () => {
    await seedRun('run-a', 'tenant-a');
    await seedRun('run-b', 'tenant-b');
    await storage.appendAudit({ timestamp: T0, action: 'sec.login', payload: { tenantId: 'tenant-a' } });
    await storage.appendAudit({ timestamp: T0, action: 'sec.login', payload: { tenantId: 'tenant-b' } });

    await storage.deleteAllTenantData('tenant-a');

    const audit = raw.prepare(`SELECT tenant_id FROM audit_log ORDER BY tenant_id`).all() as Array<{ tenant_id: string }>;
    expect(audit.map((r) => r.tenant_id)).toEqual(['tenant-a', 'tenant-b']);
    expect(tenantOf('events', 'run-a')).toEqual([]);
    expect(tenantOf('events', 'run-b')).toEqual(['tenant-b', 'tenant-b', 'tenant-b']);
    expect(TENANT_BULK_EXEMPT_TABLES.has('audit_log')).toBe(true);
  });

  it('8. the tenant fold moves the run\'s child rows and leaves audit rows as written', async () => {
    await seedRun('run-a', 'anon:s1');
    await storage.appendAudit({ timestamp: T0, action: 'sec.login', payload: { tenantId: 'anon:s1' } });

    await storage.reassignTenant('anon:s1', 'user:u1');

    expect(tenantOf('events', 'run-a')).toEqual(['user:u1', 'user:u1', 'user:u1']);
    expect(tenantOf('interrupts', 'run-a')).toEqual(['user:u1']);
    const audit = raw.prepare(`SELECT tenant_id FROM audit_log`).all() as Array<{ tenant_id: string }>;
    expect(audit.map((r) => r.tenant_id)).toEqual(['anon:s1']);
  });

  it('9. the two duplicate indexes are gone and the unique constraint still orders events', async () => {
    const indexes = (raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{ name: string }>).map((r) => r.name);
    expect(indexes).not.toContain('idx_events_run_seq');
    expect(indexes).not.toContain('idx_workspace_files_owner');
    expect(indexes).toContain('idx_audit_tenant_ts');
    await seedRun('run-a', 'tenant-a');
    expect(() => raw.prepare(`INSERT INTO events (event_id, run_id, sequence, type, payload, timestamp) VALUES ('dup', 'run-a', 0, 'x', '{}', ?)`).run(T0)).toThrow(/UNIQUE/);
    expect((await storage.listEvents('run-a')).map((e) => e.sequence)).toEqual([0, 1, 2]);
  });
});

describe('ADR 1165 STO-1/STO-2 — the run children are never addressed by tenant_id (real SQLite adapter)', () => {
  let dir: string;
  let storage: Storage;
  let raw: Database.Database;
  const tenantOf = (table: string, runId: string): Array<string | null> =>
    (raw.prepare(`SELECT tenant_id FROM ${table} WHERE run_id = ?`).all(runId) as Array<{ tenant_id: string | null }>).map((r) => r.tenant_id);
  /** A statement that addresses a run child table BY tenant_id (the full scan). */
  const childByTenant = (sql: string): boolean =>
    RUN_CHILD_TENANT_TABLES.some((t) => new RegExp(`\\b(UPDATE|DELETE\\s+FROM)\\s+"?${t}"?\\b[^;]*\\bWHERE\\s+tenant_id\\b`, 'i').test(sql));

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'adr1165-sto1-'));
    const file = join(dir, 'db.sqlite');
    storage = await openStorage(`sqlite://${file}`);
    raw = new Database(file);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    raw.close();
    await storage.close?.();
    rmSync(dir, { recursive: true, force: true });
  });

  async function seedRun(runId: string, tenantId: string): Promise<void> {
    await storage.insertRun(mkRun(runId, tenantId));
    await storage.appendEvent({ eventId: eid(), runId, type: 'run.started', payload: {}, timestamp: T0 });
    await storage.insertInterrupt(mkInterrupt(runId));
    await storage.putInvocation({ runId, nodeId: 'a', attempt: 1, invocationId: 'inv-1' }, { ok: true });
    await storage.claimInvocation({ runId, nodeId: 'a', invocationId: 'inv-1' }, { nowMs: 1_000, staleAfterMs: 60_000 });
  }

  it('11. the fold moves every child to the new tenant BY run_id, after the runs, and catches a row written mid-fold', async () => {
    await seedRun('run-anon-1', 'anon:s1');
    await seedRun('run-anon-2', 'anon:s1');
    await seedRun('run-user', 'user:u1');
    await seedRun('run-other', 'tenant-z');
    // A pre-upgrade row the backfill has not reached yet (NULL) is filled too.
    raw.prepare(`UPDATE interrupts SET tenant_id = NULL WHERE run_id = 'run-anon-2'`).run();

    const seen: string[] = [];
    let injected = false;
    const realPrepare = Database.prototype.prepare;
    vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
      seen.push(sql);
      // STO-2: the moment the re-stamp is prepared, `runs` has already moved.
      // Write an event the way a writer that read the run row BEFORE the move
      // would have: with the old tenant. The re-stamp must still catch it.
      if (!injected && /^UPDATE events SET tenant_id = \? WHERE run_id = \?/.test(sql)) {
        injected = true;
        expect((realPrepare.call(this, `SELECT tenant_id FROM runs WHERE run_id = ?`).get('run-anon-1') as { tenant_id: string }).tenant_id).toBe('user:u1');
        realPrepare.call(this, `INSERT INTO events (event_id, run_id, sequence, type, payload, timestamp, tenant_id) VALUES ('ev-midfold', 'run-anon-1', 99, 'node.started', '{}', ?, 'anon:s1')`).run(T0);
      }
      return realPrepare.call(this, sql);
    });

    const result = await storage.reassignTenant('anon:s1', 'user:u1');
    vi.restoreAllMocks();

    expect(injected, 'the re-stamp ran (and after runs moved)').toBe(true);
    for (const runId of ['run-anon-1', 'run-anon-2', 'run-user']) {
      for (const table of RUN_CHILD_TENANT_TABLES) {
        const tenants = tenantOf(table, runId);
        expect(tenants.length, `${table}/${runId}`).toBeGreaterThan(0);
        expect(new Set(tenants), `${table}/${runId}`).toEqual(new Set(['user:u1']));
      }
    }
    expect(tenantOf('events', 'run-anon-1')).toHaveLength(2); // the seeded one + the mid-fold one
    for (const table of RUN_CHILD_TENANT_TABLES) expect(tenantOf(table, 'run-other'), table).toEqual(['tenant-z']);
    expect(result.runs).toBe(2);
    expect(result.tables.events).toBe(3); // 2 seeded + the mid-fold row; the target's own run is untouched
    expect(result.tables.interrupts).toBe(2);

    const offenders = seen.filter(childByTenant);
    expect(offenders, 'a run child table was addressed by tenant_id').toEqual([]);
    expect(seen.some((q) => /UPDATE events SET tenant_id = \? WHERE run_id = \?/.test(q))).toBe(true);
  });

  it('12. teardown still removes every run child (through the run cascade), never by tenant_id', async () => {
    await seedRun('run-a', 'tenant-a');
    await seedRun('run-b', 'tenant-b');
    const seen: string[] = [];
    const realPrepare = Database.prototype.prepare;
    vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
      seen.push(sql);
      return realPrepare.call(this, sql);
    });
    const out = await storage.deleteAllTenantData('tenant-a');
    vi.restoreAllMocks();

    for (const table of RUN_CHILD_TENANT_TABLES) {
      expect(tenantOf(table, 'run-a'), table).toEqual([]);
      expect(tenantOf(table, 'run-b'), table).toEqual(['tenant-b']);
    }
    expect(out.events).toBe(1);
    expect(out.interrupts).toBe(1);
    expect(seen.filter(childByTenant), 'a run child table was addressed by tenant_id').toEqual([]);
    for (const table of RUN_CHILD_TENANT_TABLES) expect(isTenantBulkTable(table), table).toBe(false);
    expect(isTenantBulkTable('audit_log')).toBe(false);
    expect(isTenantBulkTable('runs')).toBe(true);
  });
});

describe('ADR 1165 — auditTenantOf', () => {
  it('10. explicit wins, then the payload stamp, else null — never a guess', () => {
    expect(auditTenantOf({ tenantId: 't1', payload: { tenantId: 't2' } })).toBe('t1');
    expect(auditTenantOf({ payload: { tenantId: 't2' } })).toBe('t2');
    expect(auditTenantOf({ payload: { tenantId: '' } })).toBeNull();
    expect(auditTenantOf({ payload: { tenantId: 7 } })).toBeNull();
    expect(auditTenantOf({ payload: ['tenantId'] })).toBeNull();
    expect(auditTenantOf({ payload: null })).toBeNull();
    expect(auditTenantOf({ tenantId: '' })).toBeNull();
    expect(auditTenantOf({})).toBeNull();
  });
});
