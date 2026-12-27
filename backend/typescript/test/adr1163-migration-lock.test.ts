/**
 * ADR 1163 — schema and app migrations are serialised across instances, and
 * each step lands atomically with its version stamp.
 *
 * WHY THIS EXISTS. Before ADR 1163 neither runner took a lock, and both wrote
 * their version ONCE, after the last step. Two instances booting together both
 * ran every pending step; a crash between steps left the schema ahead of its
 * stamp, and the next boot re-ran steps that were not all re-runnable (Postgres
 * v21 / v22 / v34). The whole suite was green throughout, because every test
 * boots one process against an empty database.
 *
 * What is asserted here, and on what:
 *  - per-step stamping + rollback of a failing step: the REAL `applyMigrations`
 *    on pg-mem, with injected steps;
 *  - the lock protocol (`withAdvisoryLock`): the real function against a
 *    scripted client, including the timeout and the unlock-on-throw paths;
 *  - two concurrent boots apply each step ONCE: the real
 *    `applyMigrationsLocked` on one pg-mem database through two sessions that
 *    share a faithful advisory-lock table (pg-mem has no advisory locks);
 *  - `runAppMigrations`: the real runner on the real SQLite adapter;
 *  - ADR 1169 F6 (2026-12-20, at the end of the file): the contract grant —
 *    the runner stops before an ungranted contract.
 *
 * NOT covered here: Postgres's own advisory-lock semantics. That is the
 * `adr1163-migration-lock-postgres-live` file, which needs a real server.
 *
 * Red when: the per-step stamp moves back to the end (case 2, 3); the failing
 * step's stamp is written anyway (case 2); the lock is not taken or the version
 * is not re-read inside it (case 6, 8); the unlock leaves the `finally` (case 5);
 * the app-migration timeout stops failing open (case 10).
 */
import { describe, expect, it, vi } from 'vitest';
import { newDb } from 'pg-mem';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  applyMigrations,
  applyMigrationsLocked,
  contractGranted,
  parseContractGrant,
  withAdvisoryLock,
  LATEST_SCHEMA_VERSION,
  PG_CONTRACTS,
  MIGRATION_LOCK_CLASS,
  SCHEMA_MIGRATION_LOCK_ID,
  type Queryable,
} from '../src/storage/postgres/schema.js';
import { MigrationLockTimeoutError, type Storage } from '../src/storage/storage.js';
import { openStorage } from '../src/storage/index.js';
import { runAppMigrations, type AppMigration } from '../src/host/appMigrations.js';
import * as scriptGrant from '../../../scripts/lib/pg-contract-grant.mjs';
// @ts-expect-error — a plain .mjs deploy script with no type declarations
import { classifyEntry } from '../../../scripts/migration-guard.mjs';

type Step = (client: Queryable) => Promise<void>;

/**
 * pg-mem LIMIT, worked around HERE and not in production code: it rejects a
 * second `CREATE TABLE IF NOT EXISTS` for a table that already exists when the
 * statement carries constraints ("AST parts have not been read"), where real
 * Postgres answers with a NOTICE. Every boot issues exactly that statement for
 * `__schema_version`, so a second `applyMigrations` on one pg-mem database would
 * fail for a reason no real server has. This drops ONLY that repeat.
 */
function tolerateRepeatBootstrap(inner: Queryable, state: { bootstrapped: boolean }): Queryable {
  return {
    async query<R extends Record<string, unknown>>(text: string, p?: readonly unknown[]) {
      if (text.includes('CREATE TABLE IF NOT EXISTS __schema_version')) {
        if (state.bootstrapped) return { rows: [] as R[] };
        state.bootstrapped = true;
      }
      return inner.query<R>(text, p);
    },
  };
}

async function pgMemClient(): Promise<{ client: Queryable; end: () => Promise<void> }> {
  const db = newDb();
  const { Client } = db.adapters.createPg();
  const c = new Client();
  await c.connect();
  return { client: tolerateRepeatBootstrap(c as unknown as Queryable, { bootstrapped: false }), end: () => c.end() };
}

async function version(client: Queryable): Promise<number | null> {
  const r = await client.query<{ version: number }>(`SELECT version FROM __schema_version WHERE id = 1`);
  return r.rows[0]?.version ?? null;
}

describe('ADR 1163 — applyMigrations stamps each step atomically (pg-mem)', () => {
  it('1. a fresh database reaches the latest real schema version', async () => {
    const { client, end } = await pgMemClient();
    try {
      const out = await applyMigrations(client);
      expect(out.from).toBe(0);
      expect(out.to).toBe(LATEST_SCHEMA_VERSION);
      expect(out.applied).toHaveLength(LATEST_SCHEMA_VERSION);
      expect(await version(client)).toBe(LATEST_SCHEMA_VERSION);
      // A second boot applies nothing.
      expect((await applyMigrations(client)).applied).toEqual([]);
    } finally {
      await end();
    }
  });

  it('2. a failing step leaves the stamp at the last step that committed', async () => {
    const { client, end } = await pgMemClient();
    const ran: number[] = [];
    const steps: Record<number, Step> = {
      1: async (c) => { ran.push(1); await c.query(`CREATE TABLE t1 (id INT)`); },
      2: async (c) => { ran.push(2); await c.query(`CREATE TABLE t2 (id INT)`); },
      3: async () => { ran.push(3); throw new Error('boom'); },
      4: async (c) => { ran.push(4); await c.query(`CREATE TABLE t4 (id INT)`); },
    };
    try {
      await expect(applyMigrations(client, steps)).rejects.toThrow(/v3 failed and was rolled back; the database is at v2: boom/);
      expect(ran).toEqual([1, 2, 3]);
      expect(await version(client)).toBe(2);
    } finally {
      await end();
    }
  });

  it('3. the next boot resumes at the failed step and does not re-run committed ones', async () => {
    const { client, end } = await pgMemClient();
    const ran: number[] = [];
    let failThree = true;
    const steps: Record<number, Step> = {
      // NOT re-runnable on purpose: a second execution would throw "already exists".
      1: async (c) => { ran.push(1); await c.query(`CREATE TABLE once1 (id INT)`); },
      2: async (c) => { ran.push(2); await c.query(`CREATE TABLE once2 (id INT)`); },
      3: async (c) => { ran.push(3); if (failThree) throw new Error('boom'); await c.query(`CREATE TABLE once3 (id INT)`); },
    };
    try {
      await expect(applyMigrations(client, steps)).rejects.toThrow(/boom/);
      failThree = false;
      const out = await applyMigrations(client, steps);
      expect(out).toEqual({ from: 2, to: 3, applied: [3], deferred: null });
      expect(ran).toEqual([1, 2, 3, 3]);
      expect(await version(client)).toBe(3);
    } finally {
      await end();
    }
  });
});

/** A scripted client for the lock protocol: answers `pg_try_advisory_lock`
 *  from `grants` (one boolean per attempt) and records every statement. */
function scriptedClient(grants: boolean[]): { client: Queryable; sql: string[]; params: unknown[][] } {
  const sql: string[] = [];
  const params: unknown[][] = [];
  const client: Queryable = {
    async query<R extends Record<string, unknown>>(text: string, p?: readonly unknown[]) {
      sql.push(text.trim());
      params.push([...(p ?? [])]);
      if (text.includes('pg_try_advisory_lock')) {
        const locked = grants.length > 0 ? grants.shift()! : false;
        return { rows: [{ locked } as unknown as R] };
      }
      return { rows: [] as R[] };
    },
  };
  return { client, sql, params };
}

describe('ADR 1163 — withAdvisoryLock protocol', () => {
  it('4b. a database with no advisory-lock functions runs fn unlocked and says so; other errors still throw', async () => {
    const calls: string[] = [];
    const noLocks = (err: Error & { code?: string }): Queryable => ({
      async query<R extends Record<string, unknown>>(text: string) {
        calls.push(text.trim());
        if (text.includes('pg_try_advisory_lock')) throw err;
        return { rows: [] as R[] };
      },
    });
    const pgMemLike = Object.assign(new Error('ERROR: function pg_try_advisory_lock(text,text) does not exist'), {});
    let said = '';
    let runs = 0;
    expect(await withAdvisoryLock(noLocks(pgMemLike), SCHEMA_MIGRATION_LOCK_ID, async () => { runs += 1; return 'ran'; }, { onUnavailable: (r) => { said = r; } })).toBe('ran');
    expect(runs).toBe(1);
    expect(said).toMatch(/does not exist/);
    expect(calls.some((c) => c.includes('pg_advisory_unlock'))).toBe(false);
    // The SQLSTATE alone is enough.
    expect(await withAdvisoryLock(noLocks(Object.assign(new Error('x'), { code: '42883' })), SCHEMA_MIGRATION_LOCK_ID, async () => 'ran')).toBe('ran');
    // A driver that answers with no row at all (a scripted fake) is treated the
    // same way, instead of polling for the full timeout (gate finding, 2026-11-27).
    const empty: Queryable = { async query<R extends Record<string, unknown>>() { return { rows: [] as R[] }; } };
    let emptySaid = '';
    expect(await withAdvisoryLock(empty, SCHEMA_MIGRATION_LOCK_ID, async () => 'ran', { timeoutMs: 50, pollMs: 5, onUnavailable: (r) => { emptySaid = r; } })).toBe('ran');
    expect(emptySaid).toMatch(/no row/);
    // A dropped connection is NOT absorbed: fn must not run unlocked on a real failure.
    let ranOnFailure = false;
    await expect(withAdvisoryLock(noLocks(Object.assign(new Error('Connection terminated'), { code: '57P01' })), SCHEMA_MIGRATION_LOCK_ID, async () => { ranOnFailure = true; })).rejects.toThrow('Connection terminated');
    expect(ranOnFailure).toBe(false);
  });


  it('4. waits until the lock is granted, runs fn once, then unlocks with the same key', async () => {
    const { client, sql, params } = scriptedClient([false, false, true]);
    let waits = 0;
    let runs = 0;
    const out = await withAdvisoryLock(client, SCHEMA_MIGRATION_LOCK_ID, async () => { runs += 1; return 'done'; }, { pollMs: 1, onWait: () => { waits += 1; } });
    expect(out).toBe('done');
    expect(runs).toBe(1);
    expect(waits).toBe(1); // announced once, not once per poll
    expect(sql.filter((s) => s.includes('pg_try_advisory_lock'))).toHaveLength(3);
    expect(sql[sql.length - 1]).toContain('pg_advisory_unlock');
    expect(params[0]).toEqual([MIGRATION_LOCK_CLASS, SCHEMA_MIGRATION_LOCK_ID]);
    expect(params[params.length - 1]).toEqual([MIGRATION_LOCK_CLASS, SCHEMA_MIGRATION_LOCK_ID]);
  });

  it('5. unlocks when fn throws', async () => {
    const { client, sql } = scriptedClient([true]);
    await expect(withAdvisoryLock(client, SCHEMA_MIGRATION_LOCK_ID, async () => { throw new Error('inner'); })).rejects.toThrow('inner');
    expect(sql[sql.length - 1]).toContain('pg_advisory_unlock');
  });

  it('6. times out without running fn, and without unlocking a lock it never held', async () => {
    const { client, sql } = scriptedClient([]);
    let runs = 0;
    const p = withAdvisoryLock(client, SCHEMA_MIGRATION_LOCK_ID, async () => { runs += 1; }, { timeoutMs: 20, pollMs: 5 });
    await expect(p).rejects.toBeInstanceOf(MigrationLockTimeoutError);
    expect(runs).toBe(0);
    expect(sql.some((s) => s.includes('pg_advisory_unlock'))).toBe(false);
  });
});

/** Two pg-mem sessions on ONE database, with a faithful session advisory lock
 *  layered on top (pg-mem implements neither function). */
async function twoSessions(): Promise<{ a: Queryable; b: Queryable; end: () => Promise<void> }> {
  const db = newDb();
  const { Client } = db.adapters.createPg();
  const held = new Map<string, symbol>();
  const boot = { bootstrapped: false }; // one database ⇒ one shared flag
  const session = async (): Promise<{ q: Queryable; end: () => Promise<void> }> => {
    const c = new Client();
    await c.connect();
    const me = Symbol('session');
    const base = tolerateRepeatBootstrap(c as unknown as Queryable, boot);
    const q: Queryable = {
      async query<R extends Record<string, unknown>>(text: string, p?: readonly unknown[]) {
        const key = `${String(p?.[0])}:${String(p?.[1])}`;
        if (text.includes('pg_try_advisory_lock')) {
          const owner = held.get(key);
          if (owner === undefined) held.set(key, me);
          return { rows: [{ locked: owner === undefined || owner === me } as unknown as R] };
        }
        if (text.includes('pg_advisory_unlock')) {
          if (held.get(key) === me) held.delete(key);
          return { rows: [] as R[] };
        }
        return base.query<R>(text, p);
      },
    };
    return { q, end: () => c.end() };
  };
  const s1 = await session();
  const s2 = await session();
  return { a: s1.q, b: s2.q, end: async () => { await s1.end(); await s2.end(); } };
}

describe('ADR 1163 — two instances booting together', () => {
  it('7. each step runs exactly once across both', async () => {
    const { a, b, end } = await twoSessions();
    const ran: number[] = [];
    const steps: Record<number, Step> = {
      1: async (c) => { ran.push(1); await new Promise((r) => setTimeout(r, 15)); await c.query(`CREATE TABLE s1 (id INT)`); },
      2: async (c) => { ran.push(2); await new Promise((r) => setTimeout(r, 15)); await c.query(`CREATE TABLE s2 (id INT)`); },
    };
    try {
      const [ra, rb] = await Promise.all([
        applyMigrationsLocked(a, { pollMs: 2 }, steps),
        applyMigrationsLocked(b, { pollMs: 2 }, steps),
      ]);
      expect(ran).toEqual([1, 2]);
      expect([ra.applied.length, rb.applied.length].sort()).toEqual([0, 2]);
      expect(await version(a)).toBe(2);
    } finally {
      await end();
    }
  });

  it('8. WITHOUT the lock the same two boots both run every step (the control)', async () => {
    const { a, b, end } = await twoSessions();
    const ran: number[] = [];
    const steps: Record<number, Step> = {
      1: async (c) => { ran.push(1); await new Promise((r) => setTimeout(r, 15)); await c.query(`CREATE TABLE IF NOT EXISTS s1 (id INT)`); },
    };
    try {
      await Promise.allSettled([applyMigrations(a, steps), applyMigrations(b, steps)]);
      expect(ran).toEqual([1, 1]);
    } finally {
      await end();
    }
  });
});

describe('ADR 1163 — runAppMigrations (real SQLite adapter)', () => {
  const counting = (log: number[], opts: { failAt?: number; delayMs?: number } = {}): AppMigration[] =>
    [1, 2, 3].map((version) => ({
      version,
      name: `m${version}`,
      async run(): Promise<void> {
        log.push(version);
        if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
        if (opts.failAt === version) throw new Error(`fail ${version}`);
      },
    }));

  it('9. two concurrent boots run each migration once, and the counter is written per step', async () => {
    const storage = await openStorage('memory://');
    const log: number[] = [];
    const migrations = counting(log, { delayMs: 10 });
    const [x, y] = await Promise.all([runAppMigrations(storage, migrations), runAppMigrations(storage, migrations)]);
    expect(log).toEqual([1, 2, 3]);
    expect([x.applied.length, y.applied.length].sort()).toEqual([0, 3]);
    expect(await storage.getAppMeta('app_migration_version')).toBe('3');

    const log2: number[] = [];
    const s2 = await openStorage('memory://');
    await expect(runAppMigrations(s2, counting(log2, { failAt: 3 }))).rejects.toThrow('fail 3');
    expect(await s2.getAppMeta('app_migration_version')).toBe('2');
    const log3: number[] = [];
    expect((await runAppMigrations(s2, counting(log3))).applied).toEqual([3]);
    expect(log3).toEqual([3]);
  });

  it('10. a lock timeout fails OPEN: the migrations still run, unlocked', async () => {
    const real = await openStorage('memory://');
    const stuck: Storage = {
      ...real,
      async withMigrationLock(): Promise<never> { throw new MigrationLockTimeoutError(300_000); },
    };
    const log: number[] = [];
    const out = await runAppMigrations(stuck, counting(log));
    expect(out.applied).toEqual([1, 2, 3]);
    expect(await real.getAppMeta('app_migration_version')).toBe('3');
  });

  it('11. a non-timeout failure of the lock is NOT swallowed', async () => {
    const real = await openStorage('memory://');
    const broken: Storage = { ...real, async withMigrationLock(): Promise<never> { throw new Error('connection refused'); } };
    const log: number[] = [];
    await expect(runAppMigrations(broken, counting(log))).rejects.toThrow('connection refused');
    expect(log).toEqual([]);
  });

  it('12. a storage without the lock (a test double) still runs, unlocked', async () => {
    const real = await openStorage('memory://');
    const { withMigrationLock: _omit, ...bare } = real;
    void _omit;
    const log: number[] = [];
    expect((await runAppMigrations(bare as Storage, counting(log))).applied).toEqual([1, 2, 3]);
  });
});

// ── ADR 1169 F6, decision 2026-12-20 — the contract grant (folded in here: same runner) ──
/*
 * ADR 1169 F6, decision 2026-12-20 — expand now, contract later.
 *
 * WHY THIS EXISTS. The boot runner applied every migration up to
 * LATEST_SCHEMA_VERSION, so a release that carried an expand AND its contract
 * (ADR 1008: pg 60 expand, pg 61 DROP envelope_correlations) could only ship by
 * running the contract at once, which the migration guard refuses until the
 * expand has been live for the contract window. A fork syncing upstream got both
 * together and could not deploy at all without editing schema.ts. Now the runner
 * stops BEFORE the first declared contract the revision was not granted
 * (OPENWOP_PG_CONTRACT_GRANT), and the next deploy grants it.
 *
 * What is asserted, and on what:
 *  - the grant parser: unset/'all' keeps the old behaviour, a typo never widens it;
 *  - the REAL `applyMigrations` on pg-mem with injected steps: an ungranted
 *    contract stops the loop (and everything after it), a granted one runs, the
 *    default runs everything;
 *  - the REAL migrations, the ADR 1008 case: grant 60 boots at 60 with
 *    envelope_correlations still there; grant 61 drops it;
 *  - PG_CONTRACTS (what the runner reads) equals the `migration-kind: contract`
 *    declarations (what the deploy scripts read), and the scripts' prediction of
 *    the reached version equals the runner's.
 *
 * Kills: backend/typescript/src/storage/postgres/schema.ts — make `applyMigrations` ignore the contract grant (drop the `contractGranted` stop) and an ungranted contract runs at boot (ADR 1008: grant 60 drops envelope_correlations); this file turns red and no other pg-mem test passes a grant.
 *
 * Red when: the runner ignores the grant (the sabotage witness), the default
 * stops being 'all', or a contract is declared in one place and not the other.
 */
const SCHEMA_SRC = readFileSync(join(import.meta.dirname, '../src/storage/postgres/schema.ts'), 'utf8');

async function pgMemGrant(): Promise<{ client: Queryable; end: () => Promise<void> }> {
  const db = newDb();
  const { Client } = db.adapters.createPg();
  const c = new Client();
  await c.connect();
  // pg-mem rejects a second CREATE TABLE IF NOT EXISTS with constraints (see
  // adr1163-migration-lock.test.ts); real Postgres answers with a NOTICE.
  let boot = false;
  const client: Queryable = {
    async query<R extends Record<string, unknown>>(text: string, p?: readonly unknown[]) {
      if (text.includes('CREATE TABLE IF NOT EXISTS __schema_version')) {
        if (boot) return { rows: [] as R[] };
        boot = true;
      }
      return (c as unknown as Queryable).query<R>(text, p);
    },
  };
  return { client, end: () => c.end() };
}


describe('the contract grant parser', () => {
  it('unset, empty and "all" keep the old behaviour; an integer is a ceiling; a typo grants nothing', () => {
    expect(parseContractGrant(undefined)).toEqual({ grant: 'all' });
    expect(parseContractGrant('')).toEqual({ grant: 'all' });
    expect(parseContractGrant(' ALL ')).toEqual({ grant: 'all' });
    expect(parseContractGrant('60')).toEqual({ grant: 60 });
    expect(parseContractGrant('pg:61')).toEqual({ grant: 0, invalid: 'pg:61' });
    expect(parseContractGrant('-1')).toEqual({ grant: 0, invalid: '-1' });
    expect(contractGranted(60, 61)).toBe(false);
    expect(contractGranted(61, 61)).toBe(true);
    expect(contractGranted('all', 9999)).toBe(true);
  });

  it('the deploy scripts parse a grant exactly as the runner does', () => {
    for (const raw of [undefined, '', 'all', 'All', '0', '60', '61', 'pg:61', '6 1', '-3', 'none']) {
      expect(scriptGrant.parseContractGrant(raw)).toEqual(parseContractGrant(raw));
    }
  });
});

describe('applyMigrations stops before an ungranted contract (pg-mem, injected steps)', () => {
  const contracts = { 3: { expands: 2 } };
  function steps(ran: number[]): Record<number, Step> {
    return {
      1: async (c) => { ran.push(1); await c.query(`CREATE TABLE s1 (id INT)`); },
      2: async (c) => { ran.push(2); await c.query(`CREATE TABLE s2 (id INT)`); },
      3: async (c) => { ran.push(3); await c.query(`DROP TABLE s1`); },
      4: async (c) => { ran.push(4); await c.query(`CREATE TABLE s4 (id INT)`); },
    };
  }

  it('grant below the contract: boots at the version under it, runs nothing after it, names it', async () => {
    const { client, end } = await pgMemGrant();
    const ran: number[] = [];
    try {
      const out = await applyMigrations(client, steps(ran), { contractGrant: 2, contracts });
      expect(out).toEqual({ from: 0, to: 2, applied: [1, 2], deferred: { version: 3, expands: 2 } });
      expect(ran).toEqual([1, 2]);
      expect(await version(client)).toBe(2);
      // The same boot again changes nothing.
      expect((await applyMigrations(client, steps(ran), { contractGrant: 2, contracts })).applied).toEqual([]);
      // The next deploy grants it: the contract and the step after it run, in order.
      const next = await applyMigrations(client, steps(ran), { contractGrant: 4, contracts });
      expect(next).toEqual({ from: 2, to: 4, applied: [3, 4], deferred: null });
      expect(ran).toEqual([1, 2, 3, 4]);
    } finally {
      await end();
    }
  });

  it('an invalid grant (0) runs no contract even on a fresh database', async () => {
    const { client, end } = await pgMemGrant();
    const ran: number[] = [];
    try {
      const out = await applyMigrations(client, steps(ran), { contractGrant: parseContractGrant('pg:3').grant, contracts });
      expect(out.deferred).toEqual({ version: 3, expands: 2 });
      expect(await version(client)).toBe(2);
    } finally {
      await end();
    }
  });

  it('no grant given runs everything, contracts included (the behaviour before the decision)', async () => {
    const { client, end } = await pgMemGrant();
    const ran: number[] = [];
    try {
      const out = await applyMigrations(client, steps(ran), { contracts });
      expect(out).toEqual({ from: 0, to: 4, applied: [1, 2, 3, 4], deferred: null });
    } finally {
      await end();
    }
  });

  it('a contract already applied is not re-judged by a lower grant', async () => {
    const { client, end } = await pgMemGrant();
    const ran: number[] = [];
    try {
      await applyMigrations(client, steps(ran), { contracts });
      const out = await applyMigrations(client, steps(ran), { contractGrant: 0, contracts });
      expect(out).toEqual({ from: 4, to: 4, applied: [], deferred: null });
    } finally {
      await end();
    }
  });
});

describe('the ADR 1008 case on the REAL migrations (pg-mem)', () => {
  // pg-mem's information_schema does not list tables, so probe the table itself.
  const tableExists = async (client: Queryable): Promise<boolean> => {
    try {
      await client.query(`SELECT 1 FROM envelope_correlations LIMIT 1`);
      return true;
    } catch {
      return false;
    }
  };

  it('grant 60 boots at 60 with envelope_correlations still there; grant 61 drops it', async () => {
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(61);
    const { client, end } = await pgMemGrant();
    try {
      const first = await applyMigrations(client, undefined, { contractGrant: 60 });
      expect(first.deferred).toEqual({ version: 61, expands: 60 });
      expect(await version(client)).toBe(60);
      expect(await tableExists(client)).toBe(true);
      const second = await applyMigrations(client, undefined, { contractGrant: 61 });
      expect(second.applied[0]).toBe(61);
      // Grant 61 runs up to the next contract (pg 66, MSG-2's CHECK) and stops before it.
      expect(second.deferred).toEqual({ version: 66, expands: 59 });
      expect(await version(client)).toBe(65);
      expect(await tableExists(client)).toBe(false);
      const third = await applyMigrations(client, undefined, { contractGrant: 66 });
      expect(third.applied[0]).toBe(66);
      expect(await version(client)).toBe(LATEST_SCHEMA_VERSION);
    } finally {
      await end();
    }
  });
});

describe('a boot stopped below the contract still registers webhooks', () => {
  it('grant 60: the adapter writes the row without the creator column it does not have yet', async () => {
    const saved = process.env.OPENWOP_PG_CONTRACT_GRANT;
    const adapters = newDb().adapters.createPg();
    vi.resetModules();
    vi.doMock('pg', () => ({ default: adapters, ...adapters }));
    process.env.OPENWOP_PG_CONTRACT_GRANT = '60';
    let storage: Storage | undefined;
    try {
      const { openPostgresStorage } = await import('../src/storage/postgres/index.js');
      storage = await openPostgresStorage('postgres://test/below-contract');
      await storage.insertWebhook({ subscriptionId: 'wh-60', tenantId: 't-60', url: 'https://x.test/h', events: ['*'], secret: 's', createdAt: '2026-12-23T00:00:00.000Z', createdBy: 'user:someone' });
      const row = await storage.getWebhook('wh-60');
      expect(row?.url).toBe('https://x.test/h');
      expect(row).not.toHaveProperty('createdBy');
      expect(await storage.setWebhookCreator('t-60', 'wh-60', null, 'user:someone')).toBe(false);
      // No notice is sent that an admin could not answer yet.
      expect(await storage.listTenantsWithUnknownWebhookCreators()).toEqual([]);
    } finally {
      await storage?.close();
      if (saved === undefined) delete process.env.OPENWOP_PG_CONTRACT_GRANT; else process.env.OPENWOP_PG_CONTRACT_GRANT = saved;
      vi.doUnmock('pg');
      vi.resetModules();
    }
  });
});

describe('one list of contracts: the runner map equals the declarations the guard reads', () => {
  it('PG_CONTRACTS ⇔ `// migration-kind: contract expands=pg:N`', () => {
    const declared = scriptGrant.pgContracts(SCHEMA_SRC);
    const fromMap = new Map(Object.entries(PG_CONTRACTS).map(([v, c]) => [Number(v), c.expands]));
    expect([...declared].sort((a, b) => a[0] - b[0])).toEqual([...fromMap].sort((a, b) => a[0] - b[0]));
  });

  it('every migration from 60 on that the guard classifies as a contract is in PG_CONTRACTS', () => {
    // Below 60 the history predates the expand/contract rule (pg 37 RENAME, pg 7
    // mixed) and is applied everywhere; the guard never sees it as new again.
    const entries = scriptGrant.pgEntries(SCHEMA_SRC);
    for (const [v, text] of entries) {
      if (v < 60) continue;
      const kind = classifyEntry({ family: 'postgres', version: v, text, manifest: { releases: [] } }).kind as string;
      expect(kind === 'contract', `pg ${v} is classified ${kind}`).toBe(v in PG_CONTRACTS);
    }
  });

  it('the scripts predict the version the runner reaches', () => {
    expect(scriptGrant.pgReached(SCHEMA_SRC, 60)).toEqual({ reached: 60, deferred: 61, latest: LATEST_SCHEMA_VERSION });
    expect(scriptGrant.pgReached(SCHEMA_SRC, 'all').reached).toBe(LATEST_SCHEMA_VERSION);
    // Past 61, grant 60 still stops before the next contract (pg 66); grant 66 reaches the head.
    expect(scriptGrant.pgReached(SCHEMA_SRC, 60, 61)).toEqual({ reached: 65, deferred: 66, latest: LATEST_SCHEMA_VERSION });
    expect(scriptGrant.pgReached(SCHEMA_SRC, 66, 61).reached).toBe(LATEST_SCHEMA_VERSION);
  });
});
