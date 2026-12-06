#!/usr/bin/env node
/**
 * Apply the backend's Postgres MIGRATIONS to ONE database URL, then prove the
 * recorded version is LATEST_SCHEMA_VERSION (ADR 1169 F6 rehearsal).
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
const { applyMigrations, LATEST_SCHEMA_VERSION } = await import(pathToFileURL(join(ROOT, 'backend/typescript/src/storage/postgres/schema.ts')).href);
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const t0 = Date.now();
  await applyMigrations(client);
  const v = (await client.query('SELECT version FROM __schema_version WHERE id = 1')).rows[0]?.version;
  if (Number(v) !== LATEST_SCHEMA_VERSION) { console.error(`apply-pg-migrations: recorded version ${v} ≠ LATEST ${LATEST_SCHEMA_VERSION}`); process.exit(1); }
  console.log(`  migrated  ${dbName} to schema ${v} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
} finally {
  await client.end();
}
