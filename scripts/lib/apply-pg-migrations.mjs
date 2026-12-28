#!/usr/bin/env node
/**
 * Apply the backend's Postgres MIGRATIONS to ONE database URL, then prove the
 * recorded version is the one the boot will reach (ADR 1169 F6 rehearsal).
 *
 * The grant: MIGRATION_CONTRACT_GRANT (set by the guard), else
 * OPENWOP_PG_CONTRACT_GRANT, else 'all'. Under a grant the rehearsal applies the
 * SAME subset the new revision's boot will: it skips each ungranted contract and
 * the steps declared to run after it, and applies the rest (ADR 1374, correcting
 * the 2026-12-20 "stop below it"). The recorded version must be the highest step
 * that ran and the recorded skipped list must equal what the runner reported.
 * With 'all' that is LATEST_SCHEMA_VERSION and an empty list, as before.
 *
 *   ( cd backend/typescript && node --import tsx ../../scripts/lib/apply-pg-migrations.mjs <postgres-url> )
 *
 * Runs the real `applyMigrations` from src/storage/postgres/schema.ts (through tsx),
 * the same function the server runs at boot. It refuses a URL whose database name
 * does not start with OPENWOP_REHEARSAL_DB_PREFIX (default `owp_rehearsal_`), so a
 * mistyped production URL cannot be migrated by a rehearsal.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const url = process.argv[2];
const prefix = process.env.OPENWOP_REHEARSAL_DB_PREFIX ?? 'owp_rehearsal_';
if (!url) { console.error('usage: apply-pg-migrations.mjs <postgres-url>'); process.exit(2); }
const dbName = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
if (!dbName.startsWith(prefix)) { console.error(`apply-pg-migrations: refusing "${dbName}" — a rehearsal database name starts with "${prefix}"`); process.exit(2); }
const pg = createRequire(join(ROOT, 'backend/typescript/package.json'))('pg');
const { applyMigrations, parseContractGrant, LATEST_SCHEMA_VERSION } = await import(pathToFileURL(join(ROOT, 'backend/typescript/src/storage/postgres/schema.ts')).href);
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const t0 = Date.now();
  const raw = process.env.MIGRATION_CONTRACT_GRANT ?? process.env.OPENWOP_PG_CONTRACT_GRANT;
  const { grant, invalid } = parseContractGrant(raw);
  if (invalid !== undefined) console.error(`apply-pg-migrations: grant "${invalid}" is not a number or 'all' — no contract will run (as at boot)`);
  const out = await applyMigrations(client, undefined, { contractGrant: grant });
  const pendingIds = out.pending.map((p) => p.version);
  let expected = out.from;
  for (let v = 1; v <= LATEST_SCHEMA_VERSION; v++) if (!pendingIds.includes(v) && v > expected) expected = v;
  const row = (await client.query('SELECT version, deferred_versions FROM __schema_version WHERE id = 1')).rows[0];
  const v = row?.version;
  if (Number(v) !== expected) { console.error(`apply-pg-migrations: recorded version ${v} ≠ expected ${expected} (LATEST ${LATEST_SCHEMA_VERSION}, grant ${grant}, not run: ${pendingIds.join(',') || 'none'})`); process.exit(1); }
  if (String(row?.deferred_versions ?? '') !== pendingIds.join(',')) { console.error(`apply-pg-migrations: recorded not-run list "${row?.deferred_versions}" ≠ the runner's "${pendingIds.join(',')}"`); process.exit(1); }
  const note = out.pending.length ? ` — NOT rehearsed: ${out.pending.map((p) => `${p.version} (${p.reason === 'contract-not-granted' ? 'contract not granted' : `waits for ${p.waitsFor.join(',')}`})`).join(', ')}; the boot will not run them either (grant ${grant})` : '';
  console.log(`  migrated  ${dbName} to schema ${v} in ${((Date.now() - t0) / 1000).toFixed(1)}s${note}`);
} finally {
  await client.end();
}
