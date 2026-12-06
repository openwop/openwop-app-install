/**
 * ADR 1180 P2 — the `host_ext_kv` stamp columns on REAL Postgres.
 *
 * Runs against `OPENWOP_PG_TEST_DSN` when set, else skips with a notice (no
 * Docker fallback: this lane is run by hand with a local Postgres 15). Every
 * key it writes is under `adr1180live`, deleted before and after, so it is safe
 * on a shared test database. Pins the same behaviour as the sqlite and pg-mem
 * lanes, the migration's column types and partial index on the real catalog,
 * and that migration 54 is re-runnable against a database that already has it.
 *
 * Live-infra: skipped in `npm run ci` (no DSN), so it is not sabotage-probed in
 * the gate.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import type { Storage } from '../src/storage/storage.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { MIGRATIONS } from '../src/storage/postgres/schema.js';
import { defineKvColumnsSpec, type RawKvRow } from './_adr1180KvColumnsSpec.js';

const dsn = process.env.OPENWOP_PG_TEST_DSN;
let storage: Storage | null = null;
let client: pg.Client | null = null;

const cleanup = async () => {
  await client?.query(`DELETE FROM host_ext_kv WHERE k LIKE '%adr1180live%'`);
};

beforeAll(async () => {
  if (!dsn) {
    console.warn('[adr1180-kv-columns-postgres-live] no OPENWOP_PG_TEST_DSN — skipping.');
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

describe.skipIf(!dsn)('ADR 1180 P2 — postgres live', () => {
  defineKvColumnsSpec({
    storage: () => storage!,
    ns: 'adr1180live',
    raw: async (k) => {
      const { rows } = await client!.query<{ ns: string | null; tenant_id: string | null; version: string; expires_at: string | null }>(
        `SELECT ns, tenant_id, version, expires_at FROM host_ext_kv WHERE k = $1`, [k]);
      const r = rows[0];
      return r ? ({ ns: r.ns, tenant_id: r.tenant_id, version: Number(r.version), expires_at: r.expires_at } satisfies RawKvRow) : null;
    },
  });

  it('the columns and indexes exist with the declared types', async () => {
    const { rows } = await client!.query<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>(
      `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'host_ext_kv' AND column_name IN ('ns', 'tenant_id', 'version', 'expires_at') ORDER BY column_name`);
    expect(rows).toEqual([
      { column_name: 'expires_at', data_type: 'text', is_nullable: 'YES', column_default: null },
      { column_name: 'ns', data_type: 'text', is_nullable: 'YES', column_default: null },
      { column_name: 'tenant_id', data_type: 'text', is_nullable: 'YES', column_default: null },
      { column_name: 'version', data_type: 'bigint', is_nullable: 'NO', column_default: '0' },
    ]);
    const idx = await client!.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'host_ext_kv' AND indexname IN ('host_ext_kv_ns_tenant', 'host_ext_kv_expires_at') ORDER BY indexname`);
    expect(idx.rows.map((r) => r.indexname)).toEqual(['host_ext_kv_expires_at', 'host_ext_kv_ns_tenant']);
    expect(idx.rows[0]!.indexdef).toMatch(/WHERE \(expires_at IS NOT NULL\)/);
  });

  it('KV-2: the fold computes the stamp in SQL, so a backfill stamp set between its read and its write survives', async () => {
    // A pre-backfill row (no stamps) whose value names the source tenant.
    const k = 'hostext:adr1180live:race:r1';
    await storage!.kvSet(k, JSON.stringify({ id: 'r1', tenantId: 'anon:adr1180live-race-src' }));
    // Interleave the backfill exactly between the fold's candidate read and its
    // write: after the fold's SELECT returns, stamp the row on another connection.
    const original = pg.Client.prototype.query;
    let stamped = false;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const text = typeof args[0] === 'string' ? args[0] : '';
      const result = (original as (...a: unknown[]) => unknown).apply(this, args);
      if (stamped || this === client || !/SELECT k, v, ns, tenant_id, expires_at FROM host_ext_kv/.test(text)) return result;
      stamped = true;
      return (result as Promise<unknown>).then(async (rows) => {
        // `client` passes straight through the spy (the `this === client` guard).
        await client!.query(`UPDATE host_ext_kv SET ns = 'adr1180live:race', tenant_id = 'anon:adr1180live-race-src' WHERE k = $1`, [k]);
        return rows;
      });
    } as typeof pg.Client.prototype.query);
    try {
      await storage!.reassignTenant('anon:adr1180live-race-src', 'adr1180live-race-dst');
    } finally {
      spy.mockRestore();
    }
    expect(stamped).toBe(true);
    const { rows } = await client!.query<{ ns: string | null; tenant_id: string | null; v: string }>(
      `SELECT ns, tenant_id, v FROM host_ext_kv WHERE k = $1`, [k]);
    // The old code wrote back the NULL it read; the backfill's stamp must instead
    // follow the fold to the destination.
    expect(rows[0]).toMatchObject({ ns: 'adr1180live:race', tenant_id: 'adr1180live-race-dst' });
    expect(JSON.parse(rows[0]!.v)).toEqual({ id: 'r1', tenantId: 'adr1180live-race-dst' });
  });

  it('migration 54 is re-runnable against a database that already has it', async () => {
    await client!.query('BEGIN');
    try {
      await MIGRATIONS[54]!(client!);
      await MIGRATIONS[54]!(client!);
    } finally {
      await client!.query('ROLLBACK');
    }
  });
});
