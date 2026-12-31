/**
 * ADR 1185, correction 2026-12-03 — the ENFORCED REPLAY: the real app, on a
 * real Postgres whose group-1 tables carry the enforcing policy (ENABLE +
 * FORCE, the app login a non-superuser that owns them), driven through its
 * real routes by two tenants.
 *
 * WHAT RUNS. This file prepares the database, then imports the ISO-10
 * cross-tenant route suite (`adr1185-iso10-cross-tenant-routes.test.ts`), which
 * boots `createApp` against `OPENWOP_ISO10_STORAGE_DSN` and runs every one of
 * its cases here: each covered route as its owner (must succeed, so
 * enforcement did not break a legitimate path), and as the other tenant with
 * the owner's ids (must be refused, with none of the owner's data). The app
 * boots against a database that is ALREADY enforced, so its migrations, its
 * boot-time reads and every daemon it starts run under the policy too.
 *
 * THEN the run-lifecycle scenario (`helpers/rlsRunLifecycleScenario.ts`,
 * ADR 1235 B1): the run tables' ambient methods that `POST /runs` alone never
 * reaches, each through its real caller (a side-effecting node, the review
 * inbox, the seed seam, the dispatch outbox and orphan lanes, `DELETE /runs`,
 * the retention sweep), with every daemon pass under its own job name.
 *
 * WHAT IT ADDS. After the suite: (a) nothing was refused that the suite did not
 * mean to be (no `scope-missing`, `after-response` or `mismatch` on any table),
 * and (b) the COMPLETENESS RATCHET: the storage methods that ran with a scope
 * under enforcement are exactly `RLS_ROUTE_REPLAYED`
 * (`helpers/rlsReplayCoverage.ts`). A method the replay newly reaches, or stops
 * reaching, fails here. The build's `RLS_REPLAY_UNCOVERED_METHODS` is pinned to
 * that list and its direct-call sibling by `adr1185-storage-scope-map.test.ts`,
 * and a table with a method in neither cannot be enforced on any install.
 *
 * Skips without `OPENWOP_PG_TEST_DSN`; in the pg-live lane a skip is a failure.
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { ENFORCE_POLICY, reconcileRlsShadow, resetRlsShadowStateForTests, rlsShadowGroup1, rlsShadowReconcileSettled } from '../src/storage/postgres/rlsShadowPolicies.js';
import { resetRlsEnforceForTests, rlsCensusSnapshot, rlsRuntimeTables } from '../src/storage/rlsEnforce.js';
import { STORAGE_METHOD_SCOPE } from '../src/storage/storageScopeMap.js';
import { RLS_ROUTE_REPLAYED } from './helpers/rlsReplayCoverage.js';
import { registerRunLifecycleScenario } from './helpers/rlsRunLifecycleScenario.js';

const dsn = process.env.OPENWOP_PG_TEST_DSN;
const SUFFIX = randomBytes(4).toString('hex');
const OWNER = `owp_rls_replay_${SUFFIX}`;
const PASSWORD = 'rls-replay';
const LANE_SCRATCH_SUFFIX = /_live_\d+_\d+$/;
const GROUP1 = rlsShadowGroup1();
const ENV_KEYS = ['OPENWOP_PG_RLS', 'OPENWOP_PG_RLS_TABLES', 'OPENWOP_PG_RLS_ENFORCE_TABLES', 'OPENWOP_PG_RLS_ESCAPE', 'OPENWOP_ISO10_STORAGE_DSN', 'OPENWOP_DB_TENANT_CONTEXT'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

let ownDb: string | null = null;
let admin: pg.Pool | null = null;

const withDb = (base: string, db: string, user?: string): string => {
  const u = new URL(base);
  u.pathname = `/${db}`;
  if (user) { u.username = user; u.password = PASSWORD; }
  return u.toString();
};

// Registered BEFORE the import below, so it runs before the route suite's own
// beforeAll: by the time `createApp` opens its storage, the tables are enforced.
beforeAll(async () => {
  if (!dsn) return;
  for (const k of ENV_KEYS) delete process.env[k];
  resetRlsShadowStateForTests();
  resetRlsEnforceForTests();
  const dbName = new URL(dsn).pathname.replace(/^\//, '');
  const lane = (process.env.OPENWOP_PG_LIVE_SCRATCH_DB ?? '').trim();
  let targetDsn = dsn;
  if (!(lane && lane === dbName && LANE_SCRATCH_SUFFIX.test(lane))) {
    ownDb = `openwop_rls_replay_${SUFFIX}`;
    const boot = new pg.Client({ connectionString: dsn });
    await boot.connect();
    try { await boot.query(`CREATE DATABASE ${ownDb}`); } finally { await boot.end(); }
    targetDsn = withDb(dsn, ownDb);
  }
  admin = new pg.Pool({ connectionString: targetDsn, max: 2 });
  await admin.query(`CREATE ROLE ${OWNER} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`ALTER SCHEMA public OWNER TO ${OWNER}`);
  const ownerDsn = withDb(targetDsn, new URL(targetDsn).pathname.replace(/^\//, ''), OWNER);
  // Migrate as the app login (so it owns the tables), then enforce all five.
  // The gate is passed by hand HERE ONLY: this replay is what produces the
  // evidence the real gate reads, so it cannot wait for it.
  const first = await openPostgresStorage(ownerDsn);
  await rlsShadowReconcileSettled();
  await first.close();
  const ownerPool = new pg.Pool({ connectionString: ownerDsn, max: 2 });
  try {
    const applied = await reconcileRlsShadow(ownerPool, { OPENWOP_PG_RLS: 'enforce' }, { enforceGate: async () => [] });
    expect(applied.tables.map((t) => [t.table, t.state])).toEqual(GROUP1.map((t) => [t, 'enforce']));
  } finally {
    await ownerPool.end();
  }
  resetRlsShadowStateForTests();
  resetRlsEnforceForTests();
  // What the install's env would say. The app's own reconcile finds the tables
  // enforced and keeps them (an enforced table does not ask the gate again).
  process.env.OPENWOP_PG_RLS = 'enforce';
  process.env.OPENWOP_ISO10_STORAGE_DSN = ownerDsn;
}, 180_000);

if (dsn) {
  const iso10 = await import('./adr1185-iso10-cross-tenant-routes.test.js');
  // ADR 1235 B1 — the run-lifecycle scenario, after the route cases and before
  // the checks below: the run tables' ambient methods through their real callers.
  registerRunLifecycleScenario(() => {
    const db = admin;
    if (!db) throw new Error('beforeAll did not set up the database');
    return { ...iso10.iso10LifecycleHarness(), sql: async (text, params) => (await db.query<Record<string, unknown>>(text, params)).rows };
  });
}

afterAll(async () => {
  for (const k of ENV_KEYS) { const v = savedEnv[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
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
      if (ownDb) {
        // The app's pools may still hold idle connections here. FORCE cuts them,
        // and pg then raises a second error on a client its pool has already let
        // go of, with no listener: an unhandled error after every test passed.
        // Wait for the pools' 30 s idle timeout to close them first (45 s at most).
        for (let i = 0; i < 90; i++) {
          const open = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1', [ownDb]);
          if ((open.rows[0]?.n ?? 0) === 0) break;
          await new Promise((r) => setTimeout(r, 500));
        }
        await c.query(`DROP DATABASE IF EXISTS ${ownDb} WITH (FORCE)`);
      }
      await c.query(`DROP ROLE IF EXISTS ${OWNER}`);
    } catch { /* still owns objects elsewhere: reported by the next run */ } finally { await c.end(); }
  }
  resetRlsShadowStateForTests();
  resetRlsEnforceForTests();
}, 120_000);

// Declared after the import, so these run after every route case.
describe.skipIf(!dsn)('ADR 1185 — the enforced replay', () => {
  it('ran against tables that carry the enforcing policy for the whole suite', async () => {
    if (!admin) throw new Error('beforeAll did not set up the database');
    const r = await admin.query<{ t: string }>(
      `SELECT c.relname::text AS t FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE p.polname = $1 AND c.relforcerowsecurity AND c.relrowsecurity ORDER BY 1`,
      [ENFORCE_POLICY],
    );
    expect(r.rows.map((x) => x.t)).toEqual(GROUP1);
    // The app's storage is this database: the suite's own tenants are in it.
    const seeded = await admin.query<{ t: string }>(`SELECT DISTINCT tenant_id AS t FROM runs WHERE tenant_id LIKE 'org:iso10-%' ORDER BY 1`);
    expect(seeded.rows.map((x) => x.t)).toEqual(['org:iso10-alpha', 'org:iso10-bravo']);
    expect(rlsRuntimeTables()).toEqual({ bind: GROUP1, enforced: GROUP1 });
    // The probe is live: rows exist that a tenant session must not see.
    const tenants = await admin.query<{ n: number }>(`SELECT count(DISTINCT tenant_id)::int AS n FROM runs`);
    expect(Number(tenants.rows[0]?.n)).toBeGreaterThanOrEqual(2);
  });

  it('refused nothing on a legitimate path: no call without a scope, none for the wrong tenant', () => {
    const { denials } = rlsCensusSnapshot();
    const all = Object.entries(denials).flatMap(([table, list]) => list.map((d) => `${table} ${d.key} x${d.count}`));
    expect(all, 'a storage call the app made under enforcement had no tenant, ran after its response, or named another tenant: each is an outage or a leak under enforce').toEqual([]);
  });

  it('completeness: the methods the replay reached are exactly the ones pinned as route-replayed', () => {
    const { observed } = rlsCensusSnapshot();
    const reached = [...new Set(Object.values(observed).flat())].sort();
    expect(reached.length, 'the replay reached no storage method: it is not a replay').toBeGreaterThan(10);
    expect(reached.filter((m) => !Object.prototype.hasOwnProperty.call(STORAGE_METHOD_SCOPE, m))).toEqual([]);
    expect(reached, 'RLS_ROUTE_REPLAYED (test/helpers/rlsReplayCoverage.ts) must list exactly the classified methods this replay reaches').toEqual([...RLS_ROUTE_REPLAYED].sort());
  });
});
