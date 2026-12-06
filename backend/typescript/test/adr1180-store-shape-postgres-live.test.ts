/**
 * ADR 1180 P1 (DOC-1) — the feature-store measurement's SQL on REAL Postgres.
 *
 * Runs against `OPENWOP_PG_TEST_DSN` when set, else a `postgres:15` container,
 * else skips. pg-mem cannot run `string_to_array` slices joined against
 * `unnest($1::text[])` or `pg_total_relation_size`, which is why the unit test
 * runs on sqlite and this one exists. The SAME fixture as
 * `adr1180-store-shape.test.ts` (test/helpers/adr1180StoreShapeFixture.ts), so
 * the SQL rule and the `kvGroupOf` rule SQLite runs cannot drift apart.
 *
 * Red when: the Postgres grouping differs from the fixture (longest match,
 * id-less key, unregistered/other fallbacks, octet bytes, oldest write); the
 * table size is missing.
 *
 * Live-infra: skipped in `npm run ci` (OPENWOP_SKIP_TESTCONTAINERS=1).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execSync } from 'node:child_process';
import pg from 'pg';
import type { Storage } from '../src/storage/storage.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { ADR1180_PREFIXES, ADR1180_ROWS, expectAdr1180Shape, seedAdr1180 } from './helpers/adr1180StoreShapeFixture.js';

function dockerReachable(): boolean {
  if (process.env.OPENWOP_SKIP_TESTCONTAINERS === '1') return false;
  try { execSync('docker info > /dev/null 2>&1', { timeout: 5000 }); return true; } catch { return false; }
}
const externalDsn = process.env.OPENWOP_PG_TEST_DSN;
const available = !!externalDsn || dockerReachable();

let storage: Storage | null = null;
let client: pg.Client | null = null;
let stopContainer: (() => Promise<unknown>) | null = null;

const clearFixture = async (): Promise<void> => {
  await client!.query(`DELETE FROM host_ext_kv WHERE k = ANY($1::text[])`, [ADR1180_ROWS.map(([k]) => k)]);
};

beforeAll(async () => {
  if (!available) {
    console.warn('[adr1180-store-shape-postgres-live] no OPENWOP_PG_TEST_DSN and no Docker — skipping.');
    return;
  }
  let dsn = externalDsn ?? '';
  if (!externalDsn) {
    const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
    const c = await new PostgreSqlContainer('postgres:15').start();
    dsn = c.getConnectionUri();
    stopContainer = () => c.stop();
  }
  storage = await openPostgresStorage(dsn);
  client = new pg.Client({ connectionString: dsn });
  await client.connect();
  await client.query(`DELETE FROM host_ext_kv WHERE k LIKE '%adr1180%'`);
  await seedAdr1180(storage);
}, 180_000);

afterAll(async () => {
  if (client) {
    await clearFixture().catch(() => {});
    await client.end().catch(() => {});
  }
  if (storage) await storage.close().catch(() => {});
  if (stopContainer) await stopContainer().catch(() => {});
}, 60_000);

describe.skipIf(!available)('ADR 1180 kvNamespaceStats on real Postgres', () => {
  it('groups exactly as the sqlite adapter does, and reports the table size', async () => {
    const stats = await storage!.kvNamespaceStats!(ADR1180_PREFIXES);
    expectAdr1180Shape(stats);
    expect(typeof stats.tableBytes).toBe('number');
    expect(stats.tableBytes!).toBeGreaterThan(0);
  });

  it('with no registered prefixes, the parent namespace is one unregistered group', async () => {
    const stats = await storage!.kvNamespaceStats!([]);
    expect(stats.groups.find((x) => x.keyPrefix === 'hostext:adr1180:')).toMatchObject({ kind: 'unregistered', rows: 6, bytes: 24 });
    expect(stats.groups.some((x) => x.kind === 'registered')).toBe(false);
  });
});
