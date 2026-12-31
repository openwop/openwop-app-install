/**
 * ADR 1215 D6 (P5) — the upgrade fixture test, SQLite half (in the gate).
 *
 * For each committed fixture under `test/fixtures/upgrade/` (built by P4 from a
 * published release's own code), restore its SQLite database and run the real
 * boot path on it, then check the six D6 conditions:
 *
 *   1. it upgrades: `openSqliteStorage` (schema migrations), `runAppMigrations`,
 *      then `runBackfillPass` until every registered conversion is done;
 *   2. schema equality with a fresh install, less a committed, shrink-only
 *      allowlist (`fixtures/upgrade/schema-allowlist.json`);
 *   3. nothing lost: every table holds at least the manifest's row count;
 *   4. everything converted: each conversion's `remaining()` is zero;
 *   5. it serves: the seeded owner's workspaces and projects are listed;
 *   6. twice is the same: a second boot applies nothing and changes no count.
 *
 * The Postgres half is `adr1215-upgrade-fixtures-postgres-live.test.ts`.
 *
 * Sabotage witnesses (P5 row): skip one conversion in the pass loop → check 4
 * reds; drop an index after the upgrade → check 2 reds.
 *
 * unique-kill: backend/typescript/src/host/backfill/backfillRunner.ts — the pass loop skips one conversion on a restored SQLite release database
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openSqliteStorage, __sqliteHandleOf } from '../src/storage/sqlite/index.js';
import type { Storage } from '../src/storage/storage.js';
import { runAppMigrations, APP_MIGRATION_KEY, APP_MIGRATIONS } from '../src/host/appMigrations.js';
import { LATEST_SCHEMA_VERSION } from '../src/storage/sqlite/schema.js';
import { listRegisteredBackfills, runBackfillPass, __resetBackfillsForTests } from '../src/host/backfill/backfillRunner.js';
import { registerTenantKeyBackfills } from '../src/host/backfill/tenantKeyBackfills.js';
import { registerMediaBytesBackfill, registerMediaLegacyRowsBackfill } from '../src/host/backfill/mediaBytesBackfill.js';
import { registerKvNamespaceBackfill } from '../src/host/backfill/kvNamespaceBackfill.js';
import { registerKvJsonCopyBackfill } from '../src/host/backfill/kvJsonCopyBackfill.js';
import { registerLocalKeyRewrapBackfill } from '../src/byok/localKeyRewrap.js';
import { registerSecretEnvelopeBackfill } from '../src/byok/secretEnvelopeMigration.js';
import { configureSecretResolver } from '../src/byok/secretResolver.js';
import { resetCachedMasterKey } from '../src/byok/encryption.js';
import { initHostExtPersistence, __resetHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { reconcileHostExtIndexes } from '../src/host/hostExtIndexes.js';
import '../src/features/index.js'; // every feature's declarations, so the catalog names every declared index
import { listProjects } from '../src/features/projects/projectsService.js';
import { listWorkspacesForSubject } from '../src/host/accessControlService.js';

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'upgrade');
const ALLOWLIST_FILE = join(DIR, 'schema-allowlist.json');

interface Allowed { fixture: string; item: string; reason: string }
interface Seeded {
  owner: { userId: string };
  workspaces: Array<{ workspaceId: string; kind: string }>;
  projects: Array<{ projectId: string; tenantId: string }>;
}
interface FixtureManifest {
  fixture: string;
  built: boolean;
  seeded?: { sqlite?: Seeded };
  rowCounts?: { sqlite?: Record<string, number> };
}

const fixtures = readdirSync(DIR)
  .filter((d) => statSync(join(DIR, d)).isDirectory())
  .map((d) => JSON.parse(readFileSync(join(DIR, d, 'manifest.json'), 'utf8')) as FixtureManifest)
  .filter((m) => m.built)
  .map((m) => m.fixture)
  .sort();
const allowlists = JSON.parse(readFileSync(ALLOWLIST_FILE, 'utf8')) as { sqlite: Allowed[]; postgres: Allowed[] };
const allowlist = allowlists.sqlite;

/** The builder's synthetic BYOK key (manifest `config.byokEncryptionKey`). */
const FIXTURE_BYOK_KEY = createHash('sha256').update('openwop-upgrade-fixture-byok').digest('hex');

const savedEnv: Record<string, string | undefined> = {};
const tmp = mkdtempSync(join(tmpdir(), 'owp-upgrade-fixture-'));

beforeAll(() => {
  for (const k of ['OPENWOP_BYOK_ENCRYPTION_KEY', 'OPENWOP_BYOK_EPHEMERAL']) savedEnv[k] = process.env[k];
  process.env.OPENWOP_BYOK_ENCRYPTION_KEY = FIXTURE_BYOK_KEY;
  process.env.OPENWOP_BYOK_EPHEMERAL = 'false';
  // The local keyring is memoised per process: in a warm worker an earlier
  // file's boot loaded it under another key, and the fixture's v1 rows then
  // fail to open. Re-load it under the fixture key (ADR 1237 P2).
  resetCachedMasterKey();
});
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  resetCachedMasterKey(); // do not leave the fixture key cached for the next file
  rmSync(tmp, { recursive: true, force: true });
});
afterEach(() => {
  __resetBackfillsForTests();
  __resetHostExtPersistence();
});

/** The production boot path's registrations (index.ts), in its order. */
function registerBootBackfills(storage: Storage): void {
  registerLocalKeyRewrapBackfill();
  registerSecretEnvelopeBackfill();
  registerTenantKeyBackfills();
  registerMediaBytesBackfill();
  registerMediaLegacyRowsBackfill();
  registerKvNamespaceBackfill(storage);
  registerKvJsonCopyBackfill(storage);
}

/** Boot as production does; return how many app migrations were applied. */
async function boot(path: string): Promise<{ storage: Storage; appliedApp: number[] }> {
  const storage = openSqliteStorage(path);
  initHostExtPersistence(storage);
  // index.ts boot order: the resolver (and its local keyring) before migrations.
  configureSecretResolver({ storage, dataDir: join(tmp, 'data') });
  const { applied } = await runAppMigrations(storage);
  registerBootBackfills(storage);
  for (let pass = 0; pass < 200; pass += 1) {
    const out = await runBackfillPass(storage, { sliceMs: 60_000, batchDelayMs: 0 });
    if (out.every((o) => o.outcome === 'done' || o.outcome === 'already-done' || o.outcome === 'not-applicable')) break;
    if (out.some((o) => o.outcome === 'errored')) throw new Error(`a conversion errored: ${JSON.stringify(out)}`);
  }
  // The app builds the declared indexes after `listen` (ADR 1220 D3), and a release from 0.28.0 on
  // saved them in its fixture. An index this build no longer declares still reads as extra.
  expect((await reconcileHostExtIndexes(storage)).ran).toBe(true);
  return { storage, appliedApp: applied };
}

function handle(storage: Storage): Database.Database {
  const db = __sqliteHandleOf(storage);
  if (!db) throw new Error('not a SQLite storage');
  return db;
}

/** Tables, columns and indexes, as comparable strings. */
function schemaOf(db: Database.Database): Set<string> {
  const out = new Set<string>();
  const objects = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ type: string; name: string; tbl_name: string; sql: string | null }>;
  for (const o of objects) {
    if (o.type === 'table') {
      out.add(`table ${o.name}`);
      for (const c of db.prepare(`SELECT name, type, "notnull" AS nn, dflt_value AS d, pk FROM pragma_table_info(?)`).all(o.name) as Array<{ name: string; type: string; nn: number; d: string | null; pk: number }>) {
        out.add(`column ${o.name}.${c.name} ${c.type.toUpperCase()} notnull=${c.nn} default=${c.d ?? ''} pk=${c.pk}`);
      }
    } else if (o.type === 'index' && o.sql) {
      out.add(`index ${o.name} ON ${o.tbl_name}: ${o.sql.replace(/\s+/g, ' ').trim()}`);
    } else if (o.type === 'trigger' || o.type === 'view') {
      out.add(`${o.type} ${o.name}`);
    }
  }
  return out;
}

function rowCounts(db: Database.Database): Record<string, number> {
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{ name: string }>;
  const out: Record<string, number> = {};
  for (const { name } of tables) out[name] = Number((db.prepare(`SELECT count(*) AS n FROM "${name.replace(/"/g, '""')}"`).get() as { n: number }).n);
  return out;
}

let freshSchema: Set<string> | null = null;
async function fresh(): Promise<Set<string>> {
  if (freshSchema) return freshSchema;
  const { storage } = await boot(join(tmp, 'fresh.db'));
  freshSchema = schemaOf(handle(storage));
  await storage.close();
  __resetBackfillsForTests();
  __resetHostExtPersistence();
  return freshSchema;
}

describe('ADR 1215 D6 — upgrade fixtures (SQLite)', () => {
  it('has at least one built fixture to upgrade', () => {
    expect(fixtures.length).toBeGreaterThan(0);
  });

  it('allowlist entries name a committed fixture and give a reason (shrink-only)', () => {
    // Both lists: the Postgres one is read only by the live file, which `npm run ci` skips.
    for (const a of [...allowlists.sqlite, ...allowlists.postgres]) {
      expect(fixtures, `allowlist names unknown fixture ${a.fixture}`).toContain(a.fixture);
      expect(a.reason.trim().length, `allowlist entry ${a.item} has no reason`).toBeGreaterThan(10);
    }
  });

  describe.each(fixtures)('%s', (name) => {
    const manifest = JSON.parse(readFileSync(join(DIR, name, 'manifest.json'), 'utf8')) as FixtureManifest;
    const path = join(tmp, `${name}.db`);

    it('upgrades and meets all six D6 conditions', async () => {
      writeFileSync(path, gunzipSync(readFileSync(join(DIR, name, 'sqlite.db.gz'))));
      const expectedSchema = await fresh();

      // 1. Upgrade through the real boot path.
      const first = await boot(path);
      const db = handle(first.storage);

      // 2. Schema equality, less the allowlist for this fixture.
      const allowed = new Set(allowlist.filter((a) => a.fixture === name).map((a) => a.item));
      const got = schemaOf(db);
      const missing = [...expectedSchema].filter((s) => !got.has(s) && !allowed.has(s));
      const extra = [...got].filter((s) => !expectedSchema.has(s) && !allowed.has(s));
      expect({ missing, extra }, 'upgraded schema differs from a fresh install').toEqual({ missing: [], extra: [] });
      const stale = [...allowed].filter((s) => expectedSchema.has(s) === got.has(s));
      expect(stale, 'allowlist entries that no longer differ: remove them (shrink-only)').toEqual([]);

      // 3. Nothing lost.
      const counts = rowCounts(db);
      for (const [table, n] of Object.entries(manifest.rowCounts?.sqlite ?? {})) {
        expect(counts[table] ?? 0, `${table} lost rows`).toBeGreaterThanOrEqual(n);
      }

      // 4. Everything converted.
      for (const job of listRegisteredBackfills()) {
        if (!job.remaining) continue;
        // ADR 1235 E1: a conversion that does not apply to this host (e.g. media
        // to object storage with none configured) is left alone, as in production.
        if (job.applies && !(await job.applies(first.storage))) continue;
        const left = await job.remaining(first.storage);
        // null means the job could not count (backfillRunner): not proof of done.
        expect(left, `${job.id} has ${left} rows left (null = could not count)`).toBe(0);
      }

      // 5. It serves.
      const seeded = manifest.seeded?.sqlite;
      expect(seeded, 'manifest has no seeded data').toBeTruthy();
      const workspaces = await listWorkspacesForSubject(seeded!.owner.userId);
      for (const ws of seeded!.workspaces.filter((w) => w.kind !== 'personal')) {
        expect(workspaces.map((w) => w.tenantId), `workspace ${ws.kind} not listed`).toContain(ws.workspaceId);
      }
      for (const p of seeded!.projects) {
        expect((await listProjects(p.tenantId)).map((x) => x.id), `project not listed`).toContain(p.projectId);
      }
      const appVersion = await first.storage.getAppMeta(APP_MIGRATION_KEY);
      await first.storage.close();
      __resetBackfillsForTests();
      __resetHostExtPersistence();

      // 6. Twice is the same.
      const second = await boot(path);
      expect(second.appliedApp, 'second boot applied app migrations').toEqual([]);
      expect(await second.storage.getAppMeta(APP_MIGRATION_KEY)).toBe(appVersion);
      expect(rowCounts(handle(second.storage)), 'second boot changed row counts').toEqual(counts);
      await second.storage.close();
    }, 300_000);
  });
});

/**
 * ADR 1215 D7 (P7, MIG-6) — a crash during the upgrade. A child process
 * (`test/support/migrationCrashProcess.ts`) upgrades the 0.23.0-50t fixture
 * with the real runners and kills itself (`SIGKILL`) at a point chosen from a
 * seed: right after a schema step is stamped, inside a step after its first
 * statement, or right after an app migration's counter write. The parent then
 * boots normally and applies D6's checks 2, 4 and 6. SQLite steps have no
 * transaction (ADR 1163 D4), so the in-step kill leaves a step half applied and
 * the resumed boot must re-run it. A step that cannot is made re-runnable; this
 * test is not narrowed. Seeds: `OPENWOP_CRASH_SEEDS` (default 3 here; the
 * Postgres file runs 20), `OPENWOP_CRASH_SEED` to replay one.
 */
const CRASH_FIXTURE = '0.23.0-50t';
const CRASH_SEEDS = Number(process.env.OPENWOP_CRASH_SEEDS ?? 3);
const BASE_SEED = Number(process.env.OPENWOP_CRASH_SEED ?? (Date.now() % 1_000_000));
const CHILD = join(dirname(fileURLToPath(import.meta.url)), 'support', 'migrationCrashProcess.ts');

/** The kill point for one seed (mulberry32, so a printed seed replays). */
function crashPoint(seed: number, from: number, to: number, appFrom: number): string {
  let t = seed >>> 0;
  const rnd = (): number => {
    t = (t + 0x6d2b79f5) >>> 0;
    let x = Math.imul(t ^ (t >>> 15), 1 | t);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  const apps = APP_MIGRATIONS.filter((m) => m.version > appFrom).length;
  const kinds = ['after-commit', 'before-commit', ...(apps > 0 ? ['after-app'] : [])];
  const kind = kinds[Math.floor(rnd() * kinds.length)]!;
  if (kind === 'after-app') return `after-app:${1 + Math.floor(rnd() * apps)}`;
  return `${kind}:${from + 1 + Math.floor(rnd() * (to - from))}`;
}

describe.skipIf(!fixtures.includes(CRASH_FIXTURE))('ADR 1215 D7 — a crash during the upgrade (SQLite)', () => {
  const manifest = JSON.parse(readFileSync(join(DIR, CRASH_FIXTURE, 'manifest.json'), 'utf8')) as FixtureManifest & {
    schemaVersion: { sqlite: number }; appMeta?: { sqlite?: Record<string, string> };
  };
  const from = manifest.schemaVersion.sqlite;
  const appFrom = Number(manifest.appMeta?.sqlite?.[APP_MIGRATION_KEY] ?? 0);

  it('the fixture has schema steps left to crash in', () => {
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThan(from);
  });

  it.each(Array.from({ length: CRASH_SEEDS }, (_, i) => BASE_SEED + i))('seed %i: killed mid-upgrade, the next boot finishes it', async (seed) => {
    const kill = crashPoint(seed, from, LATEST_SCHEMA_VERSION, appFrom);
    process.stderr.write(`[adr1215 D7 sqlite] seed ${seed} → ${kill} (replay: OPENWOP_CRASH_SEED=${seed} OPENWOP_CRASH_SEEDS=1)\n`);
    const path = join(tmp, `crash-${seed}.db`);
    writeFileSync(path, gunzipSync(readFileSync(join(DIR, CRASH_FIXTURE, 'sqlite.db.gz'))));
    const child = spawnSync(process.execPath, ['--import', 'tsx', CHILD], {
      cwd: join(dirname(fileURLToPath(import.meta.url)), '..'),
      encoding: 'utf8',
      timeout: 240_000,
      env: { ...process.env, CRASH_BACKEND: 'sqlite', CRASH_DB: path, CRASH_DATA_DIR: join(tmp, 'data'), CRASH_KILL: kill, OPENWOP_LOG_LEVEL: 'error', NODE_ENV: 'test' },
    });
    expect(child.stdout, `the child finished without reaching ${kill}`).not.toContain('survived');
    expect(child.signal, `the child was not killed at ${kill}: status ${child.status}, ${child.stderr.slice(-800)}`).toBe('SIGKILL');

    const expectedSchema = await fresh();
    const first = await boot(path);
    // 2. Schema equality (no allowlist entry covers a crash).
    const got = schemaOf(handle(first.storage));
    const missing = [...expectedSchema].filter((x) => !got.has(x));
    const extra = [...got].filter((x) => !expectedSchema.has(x));
    expect({ missing, extra }, `after ${kill}, the resumed schema differs from a fresh install`).toEqual({ missing: [], extra: [] });
    // 4. Everything converted.
    for (const job of listRegisteredBackfills()) {
      if (!job.remaining) continue;
      if (job.applies && !(await job.applies(first.storage))) continue;
      expect(await job.remaining(first.storage), `after ${kill}, ${job.id} has rows left`).toBe(0);
    }
    const counts = rowCounts(handle(first.storage));
    const appVersion = await first.storage.getAppMeta(APP_MIGRATION_KEY);
    expect(Number(appVersion)).toBe(Math.max(...APP_MIGRATIONS.map((m) => m.version)));
    await first.storage.close();
    __resetBackfillsForTests();
    __resetHostExtPersistence();
    // 6. Twice is the same.
    const second = await boot(path);
    expect(second.appliedApp).toEqual([]);
    expect(rowCounts(handle(second.storage))).toEqual(counts);
    await second.storage.close();
  }, 300_000);
});
