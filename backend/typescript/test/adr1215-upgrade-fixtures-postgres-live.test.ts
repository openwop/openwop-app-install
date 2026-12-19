/**
 * ADR 1215 D6 (P5) — the upgrade fixture test, Postgres half (the ADR 1200
 * real-Postgres lane: `OPENWOP_PG_TEST_DSN=<superuser DSN> npm run ci:pg-live`).
 *
 * The SQLite half (`adr1215-upgrade-fixtures.test.ts`) explains the six D6
 * conditions. Here each fixture's `postgres.sql.gz` (a plain `pg_dump`) is
 * restored with `psql` into its own scratch database, booted through the real
 * path (`openPostgresStorage` runs the locked schema migrations, then
 * `runAppMigrations` and every boot backfill), and compared with a fresh
 * install's database: columns, indexes, constraints, row-level security and
 * policies. PostgreSQL 15 is the floor (D6).
 *
 * `psql` is found in `OPENWOP_FIXTURE_PG_BIN`, then Postgres.app's default
 * path (the same lookup as `scripts/build-upgrade-fixture.sh`), then `PATH`.
 * With a DSN set and no `psql`, the file fails rather than skips: a skip here
 * reads as a pass.
 *
 * Sabotage witnesses (P5 row): skip one conversion in the pass loop → check 4
 * reds; drop an index after the upgrade → check 2 reds.
 *
 * unique-kill: backend/typescript/src/host/backfill/backfillRunner.ts — the pass loop skips one conversion on a restored Postgres release database
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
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
const envDsn = process.env.OPENWOP_PG_TEST_DSN;

interface Allowed { fixture: string; item: string; reason: string }
interface Seeded {
  owner: { userId: string };
  workspaces: Array<{ workspaceId: string; kind: string }>;
  projects: Array<{ projectId: string; tenantId: string }>;
}
interface FixtureManifest {
  fixture: string;
  built: boolean;
  seeded?: { postgres?: Seeded };
  rowCounts?: { postgres?: Record<string, number> };
}

const fixtures = readdirSync(DIR)
  .filter((d) => statSync(join(DIR, d)).isDirectory())
  .map((d) => JSON.parse(readFileSync(join(DIR, d, 'manifest.json'), 'utf8')) as FixtureManifest)
  .filter((m) => m.built)
  .map((m) => m.fixture)
  .sort();
const allowlist = (JSON.parse(readFileSync(join(DIR, 'schema-allowlist.json'), 'utf8')) as { postgres: Allowed[] }).postgres;

function findPsql(): string | null {
  const dirs = [process.env.OPENWOP_FIXTURE_PG_BIN, join(homedir(), 'Applications/Postgres.app/Contents/Versions/15/bin'), '/Applications/Postgres.app/Contents/Versions/15/bin'];
  for (const d of dirs) if (d && existsSync(join(d, 'psql'))) return join(d, 'psql');
  const which = spawnSync('which', ['psql'], { encoding: 'utf8' });
  return which.status === 0 && which.stdout.trim() ? which.stdout.trim() : null;
}

const FIXTURE_BYOK_KEY = createHash('sha256').update('openwop-upgrade-fixture-byok').digest('hex');
const RUN = `owp_adr1215_${Date.now().toString(36)}`;
const created: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
let tmp = '';

function dbUrl(name: string): string {
  const u = new URL(envDsn!);
  u.pathname = `/${name}`;
  return u.toString();
}

async function admin<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: envDsn });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

async function createDb(name: string): Promise<string> {
  await admin(async (c) => {
    await c.query(`DROP DATABASE IF EXISTS ${name}`);
    await c.query(`CREATE DATABASE ${name}`);
  });
  created.push(name);
  return dbUrl(name);
}

function registerBootBackfills(storage: Storage): void {
  registerLocalKeyRewrapBackfill();
  registerSecretEnvelopeBackfill();
  registerTenantKeyBackfills();
  registerMediaBytesBackfill();
  registerMediaLegacyRowsBackfill();
  registerKvNamespaceBackfill(storage);
  registerKvJsonCopyBackfill(storage);
}

async function boot(url: string): Promise<{ storage: Storage; appliedApp: number[] }> {
  const storage = await openPostgresStorage(url);
  initHostExtPersistence(storage);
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

function reset(): void {
  __resetBackfillsForTests();
  __resetHostExtPersistence();
}

async function schemaOf(url: string): Promise<Set<string>> {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    const out = new Set<string>();
    for (const r of (await c.query(`SELECT table_name t, column_name c, data_type d, is_nullable n, coalesce(column_default,'') df FROM information_schema.columns WHERE table_schema='public'`)).rows) {
      out.add(`column ${r.t}.${r.c} ${r.d} nullable=${r.n} default=${r.df}`);
    }
    for (const r of (await c.query(`SELECT indexname i, indexdef d FROM pg_indexes WHERE schemaname='public'`)).rows) out.add(`index ${r.i}: ${r.d}`);
    for (const r of (await c.query(`SELECT c.conrelid::regclass::text t, c.conname n, pg_get_constraintdef(c.oid) d FROM pg_constraint c JOIN pg_namespace s ON s.oid=c.connamespace WHERE s.nspname='public'`)).rows) out.add(`constraint ${r.t}.${r.n}: ${r.d}`);
    for (const r of (await c.query(`SELECT relname t, relrowsecurity r, relforcerowsecurity f FROM pg_class k JOIN pg_namespace s ON s.oid=k.relnamespace WHERE s.nspname='public' AND k.relkind IN ('r','p')`)).rows) out.add(`table ${r.t} rls=${r.r} force=${r.f}`);
    for (const r of (await c.query(`SELECT tablename t, policyname p, cmd, coalesce(qual,'') q, coalesce(with_check,'') w FROM pg_policies WHERE schemaname='public'`)).rows) out.add(`policy ${r.t}.${r.p} ${r.cmd} using=${r.q} check=${r.w}`);
    return out;
  } finally { await c.end(); }
}

async function rowCounts(url: string): Promise<Record<string, number>> {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    const out: Record<string, number> = {};
    const tables = (await c.query(`SELECT tablename FROM pg_tables WHERE schemaname='public'`)).rows as Array<{ tablename: string }>;
    for (const { tablename } of tables) out[tablename] = Number((await c.query(`SELECT count(*)::int n FROM public."${tablename.replace(/"/g, '""')}"`)).rows[0].n);
    return out;
  } finally { await c.end(); }
}

describe.skipIf(!envDsn)('ADR 1215 D6 — upgrade fixtures (real Postgres)', () => {
  const psql = findPsql();
  let freshSchema: Set<string>;

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'owp-upgrade-fixture-pg-'));
    for (const k of ['OPENWOP_BYOK_ENCRYPTION_KEY', 'OPENWOP_BYOK_EPHEMERAL']) savedEnv[k] = process.env[k];
    process.env.OPENWOP_BYOK_ENCRYPTION_KEY = FIXTURE_BYOK_KEY;
    process.env.OPENWOP_BYOK_EPHEMERAL = 'false';
    const major = await admin(async (c) => Number((await c.query(`SHOW server_version_num`)).rows[0].server_version_num) / 10000);
    expect(Math.floor(major), 'PostgreSQL 15 is the floor (ADR 1215 D6)').toBeGreaterThanOrEqual(15);
    const url = await createDb(`${RUN}_fresh`);
    // Two boots: the run-child foreign keys (ADR 1222 D3) are added by a boot
    // reconciler that try-locks the app migration lock and retries in 3 minutes
    // when it is busy, which it is during a fresh install's first boot. The
    // schema is compared once the install has settled, for both sides.
    for (let i = 0; i < 2; i += 1) {
      const { storage } = await boot(url);
      await storage.close();
      reset();
    }
    freshSchema = await schemaOf(url);
  }, 300_000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(savedEnv)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await admin(async (c) => { for (const n of created) await c.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`); });
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }, 120_000);

  afterEach(reset);

  it('finds psql to restore the dumps', () => {
    expect(psql, 'psql not found: set OPENWOP_FIXTURE_PG_BIN').not.toBeNull();
  });

  it.each(fixtures)('%s upgrades and meets all six D6 conditions', async (name) => {
    const manifest = JSON.parse(readFileSync(join(DIR, name, 'manifest.json'), 'utf8')) as FixtureManifest;
    const url = await createDb(`${RUN}_${name.replace(/[^a-z0-9]/gi, '_')}`);
    const restore = spawnSync(psql!, [url, '-q', '-v', 'ON_ERROR_STOP=1'], { input: gunzipSync(readFileSync(join(DIR, name, 'postgres.sql.gz'))), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    expect(restore.status, `psql restore failed: ${restore.stderr}`).toBe(0);

    // 1. Upgrade through the real boot path.
    const first = await boot(url);

    // 4. Everything converted (asked before closing the storage the jobs use).
    for (const job of listRegisteredBackfills()) {
      if (!job.remaining) continue;
      if (job.applies && !(await job.applies(first.storage))) continue;
      const left = await job.remaining(first.storage);
      // null means the job could not count (backfillRunner): not proof of done.
        expect(left, `${job.id} has ${left} rows left (null = could not count)`).toBe(0);
    }

    // 5. It serves.
    const seeded = manifest.seeded?.postgres;
    expect(seeded, 'manifest has no seeded data').toBeTruthy();
    const workspaces = await listWorkspacesForSubject(seeded!.owner.userId);
    for (const ws of seeded!.workspaces.filter((w) => w.kind !== 'personal')) {
      expect(workspaces.map((w) => w.tenantId), `workspace ${ws.kind} not listed`).toContain(ws.workspaceId);
    }
    for (const p of seeded!.projects) {
      expect((await listProjects(p.tenantId)).map((x) => x.id), 'project not listed').toContain(p.projectId);
    }
    const appVersion = await first.storage.getAppMeta(APP_MIGRATION_KEY);
    await first.storage.close();
    reset();

    // 3. Nothing lost.
    const counts = await rowCounts(url);
    for (const [table, n] of Object.entries(manifest.rowCounts?.postgres ?? {})) {
      expect(counts[table] ?? 0, `${table} lost rows`).toBeGreaterThanOrEqual(n);
    }

    // 6. Twice is the same.
    const second = await boot(url);
    expect(second.appliedApp, 'second boot applied app migrations').toEqual([]);
    expect(await second.storage.getAppMeta(APP_MIGRATION_KEY)).toBe(appVersion);
    await second.storage.close();
    reset();
    expect(await rowCounts(url), 'second boot changed row counts').toEqual(counts);

    // 2. Schema equality, less the allowlist for this fixture (after the second
    // boot, like the fresh side: see beforeAll).
    const allowed = new Set(allowlist.filter((a) => a.fixture === name).map((a) => a.item));
    const got = await schemaOf(url);
    const missing = [...freshSchema].filter((s) => !got.has(s) && !allowed.has(s));
    const extra = [...got].filter((s) => !freshSchema.has(s) && !allowed.has(s));
    expect({ missing, extra }, 'upgraded schema differs from a fresh install').toEqual({ missing: [], extra: [] });
    expect([...allowed].filter((s) => freshSchema.has(s) === got.has(s)), 'stale allowlist entries (shrink-only)').toEqual([]);
  }, 600_000);
});
