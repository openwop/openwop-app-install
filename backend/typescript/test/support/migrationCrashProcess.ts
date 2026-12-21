/**
 * ADR 1215 D7 (P7, MIG-6) — one OS process that upgrades a restored fixture
 * database with the REAL migration runners and is killed (`SIGKILL`, by itself)
 * at a chosen point. The kill lives here, in a wrapper around the database
 * handle and around `Storage.setAppMeta`; no production code has a hook.
 *
 * Env:
 *   CRASH_BACKEND   `sqlite` | `postgres`
 *   CRASH_DB        SQLite file path, or Postgres DSN
 *   CRASH_DATA_DIR  the secret resolver's data dir (the parent boots with the same one)
 *   CRASH_KILL      the kill point:
 *     `after-commit:<v>`   Postgres: right after schema step v's COMMIT
 *                          SQLite:   right after schema step v's version stamp
 *     `before-commit:<v>`  Postgres: inside step v, just before its COMMIT
 *                          SQLite:   inside step v, after its first statement
 *                                    (before its stamp, if it has none)
 *     `after-app:<n>`      after the n-th app migration's counter write
 *     `none`               never: run to the end (the lock-waiter case's second process)
 *   CRASH_HOLD_MS   Postgres only: once the schema lock is held, wait this long
 *                   before the first step (gives a second process time to queue)
 *
 * Writes `locked` to stdout once it holds the schema lock (Postgres), and
 * `survived` if it finished without reaching its kill point. A run whose kill
 * point was reached never writes `survived`: the parent asserts the signal.
 */
import BetterSqlite3 from 'better-sqlite3';
import { Client } from 'pg';
import { join } from 'node:path';
import { applyMigrations as applySqliteMigrations } from '../../src/storage/sqlite/schema.js';
import { applyMigrationsLocked, type Queryable } from '../../src/storage/postgres/schema.js';
import { openSqliteStorage } from '../../src/storage/sqlite/index.js';
import { openPostgresStorage } from '../../src/storage/postgres/index.js';
import type { Storage } from '../../src/storage/storage.js';
import { initHostExtPersistence } from '../../src/host/hostExtPersistence.js';
import { configureSecretResolver } from '../../src/byok/secretResolver.js';
import { APP_MIGRATION_KEY, runAppMigrations } from '../../src/host/appMigrations.js';

const backend = process.env.CRASH_BACKEND;
const db = process.env.CRASH_DB;
const dataDir = process.env.CRASH_DATA_DIR;
const [kind, arg] = (process.env.CRASH_KILL ?? 'none').split(':') as [string, string | undefined];
const at = Number(arg ?? 0);
const holdMs = Number(process.env.CRASH_HOLD_MS ?? 0);
if ((backend !== 'sqlite' && backend !== 'postgres') || !db || !dataDir) {
  console.error('migrationCrashProcess: needs CRASH_BACKEND, CRASH_DB and CRASH_DATA_DIR');
  process.exit(2);
}

const die = (): never => {
  process.kill(process.pid, 'SIGKILL');
  throw new Error('unreachable');
};

/** SQLite: count statements per step through a proxy over the real handle. */
function sqliteProxy(real: BetterSqlite3.Database): BetterSqlite3.Database {
  let stamped = Number((real.prepare(`SELECT version FROM __schema_version WHERE id = 1`).get() as { version: number } | undefined)?.version ?? 0);
  let inStep = 0;
  const afterStatement = (isStamp: boolean, stampTo?: unknown): void => {
    if (isStamp) {
      stamped = Number(stampTo);
      inStep = 0;
      if (kind === 'after-commit' && stamped === at) die();
      return;
    }
    inStep += 1;
    if (kind === 'before-commit' && stamped + 1 === at && inStep === 1) die();
  };
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'exec') {
        return (sql: string) => { const r = target.exec(sql); afterStatement(false); return r; };
      }
      if (prop === 'prepare') {
        return (sql: string) => {
          const stmt = target.prepare(sql);
          const isStamp = /INSERT INTO __schema_version/i.test(sql);
          return new Proxy(stmt, {
            get(s, p) {
              if (p === 'run') {
                return (...args: unknown[]) => {
                  // A step with no statement of its own still dies before its stamp.
                  if (isStamp && kind === 'before-commit' && Number(args[0]) === at) die();
                  const r = (s.run as (...a: unknown[]) => unknown)(...args);
                  afterStatement(isStamp, args[0]);
                  return r;
                };
              }
              const v = Reflect.get(s, p, s) as unknown;
              return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(s) : v;
            },
          });
        };
      }
      const v = Reflect.get(target, prop, receiver) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

/** Postgres: one real client; BEGIN starts a step, COMMIT ends it. */
async function postgresSchema(dsn: string): Promise<void> {
  const client = new Client({ connectionString: dsn });
  await client.connect();
  const cur = await client.query<{ version: number }>(`SELECT version FROM __schema_version WHERE id = 1`).catch(() => ({ rows: [] as Array<{ version: number }> }));
  let step = Number(cur.rows[0]?.version ?? 0);
  let announced = false;
  const wrapped: Queryable = {
    query: (async (sql: unknown, params?: unknown[]) => {
      const text = typeof sql === 'string' ? sql.trim() : '';
      if (text === 'BEGIN') {
        if (!announced) {
          announced = true;
          process.stdout.write('locked\n');
          if (holdMs > 0) await new Promise((r) => setTimeout(r, holdMs));
        }
        step += 1;
      }
      if (text === 'COMMIT' && kind === 'before-commit' && step === at) die();
      const r = await (client.query as (s: unknown, p?: unknown[]) => Promise<unknown>)(sql, params);
      if (text === 'COMMIT' && kind === 'after-commit' && step === at) die();
      return r;
    }) as Queryable['query'],
  };
  await applyMigrationsLocked(wrapped);
  await client.end();
}

/** Wrap `setAppMeta` so the n-th app-migration counter write kills the process. */
function killingStorage(storage: Storage): Storage {
  let writes = 0;
  return new Proxy(storage, {
    get(target, prop) {
      if (prop === 'setAppMeta') {
        return async (key: string, value: string) => {
          await target.setAppMeta(key, value);
          if (key === APP_MIGRATION_KEY && kind === 'after-app' && ++writes === at) die();
        };
      }
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

async function main(): Promise<void> {
  let storage: Storage;
  if (backend === 'sqlite') {
    const real = new BetterSqlite3(db!);
    applySqliteMigrations(sqliteProxy(real));
    real.close();
    storage = openSqliteStorage(db!);
  } else {
    await postgresSchema(db!);
    storage = await openPostgresStorage(db!);
  }
  initHostExtPersistence(storage);
  configureSecretResolver({ storage, dataDir: join(dataDir!) });
  await runAppMigrations(killingStorage(storage));
  await storage.close();
  process.stdout.write('survived\n');
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack : String(err));
  process.exit(1);
});
