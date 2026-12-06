/**
 * ADR 1185 ISO-11 — what does database-enforced tenant isolation cost?
 *
 * Shared by the CLI (`scripts/bench-rls-cost.mjs`, the full run whose numbers
 * ADR 1185 records) and the live test (`backend/typescript/test/
 * adr1185-rls-cost-postgres-live.test.ts`, a tiny run plus the correctness
 * checks the model depends on). Both run THIS code, so the ADR's numbers and
 * the test's claims cannot come from two different benchmarks.
 *
 * Everything lives in a scratch schema and two scratch roles whose names carry
 * a per-run random suffix (`rls_bench_<hex>`, `rls_bench_app_<hex>`,
 * `rls_bench_host_<hex>`). Roles are cluster-wide, and several worktrees share
 * one local Postgres, so a fixed name let one run's setup or teardown drop
 * another run's roles mid-measurement. A run only ever drops the names it
 * created. It never touches an app table, and `setup()` refuses (before it
 * connects) a database whose name does not start with `SCRATCH_DB_PREFIX`.
 * The caller passes the `pg` module in (`Pool`, `Client`), because the root
 * `scripts/` folder has no node_modules of its own.
 *
 * Modes (each one a closed loop of `concurrency` workers on ONE pool of
 * `poolMax` connections, the production shape):
 *   bare     today: `pool.query(sql)`, one round trip, autocommit.
 *   txn      checkout; BEGIN; set_config('app.tenant_id',$1,true); query;
 *            COMMIT; release. Four round trips, no policy (the ISO-5 cost alone).
 *   rls      txn against a copy of the table with a policy, ENABLE + FORCE row
 *            level security, queried by the (non-superuser) table owner.
 *   shared   rls, but the policy also admits host-global rows (tenant_id NULL).
 *   shadow   txn against a copy whose policy is LOG-ONLY: it admits every row
 *            and RAISE LOGs each row whose tenant differs from the set one
 *            (the ISO-6/ISO-7 shadow check, measured for its per-row cost).
 *   sess     checkout; set_config('app.tenant_id',$1,false); query; release.
 *            Two round trips, the setting stays on the session (the cheaper,
 *            riskier ISO-5 shape this ADR weighs and rejects).
 *
 * Every mode runs the SAME SQL text against its table. The app-layer
 * `tenant_id = $n` predicate stays in the list query (ISO-6 adds policies; it
 * does not delete the app filter), so the only difference between rls and txn
 * is the policy itself.
 */

import { randomBytes } from 'node:crypto';

/** A database this bench may create a schema and roles in must be named like this. */
export const SCRATCH_DB_PREFIX = 'openwop_rls';
export const SCHEMA_PREFIX = 'rls_bench_';
export const APP_ROLE_PREFIX = 'rls_bench_app_';
export const HOST_ROLE_PREFIX = 'rls_bench_host_';
export const MODES = ['bare', 'txn', 'rls', 'shared', 'shadow', 'sess'];

const TABLE = { bare: 'runs_plain', txn: 'runs_plain', rls: 'runs_rls', shared: 'runs_shared', shadow: 'runs_shadow', sess: 'runs_rls' };
const ROUND_TRIPS = { bare: 1, txn: 4, rls: 4, shared: 4, shadow: 4, sess: 2 };

/**
 * A precondition the bench will not run without. `code` is one of
 * `not_scratch_database`, `not_superuser`, `pglite`. Callers that share a DSN
 * with other tests (the live test) skip on it; the CLI exits on it.
 */
export class RlsBenchRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RlsBenchRefusal';
    this.code = code;
  }
}

export function databaseName(dsn) {
  return decodeURIComponent(new URL(dsn).pathname.replace(/^\//, ''));
}

/** Fresh names for one run. Lowercase hex, so they need no quoting. */
export function runNames() {
  const s = randomBytes(5).toString('hex');
  return { suffix: s, schema: `${SCHEMA_PREFIX}${s}`, appRole: `${APP_ROLE_PREFIX}${s}`, hostRole: `${HOST_ROLE_PREFIX}${s}` };
}

function assertScratchDatabase(dsn) {
  const db = databaseName(dsn);
  if (!db.startsWith(SCRATCH_DB_PREFIX)) {
    throw new RlsBenchRefusal('not_scratch_database',
      `refusing: database "${db}" does not start with "${SCRATCH_DB_PREFIX}" (this bench creates and drops a schema and roles; use a scratch database such as ${SCRATCH_DB_PREFIX}_bench)`);
  }
}

/**
 * Can this DSN run the bench? Checks, in order and without changing anything:
 * the database name (before connecting), PGlite (its single-user socket server
 * cannot log in as a second role), and superuser (it creates roles).
 * Returns `{ ok: true }` or `{ ok: false, code, reason }`.
 */
export async function probe(pg, dsn, { allowAnyDatabase = false } = {}) {
  try {
    if (!allowAnyDatabase) assertScratchDatabase(dsn);
    const c = new pg.Client({ connectionString: dsn });
    await c.connect();
    try {
      await assertCapableServer(c);
    } finally {
      await c.end();
    }
    return { ok: true };
  } catch (e) {
    if (e instanceof RlsBenchRefusal) return { ok: false, code: e.code, reason: e.message };
    throw e;
  }
}

async function assertCapableServer(client) {
  const v = String((await client.query('SELECT version() AS v')).rows[0]?.v ?? '');
  if (/emscripten|wasm/i.test(v)) {
    throw new RlsBenchRefusal('pglite', `refusing: the server is PGlite (${v}); the bench logs in as a second role, which PGlite cannot do`);
  }
  const su = await client.query(`SELECT rolsuper FROM pg_roles WHERE rolname = current_user`);
  if (!su.rows[0]?.rolsuper) {
    throw new RlsBenchRefusal('not_superuser', 'refusing: the DSN is not a superuser (the bench creates roles and a scratch schema)');
  }
}

async function dropRun(admin, names) {
  await admin.query(`DROP SCHEMA IF EXISTS ${names.schema} CASCADE`);
  for (const r of [names.appRole, names.hostRole]) {
    await admin.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${r}') THEN
        EXECUTE 'DROP OWNED BY ${r}'; EXECUTE 'DROP ROLE ${r}';
      END IF; END $$`);
  }
}

function roleDsn(dsn, role, password) {
  const u = new URL(dsn);
  u.username = role;
  u.password = password;
  return u.toString();
}

function quantile(sorted, q) {
  if (sorted.length === 0) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[i];
}

function round(n, d = 3) {
  return n === null || n === undefined ? null : Math.round(n * 10 ** d) / 10 ** d;
}

/**
 * Build the scratch schema: three identical copies of a runs-shaped table, the
 * two roles, the policies. `nullFraction` of the rows are host-global
 * (tenant_id NULL) so the `shared` policy has something to admit.
 */
export async function setup(pg, dsn, { rows = 100_000, tenants = 200, nullFraction = 0.01, allowAnyDatabase = false } = {}) {
  // The name guard runs before any connection, so a wrong DSN changes nothing.
  if (!allowAnyDatabase) assertScratchDatabase(dsn);
  const names = runNames();
  const SCHEMA = names.schema;
  const APP_ROLE = names.appRole;
  const HOST_ROLE = names.hostRole;
  const password = `rlsbench_${randomBytes(12).toString('hex')}`;
  const admin = new pg.Client({ connectionString: dsn });
  await admin.connect();
  let created = false;
  try {
    await assertCapableServer(admin);
    created = true;
    // The app role is an ordinary LOGIN role that OWNS the tables (the usual
    // operator shape before ADR 1185's owner-role correction, and the shape
    // whose FORCE behaviour ISO-12 rests on). The host role has no BYPASSRLS
    // attribute: its access comes from a policy written TO it, which is
    // portable to managed Postgres where BYPASSRLS may not be grantable. The
    // app role may SET ROLE to it, which is how a host job leaves tenant scope
    // explicitly. The app role MUST be NOINHERIT: a policy written TO a role
    // also applies to every role that inherits its privileges, so an inheriting
    // member would get the host policy's USING (true) on every query and RLS
    // would admit everything (measured: the first run of this bench did that).
    await admin.query(`CREATE ROLE ${APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT PASSWORD '${password}'`);
    await admin.query(`CREATE ROLE ${HOST_ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    await admin.query(`GRANT ${HOST_ROLE} TO ${APP_ROLE}`);
    await admin.query(`CREATE SCHEMA ${SCHEMA} AUTHORIZATION ${APP_ROLE}`);
    await admin.query(`GRANT USAGE ON SCHEMA ${SCHEMA} TO ${HOST_ROLE}`);
  } catch (e) {
    if (created) await dropRun(admin, names).catch(() => {});
    await admin.end();
    throw e;
  }
  await admin.end();

  try {
    const app = new pg.Client({ connectionString: roleDsn(dsn, APP_ROLE, password) });
    await app.connect();
    try {
      await app.query(`
        CREATE TABLE ${SCHEMA}.runs_plain (
          run_id TEXT PRIMARY KEY,
          workflow_id TEXT NOT NULL,
          tenant_id TEXT,
          status TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL,
          metadata JSONB
        )`);
      await app.query(`
        INSERT INTO ${SCHEMA}.runs_plain
        SELECT 'run-' || g,
               'wf-' || (g % 37),
               CASE WHEN random() < $3 THEN NULL ELSE 't-' || (g % $2) END,
               (ARRAY['completed','running','failed','waiting'])[1 + (g % 4)],
               now() - (g || ' seconds')::interval,
               jsonb_build_object('source', 'bench', 'attempt', g % 5, 'label', repeat('x', 120))
        FROM generate_series(1, $1) AS g`, [rows, tenants, nullFraction]);
      for (const t of ['runs_rls', 'runs_shared', 'runs_shadow']) {
        await app.query(`CREATE TABLE ${SCHEMA}.${t} (LIKE ${SCHEMA}.runs_plain INCLUDING ALL)`);
        await app.query(`INSERT INTO ${SCHEMA}.${t} SELECT * FROM ${SCHEMA}.runs_plain`);
      }
      for (const t of ['runs_plain', 'runs_rls', 'runs_shared', 'runs_shadow']) {
        await app.query(`CREATE INDEX ${t}_tenant_recency ON ${SCHEMA}.${t} (tenant_id, created_at DESC)`);
        await app.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${SCHEMA}.${t} TO ${HOST_ROLE}`);
      }
      // NULLIF: once a SET LOCAL ends, current_setting(..., true) returns '' (not
      // NULL) for the rest of that session. '' matches no tenant, but NULLIF keeps
      // the intent explicit and makes "no tenant set" one value.
      const tenantExpr = `NULLIF(current_setting('app.tenant_id', true), '')`;
      await app.query(`ALTER TABLE ${SCHEMA}.runs_rls ENABLE ROW LEVEL SECURITY`);
      await app.query(`ALTER TABLE ${SCHEMA}.runs_rls FORCE ROW LEVEL SECURITY`);
      await app.query(`CREATE POLICY tenant_rows ON ${SCHEMA}.runs_rls TO ${APP_ROLE}
        USING (tenant_id = ${tenantExpr}) WITH CHECK (tenant_id = ${tenantExpr})`);
      await app.query(`CREATE POLICY host_all ON ${SCHEMA}.runs_rls TO ${HOST_ROLE} USING (true) WITH CHECK (true)`);
      await app.query(`ALTER TABLE ${SCHEMA}.runs_shared ENABLE ROW LEVEL SECURITY`);
      await app.query(`ALTER TABLE ${SCHEMA}.runs_shared FORCE ROW LEVEL SECURITY`);
      // Host-global rows are readable by every tenant, never writable by one.
      await app.query(`CREATE POLICY tenant_read ON ${SCHEMA}.runs_shared FOR SELECT TO ${APP_ROLE}
        USING (tenant_id = ${tenantExpr} OR tenant_id IS NULL)`);
      await app.query(`CREATE POLICY tenant_write ON ${SCHEMA}.runs_shared FOR ALL TO ${APP_ROLE}
        USING (tenant_id = ${tenantExpr}) WITH CHECK (tenant_id = ${tenantExpr})`);
      await app.query(`CREATE POLICY host_all ON ${SCHEMA}.runs_shared TO ${HOST_ROLE} USING (true) WITH CHECK (true)`);
      // Log-only shadow: the policy admits every row and logs each one the
      // enforcing policy would have refused. Postgres has no audit mode for RLS,
      // so the shadow phase is a policy whose predicate is always true.
      await app.query(`CREATE FUNCTION ${SCHEMA}.shadow_check(row_tenant TEXT) RETURNS BOOLEAN
        LANGUAGE plpgsql STABLE AS $f$
        DECLARE cur TEXT := NULLIF(current_setting('app.tenant_id', true), '');
        BEGIN
          IF cur IS NULL OR row_tenant IS DISTINCT FROM cur THEN
            RAISE LOG 'rls_shadow_violation row_tenant=% ctx_tenant=%', row_tenant, cur;
          END IF;
          RETURN true;
        END $f$`);
      await app.query(`ALTER TABLE ${SCHEMA}.runs_shadow ENABLE ROW LEVEL SECURITY`);
      await app.query(`ALTER TABLE ${SCHEMA}.runs_shadow FORCE ROW LEVEL SECURITY`);
      await app.query(`CREATE POLICY shadow ON ${SCHEMA}.runs_shadow TO ${APP_ROLE}
        USING (${SCHEMA}.shadow_check(tenant_id)) WITH CHECK (${SCHEMA}.shadow_check(tenant_id))`);
      await app.query(`CREATE POLICY host_all ON ${SCHEMA}.runs_shadow TO ${HOST_ROLE} USING (true) WITH CHECK (true)`);
      for (const t of ['runs_plain', 'runs_rls', 'runs_shared', 'runs_shadow']) await app.query(`ANALYZE ${SCHEMA}.${t}`);
    } finally {
      await app.end();
    }
  } catch (e) {
    await teardown(pg, dsn, { names }).catch(() => {});
    throw e;
  }
  return { appDsn: roleDsn(dsn, APP_ROLE, password), rows, tenants, names };
}

/** Drops exactly the schema and roles `setup()` created for this run. */
export async function teardown(pg, dsn, shape) {
  const admin = new pg.Client({ connectionString: dsn });
  await admin.connect();
  try {
    await dropRun(admin, shape.names);
  } finally {
    await admin.end();
  }
}

/** Tenant ids that own rows, and run ids per tenant, for the workload to pick from. */
function sample({ rows, tenants }) {
  const tenantIds = Array.from({ length: tenants }, (_, i) => `t-${i}`);
  // run-g belongs to t-(g % tenants) unless it drew NULL; the point read checks
  // ownership through the result, so a NULL draw is simply a not-found read.
  const runFor = (tenantIdx) => {
    const k = Math.floor(Math.random() * Math.floor(rows / tenants));
    const g = tenantIdx + k * tenants;
    return `run-${g === 0 ? tenants : g}`;
  };
  return { tenantIds, runFor };
}

const SQL = {
  point: (schema, t) => `SELECT run_id, workflow_id, tenant_id, status, created_at, metadata FROM ${schema}.${t} WHERE run_id = $1`,
  list: (schema, t) => `SELECT run_id, status, created_at FROM ${schema}.${t} WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50`,
};

async function oneOp(pool, schema, mode, workload, tenant, runId, hold) {
  const sql = SQL[workload](schema, TABLE[mode]);
  const params = workload === 'point' ? [runId] : [tenant];
  if (mode === 'bare') {
    await pool.query(sql, params);
    return;
  }
  const client = await pool.connect();
  const h0 = process.hrtime.bigint();
  let broken = false;
  try {
    if (mode === 'sess') {
      await client.query(`SELECT set_config('app.tenant_id', $1, false)`, [tenant]);
      await client.query(sql, params);
    } else {
      await client.query('BEGIN');
      try {
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
        await client.query(sql, params);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => { broken = true; });
        throw e;
      }
    }
  } finally {
    hold.push(Number(process.hrtime.bigint() - h0) / 1e6);
    client.release(broken);
  }
}

/**
 * One cell: `concurrency` closed-loop workers for `durationMs` on a fresh pool
 * of `poolMax`. Latency is measured from the caller's side, so it INCLUDES the
 * wait for a pool connection — which is the cost ISO-11 is asking about.
 */
export async function runCell(pg, appDsn, shape, { mode, workload, concurrency, poolMax = 4, durationMs = 3000, warmupMs = 300, connectionTimeoutMillis = 10_000 }) {
  const pool = new pg.Pool({ connectionString: appDsn, max: poolMax, idleTimeoutMillis: 30_000, connectionTimeoutMillis });
  const { tenantIds, runFor } = sample(shape);
  const lat = [];
  const hold = [];
  let errors = 0;
  let firstError = null;
  let maxWaiting = 0;
  let maxTotal = 0;
  const sampler = setInterval(() => {
    maxWaiting = Math.max(maxWaiting, pool.waitingCount);
    maxTotal = Math.max(maxTotal, pool.totalCount);
  }, 5);
  try {
    const run = async (untilNs, record) => {
      while (process.hrtime.bigint() < untilNs) {
        const ti = Math.floor(Math.random() * tenantIds.length);
        const t0 = process.hrtime.bigint();
        try {
          await oneOp(pool, shape.names.schema, mode, workload, tenantIds[ti], runFor(ti), record ? hold : []);
          if (record) lat.push(Number(process.hrtime.bigint() - t0) / 1e6);
        } catch (e) {
          if (record) { errors += 1; firstError ??= String(e && e.message ? e.message : e); }
        }
      }
    };
    const warmUntil = process.hrtime.bigint() + BigInt(warmupMs) * 1_000_000n;
    await Promise.all(Array.from({ length: concurrency }, () => run(warmUntil, false)));
    const t0 = process.hrtime.bigint();
    const until = t0 + BigInt(durationMs) * 1_000_000n;
    await Promise.all(Array.from({ length: concurrency }, () => run(until, true)));
    const elapsedS = Number(process.hrtime.bigint() - t0) / 1e9;
    lat.sort((a, b) => a - b);
    hold.sort((a, b) => a - b);
    return {
      mode, workload, concurrency, poolMax,
      roundTrips: ROUND_TRIPS[mode],
      ops: lat.length,
      opsPerSec: round(lat.length / elapsedS, 1),
      p50: round(quantile(lat, 0.5)), p95: round(quantile(lat, 0.95)), p99: round(quantile(lat, 0.99)),
      holdP50: round(quantile(hold, 0.5)), holdP95: round(quantile(hold, 0.95)),
      errors, firstError, maxWaiting, maxTotal,
    };
  } finally {
    clearInterval(sampler);
    await pool.end();
  }
}

/** Median latency of `SELECT 1` on one connection: the local round-trip floor. */
export async function roundTripFloor(pg, appDsn, n = 2000) {
  const c = new pg.Client({ connectionString: appDsn });
  await c.connect();
  try {
    const lat = [];
    for (let i = 0; i < n; i += 1) {
      const t0 = process.hrtime.bigint();
      await c.query('SELECT 1');
      lat.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
    lat.sort((a, b) => a - b);
    return { p50: round(quantile(lat, 0.5), 4), p95: round(quantile(lat, 0.95), 4) };
  } finally {
    await c.end();
  }
}

function planNodes(plan, out = []) {
  out.push(`${plan['Node Type']}${plan['Index Name'] ? `(${plan['Index Name']})` : ''}`);
  for (const p of plan.Plans ?? []) planNodes(p, out);
  return out;
}

/**
 * The facts the isolation model rests on, checked on the engine that runs it.
 * Each is a boolean the live test asserts and the CLI prints.
 */
export async function checkModel(pg, adminDsn, shape) {
  const { appDsn } = shape;
  const { schema: SCHEMA, appRole: APP_ROLE, hostRole: HOST_ROLE } = shape.names;
  const c = new pg.Client({ connectionString: appDsn });
  await c.connect();
  const out = {};
  const inTenant = async (tenant, fn) => {
    await c.query('BEGIN');
    try {
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
      return await fn();
    } finally {
      await c.query('ROLLBACK');
    }
  };
  try {
    const own = (await c.query(`SELECT current_user AS u, (SELECT tableowner FROM pg_tables WHERE schemaname=$1 AND tablename='runs_rls') AS o`, [SCHEMA])).rows[0];
    out.ownerIsQueryingRole = own.u === own.o;

    // No tenant set: the policy admits nothing, even for the owner (FORCE).
    out.noTenantSeesZero = Number((await c.query(`SELECT count(*)::int AS n FROM ${SCHEMA}.runs_rls`)).rows[0].n) === 0;

    // A deliberately unfiltered query sees only its own tenant (the A+ exit test).
    const distinct = await inTenant('t-1', async () => (await c.query(`SELECT count(DISTINCT tenant_id)::int AS d, count(*)::int AS n, min(tenant_id) AS t FROM ${SCHEMA}.runs_rls`)).rows[0]);
    out.unfilteredSeesOnlyOwnTenant = distinct.d === 1 && distinct.t === 't-1' && distinct.n > 0;

    // Tenant A reading tenant B's id gets not-found.
    const bRun = (await inTenant('t-2', async () => (await c.query(`SELECT run_id FROM ${SCHEMA}.runs_rls LIMIT 1`)).rows[0].run_id));
    out.crossTenantPointReadIsEmpty = (await inTenant('t-1', async () => (await c.query(`SELECT 1 FROM ${SCHEMA}.runs_rls WHERE run_id = $1`, [bRun])).rowCount)) === 0;

    // WITH CHECK refuses a write into another tenant.
    let refused = false;
    try {
      await inTenant('t-1', async () => c.query(`INSERT INTO ${SCHEMA}.runs_rls (run_id, workflow_id, tenant_id, status, created_at) VALUES ('x-cross','wf','t-2','running',now())`));
    } catch (e) { refused = e && e.code === '42501'; }
    out.crossTenantWriteRefused = refused;

    // SET LOCAL does not outlive its transaction on a pooled connection.
    await inTenant('t-1', async () => null);
    const after = (await c.query(`SELECT current_setting('app.tenant_id', true) AS v`)).rows[0].v;
    out.localSettingEmptyAfterCommit = after === '' || after === null;
    out.localSettingAfterCommitValue = after;
    out.noTenantAfterCommitSeesZero = Number((await c.query(`SELECT count(*)::int AS n FROM ${SCHEMA}.runs_rls`)).rows[0].n) === 0;

    // Session-level set_config DOES outlive the checkout: the hazard of `sess`.
    await c.query(`SELECT set_config('app.tenant_id', 't-3', false)`);
    out.sessionSettingLeaksAcrossCheckouts = (await c.query(`SELECT current_setting('app.tenant_id', true) AS v`)).rows[0].v === 't-3';
    await c.query(`RESET app.tenant_id`);

    // The host scope: SET LOCAL ROLE to the host role sees every row, NULL included.
    await c.query('BEGIN');
    try {
      await c.query(`SET LOCAL ROLE ${HOST_ROLE}`);
      const all = (await c.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE tenant_id IS NULL)::int AS g FROM ${SCHEMA}.runs_rls`)).rows[0];
      const total = (await c.query(`SELECT count(*)::int AS n FROM ${SCHEMA}.runs_plain`)).rows[0].n;
      out.hostRoleSeesAllRows = all.n === total && all.g > 0;
    } finally {
      await c.query('ROLLBACK');
    }
    out.hostRoleEndsWithTransaction = (await c.query(`SELECT current_user AS u`)).rows[0].u === APP_ROLE;

    // Shared policy: a tenant reads its own rows plus host-global ones, writes neither elsewhere.
    const shared = await inTenant('t-1', async () => (await c.query(`SELECT count(*) FILTER (WHERE tenant_id IS NULL)::int AS g, count(DISTINCT tenant_id)::int AS d FROM ${SCHEMA}.runs_shared`)).rows[0]);
    out.sharedPolicyAdmitsHostGlobalRead = shared.g > 0 && shared.d === 1;
    let sharedWriteRefused = false;
    try {
      await inTenant('t-1', async () => c.query(`UPDATE ${SCHEMA}.runs_shared SET status = 'x' WHERE tenant_id IS NULL`).then((r) => { if (r.rowCount === 0) sharedWriteRefused = true; }));
    } catch (e) { sharedWriteRefused = e && e.code === '42501'; }
    out.sharedPolicyRefusesHostGlobalWrite = sharedWriteRefused;

    // Log-only shadow: admits every row, and reports each would-be refusal.
    const notices = [];
    const onNotice = (n) => { if (String(n.message).startsWith('rls_shadow_violation')) notices.push(n.message); };
    c.on('notice', onNotice);
    await c.query(`SET client_min_messages = log`);
    try {
      const all = Number((await c.query(`SELECT count(*)::int AS n FROM ${SCHEMA}.runs_shadow WHERE tenant_id = 't-1'`)).rows[0].n);
      const unscoped = notices.length;
      notices.length = 0;
      await inTenant('t-1', async () => c.query(`SELECT run_id FROM ${SCHEMA}.runs_shadow WHERE tenant_id = 't-1'`));
      const scopedOwn = notices.length;
      notices.length = 0;
      await inTenant('t-1', async () => c.query(`SELECT run_id FROM ${SCHEMA}.runs_shadow WHERE tenant_id = 't-2'`));
      const scopedCross = notices.length;
      out.shadowAdmitsUnscopedRead = all > 0;
      out.shadowLogsUnscopedRows = unscoped === all;
      out.shadowSilentForOwnTenant = scopedOwn === 0;
      out.shadowLogsCrossTenantRows = scopedCross > 0;
    } finally {
      await c.query(`RESET client_min_messages`);
      c.off('notice', onNotice);
    }

    // Plans: the policy predicate must not cost the index.
    const plan = async (sql, params) => inTenant('t-1', async () => planNodes((await c.query(`EXPLAIN (FORMAT JSON) ${sql}`, params)).rows[0]['QUERY PLAN'][0].Plan));
    out.plans = {
      rlsList: await plan(SQL.list(SCHEMA, 'runs_rls'), ['t-1']),
      rlsListPolicyOnly: await plan(`SELECT run_id FROM ${SCHEMA}.runs_rls ORDER BY created_at DESC LIMIT 50`, []),
      rlsPoint: await plan(SQL.point(SCHEMA, 'runs_rls'), ['run-1']),
      sharedList: await plan(SQL.list(SCHEMA, 'runs_shared'), ['t-1']),
      sharedListPolicyOnly: await plan(`SELECT run_id FROM ${SCHEMA}.runs_shared ORDER BY created_at DESC LIMIT 50`, []),
      shadowList: await plan(SQL.list(SCHEMA, 'runs_shadow'), ['t-1']),
      shadowPoint: await plan(SQL.point(SCHEMA, 'runs_shadow'), ['run-1']),
    };
  } finally {
    await c.end();
  }

  // Without FORCE, the owner bypasses its own policies: why ISO-12 exists.
  const admin = new pg.Client({ connectionString: adminDsn });
  await admin.connect();
  try {
    await admin.query(`ALTER TABLE ${SCHEMA}.runs_rls NO FORCE ROW LEVEL SECURITY`);
    const c2 = new pg.Client({ connectionString: appDsn });
    await c2.connect();
    try {
      out.ownerWithoutForceBypasses = Number((await c2.query(`SELECT count(*)::int AS n FROM ${SCHEMA}.runs_rls`)).rows[0].n) > 0;
    } finally {
      await c2.end();
    }
  } finally {
    await admin.query(`ALTER TABLE ${SCHEMA}.runs_rls FORCE ROW LEVEL SECURITY`);
    await admin.end();
  }
  return out;
}
