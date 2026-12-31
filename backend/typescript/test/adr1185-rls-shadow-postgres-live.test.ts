/**
 * ADR 1185 ISO-6b on REAL Postgres (Wave 3 ruling §2.6): the group-1 shadow
 * policies, applied and removed by the reconciler, observed through the
 * adapter's notice listener, and checked for plan regressions and backups.
 *
 * Runs against `OPENWOP_PG_TEST_DSN` (a SUPERUSER DSN), else skips. In the
 * pg-live lane (ADR 1200) it uses the lane's scratch database; anywhere else it
 * creates its own `openwop_rls_shadow_<hex>` database and drops it. Either way
 * the app tables it alters are its own. Row-level security never applies to a
 * superuser, so the app runs as a throwaway NON-superuser login
 * (`owp_rls_owner_<hex>`) that runs the migrations and so owns every table,
 * exactly the production posture FORCE exists for (ADR 1185 D4).
 *
 * Cases: default off issues no DDL; shadow applies ENABLE + FORCE + the policy
 * on exactly the group-1 tables; a second reconcile issues zero DDL; off and
 * `OPENWOP_PG_RLS_TABLES=` remove policy, flags and functions; a cross-tenant
 * read and write warn and still return / change the row; own tenant, the bypass
 * marker and an unscoped statement are silent; `null_row` is classified; the cap
 * holds at 10 per transaction; the adapter's notice listener attributes a
 * warning to the `beginTenantTx` site; a held lock makes a table `pending`
 * (`lock_timeout`) and a later reconcile finishes it; every group-1 statement
 * shape keeps its plan (node types and index names) with the policy on;
 * `pg_dump --enable-row-security` dumps every row while a plain `pg_dump`
 * fails; and `scripts/restore-drill.sh --strict` passes against a shadowed
 * source.
 *
 * Sabotage witnesses (2026-11-30, PG 15.20, each run alone in the heavy slot
 * with a 300 s alarm, each red with its fix removed): the ruling's OR form
 * (`ok(t) OR report(…) = 1`) → both plan passes red; no compare-first → the
 * idempotency case red; no warning cap → the cap case red; `off` keeping the
 * flags → 3 red; no notice listener → the site-attribution case red; no site
 * stamp → the same case red; the drill without --enable-row-security → the
 * drill case red; no GRANT EXECUTE → the idempotency and non-owner cases red;
 * tenant ids in clear → the cross-tenant read case red. Not a witness: with no
 * lock_timeout the held-lock case HANGS (the reconcile waits forever), so that
 * mutation is not run. An OR form written `… OR report(…) <> 0` stays green:
 * the planner estimates `<> 0` at 0.995, which is the very reason for the CASE
 * form.
 */
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Storage } from '../src/storage/storage.js';
import { buildListAuditQuery, openPostgresStorage } from '../src/storage/postgres/index.js';
import { runUnderContract } from '../src/storage/eventEraAdapter.js';
import {
  dbShadowSnapshot, lastRlsShadowReconcile, reconcileRlsShadow, resetRlsShadowStateForTests, rlsShadowGroup1,
  rlsShadowManagedTables, rlsShadowReconcileSettled, SHADOW_POLICY,
} from '../src/storage/postgres/rlsShadowPolicies.js';
import { readPgIsolationPosture } from '../src/storage/isolationPosture.js';
import { rlsShadowCheck } from '../src/features/data-health/service.js';

const dsn = process.env.OPENWOP_PG_TEST_DSN;
const SUFFIX = randomBytes(4).toString('hex');
const OWNER = `owp_rls_owner_${SUFFIX}`;
/** A login that does NOT own the tables, granted SELECT on runs only. */
const READER = `owp_rls_reader_${SUFFIX}`;
const h8 = (t: string): string => createHash('md5').update(t).digest('hex').slice(0, 8);
const PASSWORD = 'rls-shadow';
const LANE_SCRATCH_SUFFIX = /_live_\d+_\d+$/;
const REPO = resolve(__dirname, '..', '..', '..');

let ownDb: string | null = null;
let targetDsn = '';
let ownerDsn = '';
let admin: pg.Pool | null = null;
let ownerPool: pg.Pool | null = null;
let storage: Storage | null = null;
const ENV_KEYS = ['OPENWOP_PG_RLS', 'OPENWOP_PG_RLS_TABLES', 'OPENWOP_PG_RLS_GROUPS', 'OPENWOP_TENANT_SHADOW'] as const;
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

function setEnv(over: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
  for (const k of ENV_KEYS) delete process.env[k];
  for (const [k, v] of Object.entries(over)) process.env[k] = v;
}

/** Locate a Postgres client binary: OPENWOP_PG_BIN_DIR, PATH, pg_config, Postgres.app 15. */
function pgBin(name: string): string {
  const dirs = [process.env.OPENWOP_PG_BIN_DIR, ...(process.env.PATH ?? '').split(':')];
  const cfg = spawnSync('pg_config', ['--bindir'], { encoding: 'utf8' });
  if (cfg.status === 0) dirs.push(cfg.stdout.trim());
  dirs.push(join(process.env.HOME ?? '', 'Applications/Postgres.app/Contents/Versions/15/bin'), '/Applications/Postgres.app/Contents/Versions/latest/bin');
  for (const d of dirs) if (d && existsSync(join(d, name))) return join(d, name);
  throw new Error(`${name} not found (set OPENWOP_PG_BIN_DIR): the pg-live lane needs the Postgres client tools`);
}

beforeAll(async () => {
  if (!dsn) {
    console.warn('[adr1185-rls-shadow-postgres-live] no OPENWOP_PG_TEST_DSN — skipping.');
    return;
  }
  setEnv({});
  resetRlsShadowStateForTests();
  const base = new URL(dsn);
  const dbName = base.pathname.replace(/^\//, '');
  const lane = (process.env.OPENWOP_PG_LIVE_SCRATCH_DB ?? '').trim();
  if (lane && lane === dbName && LANE_SCRATCH_SUFFIX.test(lane)) {
    targetDsn = dsn;
  } else {
    ownDb = `openwop_rls_shadow_${SUFFIX}`;
    const boot = new pg.Client({ connectionString: dsn });
    await boot.connect();
    try { await boot.query(`CREATE DATABASE ${ownDb}`); } finally { await boot.end(); }
    targetDsn = withDb(dsn, ownDb);
  }
  admin = new pg.Pool({ connectionString: targetDsn, max: 2 });
  await admin.query(`CREATE ROLE ${OWNER} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`ALTER SCHEMA public OWNER TO ${OWNER}`);
  // An install whose default privileges revoke EXECUTE from PUBLIC: the shadow
  // functions are then executable by a non-owner only through the explicit GRANT.
  await admin.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`);
  await admin.query(`CREATE ROLE ${READER} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  ownerDsn = withDb(targetDsn, new URL(targetDsn).pathname.replace(/^\//, ''), OWNER);
  // The app login runs the migrations, so it owns every table (the D4 posture).
  storage = await openPostgresStorage(ownerDsn);
  await rlsShadowReconcileSettled();
  ownerPool = new pg.Pool({ connectionString: ownerDsn, max: 3 });
  await ownerPool.query(`GRANT USAGE ON SCHEMA public TO ${READER}`);
  await ownerPool.query(`GRANT SELECT ON runs TO ${READER}`);
  // Seed as the superuser (no policy applies to it): 20 tenants, enough rows for real plans.
  await admin.query(`
    INSERT INTO runs (run_id, workflow_id, tenant_id, status, inputs, metadata, configurable, created_at, updated_at, parent_run_id, admission_key, removal_at)
    SELECT 'r-' || g, 'wf-' || (g % 50), 'tenant-' || (g % 20), (ARRAY['pending','running','completed','failed'])[1 + g % 4],
           '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, now() - g * interval '1 minute', now() - g * interval '1 minute',
           CASE WHEN g % 10 = 0 THEN 'r-' || (g - 1) END, CASE WHEN g % 7 = 0 THEN 'adm-' || (g % 5) END,
           CASE WHEN g % 13 = 0 THEN now() - interval '1 day' END
      FROM generate_series(1, 6000) g;
    INSERT INTO dispatch_outbox (run_id, tenant_id, workflow_id, status, attempts, next_attempt_at, created_at, updated_at)
    SELECT 'r-' || g, 'tenant-' || (g % 20), 'wf-' || (g % 50), CASE WHEN g % 9 = 0 THEN 'dead' ELSE 'pending' END, 0, g * 1000,
           to_char(now() - g * interval '1 minute', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      FROM generate_series(1, 3000) g;
    INSERT INTO idempotent_response (tenant_id, endpoint_id, idempotency_key, request_digest, state, created_at, updated_at)
    SELECT 'tenant-' || (g % 20), 'runs.create', 'k-' || g, 'd', 'pending', now() - g * interval '1 minute', now() FROM generate_series(1, 3000) g;
    INSERT INTO workspace_files (tenant_id, workspace_id, path, content, content_type, version, etag, size_bytes, updated_at)
    SELECT 'tenant-' || (g % 20), 'ws-' || (g % 3), 'dir' || (g % 30) || '/f' || g, 'x', 'text/plain', 1, 'e', 1, now() FROM generate_series(1, 6000) g;
    INSERT INTO chat_sessions (session_id, tenant_id, title, created_at, updated_at, message_count)
    SELECT 's-' || g, 'tenant-' || (g % 20), 't', now() - g * interval '1 minute', now() - g * interval '1 minute', 0 FROM generate_series(1, 3000) g;
    ANALYZE runs; ANALYZE dispatch_outbox; ANALYZE idempotent_response; ANALYZE workspace_files; ANALYZE chat_sessions;
  `);
  // ADR 1185 group 2, step two: the group-2 tables, each row's tenant the one its run (or subscription) has.
  await admin.query(`
    INSERT INTO events (event_id, run_id, sequence, type, node_id, payload, timestamp, tenant_id)
    SELECT 'e-' || g, 'r-' || (1 + g % 6000), g, (ARRAY['node.started','node.completed','run.completed'])[1 + g % 3], 'n-' || (g % 10),
           jsonb_build_object('k', 'v' || (g % 50)), now(), 'tenant-' || ((1 + g % 6000) % 20)
      FROM generate_series(1, 20000) g;
    INSERT INTO interrupts (interrupt_id, run_id, node_id, kind, token, data, created_at, resolved_at, tenant_id)
    SELECT 'i-' || g, 'r-' || (1 + g % 6000), 'n-' || (g % 10), 'approval', 'tok-' || g, jsonb_build_object('__resumeKey', 'k' || g),
           now() - g * interval '1 minute', CASE WHEN g % 3 = 0 THEN now() END, 'tenant-' || ((1 + g % 6000) % 20)
      FROM generate_series(1, 6000) g;
    INSERT INTO webhooks (subscription_id, tenant_id, url, events, secret, created_at, previous_secret, previous_secret_expires_at)
    SELECT 'w-' || g, 'tenant-' || (g % 20), 'https://example.test/h', '[]'::jsonb, 's', now(),
           CASE WHEN g % 5 = 0 THEN 'p' END, CASE WHEN g % 5 = 0 THEN g * 1000 END
      FROM generate_series(1, 2000) g;
    INSERT INTO webhook_deliveries (delivery_id, subscription_id, url, secret, event_type, payload, status, attempts, max_attempts,
                                    next_attempt_at, created_at, updated_at, tenant_id)
    SELECT 'd-' || g, 'w-' || (1 + g % 2000), 'https://example.test/h', 's', 'run.completed', '{}', (ARRAY['pending','delivered','dead'])[1 + g % 3],
           0, 5, g * 1000, g, g * 1000, 'tenant-' || ((1 + g % 2000) % 20)
      FROM generate_series(1, 20000) g;
    INSERT INTO invocation_log (run_id, node_id, attempt, invocation_id, result, created_at, tenant_id)
    SELECT 'r-' || (1 + g % 6000), 'n-' || (g % 10), 1, 'inv-' || g, '{}'::jsonb, now(), 'tenant-' || ((1 + g % 6000) % 20)
      FROM generate_series(1, 20000) g;
    INSERT INTO invocation_claim (run_id, node_id, invocation_id, claimed_at, tenant_id)
    SELECT 'r-' || (1 + g % 6000), 'n-' || (g % 10), 'inv-' || g, g, 'tenant-' || ((1 + g % 6000) % 20)
      FROM generate_series(1, 10000) g;
    INSERT INTO audit_log (audit_id, timestamp, action, resource, payload, tenant_id)
    SELECT 'a-' || g, now() - g * interval '1 minute', (ARRAY['run.create','feature-toggle.set','twin.recall'])[1 + g % 3],
           CASE WHEN g % 2 = 0 THEN 'user:' || (g % 100) END, jsonb_build_object('tenantId', 'tenant-' || (g % 20)),
           CASE WHEN g % 10 = 0 THEN NULL ELSE 'tenant-' || (g % 20) END
      FROM generate_series(1, 20000) g;
    ANALYZE events; ANALYZE interrupts; ANALYZE webhooks; ANALYZE webhook_deliveries; ANALYZE invocation_log; ANALYZE invocation_claim; ANALYZE audit_log;
  `);
}, 120_000);

afterAll(async () => {
  setEnv({});
  for (const k of ENV_KEYS) { const v = savedEnv[k]; if (v !== undefined) process.env[k] = v; }
  await storage?.close();
  await ownerPool?.end();
  if (admin) {
    if (!ownDb) {
      // The lane's scratch database is dropped by the lane; leave no role behind.
      await admin.query(`REASSIGN OWNED BY ${OWNER} TO CURRENT_USER`).catch(() => undefined);
      await admin.query(`DROP OWNED BY ${OWNER}`).catch(() => undefined);
      await admin.query(`DROP OWNED BY ${READER}`).catch(() => undefined);
    }
    await admin.end();
  }
  if (dsn && ownDb) {
    const c = new pg.Client({ connectionString: dsn });
    await c.connect();
    try { await c.query(`DROP DATABASE IF EXISTS ${ownDb} WITH (FORCE)`); } finally { await c.end(); }
  }
  if (dsn) {
    const c = new pg.Client({ connectionString: dsn });
    await c.connect();
    try { await c.query(`DROP ROLE IF EXISTS ${READER}`); await c.query(`DROP ROLE IF EXISTS ${OWNER}`); } catch { /* still owns objects elsewhere: reported by the next run */ } finally { await c.end(); }
  }
  resetRlsShadowStateForTests();
}, 120_000);

interface TableFlags { rls: boolean; force: boolean; policy: boolean }
async function flags(): Promise<Map<string, TableFlags>> {
  const r = await live().admin.query<{ t: string; rls: boolean; force: boolean; policy: boolean }>(
    `SELECT c.relname::text AS t, c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
            EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = $1) AS policy
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'`,
    [SHADOW_POLICY],
  );
  return new Map(r.rows.map((x) => [x.t, { rls: x.rls, force: x.force, policy: x.policy }]));
}
const shadowedTables = async (): Promise<string[]> => [...(await flags()).entries()].filter(([, f]) => f.policy || f.rls || f.force).map(([t]) => t).sort();
const fnCount = async (): Promise<number> => Number((await live().admin.query<{ n: number }>(
  `SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('openwop_rls_shadow_ok', 'openwop_rls_shadow_report')`)).rows[0]?.n ?? -1);

/** Run `fn` on one owner client, collecting the notices it receives. */
async function asOwner<T>(fn: (c: pg.PoolClient, notices: string[]) => Promise<T>): Promise<{ out: T; notices: string[] }> {
  const c = await live().owner.connect();
  const notices: string[] = [];
  const on = (n: { message?: string }): void => { notices.push(n.message ?? ''); };
  c.on('notice', on);
  try {
    const out = await fn(c, notices);
    return { out, notices };
  } finally {
    c.removeListener('notice', on);
    c.release();
  }
}
const scoped = async (c: pg.PoolClient, tenant: string, bypass = false): Promise<void> => {
  await c.query('BEGIN');
  await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
  if (bypass) await c.query(`SELECT set_config('app.tenant_bypass', 'on', true)`);
};
const shadowWarnings = (notices: string[]): string[] => notices.filter((n) => n.startsWith('rls_shadow_violation'));

describe.skipIf(!dsn)('ADR 1185 ISO-6b — shadow policies on real Postgres (group 1)', () => {
  it('default off: the boot reconcile reads the catalog and issues no DDL', async () => {
    expect(lastRlsShadowReconcile()).toMatchObject({ mode: 'off', applicable: true, ddl: 0, tables: [] });
    expect(await shadowedTables()).toEqual([]);
    expect(await fnCount()).toBe(0);
  });

  it('shadow applies ENABLE + FORCE + the policy on exactly the group-1 tables', async () => {
    setEnv({ OPENWOP_PG_RLS: 'shadow' });
    const r = await reconcileRlsShadow(live().owner);
    expect(r.tables.map((t) => [t.table, t.state])).toEqual(rlsShadowGroup1().map((t) => [t, 'shadow']));
    expect(r.ddl).toBeGreaterThan(0);
    const f = await flags();
    for (const t of rlsShadowGroup1()) expect(f.get(t)).toEqual({ rls: true, force: true, policy: true });
    expect(await shadowedTables()).toEqual(rlsShadowGroup1());
    const par = await live().admin.query<{ proname: string; proparallel: string; provolatile: string }>(
      `SELECT proname::text, proparallel::text, provolatile::text FROM pg_proc WHERE proname IN ('openwop_rls_shadow_ok', 'openwop_rls_shadow_report') ORDER BY proname`);
    expect(par.rows).toEqual([
      { proname: 'openwop_rls_shadow_ok', proparallel: 's', provolatile: 's' },
      { proname: 'openwop_rls_shadow_report', proparallel: 'r', provolatile: 'v' },
    ]);
  });

  it('OPENWOP_PG_RLS_GROUPS=1,2 adds exactly group 2, and unsetting it removes group 2 and leaves group 1 (ADR 1185 group 2, step two)', async () => {
    const group1 = rlsShadowGroup1();
    const all = rlsShadowManagedTables();
    expect(all.length).toBe(group1.length + 7);
    setEnv({ OPENWOP_PG_RLS: 'shadow', OPENWOP_PG_RLS_GROUPS: '1,2' });
    const on = await reconcileRlsShadow(live().owner);
    expect(on.tables.map((t) => [t.table, t.state])).toEqual(all.map((t) => [t, 'shadow']));
    const f = await flags();
    for (const t of all) expect(f.get(t), t).toEqual({ rls: true, force: true, policy: true });
    expect(await shadowedTables()).toEqual(all);
    // A group-2 row of another tenant: the read warns and still returns it, as on group 1.
    const { out, notices } = await asOwner(async (c) => {
      await scoped(c, 'tenant-1');
      const r = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM events WHERE run_id = 'r-2'`);
      await c.query('ROLLBACK');
      return Number(r.rows[0]?.n ?? 0);
    });
    expect(out).toBeGreaterThan(0);
    expect(shadowWarnings(notices).length).toBeGreaterThan(0);
    // Back to the default: group 2's policies and flags come off, group 1 keeps its own.
    setEnv({ OPENWOP_PG_RLS: 'shadow' });
    const off = await reconcileRlsShadow(live().owner);
    // The removed tables are reported `off`; group 1 keeps its policy.
    expect(off.tables.map((t) => [t.table, t.state])).toEqual(all.map((t) => [t, group1.includes(t) ? 'shadow' : 'off']));
    expect(await shadowedTables()).toEqual(group1);
  }, 60_000);

  it('the reconciler is idempotent: a second run with the same env issues zero DDL', async () => {
    setEnv({ OPENWOP_PG_RLS: 'shadow' });
    const r = await reconcileRlsShadow(live().owner);
    expect(r.ddl).toBe(0);
    expect(r.tables.every((t) => t.state === 'shadow')).toBe(true);
  });

  it('a cross-tenant read warns and still returns the row; own tenant, bypass and unscoped are silent', async () => {
    const { out, notices } = await asOwner(async (c) => {
      await scoped(c, 'tenant-2');
      const cross = await c.query(`SELECT run_id, tenant_id FROM runs WHERE run_id = 'r-1'`);
      const own = await c.query(`SELECT run_id FROM runs WHERE run_id = 'r-2'`);
      await c.query('COMMIT');
      return { cross: cross.rows, own: own.rowCount };
    });
    expect(out.cross).toEqual([{ run_id: 'r-1', tenant_id: 'tenant-1' }]);
    expect(out.own).toBe(1);
    const w = shadowWarnings(notices);
    expect(w).toHaveLength(1);
    // Tenant ids never in clear: an 8-hex md5 prefix of each.
    expect(w[0]).toBe(`rls_shadow_violation table=runs kind=cross_tenant op=r row_tenant=${h8('tenant-1')} ctx_tenant=${h8('tenant-2')}`);
    expect(notices.join('\n')).not.toContain('tenant-');

    const quiet = await asOwner(async (c) => {
      await scoped(c, 'tenant-2', true); // the host-job marker
      const a = await c.query(`SELECT count(*)::int AS n FROM runs`);
      await c.query('COMMIT');
      const b = await c.query(`SELECT count(*)::int AS n FROM runs`); // unscoped autocommit
      return [a.rows[0], b.rows[0]];
    });
    expect(quiet.out).toEqual([{ n: 6000 }, { n: 6000 }]);
    expect(shadowWarnings(quiet.notices)).toEqual([]);
  });

  it('a cross-tenant write warns (op w) and still writes; null_row is classified', async () => {
    const { out, notices } = await asOwner(async (c) => {
      await scoped(c, 'tenant-2');
      const u = await c.query(`UPDATE chat_sessions SET title = 'moved' WHERE session_id = 's-1' RETURNING tenant_id`);
      await c.query(`SELECT openwop_rls_shadow_report('runs', NULL, 'r')`);
      await c.query('ROLLBACK');
      return u.rows;
    });
    expect(out).toEqual([{ tenant_id: 'tenant-1' }]);
    const w = shadowWarnings(notices);
    expect(w.some((m) => /table=chat_sessions kind=cross_tenant op=w /.test(m))).toBe(true);
    expect(w.some((m) => /table=chat_sessions kind=cross_tenant op=r /.test(m))).toBe(true);
    expect(w).toContain(`rls_shadow_violation table=runs kind=null_row op=r row_tenant=<null> ctx_tenant=${h8('tenant-2')}`);
  });

  it('a non-owner role reads a shadowed table: the functions are granted to PUBLIC, the read warns and returns the row', async () => {
    const u = new URL(ownerDsn);
    u.username = READER;
    const reader = new pg.Client({ connectionString: u.toString() });
    const notices: string[] = [];
    reader.on('notice', (n: { message?: string }) => { notices.push(n.message ?? ''); });
    await reader.connect();
    try {
      await reader.query('BEGIN');
      await reader.query(`SELECT set_config('app.tenant_id', 'tenant-2', true)`);
      const r = await reader.query(`SELECT run_id, tenant_id FROM runs WHERE run_id = 'r-1'`);
      await reader.query('COMMIT');
      expect(r.rows).toEqual([{ run_id: 'r-1', tenant_id: 'tenant-1' }]);
      expect(shadowWarnings(notices)).toHaveLength(1);
    } finally {
      await reader.end();
    }
  });

  it('the cap holds at 10 warnings per transaction, and a new transaction warns again', async () => {
    const { out, notices } = await asOwner(async (c, seen) => {
      await scoped(c, 'tenant-2');
      const r = await c.query(`SELECT run_id FROM runs WHERE tenant_id = 'tenant-3'`);
      await c.query('COMMIT');
      const first = shadowWarnings(seen).length;
      await scoped(c, 'tenant-2');
      await c.query(`SELECT run_id FROM runs WHERE run_id = 'r-3'`);
      await c.query('COMMIT');
      return { rows: r.rowCount, first };
    });
    expect(out.rows).toBe(300);
    expect(out.first).toBe(10);
    expect(shadowWarnings(notices)).toHaveLength(11);
  });

  it('the adapter counts a warning and attributes it to the beginTenantTx site; the row is still deleted', async () => {
    const { storage: s } = live();
    const before = dbShadowSnapshot().tables.find((t) => t.table === 'runs')?.sites.find((x) => x.site === 'deleteRun')?.count ?? 0;
    const deleted = await runUnderContract(2, () => s.deleteRun('r-41'), () => 'tenant-2');
    expect(deleted).toBe(true);
    const runs = dbShadowSnapshot().tables.find((t) => t.table === 'runs');
    expect((runs?.sites.find((x) => x.site === 'deleteRun')?.count ?? 0)).toBeGreaterThan(before);
    expect(runs?.crossTenant ?? 0).toBeGreaterThan(0);
    // Data Health: the database layer is on, and the warning makes it attention.
    const posture = await readPgIsolationPosture(live().owner);
    const c = rlsShadowCheck('postgres', { posture, env: { OPENWOP_PG_RLS: 'shadow' } });
    expect(c).toMatchObject({ code: 'violations', status: 'attention', params: { dbLayer: 'shadow', dbShadowed: 5 } });
    expect(String(c.params?.dbSites)).toContain('runs: deleteRun=');
    expect(JSON.stringify(c)).not.toContain('tenant-1');
  });

  it('a held lock makes a table pending (lock_timeout), boot is not blocked, and the next reconcile finishes it', async () => {
    setEnv({ OPENWOP_PG_RLS: 'shadow', OPENWOP_PG_RLS_TABLES: 'runs,dispatch_outbox,idempotent_response,workspace_files' });
    const holder = await live().admin.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE chat_sessions IN ACCESS SHARE MODE');
      const t0 = Date.now();
      const r = await reconcileRlsShadow(live().owner);
      expect(Date.now() - t0).toBeLessThan(15_000);
      expect(r.tables.find((t) => t.table === 'chat_sessions')).toMatchObject({ state: 'pending', error: '55P03' });
      expect((await flags()).get('chat_sessions')).toEqual({ rls: true, force: true, policy: true }); // unchanged, never half-done
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const again = await reconcileRlsShadow(live().owner);
    expect(again.tables.find((t) => t.table === 'chat_sessions')).toMatchObject({ state: 'off' });
    expect((await flags()).get('chat_sessions')).toEqual({ rls: false, force: false, policy: false });
    setEnv({ OPENWOP_PG_RLS: 'shadow' });
    await reconcileRlsShadow(live().owner);
    expect(await shadowedTables()).toEqual(rlsShadowGroup1());
  });
});

// ── plan equality (ruling §2.6 test 2) ──────────────────────────────────────

const OUTBOX_CLAIM = `UPDATE dispatch_outbox SET claimed_by = $1, claim_expires_at = $2, updated_at = $3
  WHERE run_id IN (SELECT run_id FROM dispatch_outbox WHERE status = 'pending' AND next_attempt_at <= $4
                    AND (claim_expires_at IS NULL OR claim_expires_at < $4) ORDER BY next_attempt_at ASC LIMIT $5 FOR UPDATE SKIP LOCKED)
  RETURNING *`;
const RUNS_CLAIM = `UPDATE runs SET dispatch_owner = $1, dispatch_lease_expires_at = $2, updated_at = NOW()
  WHERE run_id IN (SELECT run_id FROM runs WHERE status IN ('pending','running') AND created_at < $3::timestamptz
                    AND (dispatch_lease_expires_at IS NULL OR dispatch_lease_expires_at < $4) ORDER BY created_at ASC LIMIT $5 FOR UPDATE SKIP LOCKED)
  RETURNING *`;
const LIST_RUNS = `SELECT * FROM runs WHERE ($1::text IS NULL OR tenant_id = $1) AND ($2::text IS NULL OR status = $2)
  AND ($4::text IS NULL OR workflow_id = $4) AND ($5::timestamptz IS NULL OR created_at < $5::timestamptz OR (created_at = $5::timestamptz AND run_id < $6))
  ORDER BY created_at DESC, run_id DESC LIMIT $3`;
const ago = new Date(Date.now() - 3_600_000).toISOString();

/** Every index-backed statement shape the adapter issues on a group-1 table (copied from storage/postgres/index.ts). */
const SHAPES: Array<{ name: string; sql: string; params: unknown[] }> = [
  { name: 'getRun', sql: `SELECT * FROM runs WHERE run_id = $1`, params: ['r-1'] },
  { name: 'getRunsByIds', sql: `SELECT * FROM runs WHERE run_id = ANY($1::text[])`, params: [['r-1', 'r-2']] },
  { name: 'deleteRun owner read', sql: `SELECT tenant_id FROM runs WHERE run_id = $1`, params: ['r-1'] },
  { name: 'listRuns tenant', sql: LIST_RUNS, params: ['tenant-1', null, 50, null, null, null] },
  { name: 'listRuns tenant+status', sql: LIST_RUNS, params: ['tenant-1', 'running', 50, null, null, null] },
  { name: 'listRunSummaries more', sql: `SELECT 1 FROM runs WHERE tenant_id = $1 ORDER BY created_at DESC, run_id DESC LIMIT 1 OFFSET $2`, params: ['tenant-1', 100] },
  { name: 'listChildRuns', sql: `SELECT * FROM runs WHERE parent_run_id = $1 ORDER BY created_at ASC`, params: ['r-9'] },
  { name: 'workflowHasRuns', sql: `SELECT 1 AS one FROM runs WHERE workflow_id = $1 LIMIT 1`, params: ['wf-3'] },
  { name: 'listRunsDueForRemoval', sql: `SELECT * FROM runs WHERE removal_at IS NOT NULL AND removal_at < $1 ORDER BY removal_at ASC LIMIT $2`, params: [new Date().toISOString(), 100] },
  { name: 'admission held', sql: `SELECT count(*) AS n FROM runs WHERE admission_key = $1 AND status = ANY($2::text[])`, params: ['adm-1', ['pending', 'running']] },
  { name: 'claimStaleRuns', sql: RUNS_CLAIM, params: ['w', Date.now() + 60_000, ago, Date.now(), 10] },
  { name: 'conversion run scan', sql: `SELECT run_id FROM runs WHERE ($1::text IS NULL OR run_id > $1) ORDER BY run_id LIMIT $2`, params: ['r-100', 500] },
  { name: 'anon tenants (LIKE)', sql: `SELECT r.tenant_id, count(*) FROM runs r WHERE r.tenant_id LIKE $1 GROUP BY r.tenant_id ORDER BY r.tenant_id LIMIT $2`, params: ['tenant-1%', 50] },
  { name: 'claimDispatchOutbox', sql: OUTBOX_CLAIM, params: ['w', Date.now() + 60_000, new Date().toISOString(), Date.now(), 10] },
  { name: 'getDispatchOutbox', sql: `SELECT * FROM dispatch_outbox WHERE run_id = $1`, params: ['r-1'] },
  { name: 'listDispatchOutbox', sql: `SELECT * FROM dispatch_outbox WHERE status = $1 ORDER BY created_at DESC LIMIT $2`, params: ['dead', 50] },
  { name: 'idempotent lookup', sql: `SELECT request_digest, state, response_status, response_body, claim_token, claim_expires_at FROM idempotent_response WHERE tenant_id = $1 AND endpoint_id = $2 AND idempotency_key = $3`, params: ['tenant-1', 'runs.create', 'k-1'] },
  { name: 'idempotent complete CAS', sql: `UPDATE idempotent_response SET state = 'completed', response_status = $4, response_body = $5, run_id = $6, updated_at = $7::timestamptz WHERE tenant_id = $1 AND endpoint_id = $2 AND idempotency_key = $3 AND state <> 'completed' AND claim_token = $8`, params: ['tenant-1', 'runs.create', 'k-1', 200, '{}', 'r-1', new Date().toISOString(), 'tok'] },
  { name: 'idempotent prune', sql: `DELETE FROM idempotent_response WHERE created_at < $1::timestamptz`, params: [ago] },
  { name: 'workspace get', sql: `SELECT content, content_type, version, etag, size_bytes, updated_at FROM workspace_files WHERE tenant_id = $1 AND workspace_id = $2 AND path = $3`, params: ['tenant-1', 'ws-1', 'dir1/f1'] },
  { name: 'workspace list', sql: `SELECT path, content_type, version, etag, size_bytes, updated_at FROM workspace_files WHERE tenant_id = $1 AND workspace_id = $2 ORDER BY path`, params: ['tenant-1', 'ws-1'] },
  { name: 'workspace list prefix (LIKE)', sql: `SELECT path, content_type, version, etag, size_bytes, updated_at FROM workspace_files WHERE tenant_id = $1 AND workspace_id = $2 AND path LIKE $3 ESCAPE '\\' ORDER BY path`, params: ['tenant-1', 'ws-1', 'dir1/%'] },
  { name: 'chat list', sql: `SELECT session_id, tenant_id, title, title_source, created_at, updated_at, message_count FROM chat_sessions WHERE tenant_id = $1 ORDER BY updated_at DESC LIMIT $2`, params: ['tenant-1', 200] },
  { name: 'chat get', sql: `SELECT session_id, tenant_id, title, title_source, created_at, updated_at, message_count FROM chat_sessions WHERE tenant_id = $1 AND session_id = $2`, params: ['tenant-1', 's-1'] },
  { name: 'chat last activity', sql: `SELECT tenant_id, max(updated_at) AS last FROM chat_sessions WHERE tenant_id = ANY($1::text[]) GROUP BY tenant_id`, params: [['tenant-1', 'tenant-2']] },
  { name: 'chat messages join', sql: `SELECT m.message_id FROM chat_messages m JOIN chat_sessions s ON s.session_id = m.session_id WHERE s.tenant_id = $1 AND m.session_id = $2`, params: ['tenant-1', 's-1'] },
];

const AUDIT_TENANT = buildListAuditQuery({ actionPrefix: 'run.', tenantId: 'tenant-1', limit: 100 });
const AUDIT_RESOURCE = buildListAuditQuery({ actionPrefix: 'twin.recall', resource: 'user:4', limit: 200 });
const AUDIT_ALL = buildListAuditQuery({ actionPrefix: 'feature-toggle.', limit: 100 });
const DELIVERY_CLAIM = `UPDATE webhook_deliveries SET claimed_by = $1, claim_expires_at = $2, updated_at = $3
  WHERE delivery_id IN (SELECT delivery_id FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= $4
                         AND (claim_expires_at IS NULL OR claim_expires_at < $4) ORDER BY next_attempt_at ASC LIMIT $5 FOR UPDATE SKIP LOCKED)
  RETURNING *`;
const RUN_EFFECTS = `SELECT node_id AS "nodeId", attempt, invocation_id AS "invocationId", presented_key AS "presentedKey", llm_cache_key AS "llmCacheKey",
       (result IS NOT NULL) AS completed, created_at AS at FROM invocation_log
  WHERE run_id = $1 AND (result IS NULL OR result->>'kind' IS DISTINCT FROM 'openwop-app.google-native-locator') ORDER BY created_at, node_id, attempt`;

/** Every statement shape the adapter issues on a group-2 table (copied from storage/postgres/index.ts). */
/**
 * `fullRead`: the statement reads every row of the table (no WHERE, no LIMIT).
 * With seq scans disabled, the planner walks a whole index instead when the
 * policy is off, and still visits every row. So these shapes are compared under
 * the planner's normal settings, where both sides choose their own full read.
 */
const GROUP2_SHAPES: Array<{ name: string; sql: string; params: unknown[]; fullRead?: true }> = [
  { name: 'listEvents', sql: `SELECT * FROM events WHERE run_id = $1 AND sequence > $2 ORDER BY sequence ASC LIMIT $3`, params: ['r-1', -1, 1000] },
  { name: 'findFirstEventByPayload', sql: `SELECT * FROM events WHERE run_id = $1 AND type = $2 AND payload->>$3 = $4 AND ($5::text IS NULL OR node_id = $5) ORDER BY sequence ASC LIMIT 1`, params: ['r-1', 'node.started', 'k', 'v1', null] },
  { name: 'getMaxSequence', sql: `SELECT COALESCE(MAX(sequence), -1) AS max FROM events WHERE run_id = $1`, params: ['r-1'] },
  { name: 'runLogClosedBy', sql: `SELECT type FROM events WHERE run_id = $1 AND type = ANY($2) LIMIT 1`, params: ['r-1', ['run.completed']] },
  { name: 'getInterrupt', sql: `SELECT * FROM interrupts WHERE interrupt_id = $1`, params: ['i-1'] },
  { name: 'getInterruptByToken', sql: `SELECT * FROM interrupts WHERE token = $1`, params: ['tok-1'] },
  { name: 'getInterruptByNode', sql: `SELECT * FROM interrupts WHERE run_id = $1 AND node_id = $2 AND resolved_at IS NULL ORDER BY created_at DESC, interrupt_id DESC LIMIT 1`, params: ['r-2', 'n-1'] },
  { name: 'getResolvedInterruptByKey', sql: `SELECT * FROM interrupts WHERE run_id = $1 AND node_id = $2 AND resolved_at IS NOT NULL AND data->>'__resumeKey' = $3 ORDER BY resolved_at DESC LIMIT 1`, params: ['r-4', 'n-3', 'k3'] },
  { name: 'resolveInterrupt', sql: `UPDATE interrupts SET resolved_at = $1, resolved_value = $2 WHERE interrupt_id = $3 AND resolved_at IS NULL`, params: [new Date().toISOString(), '{}', 'i-1'] },
  { name: 'listOpenInterrupts', sql: `SELECT * FROM interrupts WHERE run_id = $1 AND resolved_at IS NULL`, params: ['r-2'] },
  { name: 'listOpenInterruptsAll', sql: `SELECT * FROM interrupts WHERE resolved_at IS NULL ORDER BY created_at DESC, interrupt_id DESC LIMIT $1`, params: [500] },
  { name: 'listOpenInterruptsForTenant', sql: `SELECT i.* FROM interrupts i JOIN runs r ON r.run_id = i.run_id WHERE r.tenant_id = $1 AND i.resolved_at IS NULL AND r.status NOT IN ('completed', 'failed', 'cancelled') ORDER BY i.created_at ASC, i.interrupt_id ASC LIMIT $2`, params: ['tenant-1', 500] },
  { name: 'getWebhook', sql: `SELECT * FROM webhooks WHERE subscription_id = $1`, params: ['w-1'] },
  { name: 'listWebhooks tenant', sql: `SELECT * FROM webhooks WHERE tenant_id = $1 OR (tenant_id IS NULL AND $1 = 'default')`, params: ['tenant-1'] },
  { name: 'rotateWebhookSecret', sql: `UPDATE webhooks SET previous_secret = secret, secret = $2, previous_secret_expires_at = $3, rotated_at = $4 WHERE subscription_id = $1`, params: ['w-1', 's2', 1, 1] },
  { name: 'retireExpiredWebhookSecrets', sql: `UPDATE webhooks SET previous_secret = NULL WHERE previous_secret IS NOT NULL AND previous_secret_expires_at <= $1`, params: [Date.now()] },
  { name: 'deleteWebhook lock', sql: `SELECT 1 FROM webhooks WHERE subscription_id = $1 FOR UPDATE`, params: ['w-1'] },
  { name: 'deleteWebhook deliveries', sql: `DELETE FROM webhook_deliveries WHERE subscription_id = $1 AND status = 'pending'`, params: ['w-1'] },
  { name: 'enqueue subscription check', sql: `SELECT 1 FROM webhooks WHERE subscription_id = $1 FOR SHARE`, params: ['w-1'] },
  { name: 'claimDueWebhookDeliveries', sql: DELIVERY_CLAIM, params: ['w', Date.now() + 60_000, Date.now(), 5_000_000, 10] },
  { name: 'markWebhookDeliveryDelivered', sql: `UPDATE webhook_deliveries SET status = 'delivered', updated_at = $2, claimed_by = NULL, claim_expires_at = NULL, secret = '' WHERE delivery_id = $1`, params: ['d-1', 1] },
  { name: 'retryWebhookDelivery', sql: `UPDATE webhook_deliveries SET status = 'pending', attempts = 0, next_attempt_at = $2, claimed_by = NULL, claim_expires_at = NULL, updated_at = $2 WHERE delivery_id = $1 AND status != 'delivered' AND (status = 'dead' OR claim_expires_at IS NULL OR claim_expires_at < $2)`, params: ['d-2', 1] },
  { name: 'listWebhookDeliveries', sql: `SELECT * FROM webhook_deliveries WHERE subscription_id = ANY($1) ORDER BY next_attempt_at DESC LIMIT $2`, params: [['w-1', 'w-2'], 50] },
  { name: 'blankTerminalDeliverySecrets', sql: `UPDATE webhook_deliveries SET secret = '' WHERE delivery_id IN (SELECT delivery_id FROM webhook_deliveries WHERE status IN ('delivered','dead') AND secret <> '' LIMIT $1)`, params: [500] },
  { name: 'pruneWebhookDeliveries', sql: `DELETE FROM webhook_deliveries WHERE status IN ('delivered','dead') AND updated_at < $1`, params: [1000] },
  { name: 'listAudit tenant', sql: AUDIT_TENANT.sql, params: AUDIT_TENANT.params },
  { name: 'listAudit resource', sql: AUDIT_RESOURCE.sql, params: AUDIT_RESOURCE.params },
  { name: 'listAudit no filter', sql: AUDIT_ALL.sql, params: AUDIT_ALL.params },
  { name: 'countAuditRows', sql: `SELECT count(*) AS n FROM audit_log`, params: [], fullRead: true },
  { name: 'getInvocation', sql: `SELECT result FROM invocation_log WHERE run_id = $1 AND node_id = $2 AND attempt = $3 AND invocation_id = $4`, params: ['r-2', 'n-1', 1, 'inv-1'] },
  { name: 'getLatestInvocation', sql: `SELECT result FROM invocation_log WHERE run_id = $1 AND node_id = $2 AND invocation_id = $3 ORDER BY attempt DESC LIMIT 1`, params: ['r-2', 'n-1', 'inv-1'] },
  { name: 'listRunEffects', sql: RUN_EFFECTS, params: ['r-2'] },
  { name: 'releaseInvocationClaim', sql: `DELETE FROM invocation_claim WHERE run_id = $1 AND node_id = $2 AND invocation_id = $3`, params: ['r-2', 'n-1', 'inv-1'] },
];

interface PlanNode { 'Node Type'?: string; 'Index Name'?: string; 'Relation Name'?: string; Plans?: PlanNode[] }

/** Node types and index names, depth first. An Index Only Scan counts as an Index Scan on the same index (see below). */
function planShape(node: PlanNode, out: string[] = []): string[] {
  const type = node['Node Type'] ?? '?';
  out.push(`${type === 'Index Only Scan' ? 'Index Scan' : type}${node['Index Name'] ? `@${node['Index Name']}` : ''}${node['Relation Name'] && !node['Index Name'] ? `#${node['Relation Name']}` : ''}`);
  for (const p of node.Plans ?? []) planShape(p, out);
  return out;
}
function rawTypes(node: PlanNode, out: string[] = []): string[] {
  out.push(node['Node Type'] ?? '?');
  for (const p of node.Plans ?? []) rawTypes(p, out);
  return out;
}

/**
 * Whether the policy cost a plan its index path. Identical shapes pass. A
 * different shape passes only if it uses the same indexes, adds no Seq Scan and
 * adds no full Sort (an ordered index walk turned into scan-then-sort is the
 * 2026-07-14 incident shape). So a cost-model swap between an Index Scan and a
 * Bitmap scan of the SAME index, with no new sort, is listed but allowed.
 */
function planRegression(off: PlanNode, on: PlanNode): string | null {
  const a = planShape(off);
  const b = planShape(on);
  if (a.join() === b.join()) return null;
  const idx = (xs: string[]): string => [...new Set(xs.map((x) => /@(\w+)$/.exec(x)?.[1] ?? '').filter((n) => n !== ''))].sort().join();
  const count = (xs: string[], t: string): number => xs.filter((x) => x === t || x.startsWith(`${t}#`) || x.startsWith(`${t}@`)).length;
  if (idx(a) !== idx(b)) return `index set changed: [${idx(a)}] -> [${idx(b)}]`;
  if (count(b, 'Seq Scan') > count(a, 'Seq Scan')) return 'a Seq Scan appeared';
  if (count(b, 'Sort') > count(a, 'Sort')) return 'a full Sort appeared (an ordered index walk was lost)';
  return null;
}

async function explain(sql: string, params: unknown[], plannerDefaults = false): Promise<PlanNode> {
  const { out } = await asOwner(async (c) => {
    await scoped(c, 'tenant-1');
    if (!plannerDefaults) {
      // The planner's choice, not the data size: no seq scan unless nothing else works, and no parallel plans (see the ADR).
      await c.query('SET LOCAL enable_seqscan = off');
      await c.query('SET LOCAL max_parallel_workers_per_gather = 0');
    }
    const r = await c.query<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (FORMAT JSON) ${sql}`, params);
    await c.query('ROLLBACK');
    const plan = r.rows[0]?.['QUERY PLAN'][0]?.Plan;
    if (!plan) throw new Error('EXPLAIN returned no plan');
    return plan;
  });
  return out;
}

describe.skipIf(!dsn)('ADR 1185 ISO-6b — plan equality and backups', () => {
  it('every group-1 statement shape keeps its plan with the policy on (node types and index names)', async () => {
    setEnv({ OPENWOP_PG_RLS: 'shadow' });
    await reconcileRlsShadow(live().owner);
    const on = new Map<string, PlanNode>();
    for (const s of SHAPES) on.set(s.name, await explain(s.sql, s.params));
    const diffs: string[] = [];
    const ios: string[] = [];
    try {
      setEnv({});
      await reconcileRlsShadow(live().owner);
      expect(await shadowedTables()).toEqual([]);
      for (const s of SHAPES) {
        const off = await explain(s.sql, s.params);
        const onPlan = on.get(s.name);
        if (!onPlan) throw new Error(`no plan for ${s.name}`);
        const a = planShape(off).join(' > ');
        const b = planShape(onPlan).join(' > ');
        const why = planRegression(off, onPlan);
        if (why) diffs.push(`${s.name}: ${why}; off [${a}] vs on [${b}]`);
        else if (rawTypes(off).join() !== rawTypes(onPlan).join()) ios.push(`${s.name}: ${rawTypes(off).join(' > ')} -> ${rawTypes(onPlan).join(' > ')}`);
      }
    } finally {
      setEnv({ OPENWOP_PG_RLS: 'shadow' });
      await reconcileRlsShadow(live().owner);
    }
    // Recorded in the ADR: an Index Only Scan becomes an Index Scan on the SAME
    // index when the policy needs tenant_id from the heap, and a close cost call
    // can swap an Index Scan and a Bitmap scan of the same index. No index lost.
    process.stderr.write(`[iso-6b] plan changes allowed (same indexes, no new seq scan or sort): ${ios.length ? ios.join(' | ') : 'none'}\n`);
    expect(diffs).toEqual([]);
  }, 120_000);

  it('every group-2 statement shape keeps its plan with the policy on (ADR 1185 group 2, step two)', async () => {
    setEnv({ OPENWOP_PG_RLS: 'shadow', OPENWOP_PG_RLS_GROUPS: '1,2' });
    await reconcileRlsShadow(live().owner);
    const on = new Map<string, PlanNode>();
    for (const s of GROUP2_SHAPES) on.set(s.name, await explain(s.sql, s.params, s.fullRead === true));
    const diffs: string[] = [];
    const ios: string[] = [];
    try {
      setEnv({});
      await reconcileRlsShadow(live().owner);
      expect(await shadowedTables()).toEqual([]);
      for (const s of GROUP2_SHAPES) {
        const off = await explain(s.sql, s.params, s.fullRead === true);
        const onPlan = on.get(s.name);
        if (!onPlan) throw new Error(`no plan for ${s.name}`);
        // A full read must really be one: no index condition, no filter, no limit on the policy-off side.
        if (s.fullRead && /Index Cond|"Filter"|Limit/.test(JSON.stringify(off))) diffs.push(`${s.name}: marked fullRead but the policy-off plan narrows the read`);
        const why = planRegression(off, onPlan);
        if (why) diffs.push(`${s.name}: ${why}; off [${planShape(off).join(' > ')}] vs on [${planShape(onPlan).join(' > ')}]`);
        else if (rawTypes(off).join() !== rawTypes(onPlan).join()) ios.push(`${s.name}: ${rawTypes(off).join(' > ')} -> ${rawTypes(onPlan).join(' > ')}`);
      }
    } finally {
      setEnv({ OPENWOP_PG_RLS: 'shadow' });
      await reconcileRlsShadow(live().owner);
    }
    process.stderr.write(`[group-2] plan changes allowed (same indexes, no new seq scan or sort): ${ios.length ? ios.join(' | ') : 'none'}\n`);
    expect(diffs).toEqual([]);
    expect(await shadowedTables()).toEqual(rlsShadowGroup1());
  }, 120_000);

  it('the comparison catches a lost index: a LIKE prefix scan on a text_pattern_ops index goes to a seq scan under the policy (finding 2)', async () => {
    const schema = `owp_rls_like_${SUFFIX}`;
    const { admin: a } = live();
    await a.query(`CREATE SCHEMA ${schema} AUTHORIZATION ${OWNER}`);
    try {
      await a.query(`CREATE TABLE ${schema}.kv (k text PRIMARY KEY, tenant_id text NOT NULL)`);
      await a.query(`CREATE INDEX kv_k_pattern ON ${schema}.kv (k text_pattern_ops)`);
      await a.query(`INSERT INTO ${schema}.kv SELECT 'k' || g, 'tenant-' || (g % 20) FROM generate_series(1, 20000) g`);
      await a.query(`ANALYZE ${schema}.kv`);
      await a.query(`ALTER TABLE ${schema}.kv OWNER TO ${OWNER}`);
      const sql = `SELECT * FROM ${schema}.kv WHERE k LIKE $1`;
      const offPlan = await explain(sql, ['k12%']);
      const off = planShape(offPlan);
      await a.query(`ALTER TABLE ${schema}.kv ENABLE ROW LEVEL SECURITY`);
      await a.query(`ALTER TABLE ${schema}.kv FORCE ROW LEVEL SECURITY`);
      await a.query(`CREATE POLICY ${SHADOW_POLICY} ON ${schema}.kv AS PERMISSIVE FOR ALL TO PUBLIC USING ((CASE WHEN public.openwop_rls_shadow_ok(tenant_id) THEN 1 ELSE public.openwop_rls_shadow_report('kv', tenant_id, 'r') END) <> 0)`);
      const onPlan = await explain(sql, ['k12%']);
      const on = planShape(onPlan);
      expect(off.join()).toContain('kv_k_pattern');
      expect(on.join()).not.toContain('kv_k_pattern');
      // The same comparison the group-1 shapes pass goes red here.
      expect(planRegression(offPlan, onPlan)).toMatch(/index set changed|Seq Scan/);
    } finally {
      await a.query(`DROP SCHEMA ${schema} CASCADE`);
    }
  });

  it('pg_dump --enable-row-security dumps every row of a shadowed table; a plain pg_dump fails', () => {
    const pgDump = pgBin('pg_dump');
    const dump = (extra: string[]) => spawnSync(pgDump, ['--data-only', '--table=runs', ...extra, `--dbname=${ownerDsn}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const ok = dump(['--enable-row-security']);
    expect(ok.status, ok.stderr).toBe(0);
    const copy = ok.stdout.split('\n');
    const start = copy.findIndex((l) => l.startsWith('COPY public.runs '));
    const end = copy.indexOf('\\.', start);
    expect(start).toBeGreaterThan(-1);
    expect(end - start - 1).toBe(5999); // 6000 seeded, one deleted by the adapter case above
    const plain = dump([]);
    expect(plain.status).not.toBe(0);
    expect(plain.stderr).toMatch(/row-level security/i);
  }, 120_000);

  it('scripts/restore-drill.sh --strict passes against a shadowed source (it dumps with --enable-row-security)', () => {
    const bin = pgBin('pg_dump').replace(/\/pg_dump$/, '');
    const scratch = withDb(dsn ?? '', `openwop_rls_drill_${SUFFIX}`);
    const r = spawnSync('bash', [join(REPO, 'scripts', 'restore-drill.sh'), '--source', ownerDsn, '--scratch', scratch, '--strict'], {
      encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` }, maxBuffer: 16 * 1024 * 1024,
    });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain('row counts match the source in every table');
    expect(r.stdout).toContain('restore-drill: PASS');
  }, 180_000);

  it('with planner defaults (seq scans and parallel plans allowed) on 100k+ rows per table: no new Seq Scan, no new Sort', async () => {
    const { admin: a } = live();
    await a.query(`
      INSERT INTO runs (run_id, workflow_id, tenant_id, status, inputs, metadata, configurable, created_at, updated_at, parent_run_id, admission_key, removal_at)
      SELECT 'big-' || g, 'wf-' || (g % 50), 'tenant-' || (g % 20), (ARRAY['pending','running','completed','failed'])[1 + g % 4],
             '{}'::jsonb, '{"k":"v"}'::jsonb, '{}'::jsonb, now() - g * interval '1 second', now() - g * interval '1 second',
             CASE WHEN g % 10 = 0 THEN 'big-' || (g - 1) END, CASE WHEN g % 7 = 0 THEN 'adm-' || (g % 5) END,
             CASE WHEN g % 13 = 0 THEN now() - interval '1 day' END
        FROM generate_series(1, 120000) g;
      INSERT INTO dispatch_outbox (run_id, tenant_id, workflow_id, status, attempts, next_attempt_at, created_at, updated_at)
      SELECT 'big-' || g, 'tenant-' || (g % 20), 'wf-' || (g % 50), CASE WHEN g % 9 = 0 THEN 'dead' ELSE 'pending' END, 0, g * 1000,
             to_char(now() - g * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        FROM generate_series(1, 100000) g;
      INSERT INTO idempotent_response (tenant_id, endpoint_id, idempotency_key, request_digest, state, created_at, updated_at)
      SELECT 'tenant-' || (g % 20), 'runs.create', 'big-' || g, 'd', 'pending', now() - g * interval '1 second', now() FROM generate_series(1, 100000) g;
      INSERT INTO workspace_files (tenant_id, workspace_id, path, content, content_type, version, etag, size_bytes, updated_at)
      SELECT 'tenant-' || (g % 20), 'ws-' || (g % 3), 'big' || (g % 30) || '/f' || g, 'x', 'text/plain', 1, 'e', 1, now() FROM generate_series(1, 100000) g;
      INSERT INTO chat_sessions (session_id, tenant_id, title, created_at, updated_at, message_count)
      SELECT 'big-' || g, 'tenant-' || (g % 20), 't', now() - g * interval '1 second', now() - g * interval '1 second', 0 FROM generate_series(1, 100000) g;
      ANALYZE runs; ANALYZE dispatch_outbox; ANALYZE idempotent_response; ANALYZE workspace_files; ANALYZE chat_sessions;
    `);
    // Parallel and plain variants of one operator count as the same operator here; a lost Gather is recorded.
    const norm = (n: PlanNode): string[] => rawTypes(n).map((t) => t.replace(/^Parallel /, ''));
    const count = (xs: string[], t: string): number => xs.filter((x) => x === t).length;
    const on = new Map<string, PlanNode>();
    setEnv({ OPENWOP_PG_RLS: 'shadow' });
    await reconcileRlsShadow(live().owner);
    for (const s of SHAPES) on.set(s.name, await explain(s.sql, s.params, true));
    const regressions: string[] = [];
    const gathers: string[] = [];
    const changed: string[] = [];
    try {
      setEnv({});
      await reconcileRlsShadow(live().owner);
      for (const s of SHAPES) {
        const off = norm(await explain(s.sql, s.params, true));
        const onPlan = on.get(s.name);
        if (!onPlan) throw new Error(`no plan for ${s.name}`);
        const onN = norm(onPlan);
        if (count(onN, 'Seq Scan') > count(off, 'Seq Scan')) regressions.push(`${s.name}: new Seq Scan; ${off.join(' > ')} -> ${onN.join(' > ')}`);
        if (count(onN, 'Sort') > count(off, 'Sort')) regressions.push(`${s.name}: new Sort; ${off.join(' > ')} -> ${onN.join(' > ')}`);
        const g = (xs: string[]): number => count(xs, 'Gather') + count(xs, 'Gather Merge');
        if (g(onN) < g(off)) gathers.push(s.name);
        if (off.join() !== onN.join()) changed.push(`${s.name}: ${off.join(' > ')} -> ${onN.join(' > ')}`);
      }
    } finally {
      setEnv({ OPENWOP_PG_RLS: 'shadow' });
      await reconcileRlsShadow(live().owner);
    }
    process.stderr.write(`[iso-6b] planner defaults, 100k+ rows: Gather lost under the policy: ${gathers.length ? gathers.join(', ') : 'none'}; other plan changes: ${changed.length ? changed.join(' | ') : 'none'}\n`);
    expect(regressions).toEqual([]);
  }, 180_000);

  it('off removes the policy, the flags and both functions, with no deploy', async () => {
    setEnv({ OPENWOP_PG_RLS: 'off' });
    const r = await reconcileRlsShadow(live().owner);
    expect(r.tables.map((t) => t.state)).toEqual(rlsShadowGroup1().map(() => 'off'));
    expect(await shadowedTables()).toEqual([]);
    expect(await fnCount()).toBe(0);
    const again = await reconcileRlsShadow(live().owner);
    expect(again.ddl).toBe(0);
  });
});
