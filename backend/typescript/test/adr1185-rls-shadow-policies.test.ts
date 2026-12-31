/**
 * ADR 1185 ISO-6b — the database shadow policies, without a real Postgres: the
 * mode (off by default, `enforce` and unknown values refused with a typed boot
 * error, including by the adapter's open), the table set (group 1 only,
 * `OPENWOP_PG_RLS_TABLES=` empty means none), the policy text, the notice
 * counter and its site attribution, the reconciler on pg-mem (no row-level
 * security: not applicable, no DDL), and the Data Health `rls-shadow` codes for
 * the database layer. Everything that needs real row-level security is in
 * `adr1185-rls-shadow-postgres-live.test.ts` (the pg-live lane).
 *
 * Sabotage witnesses (2026-11-30, each run alone in the heavy slot, each red
 * with its fix removed): readPgRlsMode accepting 'enforce' → 3 red (both
 * enforce cases, and the pg-mem boot case); a set-but-empty
 * OPENWOP_PG_RLS_TABLES read as unset → 1 red; dbLayerOf without the
 * superuser/BYPASSRLS test → 1 red; the notice regex without `^` → 1 red; every
 * catalog error read as not-applicable → 2 red; a retry scheduled after close →
 * 1 red; `failed` folded into `pending` → 1 red.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { pgMemAdapters } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { newDb } = require('pg-mem') as typeof import('pg-mem');
  return { pgMemAdapters: newDb().adapters.createPg() };
});
vi.mock('pg', () => ({ default: pgMemAdapters, ...pgMemAdapters }));

import { openPostgresStorage } from '../src/storage/postgres/index.js';
import {
  createShadowPolicySql, dbShadowSnapshot, lastRlsShadowReconcile, noteDbShadowNotice, PgRlsModeRefusedError, readPgRlsMode, readRlsShadowGroups,
  reconcileRlsShadow, resetRlsShadowStateForTests, rlsShadowGroup1, rlsShadowManagedTables, rlsShadowRetryScheduled, stopRlsShadowRetry, type ReconcilePool, rlsShadowReconcileSettled, targetShadowTables,
  type RlsShadowReconcileResult,
} from '../src/storage/postgres/rlsShadowPolicies.js';
import { RLS_SHAPE_MAP } from '../src/storage/postgres/rlsShapeMap.js';
import { rlsShadowCheck } from '../src/features/data-health/service.js';
import { resetTenantRowShadowForTests, tenantRowShadowSnapshot } from '../src/storage/tenantRowShadow.js';
import type { DbIsolationPosture } from '../src/storage/isolationPosture.js';

const KEYS = ['OPENWOP_PG_RLS', 'OPENWOP_PG_RLS_TABLES', 'OPENWOP_PG_RLS_GROUPS', 'OPENWOP_TENANT_SHADOW'] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
beforeEach(() => { for (const k of KEYS) delete process.env[k]; resetRlsShadowStateForTests(); resetTenantRowShadowForTests(); });
afterAll(() => { for (const k of KEYS) { const v = saved[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

describe('ISO-6b — mode and tables', () => {
  it('is off by default, and off / shadow parse', () => {
    expect(readPgRlsMode({})).toBe('off');
    expect(readPgRlsMode({ OPENWOP_PG_RLS: ' OFF ' })).toBe('off');
    expect(readPgRlsMode({ OPENWOP_PG_RLS: 'shadow' })).toBe('shadow');
  });

  // ADR 1185 correction 2026-12-03: `rehearse` and `enforce` parse now (the gate
  // that decides whether a table actually moves is in rlsEnforce.ts).
  it('an unknown value is refused with a typed error; rehearse and enforce parse', () => {
    const refused = (env: NodeJS.ProcessEnv): unknown => { try { readPgRlsMode(env); return null; } catch (e) { return e; } };
    const e = refused({ OPENWOP_PG_RLS: 'shdow' });
    expect(e).toBeInstanceOf(PgRlsModeRefusedError);
    expect(e instanceof PgRlsModeRefusedError ? e.code : '').toBe('pg_rls_mode_refused');
    expect(readPgRlsMode({ OPENWOP_PG_RLS: 'rehearse' })).toBe('rehearse');
    expect(readPgRlsMode({ OPENWOP_PG_RLS: ' Enforce ' })).toBe('enforce');
  });

  it('rehearse and enforce are refused when the tenant setting is switched off', async () => {
    const refused = (env: NodeJS.ProcessEnv): unknown => { try { readPgRlsMode(env); return null; } catch (e) { return e; } };
    for (const mode of ['rehearse', 'enforce']) {
      const e = refused({ OPENWOP_PG_RLS: mode, OPENWOP_DB_TENANT_CONTEXT: 'off' });
      expect(e, mode).toBeInstanceOf(PgRlsModeRefusedError);
      expect(String(e)).toContain('OPENWOP_DB_TENANT_CONTEXT');
    }
    expect(refused({ OPENWOP_PG_RLS: 'shadow', OPENWOP_DB_TENANT_CONTEXT: 'off' })).toBeNull();
    // The adapter refuses it at open, before it connects.
    process.env.OPENWOP_PG_RLS = 'enforce';
    process.env.OPENWOP_DB_TENANT_CONTEXT = 'off';
    try {
      await expect(openPostgresStorage('postgres://test/test')).rejects.toBeInstanceOf(PgRlsModeRefusedError);
    } finally {
      delete process.env.OPENWOP_DB_TENANT_CONTEXT;
    }
  });

  it('group 1 is exactly the five tables the ruling names', () => {
    expect(rlsShadowGroup1()).toEqual(['chat_sessions', 'dispatch_outbox', 'idempotent_response', 'runs', 'workspace_files']);
    for (const t of rlsShadowGroup1()) expect(RLS_SHAPE_MAP[t]).toMatchObject({ shape: 'tenant-private', tenantKey: 'not-null' });
  });

  it('shadow covers group 1; the list narrows it; set and empty means none; others are ignored', () => {
    expect(targetShadowTables({ OPENWOP_PG_RLS: 'shadow' }).tables).toEqual(rlsShadowGroup1());
    expect(targetShadowTables({ OPENWOP_PG_RLS: 'shadow', OPENWOP_PG_RLS_TABLES: 'runs, chat_sessions' }).tables).toEqual(['chat_sessions', 'runs']);
    expect(targetShadowTables({ OPENWOP_PG_RLS: 'shadow', OPENWOP_PG_RLS_TABLES: '' }).tables).toEqual([]);
    expect(targetShadowTables({ OPENWOP_PG_RLS: 'shadow', OPENWOP_PG_RLS_TABLES: 'runs,events,host_ext_kv' })).toEqual({ tables: ['runs'], ignored: ['events', 'host_ext_kv'] });
    expect(targetShadowTables({ OPENWOP_PG_RLS_TABLES: 'runs' }).tables).toEqual([]);
  });

  it('OPENWOP_PG_RLS_GROUPS (ADR 1185 group 2, step two): unset is group 1, 1,2 adds group 2, anything without 1 or past 2 is refused', () => {
    const group2 = ['audit_log', 'events', 'interrupts', 'invocation_claim', 'invocation_log', 'webhook_deliveries', 'webhooks'];
    expect(readRlsShadowGroups({})).toEqual([1]);
    expect(readRlsShadowGroups({ OPENWOP_PG_RLS_GROUPS: ' 2, 1 ,2' })).toEqual([1, 2]);
    expect(rlsShadowManagedTables()).toEqual([...rlsShadowGroup1(), ...group2].sort());
    expect(targetShadowTables({ OPENWOP_PG_RLS: 'shadow' }).tables).toEqual(rlsShadowGroup1());
    expect(targetShadowTables({ OPENWOP_PG_RLS: 'shadow', OPENWOP_PG_RLS_GROUPS: '1,2' }).tables).toEqual([...rlsShadowGroup1(), ...group2].sort());
    // Group 2 named with only group 1 selected is ignored, as before.
    expect(targetShadowTables({ OPENWOP_PG_RLS: 'shadow', OPENWOP_PG_RLS_TABLES: 'runs,events' })).toEqual({ tables: ['runs'], ignored: ['events'] });
    expect(targetShadowTables({ OPENWOP_PG_RLS: 'shadow', OPENWOP_PG_RLS_GROUPS: '1,2', OPENWOP_PG_RLS_TABLES: 'runs,events' })).toEqual({ tables: ['events', 'runs'], ignored: [] });
    for (const bad of ['2', '1,3', '1,4', 'one', '1,-2']) {
      expect(() => readRlsShadowGroups({ OPENWOP_PG_RLS_GROUPS: bad }), bad).toThrow(PgRlsModeRefusedError);
      expect(() => targetShadowTables({ OPENWOP_PG_RLS: 'shadow', OPENWOP_PG_RLS_GROUPS: bad }), bad).toThrow(PgRlsModeRefusedError);
    }
    // Off ignores the groups, so a bad list cannot stop an install that never turned the layer on.
    expect(targetShadowTables({ OPENWOP_PG_RLS_GROUPS: '3' }).tables).toEqual([]);
    for (const t of group2) expect(RLS_SHAPE_MAP[t]).toMatchObject({ shape: 'tenant-private', tenantKey: 'nullable', group: 2 });
  });

  it('a bad OPENWOP_PG_RLS_GROUPS is refused when the adapter opens, in every mode that is on (review of #8121)', async () => {
    for (const mode of ['shadow', 'rehearse']) {
      process.env.OPENWOP_PG_RLS = mode;
      for (const bad of ['1,3', '2', '1.2']) {
        process.env.OPENWOP_PG_RLS_GROUPS = bad;
        const e = await openPostgresStorage('postgres://test/test').then(() => null, (err: unknown) => err);
        expect(e, `${mode} ${bad}`).toBeInstanceOf(PgRlsModeRefusedError);
        expect(String(e), `${mode} ${bad}`).toContain('OPENWOP_PG_RLS_GROUPS');
      }
    }
    delete process.env.OPENWOP_PG_RLS;
    delete process.env.OPENWOP_PG_RLS_GROUPS;
  });

  it('the policy is permissive, for all commands, and reaches report only in the CASE ELSE arm', () => {
    const [create, comment] = createShadowPolicySql('runs');
    expect(create).toMatch(/CREATE POLICY openwop_shadow ON runs AS PERMISSIVE FOR ALL TO PUBLIC/);
    expect(create).toContain("USING      ((CASE WHEN openwop_rls_shadow_ok(tenant_id) THEN 1 ELSE openwop_rls_shadow_report('runs', tenant_id, 'r') END) <> 0)");
    expect(create).toContain("WITH CHECK ((CASE WHEN openwop_rls_shadow_ok(tenant_id) THEN 1 ELSE openwop_rls_shadow_report('runs', tenant_id, 'w') END) <> 0)");
    expect(comment).toContain("IS 'openwop-shadow v1'");
    expect(() => createShadowPolicySql('runs; DROP TABLE runs')).toThrow(/not a mapped table/);
  });
});

describe('ISO-6b — the notice counter', () => {
  it('counts a shadow warning by table, kind, op and site, and keeps no tenant id', () => {
    expect(noteDbShadowNotice('rls_shadow_violation table=runs kind=cross_tenant op=r row_tenant=tenant-a ctx_tenant=tenant-b', 'deleteRun')).toBe(true);
    expect(noteDbShadowNotice('rls_shadow_violation table=runs kind=null_row op=w row_tenant=<null> ctx_tenant=tenant-b', undefined)).toBe(true);
    const s = dbShadowSnapshot();
    expect(s).toMatchObject({ crossTenant: 1, nullRow: 1 });
    expect(s.tables).toEqual([expect.objectContaining({ table: 'runs', crossTenant: 1, nullRow: 1, reads: 1, writes: 1, sites: [{ site: 'autocommit', count: 1 }, { site: 'deleteRun', count: 1 }] })]);
    expect(JSON.stringify(s)).not.toContain('tenant-');
  });

  it('only a shadow warning counts', () => {
    expect(noteDbShadowNotice('relation "x" already exists, skipping', 's')).toBe(false);
    expect(noteDbShadowNotice('note: rls_shadow_violation table=runs kind=cross_tenant op=r', 's')).toBe(false);
    expect(noteDbShadowNotice(undefined, 's')).toBe(false);
    expect(dbShadowSnapshot().tables).toEqual([]);
  });
});

/** A pool whose catalog read throws `err`. */
const failingPool = (err: unknown): ReconcilePool => ({
  connect: async () => ({ query: async () => { throw err; }, release: () => undefined }),
});
const sqlErr = (code: string): Error => Object.assign(new Error(`boom ${code}`), { code });

describe('ISO-6b — the reconciler when the catalog cannot be read', () => {
  it('42P01 / 42883 (no such catalog relation or function) is not-applicable, with no retry', async () => {
    for (const code of ['42P01', '42883']) {
      resetRlsShadowStateForTests();
      const r = await reconcileRlsShadow(failingPool(sqlErr(code)), { OPENWOP_PG_RLS: 'shadow' });
      expect(r).toMatchObject({ applicable: false, ddl: 0, tables: [] });
      expect(rlsShadowRetryScheduled()).toBe(false);
    }
  });

  it('any other error is failed for every wanted table, and is retried', async () => {
    const r = await reconcileRlsShadow(failingPool(sqlErr('57P01')), { OPENWOP_PG_RLS: 'shadow' });
    expect(r).toMatchObject({ applicable: true, ddl: 0, catalogUnreadable: true });
    expect(r.tables.map((t) => [t.table, t.state, t.error])).toEqual(rlsShadowGroup1().map((t) => [t, 'failed', '57P01']));
    expect(rlsShadowRetryScheduled()).toBe(true);
  });

  it('after close (stopRlsShadowRetry) no retry is scheduled', async () => {
    stopRlsShadowRetry();
    await reconcileRlsShadow(failingPool(sqlErr('57P01')), { OPENWOP_PG_RLS: 'shadow' });
    expect(rlsShadowRetryScheduled()).toBe(false);
  });

  it('pg-mem sends no SQLSTATE, so it reads as failed (it cannot be told from an outage), and the adapter still boots', async () => {
    process.env.OPENWOP_PG_RLS = 'shadow';
    const storage = await openPostgresStorage('postgres://test/test');
    try {
      await rlsShadowReconcileSettled();
      expect(lastRlsShadowReconcile()).toMatchObject({ mode: 'shadow', applicable: true, ddl: 0, catalogUnreadable: true });
      expect(lastRlsShadowReconcile()?.tables.every((t) => t.state === 'failed' && t.error === 'error')).toBe(true);
    } finally {
      await storage.close();
    }
    expect(rlsShadowRetryScheduled()).toBe(false); // close() cleared it
  });
});

describe('ISO-6b — Data Health rls-shadow, database layer', () => {
  const pgPosture = (over: Partial<{ superuser: boolean; bypassRls: boolean }> = {}): DbIsolationPosture => ({
    backend: 'postgres', observable: true, role: 'app', superuser: false, bypassRls: false, inherit: true, serverVersion: '15',
    tables: [], missingTables: [], unmappedTables: 0, ...over,
  });
  const reconciled = (states: Array<[string, 'shadow' | 'pending' | 'failed' | 'off', string?]>): RlsShadowReconcileResult => ({
    mode: 'shadow', applicable: true, ddl: 0, ignoredTables: [],
    tables: states.map(([table, state, error]) => ({ table, state, at: '2026-11-30T00:00:00.000Z', ...(error ? { error } : {}) })),
  });
  const env = { OPENWOP_PG_RLS: 'shadow' };
  const all = rlsShadowGroup1().map((t): [string, 'shadow'] => [t, 'shadow']);

  it('shadow on every group-1 table and nothing reported is info: shadow', () => {
    const c = rlsShadowCheck('postgres', { env, posture: pgPosture(), reconcile: reconciled(all) });
    expect(c).toMatchObject({ status: 'info', code: 'shadow', params: { backend: 'postgres', appLayer: 'off', dbLayer: 'shadow', dbShadowed: 5, dbCrossTenant: 0 } });
    expect(c.detail).toContain('shadow policies on 5 table(s)');
  });

  it('a database cross-tenant warning is attention: violations, by table and site', () => {
    noteDbShadowNotice('rls_shadow_violation table=runs kind=cross_tenant op=r row_tenant=a ctx_tenant=b', 'deleteRun');
    const c = rlsShadowCheck('postgres', { env, posture: pgPosture(), reconcile: reconciled(all) });
    expect(c).toMatchObject({ status: 'attention', code: 'violations', params: { dbCrossTenant: 1, dbTables: 'runs=1', dbSites: 'runs: deleteRun=1' } });
  });

  it('a superuser login is not-observable (attention), and so is BYPASSRLS', () => {
    expect(rlsShadowCheck('postgres', { env, posture: pgPosture({ superuser: true }), reconcile: reconciled(all) })).toMatchObject({ status: 'attention', code: 'not-observable' });
    expect(rlsShadowCheck('postgres', { env, posture: pgPosture({ bypassRls: true }), reconcile: reconciled(all) })).toMatchObject({ status: 'attention', code: 'not-observable' });
  });

  it('a failed table is failed (attention, not retried), and wins over a pending one', () => {
    const c = rlsShadowCheck('postgres', { env, posture: pgPosture(), reconcile: reconciled([['runs', 'pending', '55P03'], ['chat_sessions', 'failed', '42501']]) });
    expect(c).toMatchObject({ status: 'attention', code: 'failed', params: { dbLayer: 'failed', dbPending: 1, dbPendingTables: 'chat_sessions (42501)' } });
    expect(c.detail).toContain('needs a fix and a restart');
    expect(c.action).toContain('42501');
    expect(`${c.detail} ${c.action ?? ''}`).not.toMatch(/retr/i);
  });

  it('a table waiting on a lock, or no reconcile yet, is pending (attention)', () => {
    const c = rlsShadowCheck('postgres', { env, posture: pgPosture(), reconcile: reconciled([['runs', 'pending', '55P03'], ['chat_sessions', 'shadow']]) });
    expect(c).toMatchObject({ status: 'attention', code: 'pending', params: { dbPending: 1, dbPendingTables: 'runs (55P03)' } });
    expect(c.detail).toContain('On this instance since');
    expect(rlsShadowCheck('postgres', { env, posture: pgPosture(), reconcile: null })).toMatchObject({ code: 'pending' });
    // Off, a removal still waiting is pending too: the policy is still there.
    expect(rlsShadowCheck('postgres', { env: {}, posture: pgPosture(), reconcile: reconciled([['runs', 'pending', '55P03']]) })).toMatchObject({ code: 'pending', params: { dbLayer: 'pending' } });
  });

  it('pg-mem (no row-level security) and SQLite are not-applicable; both layers off is off', () => {
    const pgmem: RlsShadowReconcileResult = { mode: 'shadow', applicable: false, ddl: 0, ignoredTables: [], tables: [] };
    expect(rlsShadowCheck('postgres', { env, reconcile: pgmem }).params).toMatchObject({ dbLayer: 'not-applicable' });
    expect(rlsShadowCheck('sqlite', { env }).params).toMatchObject({ dbLayer: 'not-applicable' });
    const off = rlsShadowCheck('postgres', { env: {}, posture: pgPosture(), reconcile: { mode: 'off', applicable: true, ddl: 0, ignoredTables: [], tables: [] } });
    expect(off).toMatchObject({ status: 'info', code: 'off', params: { appLayer: 'off', dbLayer: 'off' } });
    expect(off.action).toContain('OPENWOP_PG_RLS=shadow');
    expect(tenantRowShadowSnapshot().mode).toBe('off');
  });
});
