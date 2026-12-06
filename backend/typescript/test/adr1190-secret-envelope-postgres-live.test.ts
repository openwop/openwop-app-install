/**
 * ADR 1190 (SEC-2) — the `secret-envelope` backfill on REAL Postgres.
 *
 * Runs only when `OPENWOP_PG_TEST_DSN` names a SCRATCH database (the job walks
 * the whole `__global__` partition of `byok_secrets`, so an unrelated legacy row
 * there would block it). Skips with a notice otherwise. Live-infra: not run in
 * `npm run ci`.
 *
 * NOT RUN when written (heavy slot held by a peer's train; see the PR body).
 * Witness: the same as the pg-mem twin — a `compareAndSwapEncryptedSecret` that
 * never swaps leaves the slice `errored`.
 */
import { afterAll, beforeAll, describe, it } from 'vitest';
import type { Storage } from '../src/storage/storage.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { runSecretEnvelopeScenario } from './helpers/adr1190SecretEnvelopeScenario.js';

const dsn = process.env.OPENWOP_PG_TEST_DSN;
let storage: Storage | null = null;

beforeAll(async () => {
  if (!dsn) {
    console.warn('[adr1190-secret-envelope-postgres-live] OPENWOP_PG_TEST_DSN is not set — skipping.');
    return;
  }
  storage = await openPostgresStorage(dsn);
}, 60_000);

afterAll(async () => {
  if (storage) await storage.close().catch(() => {});
});

describe.skipIf(!dsn)('ADR 1190 — secret-envelope on real Postgres', () => {
  it('re-wraps legacy rows, verifies them, is idempotent, keeps tenant binding, writes the marker', async () => {
    await runSecretEnvelopeScenario(storage!, `adr1190-live-${Date.now()}`);
  }, 60_000);
});
