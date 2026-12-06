/**
 * ADR 1180 P2 — the `host_ext_kv` stamp columns on the Postgres adapter, via
 * pg-mem (the hermetic Postgres every adapter test uses). Proves the adapter's
 * SQL — the COALESCE upsert, the version bump and the guarded UPDATE — parses
 * and behaves there, and that migration 54 is re-runnable. Real Postgres is
 * `adr1180-kv-columns-postgres-live.test.ts`.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { pgMemAdapters } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { newDb } = require('pg-mem') as typeof import('pg-mem');
  return { pgMemAdapters: newDb().adapters.createPg() };
});
vi.mock('pg', () => ({ default: pgMemAdapters, ...pgMemAdapters }));

import pg from 'pg';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { MIGRATIONS } from '../src/storage/postgres/schema.js';
import type { Storage } from '../src/storage/storage.js';
import { defineKvColumnsSpec, type RawKvRow } from './_adr1180KvColumnsSpec.js';

const DSN = 'postgres://test/test';
let storage: Storage;
let client: pg.Client;

beforeAll(async () => {
  storage = await openPostgresStorage(DSN);
  client = new pg.Client({ connectionString: DSN });
  await client.connect();
});

describe('ADR 1180 P2 — postgres adapter (pg-mem)', () => {
  defineKvColumnsSpec({
    storage: () => storage,
    ns: 'adr1180pgmem',
    doNothingReturningReportsConflict: true,
    raw: async (k) => {
      const { rows } = await client.query<{ ns: string | null; tenant_id: string | null; version: string | number; expires_at: string | null }>(
        `SELECT ns, tenant_id, version, expires_at FROM host_ext_kv WHERE k = $1`, [k]);
      const r = rows[0];
      return r ? ({ ns: r.ns, tenant_id: r.tenant_id, version: Number(r.version), expires_at: r.expires_at } satisfies RawKvRow) : null;
    },
  });

  it('migration 54 is re-runnable', async () => {
    await expect(MIGRATIONS[54]!(client)).resolves.toBeUndefined();
    await expect(MIGRATIONS[54]!(client)).resolves.toBeUndefined();
  });
});
