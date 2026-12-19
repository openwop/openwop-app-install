/**
 * ADR 1185 ISO-9 (Data A+ Wave 3 P6) — the tenant columns on `chat_messages`,
 * `relay_outbound`, `effect_escape_ledger` and `run_budget`, on a REAL Postgres
 * server through the real adapter. `adr1185-iso9-tenant-columns.test.ts` covers
 * SQLite; pg-mem cannot run the chat append (advisory lock on `hashtext`), the
 * scalar subqueries the writers stamp with, or `UPDATE … ANY($n::text[])` as
 * Postgres does.
 *
 * Runs against `OPENWOP_PG_TEST_DSN` (a fresh database is created beside it and
 * dropped afterwards), else skips, as the other `*-postgres-live` files do.
 *
 * Red when: migration 58 is missing, makes a column NOT NULL, loses its lock
 * bound, or is not re-runnable (0); or any shared case in
 * `_iso9TenantColumnsSpec.ts` fails on Postgres's SQL (1–5).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { LATEST_SCHEMA_VERSION, MIGRATIONS } from '../src/storage/postgres/schema.js';
import { PARENT_TENANT_TABLES } from '../src/storage/auditTenant.js';
import { __resetBackfillsForTests } from '../src/host/backfill/backfillRunner.js';
import { defineIso9Spec } from './_iso9TenantColumnsSpec.js';

const envDsn = process.env.OPENWOP_PG_TEST_DSN;

describe.skipIf(!envDsn)('ADR 1185 ISO-9 — tenant columns (real Postgres adapter)', () => {
  const dbName = `iso9_${Date.now().toString(36)}`;
  let storage: Storage;
  let raw: Client;
  const dsnFor = (name: string): string => {
    const u = new URL(envDsn!);
    u.pathname = `/${name}`;
    return u.toString();
  };

  beforeAll(async () => {
    const admin = new Client({ connectionString: envDsn });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    storage = await openStorage(dsnFor(dbName));
    raw = new Client({ connectionString: dsnFor(dbName) });
    await raw.connect();
  }, 120_000);

  afterAll(async () => {
    await raw?.end().catch(() => { /* already closed */ });
    await storage?.close().catch(() => { /* already closed */ });
    const admin = new Client({ connectionString: envDsn });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
    __resetBackfillsForTests();
  });

  it('0. migration 58 ran: four nullable columns, no index on them; it is lock-bounded and re-runnable', async () => {
    const v = await raw.query<{ version: number }>(`SELECT version FROM __schema_version WHERE id = 1`);
    expect(v.rows[0]?.version).toBe(LATEST_SCHEMA_VERSION);
    const cols = await raw.query<{ table_name: string; is_nullable: string; column_default: string | null }>(
      `SELECT table_name, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = current_schema() AND column_name = 'tenant_id' AND table_name = ANY($1::text[]) ORDER BY table_name`,
      [[...PARENT_TENANT_TABLES]],
    );
    expect(cols.rows).toEqual([...PARENT_TENANT_TABLES].sort().map((t) => ({ table_name: t, is_nullable: 'YES', column_default: null })));
    const idx = await raw.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = ANY($1::text[])`,
      [[...PARENT_TENANT_TABLES]],
    );
    expect(idx.rows.filter((r) => /\btenant_id\b/.test(r.indexdef))).toEqual([]);

    // Re-run the step in its own transaction, as the ADR 1163 runner does; the
    // lock bound is SET LOCAL, so it is visible inside and gone after COMMIT.
    const c = new Client({ connectionString: dsnFor(dbName) });
    await c.connect();
    try {
      const before = (await c.query<{ lock_timeout: string }>(`SHOW lock_timeout`)).rows[0]!.lock_timeout;
      await c.query('BEGIN');
      await MIGRATIONS[58]!(c);
      expect((await c.query<{ lock_timeout: string }>(`SHOW lock_timeout`)).rows[0]!.lock_timeout).toBe('5s');
      await c.query('COMMIT');
      expect((await c.query<{ lock_timeout: string }>(`SHOW lock_timeout`)).rows[0]!.lock_timeout).toBe(before);

      // The bound bites: with `chat_messages` held by another transaction, the
      // step fails fast (and rolls back whole) instead of queueing every later
      // reader and writer of the table behind its ACCESS EXCLUSIVE wait.
      await raw.query('BEGIN');
      await raw.query('LOCK TABLE chat_messages IN ACCESS SHARE MODE');
      const t0 = Date.now();
      await c.query('BEGIN');
      await expect(MIGRATIONS[58]!(c)).rejects.toThrow(/lock timeout/i);
      await c.query('ROLLBACK');
      expect(Date.now() - t0).toBeLessThan(15_000);
      await raw.query('ROLLBACK');
      // The next boot's retry succeeds.
      await c.query('BEGIN');
      await MIGRATIONS[58]!(c);
      await c.query('COMMIT');
    } finally {
      await raw.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }, 60_000);

  defineIso9Spec({
    storage: () => storage,
    query: async (sql, params = []) => {
      let n = 0;
      const res = await raw.query(sql.replace(/\?/g, () => `$${++n}`), [...params]);
      return res.rows as Array<Record<string, unknown>>;
    },
    // ADR 1222 D3: the NOT VALID key comes from a boot reconciler that boot does
    // not await, so a missing run is refused once it has committed and written
    // with a NULL tenant before. The SQLite file pins each outcome on its own.
    orphanRunChild: 'either',
    insertLegacyOrphanEscape: async ({ runId, createdAt }) => {
      try {
        await raw.query(`INSERT INTO effect_escape_ledger (run_id, node_id, invocation_id, effect_kind, created_at) VALUES ($1, 'n', 'i', 'http', $2)`, [runId, createdAt]);
        return true;
      } catch (err) {
        // 23503: the key enforces new rows, so no orphan can be written now.
        if ((err as { code?: unknown }).code === '23503') return false;
        throw err;
      }
    },
  });
});
