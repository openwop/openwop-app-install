/**
 * ADR 1163 — the migration lock on a REAL Postgres server.
 *
 * `adr1163-migration-lock.test.ts` proves the runner's logic on pg-mem, which
 * has no advisory locks, so its two-boot case uses a lock table written in the
 * test. This file is the half that only a real server can show: that
 * `pg_try_advisory_lock` really excludes a second session, that the lock dies
 * with its connection, and that two real boots apply each step once.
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
  applyMigrationsLocked,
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
