/**
 * ADR 1163 — the migration lock on a REAL Postgres server.
 *
 * `adr1163-migration-lock.test.ts` proves the runner's logic on pg-mem, which
 * has no advisory locks, so its two-boot case uses a lock table written in the
 * test. This file is the half that only a real server can show: that
 * `pg_try_advisory_lock` really excludes a second session, that the lock dies
 * with its connection, and that two real boots apply each step once.
 *
 * The next block is ADR 1169 F6's contract grant on the same real server, and
 * the last is ADR 1374: steps after a skipped contract run, a declared dependent
 * waits, and a fresh install ends at the same schema as an upgraded one.
 *
 * Runs against `OPENWOP_PG_TEST_DSN`, else a `postgres:15-alpine` testcontainer
 * when Docker is reachable (`npm run ci:full`), else skips — as the other
 * `*-postgres-live` files do in `npm run ci`.
 *
 * Witnessed 2026-11-26 on PostgreSQL 15.20 via `OPENWOP_PG_TEST_DSN`: 3 of 3 pass.
 * Sabotage on the same server: dropping the lock from `applyMigrationsLocked`
 * reds case 3 (both boots run step 1; the second fails on "already exists").
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execSync } from 'node:child_process';
import { Client } from 'pg';
import {
  applyMigrations,
  applyMigrationsLocked,
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  withAdvisoryLock,
  SCHEMA_MIGRATION_LOCK_ID,
  type Queryable,
} from '../src/storage/postgres/schema.js';
import { MigrationLockTimeoutError } from '../src/storage/storage.js';

function dockerReachable(): boolean {
  if (process.env.OPENWOP_SKIP_TESTCONTAINERS === '1') return false;
  try {
    execSync('docker info', { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

const envDsn = process.env.OPENWOP_PG_TEST_DSN;
const canRun = Boolean(envDsn) || dockerReachable();
type Step = (client: Queryable) => Promise<void>;

describe.skipIf(!canRun)('ADR 1163 — migration lock (real Postgres)', () => {
  let dsn = '';
  let stop: (() => Promise<void>) | null = null;
  const schema = `adr1163_${Date.now().toString(36)}`;
  const clients: Client[] = [];

  async function session(): Promise<Client> {
    const c = new Client({ connectionString: dsn });
    await c.connect();
    await c.query(`SET search_path TO ${schema}`);
    clients.push(c);
    return c;
  }

  beforeAll(async () => {
    if (envDsn) {
      dsn = envDsn;
    } else {
      const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
      const container = await new PostgreSqlContainer('postgres:15-alpine').start();
      dsn = container.getConnectionUri();
      stop = async () => { await container.stop(); };
    }
    const admin = new Client({ connectionString: dsn });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.end();
  }, 120_000);

  afterAll(async () => {
    for (const c of clients) await c.end().catch(() => { /* already closed */ });
    if (dsn) {
      const admin = new Client({ connectionString: dsn });
      await admin.connect();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
    if (stop) await stop();
  });

  it('1. a second session cannot take the lock while the first holds it', async () => {
    const a = await session();
    const b = await session();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const held = withAdvisoryLock(a as unknown as Queryable, SCHEMA_MIGRATION_LOCK_ID, () => gate);
    // Give A time to acquire.
    await new Promise((r) => setTimeout(r, 100));
    let ran = false;
    await expect(
      withAdvisoryLock(b as unknown as Queryable, SCHEMA_MIGRATION_LOCK_ID, async () => { ran = true; }, { timeoutMs: 300, pollMs: 50 }),
    ).rejects.toBeInstanceOf(MigrationLockTimeoutError);
    expect(ran).toBe(false);
    release();
    await held;
    // Released: B can take it now.
    await withAdvisoryLock(b as unknown as Queryable, SCHEMA_MIGRATION_LOCK_ID, async () => { ran = true; }, { timeoutMs: 2000, pollMs: 50 });
    expect(ran).toBe(true);
  });

  it('2. the lock dies with its connection (a crashed holder cannot strand it)', async () => {
    const a = await session();
    const b = await session();
    const never = new Promise<void>(() => { /* the holder "crashes" below */ });
    void withAdvisoryLock(a as unknown as Queryable, SCHEMA_MIGRATION_LOCK_ID, () => never).catch(() => { /* connection ended */ });
    await new Promise((r) => setTimeout(r, 100));
    await a.end();
    let ran = false;
    await withAdvisoryLock(b as unknown as Queryable, SCHEMA_MIGRATION_LOCK_ID, async () => { ran = true; }, { timeoutMs: 5000, pollMs: 50 });
    expect(ran).toBe(true);
  });

  it('3. two real boots apply each step exactly once, and a failed step rolls its DDL back', async () => {
    const a = await session();
    const b = await session();
    const ran: number[] = [];
    const steps: Record<number, Step> = {
      // NOT re-runnable: a second execution throws "already exists".
      1: async (c) => { ran.push(1); await c.query(`CREATE TABLE live_once1 (id INT)`); await c.query(`SELECT pg_sleep(0.2)`); },
      2: async (c) => { ran.push(2); await c.query(`CREATE TABLE live_once2 (id INT)`); },
    };
    const [ra, rb] = await Promise.all([
      applyMigrationsLocked(a as unknown as Queryable, { pollMs: 20 }, steps),
      applyMigrationsLocked(b as unknown as Queryable, { pollMs: 20 }, steps),
    ]);
    expect(ran).toEqual([1, 2]);
    expect([ra.applied.length, rb.applied.length].sort()).toEqual([0, 2]);

    const failing: Record<number, Step> = {
      ...steps,
      3: async (c) => { await c.query(`CREATE TABLE live_rolled_back (id INT)`); throw new Error('boom'); },
    };
    await expect(applyMigrationsLocked(a as unknown as Queryable, { pollMs: 20 }, failing)).rejects.toThrow(/v3 failed and was rolled back/);
    const exists = await a.query<{ t: string | null }>(`SELECT to_regclass('${schema}.live_rolled_back')::text AS t`);
    expect(exists.rows[0]?.t).toBeNull();
    const v = await a.query<{ version: number }>(`SELECT version FROM __schema_version WHERE id = 1`);
    expect(v.rows[0]?.version).toBe(2);
  });
});

// ── ADR 1169 F6, decision 2026-12-20 — the contract grant on a real server (folded in here: same entry point) ──
/*
 * ADR 1169 F6, decision 2026-12-20 — the contract grant on a REAL Postgres.
 *
 * the ADR 1169 F6 block of `adr1163-migration-lock.test.ts` proves the runner's logic on pg-mem. This is
 * the ADR 1008 case on a real server through the production entry point
 * (`applyMigrationsLocked`, advisory lock and all): a boot granted 60 stops at
 * 60 with `envelope_correlations` (and its index) still in place; the next boot,
 * granted 61, drops it; a boot with no grant from a fresh schema runs all of it.
 *
 * Kills: backend/typescript/src/storage/postgres/schema.ts — drop the grant from `applyMigrationsLocked`'s call into `applyMigrations` and the production entry point runs every contract regardless of `OPENWOP_PG_CONTRACT_GRANT`; this file turns red (on a real server) and the pg-mem file, which calls `applyMigrations` directly, does not.
 *
 * Runs against `OPENWOP_PG_TEST_DSN`, else a `postgres:15-alpine` testcontainer
 * when Docker is reachable, else skips — as the other `*-postgres-live` files do.
 */
describe.skipIf(!canRun)('ADR 1169 F6 — the contract grant (real Postgres)', () => {
  let dsn = '';
  let stop: (() => Promise<void>) | null = null;
  const stamp = Date.now().toString(36);
  const schemas = [`adr1169a_${stamp}`, `adr1169b_${stamp}`];
  const clients: Client[] = [];

  async function session(schema: string): Promise<Client> {
    const c = new Client({ connectionString: dsn });
    await c.connect();
    await c.query(`SET search_path TO ${schema}`);
    clients.push(c);
    return c;
  }
  const tableThere = async (c: Client, schema: string): Promise<boolean> =>
    (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'envelope_correlations'`, [schema])).rows[0]?.n === 1;
  const version = async (c: Client): Promise<number> =>
    Number((await c.query<{ version: number }>(`SELECT version FROM __schema_version WHERE id = 1`)).rows[0]?.version);

  beforeAll(async () => {
    if (envDsn) {
      dsn = envDsn;
    } else {
      const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
      const container = await new PostgreSqlContainer('postgres:15-alpine').start();
      dsn = container.getConnectionUri();
      stop = async () => { await container.stop(); };
    }
    const admin = new Client({ connectionString: dsn });
    await admin.connect();
    for (const s of schemas) await admin.query(`CREATE SCHEMA ${s}`);
    await admin.end();
  }, 120_000);

  afterAll(async () => {
    for (const c of clients) await c.end().catch(() => { /* already closed */ });
    if (dsn) {
      const admin = new Client({ connectionString: dsn });
      await admin.connect();
      for (const s of schemas) await admin.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
      await admin.end();
    }
    if (stop) await stop();
  }, 60_000);

  it('grant 60 skips the DROP, still runs 62+ and keeps the table; the next boot, granted 61, runs ONLY the drop (ADR 1374)', async () => {
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(62);
    const c = await session(schemas[0]!);
    const first = await applyMigrationsLocked(c, { contractGrant: 60 });
    expect(first.from).toBe(0);
    // pg 66 (MSG-2's CHECK) is a contract too, so grant 60 holds it as well; 65 is the highest step run.
    expect(first.to).toBe(65);
    expect(first.deferred).toEqual({ version: 61, expands: 60 });
    expect(first.pending.map((p) => p.version)).toEqual([61, 66, 67]);
    expect(first.applied).not.toContain(61);
    expect(first.applied).toContain(65);
    expect(await version(c)).toBe(65);
    expect(await tableThere(c, schemas[0]!)).toBe(true);
    // The same grant again: nothing runs.
    const again = await applyMigrationsLocked(c, { contractGrant: 60 });
    expect(again.applied).toEqual([]);
    expect(again.deferred).toEqual({ version: 61, expands: 60 });
    const second = await applyMigrationsLocked(c, { contractGrant: LATEST_SCHEMA_VERSION });
    expect(second.from).toBe(65);
    expect(second.applied).toEqual([61, 66, 67]);
    expect(second.deferred).toBeNull();
    expect(await version(c)).toBe(LATEST_SCHEMA_VERSION);
    expect(await tableThere(c, schemas[0]!)).toBe(false);
  }, 120_000);

  it('no grant (the default) runs every step, the contract included', async () => {
    const c = await session(schemas[1]!);
    const out = await applyMigrationsLocked(c);
    expect(out.to).toBe(LATEST_SCHEMA_VERSION);
    expect(out.deferred).toBeNull();
    expect(await tableThere(c, schemas[1]!)).toBe(false);
  }, 120_000);
});

// ── ADR 1374 — expands past a deferred contract, on a real server ─────────────
/*
 * ADR 1374 — the runner SKIPS an ungranted contract and runs the steps after it.
 *
 * The pg-mem half (`adr1163-migration-lock.test.ts`) proves the bookkeeping. This
 * is what only a real catalog can show: that the database an upgrade leaves
 * (grant 60: 1–60, 62+, then 61 on a later boot) is the SAME schema a fresh
 * install leaves (1..LATEST in order), compared on the real `MIGRATIONS` through
 * the production entry point; that an older runner's contiguous row is upgraded
 * in place; and that a declared dependent waits for its contract on a real server.
 *
 * Kills: backend/typescript/src/storage/postgres/schema.ts — put back the pre-ADR-1374 `break` at the first ungranted contract and the upgraded schema at grant 60 lacks every index and column of pg 62+ (case 1 reds before the grant), which the pg-mem file shows only on injected steps.
 */
describe.skipIf(!canRun)('ADR 1374 — expands past a deferred contract (real Postgres)', () => {
  let dsn = '';
  let stop: (() => Promise<void>) | null = null;
  const stamp = Date.now().toString(36);
  const schemas = [`adr1374f_${stamp}`, `adr1374u_${stamp}`, `adr1374o_${stamp}`, `adr1374d_${stamp}`];
  const clients: Client[] = [];

  async function session(schema: string): Promise<Client> {
    const c = new Client({ connectionString: dsn });
    await c.connect();
    await c.query(`SET search_path TO ${schema}`);
    clients.push(c);
    return c;
  }
  /** Every column, index and constraint in `schema`, with the schema name removed. */
  async function catalog(c: Client, schema: string): Promise<string[]> {
    const cols = await c.query<{ x: string }>(
      `SELECT table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '') AS x
         FROM information_schema.columns WHERE table_schema = $1 AND table_name <> '__schema_version'`, [schema]);
    const idx = await c.query<{ x: string }>(`SELECT replace(indexdef, $1 || '.', '') AS x FROM pg_indexes WHERE schemaname = $1`, [schema]);
    const con = await c.query<{ x: string }>(
      `SELECT rel.relname || ' ' || con.conname || ' ' || replace(pg_get_constraintdef(con.oid), $1 || '.', '') AS x
         FROM pg_constraint con JOIN pg_class rel ON rel.oid = con.conrelid JOIN pg_namespace n ON n.oid = rel.relnamespace
        WHERE n.nspname = $1 AND rel.relname <> '__schema_version'`, [schema]);
    return [...cols.rows, ...idx.rows, ...con.rows].map((r) => r.x).sort();
  }
  const row = async (c: Client) =>
    (await c.query<{ version: number; deferred_versions: string }>(`SELECT version, deferred_versions FROM __schema_version WHERE id = 1`)).rows[0];

  beforeAll(async () => {
    if (envDsn) {
      dsn = envDsn;
    } else {
      const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
      const container = await new PostgreSqlContainer('postgres:15-alpine').start();
      dsn = container.getConnectionUri();
      stop = async () => { await container.stop(); };
    }
    const admin = new Client({ connectionString: dsn });
    await admin.connect();
    for (const s of schemas) await admin.query(`CREATE SCHEMA ${s}`);
    await admin.end();
  }, 120_000);

  afterAll(async () => {
    for (const c of clients) await c.end().catch(() => { /* already closed */ });
    if (dsn) {
      const admin = new Client({ connectionString: dsn });
      await admin.connect();
      for (const s of schemas) await admin.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
      await admin.end();
    }
    if (stop) await stop();
  }, 60_000);

  it('1. upgrade under grant 60 (61 skipped, 62+ run, then 61 granted) ends at the SAME schema as a fresh install', async () => {
    const fresh = await session(schemas[0]!);
    await applyMigrationsLocked(fresh);
    const up = await session(schemas[1]!);
    const first = await applyMigrationsLocked(up, { contractGrant: 60 });
    expect(first.pending.map((p) => p.version)).toEqual([61, 66, 67]);
    expect(await row(up)).toEqual({ version: 65, deferred_versions: '61,66,67' });
    // The steps after the contract really ran: pg 64's index exists before 61 does.
    const idx = await up.query(`SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = 'idx_runs_completed'`, [schemas[1]]);
    expect(idx.rowCount).toBe(1);
    const second = await applyMigrationsLocked(up, { contractGrant: 'all' });
    expect(second.applied).toEqual([61, 66, 67]);
    expect(await row(up)).toEqual({ version: LATEST_SCHEMA_VERSION, deferred_versions: '' });
    expect(await row(fresh)).toEqual({ version: LATEST_SCHEMA_VERSION, deferred_versions: '' });
    const a = await catalog(fresh, schemas[0]!);
    expect(a.length).toBeGreaterThan(100);
    expect(await catalog(up, schemas[1]!)).toEqual(a);
  }, 240_000);

  it('2. a database an older runner left contiguous at 60 (no deferred_versions column) is upgraded in place', async () => {
    const c = await session(schemas[2]!);
    // Bring it to 60 the way a pre-ADR-1374 runner did: the real steps, one stamp, no new column.
    await c.query(`CREATE TABLE __schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, applied_at TIMESTAMPTZ NOT NULL)`);
    for (let v = 1; v <= 60; v++) await MIGRATIONS[v]!(c as unknown as Queryable);
    await c.query(`INSERT INTO __schema_version (id, version, applied_at) VALUES (1, 60, NOW())`);
    const out = await applyMigrationsLocked(c, { contractGrant: 60 });
    expect(out.from).toBe(60);
    expect(out.applied).toEqual([62, 63, 64, 65]);
    expect(await row(c)).toEqual({ version: 65, deferred_versions: '61,66,67' });
    // An older binary's own stamp still works on the widened row.
    await c.query(`UPDATE __schema_version SET version = $1, applied_at = NOW() WHERE id = 1`, [65]);
    expect((await row(c))?.deferred_versions).toBe('61,66,67');
  }, 240_000);

  it('3. a declared dependent waits for its contract on a real server, then both run in order', async () => {
    const c = await session(schemas[3]!);
    const ran: number[] = [];
    const steps: Record<number, Step> = {
      1: async (q) => { ran.push(1); await q.query(`CREATE TABLE d1 (id INT, legacy TEXT)`); },
      2: async (q) => { ran.push(2); await q.query(`ALTER TABLE d1 DROP COLUMN legacy`); },
      // Reuses the dropped name: only correct AFTER 2.
      3: async (q) => { ran.push(3); await q.query(`ALTER TABLE d1 ADD COLUMN legacy INTEGER NOT NULL DEFAULT 0`); },
      4: async (q) => { ran.push(4); await q.query(`CREATE TABLE d4 (id INT)`); },
    };
    const opts = { contracts: { 2: { expands: 1 } }, after: { 3: [2] } };
    const first = await applyMigrations(c as unknown as Queryable, steps, { ...opts, contractGrant: 1 });
    expect(first.applied).toEqual([1, 4]);
    expect(first.pending.map((p) => [p.version, p.reason])).toEqual([[2, 'contract-not-granted'], [3, 'after-pending']]);
    const t = await c.query<{ data_type: string }>(`SELECT data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'd1' AND column_name = 'legacy'`, [schemas[3]]);
    expect(t.rows[0]?.data_type).toBe('text');
    const second = await applyMigrations(c as unknown as Queryable, steps, { ...opts, contractGrant: 'all' });
    expect(second.applied).toEqual([2, 3]);
    expect(ran).toEqual([1, 4, 2, 3]);
    const t2 = await c.query<{ data_type: string }>(`SELECT data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'd1' AND column_name = 'legacy'`, [schemas[3]]);
    expect(t2.rows[0]?.data_type).toBe('integer');
    expect(await row(c)).toEqual({ version: 4, deferred_versions: '' });
  }, 120_000);
});
