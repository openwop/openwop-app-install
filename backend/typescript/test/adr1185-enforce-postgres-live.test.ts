/**
 * ADR 1185, correction 2026-12-03 — ENFORCEMENT on REAL Postgres: the policy,
 * the gate, the adapter's scopes, the host jobs that must keep working, the
 * rollback, and backups. pg-mem has no row-level security, so none of this
 * means anything anywhere else, and a skip here is not a pass.
 *
 * Runs against `OPENWOP_PG_TEST_DSN` (a SUPERUSER DSN). In the pg-live lane it
 * uses the lane's scratch database; anywhere else it creates its own
 * `openwop_rls_enforce_<hex>` database and drops it. The app runs as a
 * throwaway NON-superuser login that ran the migrations and so OWNS every
 * table: the posture FORCE exists for (ADR 1185 D4), and the one a white-label
 * install has. Two tenants are seeded (`tenant-a`, `tenant-b`), plus the rows
 * the teardown, fold and retention cases consume.
 *
 * Cases, in order: (1) `enforce` with no gate, and with the real gate and no
 * census, changes nothing and says why; a gate that passes one table enforces
 * exactly that table; (2) all five enforced, idempotent; (3) the policy itself,
 * as the owner on a raw client: no setting sees nothing and cannot write, a
 * tenant sees and writes only its own rows, the marker sees all, nothing
 * survives COMMIT; (4) the adapter: ambient tenant, the other tenant's id,
 * no scope (refused), a mismatched tenant argument (refused), a named host
 * scope, the executor's and a worker's scope; (5) writes under enforcement;
 * (6) the host jobs: the dispatch drain, retention, teardown, the fold, the
 * conversions' counts; (7) a boot against an enforced database, including one
 * whose env says `off`; (8) plans keep their indexes; (9) `pg_dump` is whole
 * only with the marker; (10) the escape lever and `off`; (12) the real gate on
 * a real census: a rehearsing adapter flushes it, and only the table that is
 * clean, long enough and seen enough is enforced (time is the one thing
 * simulated, by moving the stored window's start back); (19) group 2: the seven
 * group-2 tables enforced here by a passing gate (the real gate refuses them),
 * and each of their 36 classified methods called with its declared scope.
 *
 * Sabotage witnesses: recorded in the ADR 1185 correction (2026-12-03).
 */
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord, WebhookDeliveryRecord, WebhookSubscriptionRecord } from '../src/types.js';
import { lastRunChildFkReconcile } from '../src/storage/postgres/runChildFks.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { runUnderContract, runUnderWorkerContract, withHostScope, withTenantScope } from '../src/storage/eventEraAdapter.js';
import {
  ENFORCE_POLICY, enforcedTablesInCatalog, reconcileRlsShadow, resetRlsShadowStateForTests, rlsShadowGroup1, rlsShadowManagedTables, rlsShadowReconcileSettled, SHADOW_POLICY,
  type EnforceGate,
} from '../src/storage/postgres/rlsShadowPolicies.js';
import { RLS_DIRECT_VERIFIED, RLS_DIRECT_VERIFIED_GROUP2 } from './helpers/rlsReplayCoverage.js';
import {
  enforceGateFromCensus, parsePersistedCensus, parseRlsEnforceState, readOtherLogins, resetRlsEnforceForTests, RLS_CENSUS_META_KEY, RLS_STATE_META_KEY, rlsCensusSnapshot, rlsRuntimeTables,
  setRlsRuntimeTables, TenantScopeMismatchError, TenantScopeMissingError,
} from '../src/storage/rlsEnforce.js';
import { rlsEnforceCheck } from '../src/features/data-health/service.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { listRunningDecideClients, putExperimentRow } from '../src/host/experiments/store.js';
import type { Experiment } from '../src/host/experiments/types.js';

const dsn = process.env.OPENWOP_PG_TEST_DSN;
const SUFFIX = randomBytes(4).toString('hex');
const OWNER = `owp_rls_enf_${SUFFIX}`;
const PASSWORD = 'rls-enforce';
const LANE_SCRATCH_SUFFIX = /_live_\d+_\d+$/;
const GROUP1 = rlsShadowGroup1();
const A = 'tenant-a';
const B = 'tenant-b';
const T0 = '2026-12-03T10:00:00.000Z';
const ENFORCE = { OPENWOP_PG_RLS: 'enforce' };
const PASS: EnforceGate = async () => [];
/** `off`, with the one rollback lever: only this drops an enforcing policy (review HIGH-1). */
const ESCAPE_OFF = { OPENWOP_PG_RLS_ESCAPE: '1' };

let ownDb: string | null = null;
let targetDsn = '';
let ownerDsn = '';
let admin: pg.Pool | null = null;
let ownerPool: pg.Pool | null = null;
let storage: Storage | null = null;
const ENV_KEYS = ['OPENWOP_PG_RLS', 'OPENWOP_PG_RLS_TABLES', 'OPENWOP_PG_RLS_ENFORCE_TABLES', 'OPENWOP_PG_RLS_ESCAPE', 'OPENWOP_TENANT_SHADOW', 'OPENWOP_DB_TENANT_CONTEXT'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

function live(): { admin: pg.Pool; owner: pg.Pool; storage: Storage } {
  if (!admin || !ownerPool || !storage) throw new Error('beforeAll did not set up the live fixtures');
  return { admin, owner: ownerPool, storage };
}
const withDb = (base: string, db: string, user?: string): string => {
  const u = new URL(base);
  u.pathname = `/${db}`;
  if (user) { u.username = user; u.password = PASSWORD; }
  return u.toString();
};
const mkRun = (runId: string, tenantId: string, over: Partial<RunRecord> = {}): RunRecord => ({
  runId, workflowId: `wf.${runId}`, tenantId, status: 'pending', inputs: {}, metadata: {}, configurable: {}, createdAt: T0, updatedAt: T0, ...over,
});
/** A request by `tenant`: the scope the protocol negotiator enters. */
const asTenant = <T>(tenant: string, fn: () => Promise<T>): Promise<T> => runUnderContract(2, fn, () => tenant);

function pgBin(name: string): string {
  const dirs = [process.env.OPENWOP_PG_BIN_DIR, ...(process.env.PATH ?? '').split(':')];
  const cfg = spawnSync('pg_config', ['--bindir'], { encoding: 'utf8' });
  if (cfg.status === 0) dirs.push(cfg.stdout.trim());
  dirs.push(join(process.env.HOME ?? '', 'Applications/Postgres.app/Contents/Versions/15/bin'), '/Applications/Postgres.app/Contents/Versions/latest/bin');
  for (const d of dirs) if (d && existsSync(join(d, name))) return join(d, name);
  throw new Error(`${name} not found (set OPENWOP_PG_BIN_DIR): the pg-live lane needs the Postgres client tools`);
}

interface TableFlags { rls: boolean; force: boolean; shadow: boolean; enforce: boolean }
async function flags(): Promise<Record<string, TableFlags>> {
  const r = await live().admin.query<{ t: string; rls: boolean; force: boolean; shadow: boolean; enforce: boolean }>(
    `SELECT c.relname::text AS t, c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
            EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = $1) AS shadow,
            EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = $2) AS enforce
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname = ANY($3::text[])`,
    [SHADOW_POLICY, ENFORCE_POLICY, GROUP1],
  );
  return Object.fromEntries(r.rows.map((x) => [x.t, { rls: x.rls, force: x.force, shadow: x.shadow, enforce: x.enforce }]));
}
const enforcedNow = async (): Promise<string[]> => Object.entries(await flags()).filter(([, f]) => f.enforce).map(([t]) => t).sort();
const count = async (pool: pg.Pool, table: string, where = 'true'): Promise<number> =>
  Number((await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`)).rows[0]?.n ?? -1);

/** One transaction on a raw owner client, with the given settings. */
async function ownerTx<T>(settings: { tenant?: string; bypass?: boolean }, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await live().owner.connect();
  try {
    await c.query('BEGIN');
    if (settings.tenant) await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [settings.tenant]);
    if (settings.bypass) await c.query(`SELECT set_config('app.tenant_bypass', 'on', true)`);
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

beforeAll(async () => {
  if (!dsn) {
    console.warn('[adr1185-enforce-postgres-live] no OPENWOP_PG_TEST_DSN — skipping.');
    return;
  }
  for (const k of ENV_KEYS) delete process.env[k];
  resetRlsShadowStateForTests();
  resetRlsEnforceForTests();
  const dbName = new URL(dsn).pathname.replace(/^\//, '');
  const lane = (process.env.OPENWOP_PG_LIVE_SCRATCH_DB ?? '').trim();
  if (lane && lane === dbName && LANE_SCRATCH_SUFFIX.test(lane)) {
    targetDsn = dsn;
  } else {
    ownDb = `openwop_rls_enforce_${SUFFIX}`;
    const boot = new pg.Client({ connectionString: dsn });
    await boot.connect();
    try { await boot.query(`CREATE DATABASE ${ownDb}`); } finally { await boot.end(); }
    targetDsn = withDb(dsn, ownDb);
  }
  admin = new pg.Pool({ connectionString: targetDsn, max: 2 });
  await admin.query(`CREATE ROLE ${OWNER} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`ALTER SCHEMA public OWNER TO ${OWNER}`);
  ownerDsn = withDb(targetDsn, new URL(targetDsn).pathname.replace(/^\//, ''), OWNER);
  storage = await openPostgresStorage(ownerDsn);
  await rlsShadowReconcileSettled();
  // ADR 1222 D3: boot also starts the run-child FK reconciler, unawaited, and it takes the same
  // migration try-lock. A pass that meets it reports every table `pending`, so let it finish first.
  await vi.waitFor(() => {
    const fk = lastRunChildFkReconcile();
    expect(fk).not.toBeNull();
    expect(fk?.tables.filter((t) => t.state === 'pending')).toEqual([]);
  }, { timeout: 10_000 });
  ownerPool = new pg.Pool({ connectionString: ownerDsn, max: 3 });
  // Seed as the superuser (no policy applies to it). 2 tenants of 400 runs each,
  // plus `tenant-gone` (teardown), `anon:fold` (the fold) and old terminal runs.
  await admin.query(`
    INSERT INTO runs (run_id, workflow_id, tenant_id, status, inputs, metadata, configurable, created_at, updated_at)
    SELECT t || '-r' || g, 'wf-' || (g % 7), t, (ARRAY['pending','running','completed','failed'])[1 + g % 4],
           '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, now() - g * interval '1 minute', now() - g * interval '1 minute'
      FROM generate_series(1, 400) g, unnest(ARRAY['${A}', '${B}']) t;
    INSERT INTO runs (run_id, workflow_id, tenant_id, status, inputs, metadata, configurable, created_at, updated_at)
    SELECT t || '-r' || g, 'wf-x', t, 'completed', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, now(), now()
      FROM generate_series(1, 5) g, unnest(ARRAY['tenant-gone', 'anon:fold']) t;
    INSERT INTO runs (run_id, workflow_id, tenant_id, status, inputs, metadata, configurable, created_at, updated_at)
    SELECT t || '-old' || g, 'wf-old', t, 'completed', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, now() - interval '400 days', now() - interval '400 days'
      FROM generate_series(1, 3) g, unnest(ARRAY['${A}', '${B}']) t;
    INSERT INTO dispatch_outbox (run_id, tenant_id, workflow_id, status, attempts, next_attempt_at, created_at, updated_at)
    SELECT t || '-r' || g, t, 'wf-' || (g % 7), 'pending', 0, 0,
           to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      FROM generate_series(1, 4) g, unnest(ARRAY['${A}', '${B}']) t;
    INSERT INTO workspace_files (tenant_id, workspace_id, path, content, content_type, version, etag, size_bytes, updated_at)
    SELECT t, 'ws', 'seed/f' || g, 'x', 'text/plain', 1, 'e', 1, now() FROM generate_series(1, 20) g, unnest(ARRAY['${A}', '${B}', 'tenant-gone']) t;
    INSERT INTO chat_sessions (session_id, tenant_id, title, created_at, updated_at, message_count)
    SELECT t || '-s' || g, t, 't', now(), now(), 0 FROM generate_series(1, 20) g, unnest(ARRAY['${A}', '${B}', 'tenant-gone', 'anon:fold']) t;
    INSERT INTO idempotent_response (tenant_id, endpoint_id, idempotency_key, request_digest, state, created_at, updated_at)
    SELECT t, 'runs.create', 'k-' || g, 'd', 'pending', now() - interval '90 days', now() - interval '90 days' FROM generate_series(1, 6) g, unnest(ARRAY['${A}', '${B}']) t;
    ANALYZE runs; ANALYZE dispatch_outbox; ANALYZE workspace_files; ANALYZE chat_sessions; ANALYZE idempotent_response;
  `);
}, 120_000);

afterAll(async () => {
  for (const k of ENV_KEYS) { const v = savedEnv[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await storage?.close();
  await ownerPool?.end();
  if (admin) {
    if (!ownDb) {
      await admin.query(`REASSIGN OWNED BY ${OWNER} TO CURRENT_USER`).catch(() => undefined);
      await admin.query(`DROP OWNED BY ${OWNER}`).catch(() => undefined);
    }
    await admin.end();
  }
  if (dsn) {
    const c = new pg.Client({ connectionString: dsn });
    await c.connect();
    try {
      if (ownDb) await c.query(`DROP DATABASE IF EXISTS ${ownDb} WITH (FORCE)`);
      await c.query(`DROP ROLE IF EXISTS ${OWNER}`);
    } catch { /* still owns objects elsewhere: reported by the next run */ } finally { await c.end(); }
  }
  resetRlsShadowStateForTests();
  resetRlsEnforceForTests();
}, 120_000);

describe.skipIf(!dsn)('ADR 1185 — enforcement on real Postgres', () => {
  it('1. enforce without a passing gate changes no table to enforcing, and says why', async () => {
    const { owner } = live();
    const noGate = await reconcileRlsShadow(owner, ENFORCE);
    expect(noGate.tables.map((t) => [t.table, t.state, t.blocked])).toEqual(GROUP1.map((t) => [t, 'shadow', ['no-gate']]));
    expect(await enforcedNow()).toEqual([]);
    // The real gate, on an install that never rehearsed: every table is blocked on its census.
    const real = await reconcileRlsShadow(owner, ENFORCE, { enforceGate: enforceGateFromCensus({}) });
    for (const t of real.tables) {
      expect(t.state, t.table).toBe('shadow');
      expect(t.blocked, t.table).toContain('census-missing');
    }
    expect(await enforcedNow()).toEqual([]);
    // A throwing gate is a blocker, never a pass.
    const broken = await reconcileRlsShadow(owner, ENFORCE, { enforceGate: async () => { throw new Error('boom'); } });
    expect(broken.tables.every((t) => t.state === 'shadow' && t.blocked?.[0] === 'gate-unreadable')).toBe(true);
    // A gate that passes one table enforces exactly that table; the rest stay rehearsed, with a policy.
    const one = await reconcileRlsShadow(owner, ENFORCE, { enforceGate: async (_c, table) => (table === 'chat_sessions' ? [] : ['census-short']) });
    expect(one.tables.find((t) => t.table === 'chat_sessions')?.state).toBe('enforce');
    expect(await enforcedNow()).toEqual(['chat_sessions']);
    const f = await flags();
    for (const t of GROUP1) expect([t, f[t]?.rls, f[t]?.force, f[t]?.shadow !== f[t]?.enforce], t).toEqual([t, true, true, true]);
    expect(rlsRuntimeTables()).toEqual({ bind: GROUP1, enforced: ['chat_sessions'] });
  });

  it('2. with the gate passed, all five tables are enforced, FORCEd, and a second pass issues no DDL', async () => {
    const { owner } = live();
    const first = await reconcileRlsShadow(owner, ENFORCE, { enforceGate: PASS });
    expect(first.tables.map((t) => [t.table, t.state])).toEqual(GROUP1.map((t) => [t, 'enforce']));
    expect(first.ddl).toBeGreaterThan(0);
    const f = await flags();
    for (const t of GROUP1) expect([t, f[t]], t).toEqual([t, { rls: true, force: true, shadow: false, enforce: true }]);
    // Enforced already: the gate is not asked again, so a failing gate changes nothing.
    const second = await reconcileRlsShadow(owner, ENFORCE, { enforceGate: async () => ['census-stale'] });
    expect(second.ddl).toBe(0);
    expect(second.tables.map((t) => t.state)).toEqual(GROUP1.map(() => 'enforce'));
    expect(await enforcedTablesInCatalog(owner)).toEqual(GROUP1);
    expect(rlsRuntimeTables()).toEqual({ bind: GROUP1, enforced: GROUP1 });
  });

  it('3. the policy: no setting sees nothing and writes nothing; a tenant only its own; the marker all; nothing survives COMMIT', async () => {
    const { owner, admin: su } = live();
    const total = await count(su, 'runs');
    const ofA = await count(su, 'runs', `tenant_id = '${A}'`);
    expect(total).toBeGreaterThan(ofA);
    expect(ofA).toBeGreaterThan(0);
    // The OWNER, with nothing set (FORCE): no rows, on every enforced table.
    for (const t of GROUP1) expect(await count(owner, t), t).toBe(0);
    await expect(owner.query(`INSERT INTO chat_sessions (session_id, tenant_id, title, created_at, updated_at, message_count) VALUES ('x-unscoped', '${A}', 't', now(), now(), 0)`))
      .rejects.toMatchObject({ code: '42501' });
    // Tenant A: its own rows, and only those.
    expect(await ownerTx({ tenant: A }, async (c) => Number((await c.query(`SELECT count(*)::int AS n FROM runs`)).rows[0].n))).toBe(ofA);
    expect(await ownerTx({ tenant: A }, async (c) => (await c.query(`SELECT 1 FROM runs WHERE run_id = $1`, [`${B}-r1`])).rowCount)).toBe(0);
    // A cannot write a row for B, change B's row, or delete it.
    await expect(ownerTx({ tenant: A }, (c) => c.query(`INSERT INTO chat_sessions (session_id, tenant_id, title, created_at, updated_at, message_count) VALUES ('x-forged', '${B}', 't', now(), now(), 0)`)))
      .rejects.toMatchObject({ code: '42501' });
    expect(await ownerTx({ tenant: A }, async (c) => (await c.query(`UPDATE runs SET status = 'failed' WHERE run_id = $1`, [`${B}-r1`])).rowCount)).toBe(0);
    expect(await ownerTx({ tenant: A }, async (c) => (await c.query(`DELETE FROM runs WHERE tenant_id = $1`, [B])).rowCount)).toBe(0);
    // A cannot move its own row to B either (WITH CHECK on the new row).
    await expect(ownerTx({ tenant: A }, (c) => c.query(`UPDATE runs SET tenant_id = $1 WHERE run_id = $2`, [B, `${A}-r1`]))).rejects.toMatchObject({ code: '42501' });
    expect(await count(su, 'runs', `tenant_id = '${B}'`)).toBe(total - ofA - (await count(su, 'runs', `tenant_id NOT IN ('${A}', '${B}')`)));
    // The host marker: every row.
    expect(await ownerTx({ bypass: true }, async (c) => Number((await c.query(`SELECT count(*)::int AS n FROM runs`)).rows[0].n))).toBe(total);
    // Tenant first (architect condition a): a transaction carrying a tenant AND
    // the marker is held to its tenant; the marker opens every row only when no
    // tenant is set. Nothing survives the transaction on the same backend.
    expect(await ownerTx({ tenant: A, bypass: true }, async (c) => (await c.query(`SELECT 1 FROM runs WHERE run_id = $1`, [`${B}-r1`])).rowCount)).toBe(0);
    await expect(ownerTx({ tenant: A, bypass: true }, (c) => c.query(`INSERT INTO chat_sessions (session_id, tenant_id, title, created_at, updated_at, message_count) VALUES ('x-forged-2', '${B}', 't', now(), now(), 0)`)))
      .rejects.toMatchObject({ code: '42501' });
    const single = new pg.Pool({ connectionString: ownerDsn, max: 1 });
    try {
      const c = await single.connect();
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.tenant_id', $1, true), set_config('app.tenant_bypass', 'on', true)`, [A]);
      expect(Number((await c.query(`SELECT count(*)::int AS n FROM runs`)).rows[0].n)).toBe(ofA);
      await c.query('COMMIT');
      c.release();
      expect(await count(single, 'runs')).toBe(0);
    } finally {
      await single.end();
    }
  });

  it('4. the adapter: own tenant found, the other tenant not found, no scope refused, a mismatch refused, host scopes named', async () => {
    const { storage: s } = live();
    expect((await asTenant(A, () => s.getRun(`${A}-r1`)))?.tenantId).toBe(A);
    // Tenant A with tenant B's id: the database returns nothing, whatever the caller would have checked.
    expect(await asTenant(A, () => s.getRun(`${B}-r1`))).toBeNull();
    expect((await asTenant(B, () => s.getRun(`${B}-r1`)))?.tenantId).toBe(B);
    const byIds = await asTenant(A, async () => (await s.getRunsByIds?.([`${A}-r1`, `${B}-r1`, `${B}-r2`])) ?? null);
    expect(byIds?.map((r) => r.runId)).toEqual([`${A}-r1`]);
    expect((await asTenant(A, () => s.listRuns({ tenantId: A, limit: 1000 }))).every((r) => r.tenantId === A)).toBe(true);
    // A list with no tenant named sees only the caller's rows.
    const unfiltered = await asTenant(A, () => s.listRuns({ limit: 1000 }));
    expect(unfiltered.length).toBeGreaterThan(100);
    expect(unfiltered.every((r) => r.tenantId === A)).toBe(true);
    expect((await asTenant(A, () => s.listChatSessions(A, 100))).length).toBe(20);
    expect(await asTenant(A, () => s.getChatSession(A, `${B}-s1`))).toBeNull();
    expect((await asTenant(A, () => s.listWorkspaceFiles(A, 'ws', 'seed/'))).length).toBe(20);
    // No scope at all: refused before the database is asked, with the method named.
    const missing = await s.getRun(`${A}-r1`).then(() => null, (e: unknown) => e);
    expect(missing).toBeInstanceOf(TenantScopeMissingError);
    expect(missing instanceof TenantScopeMissingError ? [missing.code, missing.method] : null).toEqual(['tenant_scope_missing', 'getRun']);
    // Tenant A naming tenant B: refused.
    const mismatch = await asTenant(A, () => s.listRuns({ tenantId: B, limit: 10 })).then(() => null, (e: unknown) => e);
    expect(mismatch).toBeInstanceOf(TenantScopeMismatchError);
    await expect(asTenant(A, () => s.getChatSession(B, `${B}-s1`))).rejects.toBeInstanceOf(TenantScopeMismatchError);
    // The declared ways across: a named host scope, a rescope to the owner, the executor, a worker.
    expect((await asTenant(A, () => withHostScope('test:superadmin-runs', () => s.listRuns({ tenantId: B, limit: 10 })))).length).toBe(10);
    expect((await asTenant(A, () => withTenantScope(B, () => s.getRun(`${B}-r1`))))?.tenantId).toBe(B);
    expect((await runUnderWorkerContract(() => s.getRun(`${B}-r1`), { tenantId: B }))?.tenantId).toBe(B);
    expect(await runUnderWorkerContract(() => s.getRun(`${B}-r1`), { tenantId: A })).toBeNull();
    expect((await runUnderWorkerContract(() => s.getRun(`${B}-r1`), { job: 'test-daemon' }))?.tenantId).toBe(B);
    const snap = rlsCensusSnapshot();
    expect(snap.denials.runs?.map((d) => d.key)).toEqual(expect.arrayContaining(['scope-missing:getRun', 'mismatch:listRuns']));
  });

  it('5. writes under enforcement land for the caller and never for another tenant', async () => {
    const { storage: s, admin: su } = live();
    await asTenant(A, () => s.insertRun(mkRun('enf-a-1', A)));
    expect(await count(su, 'runs', `run_id = 'enf-a-1' AND tenant_id = '${A}'`)).toBe(1);
    await asTenant(A, () => s.appendEvent({ eventId: `ev-enf-${SUFFIX}-1`, runId: 'enf-a-1', type: 'run.started', payload: {}, timestamp: T0 }));
    expect(await count(su, 'events', `run_id = 'enf-a-1'`)).toBe(1);
    await asTenant(A, () => s.updateRun('enf-a-1', { status: 'running', updatedAt: T0 }));
    expect(await count(su, 'runs', `run_id = 'enf-a-1' AND status = 'running'`)).toBe(1);
    // B updating A's run by id: nothing changes (the row is not visible to it).
    await asTenant(B, () => s.updateRun('enf-a-1', { status: 'failed', updatedAt: T0 })).catch(() => undefined);
    expect(await count(su, 'runs', `run_id = 'enf-a-1' AND status = 'running'`)).toBe(1);
    // A run record that names another tenant than the request's: refused.
    await expect(asTenant(A, () => s.insertRun(mkRun('enf-b-forged', B)))).rejects.toBeInstanceOf(TenantScopeMismatchError);
    expect(await count(su, 'runs', `run_id = 'enf-b-forged'`)).toBe(0);
    const put = await asTenant(A, () => s.putWorkspaceFile({ tenantId: A, workspaceId: 'ws', path: 'enf/new.txt', content: 'hello', contentType: 'text/plain', etagFor: (v) => `v${v}`, updatedAt: T0 }));
    expect(put.ok).toBe(true);
    expect((await asTenant(A, () => s.getWorkspaceFile(A, 'ws', 'enf/new.txt')))?.content).toBe('hello');
    expect(await asTenant(A, () => s.deleteWorkspaceFile(A, 'ws', 'enf/new.txt'))).toBe(true);
    await asTenant(A, () => s.createChatSession({ sessionId: 'enf-s-1', tenantId: A, title: 't', createdAt: T0, updatedAt: T0, messageCount: 0 }));
    await asTenant(A, () => s.appendChatMessage({ messageId: 'enf-m-1', sessionId: 'enf-s-1', role: 'user', content: '{}', meta: null, authorSubject: null, createdAt: T0 }));
    expect(await count(su, 'chat_messages', `session_id = 'enf-s-1'`)).toBe(1);
    expect((await asTenant(A, () => s.getChatSession(A, 'enf-s-1')))?.messageCount).toBe(1);
    expect(await asTenant(A, () => s.deleteChatSession(A, 'enf-s-1'))).toBe(true);
  });

  it('5c. ADR 1238: a turn that outlives its request is refused after-response, and withTenantScope rebinds it to its own tenant (C6 smoke 2026-12-14)', async () => {
    const { storage: s, admin: su } = live();
    await asTenant(A, () => s.insertRun(mkRun('turn-a-1', A)));
    // The request the turn was started from: tenant A, contract 2, and a response
    // that ends before the turn's append (the async exchange's ack).
    let ended = false;
    const outcome = await runUnderContract(2, async () => {
      ended = true;
      const refused = await s.appendEvent({ eventId: `ev-turn-${SUFFIX}-0`, runId: 'turn-a-1', type: 'openwop-app.ai.message-error', payload: {}, timestamp: T0 })
        .then(() => null, (e: unknown) => e);
      // conversationExchange.ts: the background turn runs inside withTenantScope(run.tenantId, …).
      await withTenantScope(A, () => s.appendEvent({ eventId: `ev-turn-${SUFFIX}-1`, runId: 'turn-a-1', type: 'openwop-app.ai.message-error', payload: {}, timestamp: T0 }));
      return refused;
    }, { tenantOf: () => A, ended: () => ended });
    expect(outcome).toBeInstanceOf(TenantScopeMissingError);
    expect(outcome instanceof TenantScopeMissingError ? [outcome.method, outcome.reason] : null).toEqual(['appendEvent', 'after-response']);
    expect(await count(su, 'events', `run_id = 'turn-a-1'`)).toBe(1);
    expect((await asTenant(A, () => s.listEvents('turn-a-1'))).map((e) => e.eventId)).toEqual([`ev-turn-${SUFFIX}-1`]);
    // (`events` is not in rollout group 1: appendEvent is enforced through its
    // `runs` read, so a cross-tenant events read is out of this case's scope.)
  });

  it('5b. every other classified method runs under enforcement with its declared scope, and stays inside its tenant', async () => {
    const { storage: s, admin: su } = live();
    const worker = <T>(fn: () => Promise<T>): Promise<T> => runUnderWorkerContract(fn, { job: 'test-daemon' });
    const need = <T>(v: T | undefined, name: string): T => { if (v === undefined) throw new Error(`the adapter does not implement ${name}`); return v; };
    const one = async (sql: string): Promise<unknown> => Object.values((await su.query(sql)).rows[0] ?? {})[0];

    // ── runs ──
    expect((await asTenant(A, () => s.listRunSummaries({ tenantId: A, scanCap: 200, limit: 10 }))).runs.length).toBeGreaterThan(0);
    await expect(asTenant(A, () => s.listRunSummaries({ tenantId: B, scanCap: 200, limit: 10 }))).rejects.toBeInstanceOf(TenantScopeMismatchError);
    // hasRunForWorkflow is host-wide BY DESIGN (#6611, host reason
    // `workflow-in-use-check`): a definition is stored once per id with no
    // tenant, so the delete guard must see every tenant's runs of it, or A's
    // delete would remove the definition B's run history depends on.
    // Enforcement must NOT narrow it to the caller's tenant.
    await su.query(`INSERT INTO runs (run_id, workflow_id, tenant_id, status, inputs, metadata, configurable, created_at, updated_at)
                    VALUES ('${B}-only', 'wf-only-b', '${B}', 'completed', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, now(), now())`);
    expect(await asTenant(B, () => s.hasRunForWorkflow('wf-only-b'))).toBe(true);
    expect(await asTenant(A, () => s.hasRunForWorkflow('wf-only-b'))).toBe(true);
    expect(await asTenant(A, () => s.hasRunForWorkflow('wf-only-b', { status: 'completed' }))).toBe(true);
    expect(await asTenant(A, () => s.hasRunForWorkflow('wf-only-b', { status: 'running' }))).toBe(false);
    expect(await s.hasRunForWorkflow('wf-only-b')).toBe(true);
    expect(await worker(() => s.hasRunForWorkflow('wf-only-b'))).toBe(true);
    await su.query(`UPDATE runs SET removal_at = now() - interval '1 day' WHERE run_id IN ('${A}-r2', '${B}-r2')`);
    await asTenant(A, () => s.clearRunRemoval(`${B}-r2`));
    await asTenant(A, () => s.clearRunRemoval(`${A}-r2`));
    expect(await one(`SELECT count(*)::int FROM runs WHERE removal_at IS NOT NULL AND run_id IN ('${A}-r2', '${B}-r2')`)).toBe(1);
    expect((await worker(() => s.listRunsPastRemoval(new Date().toISOString(), 10))).map((r) => r.runId)).toEqual([`${B}-r2`]);
    await su.query(`UPDATE runs SET parent_run_id = '${B}-r2', status = 'running' WHERE run_id = '${B}-r3'`);
    expect([...(await worker(() => s.listRunIdsWithLiveDependents([`${A}-r2`, `${B}-r2`])))]).toEqual([`${B}-r2`]);
    expect((await asTenant(B, () => s.listRunsByParent(`${B}-r2`))).map((r) => r.runId)).toEqual([`${B}-r3`]);
    expect(await asTenant(A, () => s.listRunsByParent(`${B}-r2`))).toEqual([]);
    await asTenant(A, () => s.mergeRunMetadata(`${B}-r1`, { forged: true }));
    await asTenant(B, () => s.mergeRunMetadata(`${B}-r1`, { mine: true }));
    expect(await one(`SELECT metadata::text FROM runs WHERE run_id = '${B}-r1'`)).toBe('{"mine": true}');
    expect(await asTenant(B, () => s.isRunMetadataFlagSet(`${B}-r1`, 'mine'))).toBe(true);
    expect(await asTenant(A, () => s.isRunMetadataFlagSet(`${B}-r1`, 'mine'))).toBe(false);
    // The tenant activity report reads every tenant under a prefix, from inside one tenant's request.
    const activity = await asTenant(A, () => s.listTenantActivity('tenant-', 50));
    expect(activity.map((x) => x.tenantId)).toEqual(expect.arrayContaining([A, B]));
    await asTenant(A, () => need(s.listHostExtTenantActivity, 'listHostExtTenantActivity').call(s, 'tenant-', 50));

    // ── run children: each copies its tenant from the run row, which only the run's tenant can see ──
    const batch = await asTenant(A, () => s.appendEventsBatch([
      { eventId: `ev-enf-${SUFFIX}-b1`, runId: 'enf-a-1', type: 'node.started', nodeId: 'n1', payload: {}, timestamp: T0 },
      { eventId: `ev-enf-${SUFFIX}-b2`, runId: 'enf-a-1', type: 'node.completed', nodeId: 'n1', payload: {}, timestamp: T0 },
    ]));
    expect(batch.length).toBe(2);
    await asTenant(A, () => s.insertInterrupt({ interruptId: 'enf-int-1', runId: 'enf-a-1', nodeId: 'gate', kind: 'approval', token: `tok-enf-${SUFFIX}`, data: {}, createdAt: T0 }));
    expect(await one(`SELECT tenant_id FROM interrupts WHERE interrupt_id = 'enf-int-1'`)).toBe(A);
    expect((await asTenant(A, () => need(s.listOpenInterruptsForTenant, 'listOpenInterruptsForTenant').call(s, A, 10))).map((i) => i.interruptId)).toEqual(['enf-int-1']);
    expect(await asTenant(B, () => need(s.listOpenInterruptsForTenant, 'listOpenInterruptsForTenant').call(s, B, 10))).toEqual([]);
    await asTenant(A, () => s.putInvocation({ runId: 'enf-a-1', nodeId: 'n1', attempt: 1, invocationId: 'inv-enf-1' }, { ok: true }));
    expect(await one(`SELECT tenant_id FROM invocation_log WHERE run_id = 'enf-a-1' AND node_id = 'n1'`)).toBe(A);
    expect(await asTenant(A, () => s.claimInvocation({ runId: 'enf-a-1', nodeId: 'n1', invocationId: 'inv-enf-2' }, { nowMs: Date.now(), staleAfterMs: 60_000 }))).toBe(true);
    await asTenant(A, () => s.appendEffectEscape({ runId: 'enf-a-1', nodeId: 'n1', invocationId: 'inv-enf-1', effectKind: 'http', createdAt: T0 }));
    expect(await one(`SELECT tenant_id FROM effect_escape_ledger WHERE run_id = 'enf-a-1'`)).toBe(A);

    // ── dispatch lease and outbox ──
    await asTenant(B, () => s.setRunDispatchLease('enf-a-1', 'forger', Date.now() + 60_000));
    expect(await one(`SELECT dispatch_owner FROM runs WHERE run_id = 'enf-a-1'`)).toBeNull();
    await asTenant(A, () => s.setRunDispatchLease('enf-a-1', 'w1', Date.now() + 60_000));
    expect(await one(`SELECT dispatch_owner FROM runs WHERE run_id = 'enf-a-1'`)).toBe('w1');
    expect(await asTenant(A, () => s.renewRunDispatchLeaseIfOwner('enf-a-1', 'w1', Date.now() + 120_000))).toBe(true);
    expect(await asTenant(B, () => s.renewRunDispatchLeaseIfOwner('enf-a-1', 'w1', Date.now() + 120_000))).toBe(false);
    // To B the run does not exist: the claim reports it missing, not held.
    expect(await asTenant(B, () => s.claimRunExecution('enf-a-1', 'w2', Date.now() + 10 * 60_000, Date.now() + 20 * 60_000))).toBe('missing');
    const orphans = await worker(() => s.claimOrphanedRuns('w-orphan', Date.now(), new Date(Date.now() - 60_000).toISOString(), 60_000, 500));
    expect(new Set(orphans.map((r) => r.tenantId)).size).toBeGreaterThanOrEqual(2);
    expect((await asTenant(A, () => s.getDispatchOutbox(`${A}-r1`)))?.tenantId).toBe(A);
    expect(await asTenant(A, () => s.getDispatchOutbox(`${B}-r1`))).toBeNull();
    await asTenant(A, () => s.rescheduleDispatchOutbox(`${B}-r1`, Date.now() + 1000, true, 'forged'));
    expect(await one(`SELECT status FROM dispatch_outbox WHERE run_id = '${B}-r1'`)).toBe('pending');
    await worker(() => s.rescheduleDispatchOutbox(`${B}-r1`, Date.now() + 1000, true, 'gave up'));
    expect(await one(`SELECT status FROM dispatch_outbox WHERE run_id = '${B}-r1'`)).toBe('dead');
    // The operator's dead-letter list and redrive, from inside tenant A's request: host scope by declaration.
    expect((await asTenant(A, () => s.listDispatchOutbox({ status: 'dead', limit: 10 }))).map((r) => r.runId)).toEqual([`${B}-r1`]);
    expect(await asTenant(A, () => s.redriveDispatchOutbox(`${B}-r1`, Date.now(), 'operator'))).toBe(true);
    await asTenant(A, () => s.completeDispatchOutbox(`${B}-r2`));
    expect(await one(`SELECT count(*)::int FROM dispatch_outbox WHERE run_id = '${B}-r2' AND status = 'pending'`)).toBe(1);
    await asTenant(B, () => s.completeDispatchOutbox(`${B}-r2`));
    expect(await one(`SELECT count(*)::int FROM dispatch_outbox WHERE run_id = '${B}-r2' AND status = 'pending'`)).toBe(0);
    const prunable = await worker(() => s.countPrunableEngineRows(new Date(Date.now() - 365 * 86_400_000).toISOString(), Date.now() - 365 * 86_400_000));
    expect(prunable.terminalRuns).toBe(6);

    // ── the HTTP idempotency ledger ──
    const now = new Date().toISOString();
    const claim = await asTenant(A, () => s.claimIdempotentResponse({ tenantId: A, endpoint: 'enf.test', key: 'enf-k-1', requestDigest: 'd1', createdAt: now, leaseMs: 60_000 }));
    expect(claim.outcome).toBe('claimed');
    if (claim.outcome !== 'claimed') throw new Error('unreachable');
    // B claiming the SAME key is a separate row: the ledger is keyed by tenant, and neither sees the other's.
    const other = await asTenant(B, () => s.claimIdempotentResponse({ tenantId: B, endpoint: 'enf.test', key: 'enf-k-1', requestDigest: 'd1', createdAt: now, leaseMs: 60_000 }));
    expect(other.outcome).toBe('claimed');
    if (other.outcome !== 'claimed') throw new Error('unreachable');
    await expect(asTenant(B, () => s.completeIdempotentResponse({ tenantId: A, endpoint: claim.claimedAs, key: 'enf-k-1', responseStatus: 200, responseBody: '{}', updatedAt: now, claimToken: claim.claimToken })))
      .rejects.toBeInstanceOf(TenantScopeMismatchError);
    expect(await asTenant(A, () => s.completeIdempotentResponse({ tenantId: A, endpoint: claim.claimedAs, key: 'enf-k-1', responseStatus: 200, responseBody: '{"ok":1}', updatedAt: now, claimToken: claim.claimToken }))).toBe(true);
    expect((await asTenant(A, () => s.claimIdempotentResponse({ tenantId: A, endpoint: 'enf.test', key: 'enf-k-1', requestDigest: 'd1', createdAt: now, leaseMs: 60_000 }))).outcome).toBe('replay');
    await asTenant(B, () => s.releaseIdempotentResponse({ tenantId: B, endpoint: other.claimedAs, key: 'enf-k-1', claimToken: other.claimToken }));
    expect(await one(`SELECT count(*)::int FROM idempotent_response WHERE idempotency_key = 'enf-k-1'`)).toBe(1);

    // ── chat ──
    await asTenant(A, () => s.createChatSession({ sessionId: 'enf-s-2', tenantId: A, title: 't', createdAt: T0, updatedAt: T0, messageCount: 0 }));
    await asTenant(A, () => s.appendChatMessage({ messageId: 'enf-m-2', sessionId: 'enf-s-2', role: 'user', content: '{"text":"hi"}', meta: null, authorSubject: 'user:a1', createdAt: T0 }));
    await asTenant(A, () => s.updateChatSession(A, 'enf-s-2', { title: 'renamed', updatedAt: T0 }));
    await expect(asTenant(B, () => s.updateChatSession(A, 'enf-s-2', { title: 'forged', updatedAt: T0 }))).rejects.toBeInstanceOf(TenantScopeMismatchError);
    expect(await one(`SELECT title FROM chat_sessions WHERE session_id = 'enf-s-2'`)).toBe('renamed');
    expect(await asTenant(A, () => need(s.claimChatSessionTitleSource, 'claimChatSessionTitleSource').call(s, A, 'enf-s-2', 'default', 'claimed'))).toBe(true);
    expect(await asTenant(A, () => need(s.casChatSessionTitle, 'casChatSessionTitle').call(s, A, 'enf-s-2', { title: 'auto', titleSource: 'auto', updatedAt: T0 }, 'claimed'))).toBe(true);
    expect((await asTenant(A, () => s.listChatMessagesByAuthor(A, ['user:a1']))).map((m) => m.messageId)).toEqual(['enf-m-2']);
    // B asking for the same author in ITS tenant finds nothing; the redaction reaches only the caller's tenant.
    expect(await asTenant(B, () => s.listChatMessagesByAuthor(B, ['user:a1']))).toEqual([]);
    expect(await asTenant(B, () => s.redactChatMessagesByAuthor(B, ['user:a1'], 'removed', T0))).toBe(0);
    expect(await asTenant(A, () => s.redactChatMessagesByAuthor(A, ['user:a1'], 'removed', T0))).toBe(1);

    // ── agent activity and the conversions ──
    expect(await asTenant(A, () => s.listAgentRunActivity({ tenantId: A, limit: 5 }))).toEqual([]);
    expect(await worker(() => need(s.deleteOrphanAgentRunActivity, 'deleteOrphanAgentRunActivity').call(s))).toBeGreaterThanOrEqual(0);
    const children = await worker(() => need(s.backfillRunChildrenTenant, 'backfillRunChildrenTenant').call(s, null, 100));
    expect(children.updated).toBeGreaterThanOrEqual(0);
    const parents = await worker(() => need(s.backfillParentTenant, 'backfillParentTenant').call(s, 'chat_messages', null, 100));
    expect(parents.updated).toBeGreaterThanOrEqual(0);
    // deleteRun last: B cannot delete A's run by id; A can.
    const eventsBefore = await one(`SELECT count(*)::int FROM events WHERE run_id = 'enf-a-1'`);
    expect(eventsBefore).toBeGreaterThan(0);
    expect(await asTenant(B, () => s.deleteRun('enf-a-1'))).toBe(false);
    expect(await one(`SELECT count(*)::int FROM runs WHERE run_id = 'enf-a-1'`)).toBe(1);
    // ADR 1222 D1: B's delete by id removed none of A's children either (events is not an enforced table).
    expect(await one(`SELECT count(*)::int FROM events WHERE run_id = 'enf-a-1'`)).toBe(eventsBefore);
    expect(await asTenant(A, () => s.deleteRun('enf-a-1'))).toBe(true);
    expect(await one(`SELECT count(*)::int FROM runs WHERE run_id = 'enf-a-1'`)).toBe(0);
  });

  it('6. the host jobs still see every tenant: drain, stats, retention, teardown, the fold, the conversions', async () => {
    const { storage: s, admin: su } = live();
    const pendingBefore = await count(su, 'dispatch_outbox', `status = 'pending'`);
    expect(pendingBefore).toBeGreaterThanOrEqual(4);
    // Called from INSIDE tenant A's request: a host method never narrows to the caller.
    const stats = await asTenant(A, () => s.dispatchOutboxStats());
    const asWorker = await runUnderWorkerContract(() => s.dispatchOutboxStats(), { job: 'run-dispatch-sweep' });
    expect(stats).toEqual(asWorker);
    expect(Math.max(...Object.values(stats).filter((n): n is number => typeof n === 'number'))).toBeGreaterThanOrEqual(pendingBefore);
    const claimed = await runUnderWorkerContract(() => s.claimDispatchOutbox('w-enf', Date.now(), 60_000, 100), { job: 'run-dispatch-sweep' });
    expect(new Set(claimed.map((r) => r.tenantId))).toEqual(new Set([A, B]));
    expect(await asTenant(A, () => s.countAdmissionHolding(10_000))).toBeGreaterThanOrEqual(0);
    // ADR 1222 D2 — the run-child gauge's walk is a host job: from inside A's
    // request it sees exactly what the worker sees, every tenant's runs.
    // Its own child rows, so the walk has something to find whatever earlier cases left (5b deletes enf-a-1).
    await asTenant(B, () => s.insertRun(mkRun('walk-b-1', B)));
    await asTenant(B, () => s.appendEvent({ eventId: `ev-walk-${SUFFIX}-1`, runId: 'walk-b-1', type: 'run.started', payload: {}, timestamp: T0 }));
    const walkAsA = await asTenant(A, () => s.walkRunChildRuns('events', '', 10_000));
    const walkAsWorker = await runUnderWorkerContract(() => s.walkRunChildRuns('events', '', 10_000), { job: 'retention-sweep' });
    expect(walkAsA).toEqual(walkAsWorker);
    expect(walkAsA.length).toBeGreaterThan(0);
    // Called inside tenant A, it still sees tenant B's run: a host job never narrows to the caller.
    expect(walkAsA).toContainEqual({ runId: 'walk-b-1', live: true });
    expect(await count(su, 'events', `run_id IN (${walkAsA.map((w) => `'${w.runId.replace(/'/g, "''")}'`).join(',')})`)).toBe(await count(su, 'events'));
    // ADR 1222 P7c — the orphan cleanup's count and delete are a host job too:
    // from inside A's request it counts B's orphan exactly as the worker does,
    // and the worker's delete removes only the orphan, never a live run's rows.
    const goneRun = `gone-b-${SUFFIX}`;
    await su.query(`INSERT INTO events (event_id, run_id, sequence, type, payload, timestamp, tenant_id) VALUES ($1, $2, 1, 'run.started', '{}', now(), $3)`, [`ev-${goneRun}`, goneRun, B]);
    const liveBefore = await count(su, 'events', `run_id = 'walk-b-1'`);
    const cleanAsA = await asTenant(A, () => s.cleanRunChildOrphans!('events', [goneRun, 'walk-b-1'], { heldTenants: [], dryRun: true }));
    const cleanAsWorker = await runUnderWorkerContract(() => s.cleanRunChildOrphans!('events', [goneRun, 'walk-b-1'], { heldTenants: [], dryRun: true }), { job: 'orphan-cleanup' });
    expect(cleanAsA).toEqual({ rows: 1, held: 0 });
    expect(cleanAsWorker).toEqual(cleanAsA);
    expect(await runUnderWorkerContract(() => s.cleanRunChildOrphans!('events', [goneRun, 'walk-b-1'], { heldTenants: [], dryRun: false }), { job: 'orphan-cleanup' })).toEqual({ rows: 1, held: 0 });
    expect(await count(su, 'events', `run_id = '${goneRun}'`)).toBe(0);
    expect(await count(su, 'events', `run_id = 'walk-b-1'`)).toBe(liveBefore);
    // Retention: old terminal runs of BOTH tenants go.
    expect(await count(su, 'runs', `run_id LIKE '%-old%'`)).toBe(6);
    const pruned = await runUnderWorkerContract(() => s.pruneTerminalRuns(new Date(Date.now() - 365 * 86_400_000).toISOString(), 100), { job: 'retention-sweep' });
    expect(pruned.runs).toBe(6);
    expect(await count(su, 'runs', `run_id LIKE '%-old%'`)).toBe(0);
    // The ledger prune reaches both tenants' rows alike (whatever its own state rules keep).
    const ledgerBefore = await count(su, 'idempotent_response');
    const ledgerPruned = await runUnderWorkerContract(() => s.pruneIdempotentResponses(new Date(Date.now() - 30 * 86_400_000).toISOString()), { job: 'retention-sweep' });
    expect(await count(su, 'idempotent_response')).toBe(ledgerBefore - ledgerPruned);
    expect(await count(su, 'idempotent_response', `endpoint_id = 'runs.create' AND tenant_id = '${A}'`))
      .toBe(await count(su, 'idempotent_response', `endpoint_id = 'runs.create' AND tenant_id = '${B}'`));
    // Teardown of one tenant, started with no ambient scope at all (it declares its own).
    expect(await count(su, 'runs', `tenant_id = 'tenant-gone'`)).toBe(5);
    // Issue 7539 — the count-only preview sees the same rows, and removes none.
    expect((await s.countTenantData('tenant-gone')).rows.runs).toBe(5);
    const gone = await s.deleteAllTenantData('tenant-gone');
    expect(gone.runs).toBe(5);
    for (const t of ['runs', 'chat_sessions', 'workspace_files']) expect(await count(su, t, `tenant_id = 'tenant-gone'`), t).toBe(0);
    expect(await count(su, 'runs', `tenant_id = '${A}'`)).toBeGreaterThan(300);
    // The sign-in fold, called from the signed-in tenant's own request.
    await asTenant('tenant-folded', () => s.reassignTenant('anon:fold', 'tenant-folded'));
    expect(await count(su, 'runs', `tenant_id = 'anon:fold'`)).toBe(0);
    expect(await count(su, 'runs', `tenant_id = 'tenant-folded'`)).toBe(5);
    expect(await count(su, 'chat_sessions', `tenant_id = 'tenant-folded'`)).toBe(20);
    // The conversions' count reads across tenants and does not throw.
    const missing = await runUnderWorkerContract(() => s.countRowsMissingTenant(), { job: 'tenant-key-backfill' });
    expect(typeof missing).toBe('object');
    expect((await runUnderWorkerContract(() => s.listRunsPastRemoval(new Date().toISOString(), 10), { job: 'run-removal-sweep' })).length).toBeGreaterThanOrEqual(0);
  });

  it('the methods this file ran under a scope are the ones pinned as directly verified', () => {
    // Read here, before case 7 starts "a new process" and forgets the census:
    // this is every classified method cases 4 to 6 called with a scope.
    const reached = [...new Set(Object.values(rlsCensusSnapshot().observed).flat())].sort();
    // Group 2's methods run in case 19, once its tables are enforced.
    expect(reached).toEqual(RLS_DIRECT_VERIFIED.filter((m) => !RLS_DIRECT_VERIFIED_GROUP2.includes(m)).sort());
  });

  it('7. a boot against an enforced database binds from its first statement, whatever its env says', async () => {
    const { admin: su } = live();
    // Same env as the running install would have: enforce. A NEW process knows
    // nothing yet, so forget what the reconciles above told this one.
    process.env.OPENWOP_PG_RLS = 'enforce';
    resetRlsEnforceForTests();
    const second = await openPostgresStorage(ownerDsn);
    try {
      // Read at once, before the boot's own reconcile can have reached the
      // database: the tables are bound AND refused from the catalog read alone.
      expect(rlsRuntimeTables()).toEqual({ bind: GROUP1, enforced: GROUP1 });
      await rlsShadowReconcileSettled();
      expect(await enforcedNow()).toEqual(GROUP1);
      expect(rlsRuntimeTables()).toEqual({ bind: GROUP1, enforced: GROUP1 });
      expect((await asTenant(A, () => second.getRun(`${A}-r1`)))?.tenantId).toBe(A);
      expect(await asTenant(A, () => second.getRun(`${B}-r1`))).toBeNull();
    } finally {
      await second.close();
      delete process.env.OPENWOP_PG_RLS;
    }
    expect(await count(su, 'runs', `tenant_id = '${A}'`)).toBeGreaterThan(300);
  });

  it('8. the statement shapes keep their index plans under the enforcing policy', async () => {
    const { admin: su } = live();
    // Literals, not bind parameters: EXPLAIN plans the statement as written.
    const shapes: Array<[string, string]> = [
      ['getRun', `SELECT * FROM runs WHERE run_id = '${A}-r1'`],
      ['listRuns', `SELECT * FROM runs WHERE tenant_id = '${A}' ORDER BY created_at DESC LIMIT 50`],
      ['listRuns by workflow', `SELECT * FROM runs WHERE tenant_id = '${A}' AND workflow_id = 'wf-1' ORDER BY created_at DESC LIMIT 50`],
      ['listChatSessions', `SELECT * FROM chat_sessions WHERE tenant_id = '${A}' ORDER BY updated_at DESC LIMIT 50`],
      ['getWorkspaceFile', `SELECT * FROM workspace_files WHERE tenant_id = '${A}' AND workspace_id = 'ws' AND path = 'seed/f1'`],
      ['getDispatchOutbox', `SELECT * FROM dispatch_outbox WHERE run_id = '${A}-r1'`],
    ];
    const nodes = (plan: unknown): string[] => {
      const out: string[] = [];
      const walk = (n: Record<string, unknown>): void => {
        out.push(`${String(n['Node Type'])}${n['Index Name'] ? `(${String(n['Index Name'])})` : ''}`);
        for (const child of (n.Plans as Array<Record<string, unknown>> | undefined) ?? []) walk(child);
      };
      walk((plan as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan);
      return out;
    };
    for (const [name, sql] of shapes) {
      // Without a policy: the superuser. With it: the owner, as tenant A. Same planner settings.
      const c0 = await su.connect();
      let bare: string[];
      try {
        await c0.query('BEGIN');
        await c0.query('SET LOCAL enable_seqscan = off');
        bare = nodes((await c0.query(`EXPLAIN (FORMAT JSON) ${sql}`)).rows[0]['QUERY PLAN']);
        await c0.query('ROLLBACK');
      } finally { c0.release(); }
      const policed = await ownerTx({ tenant: A }, async (c) => {
        await c.query('SET LOCAL enable_seqscan = off');
        return nodes((await c.query(`EXPLAIN (FORMAT JSON) ${sql}`)).rows[0]['QUERY PLAN']);
      });
      expect(policed, name).toEqual(bare);
      expect(policed.join(' '), name).toContain('Index');
    }
  });

  it('9. pg_dump: refused plain, EMPTY with row security alone, whole only with the host marker', async () => {
    const { admin: su } = live();
    const dump = (extra: string[], env: NodeJS.ProcessEnv = {}): { status: number | null; out: string; err: string } => {
      const u = new URL(ownerDsn);
      const r = spawnSync(pgBin('pg_dump'), ['--data-only', '--table=chat_sessions', '--inserts', ...extra, '-h', u.hostname, '-p', u.port || '5432', '-U', u.username, u.pathname.slice(1)],
        { encoding: 'utf8', env: { ...process.env, PGPASSWORD: PASSWORD, ...env }, maxBuffer: 64 * 1024 * 1024 });
      return { status: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
    };
    const rows = (out: string): number => (out.match(/^INSERT INTO /gm) ?? []).length;
    const total = await count(su, 'chat_sessions');
    expect(total).toBeGreaterThan(40);
    const plain = dump([]);
    expect(plain.status).not.toBe(0);
    expect(plain.err).toContain('row-level security');
    // The trap: it succeeds and holds NOTHING. A backup taken this way is empty.
    const silent = dump(['--enable-row-security']);
    expect(silent.status).toBe(0);
    expect(rows(silent.out)).toBe(0);
    const whole = dump(['--enable-row-security'], { PGOPTIONS: '-c app.tenant_bypass=on' });
    expect(whole.status, whole.err).toBe(0);
    expect(rows(whole.out)).toBe(total);
  });

  it('10. the escape lever swaps every table back to rehearsal in one pass, and off leaves no trace', async () => {
    const { owner, storage: s, admin: su } = live();
    const escaped = await reconcileRlsShadow(owner, { ...ENFORCE, OPENWOP_PG_RLS_ESCAPE: '1' }, { enforceGate: PASS });
    expect(escaped.tables.map((t) => [t.table, t.state])).toEqual(GROUP1.map((t) => [t, 'shadow']));
    expect(await enforcedNow()).toEqual([]);
    const f = await flags();
    for (const t of GROUP1) expect([t, f[t]], t).toEqual([t, { rls: true, force: true, shadow: true, enforce: false }]);
    // Rehearsal: still bound, nothing refused. The unscoped read works again and is counted.
    expect(rlsRuntimeTables()).toEqual({ bind: GROUP1, enforced: [] });
    expect((await s.getRun(`${A}-r1`))?.tenantId).toBe(A);
    expect((await asTenant(A, () => s.getRun(`${B}-r1`)))?.tenantId).toBe(B);
    expect(await count(owner, 'runs')).toBe(await count(su, 'runs'));
    // Staged: enforce one named table, rehearse the rest.
    const staged = await reconcileRlsShadow(owner, { ...ENFORCE, OPENWOP_PG_RLS_ENFORCE_TABLES: 'workspace_files' }, { enforceGate: PASS });
    expect(staged.tables.filter((t) => t.state === 'enforce').map((t) => t.table)).toEqual(['workspace_files']);
    expect(await enforcedNow()).toEqual(['workspace_files']);
    // Off WITHOUT the rollback flag (review HIGH-1): the enforced table is kept.
    const offKept = await reconcileRlsShadow(owner, {});
    expect(offKept.tables.filter((t) => t.kept === true).map((t) => t.table)).toEqual(['workspace_files']);
    expect(await enforcedNow()).toEqual(['workspace_files']);
    expect(rlsRuntimeTables()).toEqual({ bind: ['workspace_files'], enforced: ['workspace_files'] });
    // Off WITH the flag: policies, flags and functions all gone; nothing bound.
    const off = await reconcileRlsShadow(owner, ESCAPE_OFF);
    expect(off.tables.every((t) => t.state === 'off')).toBe(true);
    const after = await flags();
    for (const t of GROUP1) expect([t, after[t]], t).toEqual([t, { rls: false, force: false, shadow: false, enforce: false }]);
    expect(Number((await su.query(`SELECT count(*)::int AS n FROM pg_proc WHERE proname LIKE 'openwop_rls_shadow_%'`)).rows[0].n)).toBe(0);
    expect(rlsRuntimeTables()).toEqual({ bind: [], enforced: [] });
    expect((await s.getRun(`${A}-r1`))?.tenantId).toBe(A);
  });

  it('11. a boot whose env says off KEEPS an enforced database enforced, unless the rollback flag is set (review HIGH-1)', async () => {
    const { owner, admin: su } = live();
    await reconcileRlsShadow(owner, ENFORCE, { enforceGate: PASS });
    expect(await enforcedNow()).toEqual(GROUP1);
    const generation = async (): Promise<number> => parseRlsEnforceState(String((await su.query<{ value: string }>(`SELECT value FROM __app_meta WHERE key = $1`, [RLS_STATE_META_KEY])).rows[0]?.value ?? '')).generation;
    const genBefore = await generation();
    expect(genBefore).toBeGreaterThan(0);
    // An operator script or a superseded revision booting with OPENWOP_PG_RLS unset.
    delete process.env.OPENWOP_PG_RLS;
    resetRlsEnforceForTests();
    const lagging = await openPostgresStorage(ownerDsn);
    try {
      expect(rlsRuntimeTables()).toEqual({ bind: GROUP1, enforced: GROUP1 });
      await rlsShadowReconcileSettled();
      // The policy stays, the tables stay bound and refused, and nothing was recorded.
      expect(await enforcedNow()).toEqual(GROUP1);
      expect(rlsRuntimeTables()).toEqual({ bind: GROUP1, enforced: GROUP1 });
      expect(await generation()).toBe(genBefore);
      expect((await asTenant(A, () => lagging.getRun(`${A}-r1`)))?.tenantId).toBe(A);
      await expect(lagging.getRun(`${A}-r1`)).rejects.toBeInstanceOf(TenantScopeMissingError);
    } finally {
      await lagging.close();
    }
    // The same boot WITH the flag rolls back, and records when.
    process.env.OPENWOP_PG_RLS_ESCAPE = '1';
    resetRlsEnforceForTests();
    const rolledBack = await openPostgresStorage(ownerDsn);
    try {
      expect(rlsRuntimeTables()).toEqual({ bind: GROUP1, enforced: GROUP1 });
      expect((await asTenant(A, () => rolledBack.getRun(`${A}-r1`)))?.tenantId).toBe(A);
      await rlsShadowReconcileSettled();
      expect(await enforcedNow()).toEqual([]);
      expect(rlsRuntimeTables()).toEqual({ bind: [], enforced: [] });
      expect((await rolledBack.getRun(`${A}-r1`))?.tenantId).toBe(A);
      expect(await generation()).toBe(genBefore + GROUP1.length);
    } finally {
      await rolledBack.close();
      delete process.env.OPENWOP_PG_RLS_ESCAPE;
    }
  });

  it('11b. an announcement from another instance binds and refuses here before the DDL (review HIGH-2)', async () => {
    const { admin: su } = live();
    resetRlsEnforceForTests();
    const listener = await openPostgresStorage(ownerDsn);
    try {
      await rlsShadowReconcileSettled();
      expect(rlsRuntimeTables()).toEqual({ bind: [], enforced: [] });
      await su.query(`SELECT pg_notify('openwop_host_ext', $1)`, [JSON.stringify({ c: 'rls-enforce', p: JSON.stringify({ k: 'intent', tables: ['runs'] }) })]);
      const until = Date.now() + 5_000;
      while (Date.now() < until && !rlsRuntimeTables().enforced.includes('runs')) await new Promise((r) => setTimeout(r, 50));
      expect(rlsRuntimeTables()).toEqual({ bind: ['runs'], enforced: ['runs'] });
      await expect(listener.getRun(`${A}-r1`)).rejects.toBeInstanceOf(TenantScopeMissingError);
    } finally {
      await listener.close();
      resetRlsEnforceForTests();
    }
  });
  it('12. the gate end to end on a real census: rehearse, flush, time passes, exactly the ready table is enforced', async () => {
    const { owner, admin: su } = live();
    const TWO = 'chat_sessions,workspace_files';
    process.env.OPENWOP_PG_RLS = 'rehearse';
    process.env.OPENWOP_PG_RLS_TABLES = TWO;
    resetRlsShadowStateForTests();
    resetRlsEnforceForTests();
    const rehearsing = await openPostgresStorage(ownerDsn);
    try {
      await rlsShadowReconcileSettled();
      expect(rlsRuntimeTables()).toEqual({ bind: ['chat_sessions', 'workspace_files'], enforced: [] });
      // Real, scoped traffic on chat_sessions: seven of its methods.
      await asTenant(A, () => rehearsing.listChatSessions(A, 5));
      await asTenant(A, () => rehearsing.getChatSession(A, `${A}-s1`));
      await asTenant(A, () => rehearsing.createChatSession({ sessionId: 'gate-s-1', tenantId: A, title: 't', createdAt: T0, updatedAt: T0, messageCount: 0 }));
      await asTenant(A, () => rehearsing.updateChatSession(A, 'gate-s-1', { title: 'x', updatedAt: T0 }));
      await asTenant(A, () => rehearsing.appendChatMessage({ messageId: 'gate-m-1', sessionId: 'gate-s-1', role: 'user', content: '{}', meta: null, authorSubject: 'user:gate', createdAt: T0 }));
      await asTenant(A, () => rehearsing.listChatMessagesByAuthor(A, ['user:gate']));
      await asTenant(A, () => rehearsing.deleteChatSession(A, 'gate-s-1'));
      // On workspace_files: one call enforcement would refuse (tenant B naming tenant A). Rehearsal lets it through.
      expect((await asTenant(B, () => rehearsing.getWorkspaceFile(A, 'ws', 'seed/f1')))?.content).toBe('x');
    } finally {
      await rehearsing.close(); // flushes the census
      delete process.env.OPENWOP_PG_RLS;
      delete process.env.OPENWOP_PG_RLS_TABLES;
    }
    const stored = async (): Promise<string> => String((await su.query<{ value: string }>(`SELECT value FROM __app_meta WHERE key = $1`, [RLS_CENSUS_META_KEY])).rows[0]?.value ?? '');
    const census = parsePersistedCensus(await stored());
    expect(Object.keys(census.tables).sort()).toEqual(['chat_sessions', 'workspace_files']);
    expect(Object.keys(census.tables.chat_sessions?.observed ?? {}).sort()).toEqual(
      ['appendChatMessage', 'createChatSession', 'deleteChatSession', 'getChatSession', 'listChatMessagesByAuthor', 'listChatSessions', 'updateChatSession']);
    expect(census.tables.chat_sessions?.denials).toEqual({});
    expect(Object.keys(census.tables.workspace_files?.denials ?? {})).toEqual(['mismatch:getWorkspaceFile']);

    // Minutes old: the real gate refuses both tables, each for its own reasons.
    // Both were also rolled back by case 11 a moment ago (review HIGH-4), which
    // blocks them on its own until a whole window has passed since.
    const env = { OPENWOP_PG_RLS: 'enforce', OPENWOP_PG_RLS_TABLES: TWO };
    const gate = enforceGateFromCensus(env);
    const young = await reconcileRlsShadow(owner, env, { enforceGate: gate });
    expect(young.tables.map((t) => [t.table, t.state, t.blocked])).toEqual([
      ['chat_sessions', 'shadow', ['census-escaped', 'census-short']],
      ['workspace_files', 'shadow', ['census-escaped', 'census-short', 'census-coverage']],
    ]);
    expect(await enforcedNow()).toEqual([]);

    // Five hours pass (simulated: only each window's start moves back). chat_sessions
    // has been clean for all of them; workspace_files had its would-be refusal a minute ago.
    const fiveHoursAgo = new Date(Date.now() - 5 * 3_600_000).toISOString();
    for (const t of Object.values(census.tables)) t.rehearseSince = fiveHoursAgo;
    await su.query(`UPDATE __app_meta SET value = $2 WHERE key = $1`, [RLS_CENSUS_META_KEY, JSON.stringify(census)]);
    // The same five hours for the rollback record: case 11's escapes move back too.
    const st = parseRlsEnforceState(String((await su.query<{ value: string }>(`SELECT value FROM __app_meta WHERE key = $1`, [RLS_STATE_META_KEY])).rows[0]?.value ?? ''));
    const sixHoursAgo = new Date(Date.now() - 6 * 3_600_000).toISOString();
    for (const t of Object.keys(st.escapedAt)) st.escapedAt[t] = sixHoursAgo;
    await su.query(`UPDATE __app_meta SET value = $2 WHERE key = $1`, [RLS_STATE_META_KEY, JSON.stringify(st)]);
    const later = await reconcileRlsShadow(owner, env, { enforceGate: gate });
    expect(later.tables.map((t) => [t.table, t.state, t.blocked])).toEqual([
      ['chat_sessions', 'enforce', undefined],
      ['workspace_files', 'shadow', ['census-short', 'census-coverage']],
    ]);
    expect(await enforcedNow()).toEqual(['chat_sessions']);
    // Data Health reads the same census and says the same thing.
    const check = rlsEnforceCheck('postgres', { env, census: parsePersistedCensus(await stored()), now: new Date(), reconcile: later });
    expect([check.code, check.status, check.params?.tables]).toEqual(['blocked', 'attention', 'chat_sessions=enforced;workspace_files=blocked:census-short+census-coverage']);

    // A rollback blocks the gate until a whole fresh window has passed after it
    // (review HIGH-4), however clean the old census was.
    await reconcileRlsShadow(owner, { ...env, OPENWOP_PG_RLS_ESCAPE: '1' });
    expect(await enforcedNow()).toEqual([]);
    const afterEscape = await reconcileRlsShadow(owner, env, { enforceGate: gate });
    expect(afterEscape.tables.find((t) => t.table === 'chat_sessions')?.blocked).toEqual(expect.arrayContaining(['census-escaped', 'census-short']));
    expect(await enforcedNow()).toEqual([]);
    // A census that stopped reporting more than an hour ago is stale.
    const old = parsePersistedCensus(await stored());
    for (const t of Object.values(old.tables)) t.lastFlushAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
    await su.query(`UPDATE __app_meta SET value = $2 WHERE key = $1`, [RLS_CENSUS_META_KEY, JSON.stringify(old)]);
    expect((await reconcileRlsShadow(owner, env, { enforceGate: gate })).tables.find((t) => t.table === 'chat_sessions')?.blocked).toContain('census-stale');
    await reconcileRlsShadow(owner, ESCAPE_OFF);
    expect(await enforcedNow()).toEqual([]);
  });

  it('13. the gate refuses an ambient marker and a second login with access (conditions b and c)', async () => {
    const { admin: su } = live();
    // Fresh sessions of the owner: a role-level default marker.
    await su.query(`ALTER ROLE ${OWNER} SET app.tenant_bypass = 'on'`);
    const fresh = new pg.Pool({ connectionString: ownerDsn, max: 1 });
    try {
      const blockers = await (async () => {
        const c = await fresh.connect();
        try { return await enforceGateFromCensus({})(c, 'runs'); } finally { c.release(); }
      })();
      expect(blockers).toContain('marker-ambient');
    } finally {
      await fresh.end();
      await su.query(`ALTER ROLE ${OWNER} RESET app.tenant_bypass`);
    }
    // Another role granted SELECT on a group-1 table.
    const OTHER = `owp_rls_other_${SUFFIX}`;
    await su.query(`CREATE ROLE ${OTHER} NOLOGIN`);
    await su.query(`GRANT SELECT ON chat_sessions TO ${OTHER}`);
    try {
      const c = await live().owner.connect();
      try {
        expect(await enforceGateFromCensus({})(c, 'chat_sessions')).toContain('other-login-has-access');
        expect(await enforceGateFromCensus({})(c, 'runs')).not.toContain('other-login-has-access');
        expect(await enforceGateFromCensus({})(c, 'runs')).not.toContain('marker-ambient');
      } finally { c.release(); }
    } finally {
      await su.query(`REVOKE ALL ON chat_sessions FROM ${OTHER}`);
      await su.query(`DROP ROLE ${OTHER}`);
    }
  });
  it('14. RLS-2: another PERMISSIVE policy blocks enforcing a table, and once enforced Data Health is attention, not enforcing', async () => {
    const { owner, admin: su, storage: s } = live();
    // A restrictive policy narrows and cannot cancel enforcement: it is not a blocker.
    await su.query(`CREATE POLICY owp_extra_restrictive ON runs AS RESTRICTIVE FOR SELECT TO PUBLIC USING (true)`);
    await su.query(`CREATE POLICY owp_extra_open ON chat_sessions AS PERMISSIVE FOR SELECT TO PUBLIC USING (true)`);
    try {
      const r = await reconcileRlsShadow(owner, ENFORCE, { enforceGate: PASS });
      expect(r.tables.find((t) => t.table === 'chat_sessions')).toMatchObject({ state: 'shadow', blocked: ['other-policies'] });
      expect(r.tables.find((t) => t.table === 'runs')).toMatchObject({ state: 'enforce' });
      expect(await enforcedNow()).toEqual(GROUP1.filter((t) => t !== 'chat_sessions'));
      // Enforced first, the open policy added after: Data Health must not say "enforcing".
      await su.query(`DROP POLICY owp_extra_open ON chat_sessions`);
      await reconcileRlsShadow(owner, ENFORCE, { enforceGate: PASS });
      expect(await enforcedNow()).toEqual(GROUP1);
      await su.query(`CREATE POLICY owp_extra_open ON chat_sessions AS PERMISSIVE FOR SELECT TO PUBLIC USING (true)`);
      // What it costs: tenant A now reads tenant B's sessions through the other policy.
      expect(await ownerTx({ tenant: A }, async (c) => Number((await c.query(`SELECT count(*)::int AS n FROM chat_sessions WHERE tenant_id = $1`, [B])).rows[0].n))).toBeGreaterThan(0);
      if (!s.dbIsolationPosture) throw new Error('the Postgres adapter has no dbIsolationPosture');
      const posture = await s.dbIsolationPosture();
      const check = rlsEnforceCheck('postgres', { env: ENFORCE, census: { v: 1, tables: {} }, now: new Date(), reconcile: null, posture });
      expect([check.code, check.status, check.params?.otherPolicies]).toEqual(['other-policies', 'attention', 'chat_sessions (1)']);
    } finally {
      await su.query(`DROP POLICY IF EXISTS owp_extra_open ON chat_sessions`);
      await su.query(`DROP POLICY IF EXISTS owp_extra_restrictive ON runs`);
      await reconcileRlsShadow(owner, ESCAPE_OFF);
    }
    expect(await enforcedNow()).toEqual([]);
  });

  it('15. RLS-4: a role that reaches a table through membership is another login; a group this login belongs to is not', async () => {
    const { owner, admin: su } = live();
    const MEMBER = `owp_rls_mem_${SUFFIX}`;
    const GROUP = `owp_rls_grp_${SUFFIX}`;
    const PEER = `owp_rls_peer_${SUFFIX}`;
    const NESTED = `owp_rls_nest_${SUFFIX}`;
    const c = await owner.connect();
    const others = (tables: string[]): Promise<Record<string, string[]>> => readOtherLogins((sql, params) => c.query(sql, params), tables);
    try {
      expect(await others(['runs', 'chat_sessions'])).toEqual({});
      // A member of the OWNING role acts as the owner: no grant on the table names it.
      await su.query(`CREATE ROLE ${MEMBER} NOLOGIN`);
      await su.query(`GRANT ${OWNER} TO ${MEMBER}`);
      expect(await others(['runs'])).toEqual({ runs: [MEMBER] });
      expect(await enforceGateFromCensus({})(c, 'runs')).toContain('other-login-has-access');
      await su.query(`REVOKE ${OWNER} FROM ${MEMBER}`);
      // A group this login belongs to holds the grant: not "other".
      await su.query(`CREATE ROLE ${GROUP} NOLOGIN`);
      await su.query(`GRANT SELECT ON chat_sessions TO ${GROUP}`);
      await su.query(`GRANT ${GROUP} TO ${OWNER}`);
      expect(await others(['chat_sessions'])).toEqual({});
      expect(await enforceGateFromCensus({})(c, 'chat_sessions')).not.toContain('other-login-has-access');
      // Its other members are, however deep.
      await su.query(`CREATE ROLE ${PEER} NOLOGIN`);
      await su.query(`CREATE ROLE ${NESTED} NOLOGIN`);
      await su.query(`GRANT ${GROUP} TO ${PEER}`);
      await su.query(`GRANT ${PEER} TO ${NESTED}`);
      expect(await others(['chat_sessions'])).toEqual({ chat_sessions: [NESTED, PEER].sort() });
      expect(await enforceGateFromCensus({})(c, 'chat_sessions')).toContain('other-login-has-access');
    } finally {
      c.release();
      await su.query(`REVOKE ALL ON chat_sessions FROM ${GROUP}`).catch(() => undefined);
      for (const r of [NESTED, PEER, GROUP, MEMBER]) await su.query(`DROP ROLE IF EXISTS ${r}`);
    }
  });

  it('16. RLS-6: the local migration backup is whole with a table enforced', async () => {
    const { owner, admin: su } = live();
    await reconcileRlsShadow(owner, { ...ENFORCE, OPENWOP_PG_RLS_ENFORCE_TABLES: 'chat_sessions' }, { enforceGate: PASS });
    expect(await enforcedNow()).toEqual(['chat_sessions']);
    const dir = mkdtempSync(join(tmpdir(), 'owp-rls-backup-'));
    try {
      const script = fileURLToPath(new URL('../../../scripts/lib/migration-backup-local.sh', import.meta.url));
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${dirname(pgBin('pg_dump'))}:${process.env.PATH ?? ''}`, OPENWOP_REHEARSAL_SOURCE_URL: ownerDsn, OPENWOP_REHEARSAL_BACKUP_DIR: dir };
      delete env.PGOPTIONS;
      const r = spawnSync('bash', [script], { encoding: 'utf8', env });
      expect(r.status, r.stderr).toBe(0);
      const file = (r.stdout ?? '').trim().split('\n').pop() ?? '';
      const restored = spawnSync(pgBin('pg_restore'), ['--data-only', '--table=chat_sessions', '-f', '-', file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      expect(restored.status, restored.stderr).toBe(0);
      const lines = (restored.stdout ?? '').split('\n');
      const start = lines.findIndex((l) => /^COPY .*chat_sessions/.test(l));
      const end = lines.findIndex((l, i) => i > start && l === '\\.');
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end - start - 1).toBe(await count(su, 'chat_sessions'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await reconcileRlsShadow(owner, ESCAPE_OFF);
    }
  });

  it('17. a state message only adds to what is bound (fix 8); the Data Health marker probe is bounded and cached (fixes 6, 7)', async () => {
    const { admin: su } = live();
    resetRlsEnforceForTests();
    const listener = await openPostgresStorage(ownerDsn);
    const spy = vi.spyOn(pg.Client.prototype, 'connect');
    try {
      await rlsShadowReconcileSettled();
      // What a catalog refresh saw a moment ago.
      setRlsRuntimeTables({ bind: ['runs'], enforced: ['runs'] });
      const notify = (k: string, tables: string[]) => su.query(`SELECT pg_notify('openwop_host_ext', $1)`, [JSON.stringify({ c: 'rls-enforce', p: JSON.stringify({ k, tables }) })]);
      const waitFor = async (table: string): Promise<void> => {
        const until = Date.now() + 5_000;
        while (Date.now() < until && !rlsRuntimeTables().enforced.includes(table)) await new Promise((r) => setTimeout(r, 50));
      };
      // A stale or reordered `state` naming fewer tables never unbinds one.
      await notify('state', []);
      await notify('state', ['chat_sessions']);
      await waitFor('chat_sessions');
      expect(rlsRuntimeTables()).toEqual({ bind: ['chat_sessions', 'runs'], enforced: ['chat_sessions', 'runs'] });

      // Fix 6: every connection the posture read opens carries the pool's bounds.
      if (!listener.dbIsolationPosture) throw new Error('the Postgres adapter has no dbIsolationPosture');
      spy.mockClear();
      await listener.dbIsolationPosture();
      expect(spy.mock.contexts.length).toBeGreaterThanOrEqual(1);
      const field = (o: unknown, k: string): unknown => (typeof o === 'object' && o !== null ? Reflect.get(o, k) : undefined);
      for (const client of spy.mock.contexts) {
        expect(field(field(client, 'connectionParameters'), 'statement_timeout')).toBe(30_000);
        expect(field(client, '_connectionTimeoutMillis')).toBe(10_000);
      }
      // Fix 7: a second Data Health read within the minute opens no connection outside the pool.
      spy.mockClear();
      await listener.dbIsolationPosture();
      expect(spy.mock.contexts.length).toBe(0);
    } finally {
      spy.mockRestore();
      await listener.close();
      resetRlsEnforceForTests();
    }
  });

  // Campaign Studio EXP-09 (post-merge review of #7088). The hourly split watch finds
  // every client's running Decide experiment by ONE cross-tenant page walk
  // (`listRunningDecideClients` → `experiments.listByPrefixPage('')`) in the
  // daemon's host-job scope. Does it see anything under enforcement? The store is
  // `host_ext_kv`, ADR 1185 group 4: it carries no policy, so the walk works for that
  // reason. If group 4 is ever enforced, this case says whether the host-job bypass
  // still lets the sweep see every tenant.
  it('18. EXP-09: the split watch\'s cross-tenant walk returns every tenant\'s running Decide client, in the daemon\'s scope', async () => {
    const { admin: su, storage: st } = live();
    const saved = process.env.OPENWOP_PG_RLS;
    process.env.OPENWOP_PG_RLS = 'enforce';
    try {
      initHostExtPersistence(st);
      const exp = (tenantId: string, orgId: string, experimentId: string, over: Partial<Experiment> = {}): Experiment => ({
        experimentId, tenantId, orgId, name: experimentId, hypothesis: 'h', surface: { kind: 'cms.page', ref: 'p1' }, unit: 'visitor',
        design: { type: 'ab' }, arms: [], mode: 'decide', status: 'running', salt: 's', plan: {} as NonNullable<Experiment['plan']>, ...over,
      } as Experiment);
      await runUnderWorkerContract(() => putExperimentRow(exp(A, 'org-a', 'e1')), { tenantId: A });
      await runUnderWorkerContract(() => putExperimentRow(exp(B, 'org-b', 'e1')), { tenantId: B });
      // Not candidates: a draft, an Optimize test, a legacy row, one with no locked plan.
      await runUnderWorkerContract(() => putExperimentRow(exp(A, 'org-c', 'd1', { status: 'draft' })), { tenantId: A });
      await runUnderWorkerContract(() => putExperimentRow(exp(A, 'org-c', 'l1', { mode: 'optimize' })), { tenantId: A });
      await runUnderWorkerContract(() => putExperimentRow(exp(A, 'org-c', 'g1', { legacy: true })), { tenantId: A });
      await runUnderWorkerContract(() => putExperimentRow(exp(B, 'org-c', 'n1', { plan: undefined })), { tenantId: B });
      const kv = await su.query<{ rls: boolean; policies: number }>(
        `SELECT c.relrowsecurity AS rls, (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'host_ext_kv'`,
      );
      expect(kv.rows[0], 'host_ext_kv is group 4: no row security today').toEqual({ rls: false, policies: 0 });
      const found = await runUnderWorkerContract(() => listRunningDecideClients(2), { job: 'experiments-split-watch' });
      expect(found.sort((x, y) => x.tenantId.localeCompare(y.tenantId))).toEqual([{ tenantId: A, orgId: 'org-a' }, { tenantId: B, orgId: 'org-b' }]);
    } finally {
      if (saved === undefined) delete process.env.OPENWOP_PG_RLS; else process.env.OPENWOP_PG_RLS = saved;
    }
  });

  // ADR 1185 group 2, step three. `rlsEnforceReadiness` marks every group-2 table
  // `not-eligible` (nullable tenant column), so no install can enforce one. Here a
  // passing gate enforces all seven in the scratch database, to show what each
  // group-2 method does under the policy: by-id and named-tenant calls stay in
  // the caller's tenant, host jobs see every tenant, and one write is refused.
  it('19. group 2 under enforcement: each group-2 method runs with its declared scope and stays inside its tenant', async () => {
    const { owner, admin: su, storage: s } = live();
    const worker = <T>(fn: () => Promise<T>): Promise<T> => runUnderWorkerContract(fn, { job: 'test-daemon' });
    const one = async (sql: string): Promise<unknown> => Object.values((await su.query(sql)).rows[0] ?? {})[0];
    const G2 = rlsShadowManagedTables().filter((t) => !GROUP1.includes(t)).sort();
    expect(G2).toEqual(['audit_log', 'events', 'interrupts', 'invocation_claim', 'invocation_log', 'webhook_deliveries', 'webhooks']);
    const RA = `${A}-r5`;
    const RB = `${B}-r5`;
    resetRlsEnforceForTests();
    try {
      const on = await reconcileRlsShadow(owner, { ...ENFORCE, OPENWOP_PG_RLS_GROUPS: '1,2' }, { enforceGate: PASS });
      expect(on.tables.filter((t) => G2.includes(t.table)).map((t) => [t.table, t.state]).sort()).toEqual(G2.map((t) => [t, 'enforce']));
      expect([...rlsRuntimeTables().enforced].sort()).toEqual([...GROUP1, ...G2].sort());

      // ── events ──
      await asTenant(A, () => s.appendEventsBatch([{ eventId: `ev-g2-${SUFFIX}-a`, runId: RA, type: 'node.completed', nodeId: 'n1', payload: { k: 'v' }, timestamp: T0 }]));
      await asTenant(B, () => s.appendEventsBatch([{ eventId: `ev-g2-${SUFFIX}-b`, runId: RB, type: 'node.completed', nodeId: 'n1', payload: { k: 'v' }, timestamp: T0 }]));
      await expect(s.listEvents(RA)).rejects.toBeInstanceOf(TenantScopeMissingError);
      expect((await asTenant(A, () => s.listEvents(RA))).map((e) => e.eventId)).toEqual([`ev-g2-${SUFFIX}-a`]);
      expect(await asTenant(A, () => s.listEvents(RB))).toEqual([]);
      const maxB = await asTenant(B, () => s.getMaxSequence(RB));
      expect(maxB, 'B sees its own event (sequences start at 0)').toBeGreaterThanOrEqual(0);
      expect(await asTenant(A, () => s.getMaxSequence(RB)), 'A sees no event of B: the empty answer is -1').toBe(-1);
      expect((await asTenant(A, () => s.findFirstEventByPayload(RA, 'node.completed', 'k', 'v')))?.eventId).toBe(`ev-g2-${SUFFIX}-a`);
      expect(await asTenant(A, () => s.findFirstEventByPayload(RB, 'node.completed', 'k', 'v'))).toBeNull();
      if (!s.runLogClosedBy) throw new Error('the adapter does not implement runLogClosedBy');
      expect(await asTenant(A, () => s.runLogClosedBy!(RA))).toBeNull();

      // ── interrupts ──
      await asTenant(A, () => s.insertInterrupt({ interruptId: 'g2-int-a', runId: RA, nodeId: 'gate', kind: 'approval', token: `tok-g2a-${SUFFIX}`, data: {}, createdAt: T0 }));
      await asTenant(B, () => s.insertInterrupt({ interruptId: 'g2-int-b', runId: RB, nodeId: 'gate', kind: 'approval', token: `tok-g2b-${SUFFIX}`, data: {}, createdAt: T0 }));
      expect(await one(`SELECT tenant_id FROM interrupts WHERE interrupt_id = 'g2-int-b'`)).toBe(B);
      expect((await asTenant(A, () => s.getInterrupt('g2-int-a')))?.runId).toBe(RA);
      expect(await asTenant(A, () => s.getInterrupt('g2-int-b'))).toBeNull();
      expect((await asTenant(A, () => s.getInterruptByNode(RA, 'gate')))?.interruptId).toBe('g2-int-a');
      expect(await asTenant(A, () => s.getInterruptByNode(RB, 'gate'))).toBeNull();
      expect((await asTenant(A, () => s.listOpenInterrupts(RA))).map((i) => i.interruptId)).toEqual(['g2-int-a']);
      expect(await asTenant(A, () => s.listOpenInterrupts(RB))).toEqual([]);
      // Host by declaration: the token is the credential, so A's request finds B's row by it.
      expect((await asTenant(A, () => s.getInterruptByToken(`tok-g2b-${SUFFIX}`)))?.interruptId).toBe('g2-int-b');
      expect((await asTenant(A, () => s.listOpenInterruptsAll(500))).map((i) => i.interruptId)).toEqual(expect.arrayContaining(['g2-int-a', 'g2-int-b']));
      expect(await asTenant(A, () => s.resolveInterrupt('g2-int-b', { forged: true }, T0))).toBe(false);
      expect(await one(`SELECT resolved_at FROM interrupts WHERE interrupt_id = 'g2-int-b'`)).toBeNull();
      expect(await asTenant(B, () => s.resolveInterrupt('g2-int-b', { ok: true }, T0))).toBe(true);
      expect(await asTenant(A, () => s.getResolvedInterruptByKey(RB, 'gate', 'k'))).toBeNull();
      await asTenant(B, () => s.getResolvedInterruptByKey(RB, 'gate', 'k'));

      // ── invocation_log and invocation_claim ──
      const invA = { runId: RA, nodeId: 'n1', attempt: 1, invocationId: 'g2-inv-a' };
      const invB = { runId: RB, nodeId: 'n1', attempt: 1, invocationId: 'g2-inv-b' };
      await asTenant(A, () => s.putInvocation(invA, { ok: 'a' }));
      await asTenant(B, () => s.putInvocation(invB, { ok: 'b' }));
      expect(await one(`SELECT tenant_id FROM invocation_log WHERE invocation_id = 'g2-inv-b'`)).toBe(B);
      expect(await asTenant(A, () => s.getInvocation(invA))).not.toBeNull();
      expect(await asTenant(A, () => s.getInvocation(invB))).toBeNull();
      expect(await asTenant(A, () => s.getLatestInvocation({ runId: RA, nodeId: 'n1', invocationId: 'g2-inv-a' }))).not.toBeNull();
      expect(await asTenant(A, () => s.getLatestInvocation({ runId: RB, nodeId: 'n1', invocationId: 'g2-inv-b' }))).toBeNull();
      expect(await asTenant(A, () => s.getInvocationLlmCacheKey(invB))).toBeNull();
      await asTenant(A, () => s.getInvocationLlmCacheKey(invA));
      expect(await asTenant(A, () => s.listRunEffects(RB))).toEqual([]);
      await asTenant(B, () => s.listRunEffects(RB));
      const claim = { runId: RB, nodeId: 'n2', invocationId: 'g2-claim-b' };
      expect(await asTenant(B, () => s.claimInvocation(claim, { nowMs: Date.now(), staleAfterMs: 60_000 }))).toBe(true);
      await asTenant(A, () => s.releaseInvocationClaim(claim));
      expect(await one(`SELECT count(*)::int FROM invocation_claim WHERE invocation_id = 'g2-claim-b'`)).toBe(1);
      await asTenant(B, () => s.releaseInvocationClaim(claim));
      expect(await one(`SELECT count(*)::int FROM invocation_claim WHERE invocation_id = 'g2-claim-b'`)).toBe(0);

      // ── webhooks ──
      const hook = (id: string, tenantId: string): WebhookSubscriptionRecord => ({ subscriptionId: id, tenantId, url: `https://hooks.example/${id}`, events: ['run.completed'], secret: 's1', createdAt: T0 });
      await asTenant(A, () => s.insertWebhook(hook('g2-wh-a', A)));
      await asTenant(B, () => s.insertWebhook(hook('g2-wh-b', B)));
      await expect(asTenant(B, () => s.insertWebhook(hook('g2-wh-x', A)))).rejects.toBeInstanceOf(TenantScopeMismatchError);
      expect((await asTenant(A, () => s.listWebhooks({ tenantId: A }))).map((w) => w.subscriptionId)).toEqual(['g2-wh-a']);
      await expect(asTenant(A, () => s.listWebhooks({ tenantId: B }))).rejects.toBeInstanceOf(TenantScopeMismatchError);
      expect((await asTenant(A, () => s.getWebhook('g2-wh-a')))?.tenantId).toBe(A);
      expect(await asTenant(A, () => s.getWebhook('g2-wh-b'))).toBeNull();
      const rotation = { secret: 's2', rotatedAt: Date.now() - 2000, previousSecretExpiresAt: Date.now() - 1000 };
      expect(await asTenant(A, () => s.rotateWebhookSecret('g2-wh-b', rotation))).toBe(false);
      expect(await asTenant(B, () => s.rotateWebhookSecret('g2-wh-b', rotation))).toBe(true);
      // Host by declaration, from inside A's request: B's expired previous secret is cleared.
      expect(await asTenant(A, () => s.retireExpiredWebhookSecrets(Date.now()))).toBeGreaterThanOrEqual(1);
      expect([...(await asTenant(A, () => s.listTenantsWithUnknownWebhookCreators()))]).toEqual(expect.arrayContaining([A, B]));
      expect(await asTenant(A, () => s.setWebhookCreator(B, 'g2-wh-b', null, 'user:b1'))).toBe(true);
      expect(await one(`SELECT created_by FROM webhooks WHERE subscription_id = 'g2-wh-b'`)).toBe('user:b1');

      // ── webhook_deliveries ──
      const now = Date.now();
      const delivery = (id: string, sub: string, tenantId: string): WebhookDeliveryRecord => ({
        deliveryId: id, subscriptionId: sub, tenantId, url: 'https://hooks.example/d', secret: 's1', eventType: 'run.completed', payload: '{}',
        status: 'pending', attempts: 0, maxAttempts: 3, nextAttemptAt: 0, createdAt: now, updatedAt: now,
      });
      expect(await asTenant(A, () => s.enqueueWebhookDelivery(delivery('g2-d-a', 'g2-wh-a', A)))).toBe(true);
      expect(await asTenant(B, () => s.enqueueWebhookDelivery(delivery('g2-d-b', 'g2-wh-b', B)))).toBe(true);
      await expect(asTenant(B, () => s.enqueueWebhookDelivery(delivery('g2-d-x', 'g2-wh-a', A)))).rejects.toBeInstanceOf(TenantScopeMismatchError);
      expect((await asTenant(A, () => s.listWebhookDeliveries({ subscriptionIds: ['g2-wh-a', 'g2-wh-b'] }))).map((d) => d.deliveryId)).toEqual(['g2-d-a']);
      expect((await worker(() => s.claimDueWebhookDeliveries('g2-w', Date.now(), 60_000, 50))).map((d) => d.deliveryId)).toEqual(expect.arrayContaining(['g2-d-a', 'g2-d-b']));
      const status = (id: string): Promise<unknown> => one(`SELECT status FROM webhook_deliveries WHERE delivery_id = '${id}'`);
      await asTenant(B, () => s.markWebhookDeliveryDelivered('g2-d-a', Date.now()));
      expect(await status('g2-d-a')).toBe('pending');
      await asTenant(A, () => s.markWebhookDeliveryDelivered('g2-d-a', Date.now()));
      expect(await status('g2-d-a')).toBe('delivered');
      await asTenant(A, () => s.rescheduleWebhookDelivery('g2-d-b', Date.now(), Date.now(), true, 'forged'));
      expect(await status('g2-d-b')).toBe('pending');
      await worker(() => s.rescheduleWebhookDelivery('g2-d-b', Date.now(), Date.now(), true, 'gave up'));
      expect(await status('g2-d-b')).toBe('dead');
      expect(await asTenant(A, () => s.retryWebhookDelivery('g2-d-b', Date.now()))).toBe(false);
      expect(await asTenant(B, () => s.retryWebhookDelivery('g2-d-b', Date.now()))).toBe(true);
      expect(await status('g2-d-b')).toBe('pending');
      expect(typeof (await asTenant(A, () => s.blankTerminalDeliverySecrets(100)))).toBe('number');
      expect(await asTenant(A, () => s.pruneWebhookDeliveries(Date.now() + 60_000))).toBeGreaterThanOrEqual(1);
      expect(await one(`SELECT count(*)::int FROM webhook_deliveries WHERE delivery_id = 'g2-d-a'`)).toBe(0);
      await asTenant(A, () => s.deleteWebhook('g2-wh-b'));
      expect(await one(`SELECT count(*)::int FROM webhooks WHERE subscription_id = 'g2-wh-b'`)).toBe(1);
      await asTenant(B, () => s.deleteWebhook('g2-wh-b'));
      expect(await one(`SELECT count(*)::int FROM webhooks WHERE subscription_id = 'g2-wh-b'`)).toBe(0);

      // ── audit_log ──
      await asTenant(A, () => s.appendAudit({ timestamp: T0, action: 'g2.tenant', tenantId: A }));
      await asTenant(B, () => s.appendAudit({ timestamp: T0, action: 'g2.tenant', payload: { tenantId: B } }));
      await expect(asTenant(B, () => s.appendAudit({ timestamp: T0, action: 'g2.tenant', tenantId: A }))).rejects.toBeInstanceOf(TenantScopeMismatchError);
      // A host-level row (no tenant) is written as the host job audit-host-row
      // (ADR 1185 D3, group 2 step four), even from inside a tenant request:
      // the policy admits it, the row keeps a NULL tenant, and tenant A cannot
      // read it back. From a host job it is written the same way.
      await asTenant(A, () => s.appendAudit({ timestamp: T0, action: 'g2.host' }));
      expect(await one(`SELECT count(*)::int FROM audit_log WHERE action = 'g2.host' AND tenant_id IS NULL`)).toBe(1);
      await worker(() => s.appendAudit({ timestamp: T0, action: 'g2.host' }));
      expect(await one(`SELECT count(*)::int FROM audit_log WHERE action = 'g2.host' AND tenant_id IS NULL`)).toBe(2);
      expect((await asTenant(A, () => s.listAudit({ actionPrefix: 'g2.', tenantId: A }))).map((r) => r.action)).toEqual(['g2.tenant']);
      await expect(asTenant(A, () => s.listAudit({ actionPrefix: 'g2.', tenantId: B }))).rejects.toBeInstanceOf(TenantScopeMismatchError);
      expect(await asTenant(A, () => s.countAuditRows())).toBeGreaterThanOrEqual(3);
      expect((await worker(() => s.backfillAuditTenant(null, 100))).updated).toBeGreaterThanOrEqual(0);

      // Every method this case called on a group-2 table, and nothing else: the
      // pinned group-2 list plus the four seeding calls cases 4 to 6 already pin.
      const g2 = new Set(G2);
      const seen = [...new Set(Object.entries(rlsCensusSnapshot().observed).filter(([t]) => g2.has(t)).flatMap(([, ms]) => ms))].sort();
      expect(seen).toEqual([...RLS_DIRECT_VERIFIED_GROUP2, 'appendEventsBatch', 'claimInvocation', 'insertInterrupt', 'putInvocation'].sort());
    } finally {
      // The rollback lever drops every enforcing policy, group 2's included.
      await reconcileRlsShadow(owner, { ...ESCAPE_OFF, OPENWOP_PG_RLS: 'off', OPENWOP_PG_RLS_GROUPS: '1,2' });
    }
    expect(rlsRuntimeTables()).toEqual({ bind: [], enforced: [] });
    expect(await enforcedTablesInCatalog(owner)).toEqual([]);
  });
});
