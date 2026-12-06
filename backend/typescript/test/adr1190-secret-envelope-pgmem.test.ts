/**
 * ADR 1190 (SEC-2) — the `secret-envelope` backfill on the POSTGRES adapter,
 * through pg-mem: the `__global__` partition reads, the compare-and-swap UPDATE
 * (`… AND encrypted_record = $2`) and the done marker in `__app_meta`. The same
 * scenario runs on real Postgres in `adr1190-secret-envelope-postgres-live.test.ts`.
 *
 * NOT RUN when written (heavy slot held by a peer's train; see the PR body).
 * Witness: make `compareAndSwapEncryptedSecret` in `storage/postgres/index.ts`
 * return false unconditionally — `convertLegacyRow` then loses its swap five
 * times and the slice ends `errored`, not `done`.
 */
import { afterAll, beforeAll, describe, it, vi } from 'vitest';

const { pgMemAdapters } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { newDb } = require('pg-mem') as typeof import('pg-mem');
  const adapters = newDb().adapters.createPg();
  // ADR 1190 grade (64201cf30) — the quarantine now lives in `host_ext_kv` and the job
  // reads it through `kvList`, whose SQL says `LIKE $1 ESCAPE '\'`. pg-mem cannot parse an
  // ESCAPE clause (the d5c50e24c note). Backslash IS Postgres's default LIKE escape, so
  // dropping the clause here is the same query on real Postgres (the live twin of this
  // test runs it verbatim); the adapter's SQL is not changed.
  const stripEscape = (sql: unknown): unknown => (typeof sql === 'string' ? sql.replace(/ ESCAPE '\\'/g, '') : sql);
  class Pool extends adapters.Pool {
    query(sql: unknown, ...rest: unknown[]): unknown {
      return super.query(stripEscape(sql), ...rest);
    }
  }
  return { pgMemAdapters: { ...adapters, Pool } };
});
vi.mock('pg', () => ({ default: pgMemAdapters, ...pgMemAdapters }));

import type { Storage } from '../src/storage/storage.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { runSecretEnvelopeScenario } from './helpers/adr1190SecretEnvelopeScenario.js';

let storage: Storage;

beforeAll(async () => {
  storage = await openPostgresStorage('postgres://test/test');
});

afterAll(async () => {
  await storage.close().catch(() => {});
});

describe('ADR 1190 — secret-envelope on the Postgres adapter (pg-mem)', () => {
  it('re-wraps legacy rows, verifies them, is idempotent, keeps tenant binding, writes the marker', async () => {
    await runSecretEnvelopeScenario(storage, 'adr1190-pgmem');
  });
});
