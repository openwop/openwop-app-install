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
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openSqliteStorage, __sqliteHandleOf } from '../src/storage/sqlite/index.js';
import type { Storage } from '../src/storage/storage.js';
import { runAppMigrations, APP_MIGRATION_KEY } from '../src/host/appMigrations.js';
import { listRegisteredBackfills, runBackfillPass, __resetBackfillsForTests } from '../src/host/backfill/backfillRunner.js';
import { registerTenantKeyBackfills } from '../src/host/backfill/tenantKeyBackfills.js';
import { registerMediaBytesBackfill, registerMediaLegacyRowsBackfill } from '../src/host/backfill/mediaBytesBackfill.js';
import { registerKvNamespaceBackfill } from '../src/host/backfill/kvNamespaceBackfill.js';
import { registerKvJsonCopyBackfill } from '../src/host/backfill/kvJsonCopyBackfill.js';
import { registerLocalKeyRewrapBackfill } from '../src/byok/localKeyRewrap.js';
import { registerSecretEnvelopeBackfill } from '../src/byok/secretEnvelopeMigration.js';
import { configureSecretResolver } from '../src/byok/secretResolver.js';
import { initHostExtPersistence, __resetHostExtPersistence } from '../src/host/hostExtPersistence.js';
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
});
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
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
