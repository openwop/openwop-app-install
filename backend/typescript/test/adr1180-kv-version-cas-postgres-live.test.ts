/**
 * ADR 1180 P5 — compare-and-swap checks the row version as well as the text, on
 * REAL Postgres: the `AND version = $8` guarded UPDATE, the versioned single-row
 * and prefix reads, and a concurrent race resolved by the database. The same
 * shared spec as the sqlite lanes (`_adr1180KvVersionCasSpec.ts`).
 *
 * Runs against `OPENWOP_PG_TEST_DSN` when set, else skips with a notice. Every
 * key it writes is under `adr1180vcl`, deleted before and after.
 *
 * Live-infra: skipped in `npm run ci` (no DSN), so it is not sabotage-probed in
 * the gate.
 */
import { afterAll, beforeAll, describe } from 'vitest';
import pg from 'pg';
import type { Storage } from '../src/storage/storage.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { defineKvVersionCasSpec } from './_adr1180KvVersionCasSpec.js';

const dsn = process.env.OPENWOP_PG_TEST_DSN;
let storage: Storage | null = null;
let client: pg.Client | null = null;

const cleanup = async (): Promise<void> => {
  await client?.query(`DELETE FROM host_ext_kv WHERE k LIKE '%adr1180vcl%'`);
};

beforeAll(async () => {
  if (!dsn) {
    console.warn('[adr1180-kv-version-cas-postgres-live] no OPENWOP_PG_TEST_DSN — skipping.');
    return;
  }
  storage = await openPostgresStorage(dsn);
  client = new pg.Client({ connectionString: dsn });
  await client.connect();
  await cleanup();
});

afterAll(async () => {
  await cleanup();
  await client?.end();
  await storage?.close();
});

describe.skipIf(!dsn)('ADR 1180 P5 — postgres live', () => {
  defineKvVersionCasSpec({ storage: () => storage!, ns: 'adr1180vcl' });
});
