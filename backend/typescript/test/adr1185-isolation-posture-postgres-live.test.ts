/**
 * ADR 1185 ISO-12 (observe half) on REAL Postgres: the isolation-posture probe
 * reads the login's attributes and every mapped table's owner and RLS flags from
 * the catalog, and the RLS shape map matches the tables the migrations create.
 *
 * Runs against `OPENWOP_PG_TEST_DSN` (a SUPERUSER DSN: it creates and drops
 * three `owp_posture_*` roles), else skips. Run it in the real-Postgres lane
 * (`npm run ci:pg-live`, ADR 1200), which gives it a scratch database of its
 * own. It never alters an app table: the RLS-flag and effective-owner cases run
 * on a throwaway `run_budget` in a throwaway `owp_posture_schema_<hex>` schema, reached
 * through `search_path`, and the schema and roles are dropped in `afterAll`.
 *
 * Sabotage witnesses (2026-11-30, PG 15.20, run through the lane): comparing
 * each owner to the constant 'postgres' instead of the login → "an ordinary
 * login" red (it reported owning every table); reporting `forceRowSecurity:
 * false` instead of reading `relforcerowsecurity` → "reads the RLS flags" red;
 * comparing the owner's NAME to the login instead of `pg_has_role(…, 'USAGE')`
 * → "an INHERIT member of the owning role counts as owning" red.
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Storage } from '../src/storage/storage.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { readPgIsolationPosture, type DbIsolationPosture } from '../src/storage/isolationPosture.js';
import { rlsTablesFor } from '../src/storage/postgres/rlsShapeMap.js';
import { dbIsolationPostureCheck } from '../src/features/data-health/service.js';

const dsn = process.env.OPENWOP_PG_TEST_DSN;
const SUFFIX = randomBytes(4).toString('hex');
/** An ordinary NOINHERIT login, made per run. */
const ROLE = `owp_posture_${SUFFIX}`;
/** A NOLOGIN role that owns the throwaway table. */
const OWNER = `owp_posture_owner_${SUFFIX}`;
/** An INHERIT login that is a member of OWNER: it counts as owning. */
const MEMBER = `owp_posture_member_${SUFFIX}`;
/** A throwaway schema holding a throwaway `run_budget`, so no app table is ever altered. */
// Not the ROLE's name: the default search_path starts with "$user".
const SCHEMA = `owp_posture_schema_${SUFFIX}`;
const PASSWORD = 'posture';
let storage: Storage | null = null;
let admin: pg.Pool | null = null;
let loginRole = '';

/** The fixtures every case needs, or a thrown error naming what is missing (never a `!`). */
function live(): { storage: Storage; admin: pg.Pool } {
  if (!storage || !admin) throw new Error('beforeAll did not set up the live fixtures');
  return { storage, admin };
}

async function posture(s: Storage): Promise<Extract<DbIsolationPosture, { observable: true }>> {
  if (!s.dbIsolationPosture) throw new Error('the Postgres adapter has no dbIsolationPosture');
  const p = await s.dbIsolationPosture();
  if (p.backend !== 'postgres' || !p.observable) throw new Error(`posture not observable: ${JSON.stringify(p)}`);
  return p;
}

async function read(pool: pg.Pool): Promise<Extract<DbIsolationPosture, { observable: true }>> {
  const p = await readPgIsolationPosture(pool);
  if (p.backend !== 'postgres' || !p.observable) throw new Error(`posture not observable: ${JSON.stringify(p)}`);
  return p;
}

beforeAll(async () => {
  if (!dsn) {
    console.warn('[adr1185-isolation-posture-postgres-live] no OPENWOP_PG_TEST_DSN — skipping.');
    return;
  }
  storage = await openPostgresStorage(dsn);
  admin = new pg.Pool({ connectionString: dsn, max: 1 });
  const me = (await admin.query<{ u: string }>('SELECT current_user::text AS u')).rows[0];
  if (!me) throw new Error('current_user returned no row');
  loginRole = me.u;
  await admin.query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS NOINHERIT`);
  await admin.query(`CREATE ROLE ${OWNER} NOLOGIN`);
  await admin.query(`CREATE ROLE ${MEMBER} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS INHERIT`);
  await admin.query(`GRANT ${OWNER} TO ${MEMBER}`);
  await admin.query(`GRANT ${OWNER} TO ${ROLE}`);
  await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  await admin.query(`CREATE TABLE ${SCHEMA}.run_budget (id TEXT PRIMARY KEY)`);
  await admin.query(`ALTER TABLE ${SCHEMA}.run_budget OWNER TO ${OWNER}`);
  // current_schema() skips a schema the login has no USAGE on.
  await admin.query(`GRANT USAGE ON SCHEMA ${SCHEMA} TO ${ROLE}, ${MEMBER}`);
}, 60_000);

afterAll(async () => {
  if (admin) {
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => undefined);
    for (const r of [MEMBER, ROLE, OWNER]) await admin.query(`DROP ROLE IF EXISTS ${r}`).catch(() => undefined);
  }
  await admin?.end();
  await storage?.close();
});

/** The same database as `role`, optionally with the throwaway schema first on the search path. */
function poolAs(role: string | null, opts: { throwawaySchema?: boolean } = {}): pg.Pool {
  const u = new URL(dsn ?? '');
  if (role) {
    u.username = role;
    u.password = PASSWORD;
  }
  return new pg.Pool({
    connectionString: u.toString(), max: 1,
    ...(opts.throwawaySchema ? { options: `-c search_path=${SCHEMA}` } : {}),
  });
}

describe.skipIf(!dsn)('ADR 1185 ISO-12 — isolation posture on real Postgres', () => {
  it('the migrated database has exactly the mapped tables, all owned by the login that migrated them', async () => {
    const p = await posture(live().storage);
    expect(p.role).toBe(loginRole);
    expect(p.missingTables).toEqual([]);
    expect(p.unmappedTables).toBe(0);
    expect(p.tables.map((t) => t.table)).toEqual(rlsTablesFor('postgres'));
    expect(p.tables.filter((t) => !t.ownedByLogin).map((t) => t.table)).toEqual([]);
    expect(p.serverVersion).toMatch(/^\d+/);
  });

  it('a superuser login is reported as attention: superuser', async () => {
    const row = (await live().admin.query<{ s: boolean }>('SELECT rolsuper AS s FROM pg_roles WHERE rolname = current_user')).rows[0];
    expect(row?.s, 'this file needs a superuser DSN').toBe(true);
    const c = await dbIsolationPostureCheck(live().storage);
    expect(c).toMatchObject({ id: 'db-isolation-posture', status: 'attention', code: 'superuser', params: { role: loginRole } });
  });

  it('an ordinary login: not superuser, no BYPASSRLS, NOINHERIT, owns nothing', async () => {
    const pool = poolAs(ROLE);
    try {
      const p = await read(pool);
      expect(p).toMatchObject({ role: ROLE, superuser: false, bypassRls: false, inherit: false });
      expect(p.tables.length).toBe(rlsTablesFor('postgres').length);
      expect(p.tables.filter((t) => t.ownedByLogin)).toEqual([]);
      expect(new Set(p.tables.map((t) => t.owner))).toEqual(new Set([loginRole]));
      const c = await dbIsolationPostureCheck({ dbIsolationPosture: () => readPgIsolationPosture(pool) });
      expect(c).toMatchObject({ status: 'info', code: 'observed', params: { role: ROLE, owned: 0, inherit: 0 } });
    } finally {
      await pool.end();
    }
  });

  it('an INHERIT member of the owning role counts as owning; a NOINHERIT member does not', async () => {
    const member = poolAs(MEMBER, { throwawaySchema: true });
    const noInherit = poolAs(ROLE, { throwawaySchema: true });
    try {
      const m = await read(member);
      expect(m).toMatchObject({ role: MEMBER, superuser: false, inherit: true });
      expect(m.tables).toEqual([{ table: 'run_budget', owner: OWNER, ownedByLogin: true, rowSecurity: false, forceRowSecurity: false, enforcePolicy: false, otherPolicies: 0, otherLogins: [ROLE] }]);
      const c = await dbIsolationPostureCheck({ dbIsolationPosture: () => readPgIsolationPosture(member) });
      expect(c).toMatchObject({ code: 'observed', params: { role: MEMBER, owned: 1, tables: 1, inherit: 1 } });
      // RLS-4: ROLE reaches the table through its OWNER membership, so it is an
      // "other" login for MEMBER (and MEMBER for ROLE, below).
      // The same membership without INHERIT gives no owner privileges until SET ROLE.
      const n = await read(noInherit);
      expect(n.tables).toEqual([{ table: 'run_budget', owner: OWNER, ownedByLogin: false, rowSecurity: false, forceRowSecurity: false, enforcePolicy: false, otherPolicies: 0, otherLogins: [MEMBER] }]);
    } finally {
      await member.end();
      await noInherit.end();
    }
  });

  it('a BYPASSRLS login is reported as attention: bypassrls', async () => {
    await live().admin.query(`ALTER ROLE ${ROLE} BYPASSRLS`);
    const pool = poolAs(ROLE);
    try {
      const c = await dbIsolationPostureCheck({ dbIsolationPosture: () => readPgIsolationPosture(pool) });
      expect(c).toMatchObject({ status: 'attention', code: 'bypassrls', params: { role: ROLE } });
    } finally {
      await pool.end();
      await live().admin.query(`ALTER ROLE ${ROLE} NOBYPASSRLS`);
    }
  });

  it('reads the RLS flags (ENABLE and FORCE) per table, on a throwaway table', async () => {
    const { admin: a } = live();
    await a.query(`ALTER TABLE ${SCHEMA}.run_budget ENABLE ROW LEVEL SECURITY`);
    const pool = poolAs(null, { throwawaySchema: true });
    try {
      const enabled = await read(pool);
      expect(enabled.tables.map((t) => [t.table, t.rowSecurity, t.forceRowSecurity])).toEqual([['run_budget', true, false]]);
      await a.query(`ALTER TABLE ${SCHEMA}.run_budget FORCE ROW LEVEL SECURITY`);
      const forced = await read(pool);
      expect(forced.tables.map((t) => [t.table, t.rowSecurity, t.forceRowSecurity])).toEqual([['run_budget', true, true]]);
    } finally {
      await pool.end();
    }
  });
});
