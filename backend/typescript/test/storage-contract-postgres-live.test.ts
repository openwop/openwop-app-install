/**
 * ADR 1200 § SEC-7 — the storage contract suite on a REAL Postgres.
 *
 * The same case list `test/storage-adapter-parity.test.ts` runs on SQLite and
 * pg-mem (`test/support/storageContractCases.ts`), here against
 * `OPENWOP_PG_TEST_DSN`. Nothing is skipped per case: pg-mem's gaps
 * (`CONTRACT_PG_MEM_INCOMPAT` in the parity file) are exactly what this leg
 * exists to run.
 *
 * Lanes: the SEC-6 real-Postgres lane (`OPENWOP_CI_PG_LIVE=1`,
 * `scripts/pg-live-lane.sh`) runs it in its own scratch database and fails it if
 * anything skips. Without a DSN (the default `npm run ci` gate) the whole file
 * skips with a notice. By hand:
 *   OPENWOP_PG_TEST_DSN=postgres://… node node_modules/vitest/vitest.mjs run test/storage-contract-postgres-live.test.ts
 * Every id the cases write is unique per run, so the list can re-run, in any
 * order, on a database it has used before (the rows are left behind). It is NOT
 * safe beside a concurrent writer to the same database: some cases read or drain
 * host-wide (the countPrunableEngineRows delta, the expired-secret and
 * terminal-run drains). The lane gives each file its own scratch database (C-4).
 */
import { afterAll, beforeAll, describe } from 'vitest';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import type { Storage } from '../src/storage/storage.js';
import { registerStorageContractCases } from './support/storageContractCases.js';

const dsn = process.env.OPENWOP_PG_TEST_DSN;
let storage: Storage | null = null;

if (!dsn) {
  // Module scope: vitest runs no hooks for a file whose every case is skipped.
  process.stderr.write('[storage-contract-postgres-live] no OPENWOP_PG_TEST_DSN — skipping every real-Postgres contract case.\n');
}

beforeAll(async () => {
  if (dsn) storage = await openPostgresStorage(dsn);
});

afterAll(async () => {
  await storage?.close();
});

describe.skipIf(!dsn)('storage contract on real Postgres (ADR 1200 SEC-7)', () => {
  registerStorageContractCases({
    label: 'postgres (live)',
    kind: 'postgres',
    storage: () => {
      if (!storage) throw new Error('live storage not opened');
      return storage;
    },
  });
});
