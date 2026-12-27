/**
 * ADR 1180 P3 — the `kv-namespace-stamp` backfill on REAL Postgres: the
 * `unnest` stamp statement, the byte-order unstamped page, and `LIKE ANY`
 * remaining-count. The same shared spec as the sqlite lane
 * (`_adr1180KvBackfillSpec.ts`), so the two adapters cannot drift.
 *
 * Runs against `OPENWOP_PG_TEST_DSN` when set, else skips with a notice. The
 * spec counts every unregistered `hostext:` row in the table, so point it at a
 * database of its own (e.g. a fresh `CREATE DATABASE`). Every key it writes is
 * under `adr1180bfl`, deleted before and after.
 *
 * Live-infra: skipped in `npm run ci` (no DSN), so it is not sabotage-probed in
 * the gate.
 */
import { afterAll, beforeAll, describe } from 'vitest';
import pg from 'pg';
import type { Storage } from '../src/storage/storage.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { defineKvBackfillSpec, type RawStampRow } from './_adr1180KvBackfillSpec.js';

const dsn = process.env.OPENWOP_PG_TEST_DSN;
let storage: Storage | null = null;
let client: pg.Client | null = null;

const cleanup = async (): Promise<void> => {
  await client?.query(`DELETE FROM host_ext_kv WHERE k LIKE '%adr1180bfl%'`);
};

beforeAll(async () => {
  if (!dsn) {
    console.warn('[adr1180-kv-backfill-postgres-live] no OPENWOP_PG_TEST_DSN — skipping.');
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

describe.skipIf(!dsn)('ADR 1180 P3 — postgres live', () => {
  defineKvBackfillSpec({
    storage: () => storage!,
    ns: 'adr1180bfl',
    raw: async (k) => {
      const { rows } = await client!.query<{ v: string; ns: string | null; tenant_id: string | null; version: string; updated_at: string }>(
        `SELECT v, ns, tenant_id, version, updated_at FROM host_ext_kv WHERE k = $1`, [k]);
      const r = rows[0];
      return r ? ({ v: r.v, ns: r.ns, tenant_id: r.tenant_id, version: Number(r.version), updated_at: r.updated_at } satisfies RawStampRow) : null;
    },
    clear: async (keys) => { await client!.query(`DELETE FROM host_ext_kv WHERE k = ANY($1::text[])`, [keys]); },
    expiresAt: async (k) => (await client!.query<{ expires_at: string | null }>(`SELECT expires_at FROM host_ext_kv WHERE k = $1`, [k])).rows[0]?.expires_at ?? null,
  });
});
