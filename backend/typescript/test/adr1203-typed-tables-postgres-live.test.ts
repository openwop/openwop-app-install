/**
 * ADR 1203 P1 (plan DOC-8) — the typed-table contract and parity on REAL
 * Postgres (the SEC-6 lane, ADR 1200).
 *
 * Runs against `OPENWOP_PG_TEST_DSN` when set, else a `postgres:15` container,
 * else skips. With a DSN it creates a scratch database beside it (the fixture
 * table would otherwise join the `tenant_id` introspection of any peer using
 * the same database) and drops it after; without CREATEDB it uses the DSN's
 * database and drops the fixture objects after.
 *
 * What pg-mem cannot show: BIGINT as BIGINT, real `ON CONFLICT … RETURNING`,
 * a LIMIT honoured inside a subquery, and the ADR 1189 tenant-stamped
 * transaction on a real connection.
 *
 * Live-infra: skipped in `npm run ci` (OPENWOP_SKIP_TESTCONTAINERS=1).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execSync } from 'node:child_process';
import pg from 'pg';
import type { Storage } from '../src/storage/storage.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { compileTableDef, tableVersionSeq } from '../src/storage/typedTable.js';
import { TEST_CHILD_SPEC, TEST_CHILD_TABLE, TEST_NOTE_DDL, TEST_NOTE_TABLE, TEST_PARENT_TABLE, TEST_REF_DDL, TEST_TABLE, TEST_TABLE_DDL, TEST_TABLE_SPEC, typedTableContract } from './helpers/adr1203TypedTableFixture.js';
import { diffShape, expectedShape, postgresShape } from './helpers/adr1203TableShape.js';

function dockerReachable(): boolean {
  if (process.env.OPENWOP_SKIP_TESTCONTAINERS === '1') return false;
  try { execSync('docker info > /dev/null 2>&1', { timeout: 5000 }); return true; } catch { return false; }
}
const externalDsn = process.env.OPENWOP_PG_TEST_DSN;
const available = !!externalDsn || dockerReachable();

let storage: Storage | null = null;
let client: pg.Client | null = null;
let cleanup: (() => Promise<unknown>) | null = null;

async function useScratchDatabase(dsn: string): Promise<string> {
  const name = `openwop_adr1203_${process.pid}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: dsn });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } catch {
    await admin.end();
    cleanup = async () => {
      for (const t of [TEST_TABLE, TEST_NOTE_TABLE, TEST_CHILD_TABLE, TEST_PARENT_TABLE]) {
        await client?.query(`DROP TABLE IF EXISTS ${t}`);
        await client?.query(`DROP SEQUENCE IF EXISTS ${t}_version_seq`);
      }
    };
    return dsn;
  }
  await admin.end();
  cleanup = async () => {
    // Close our own connection first: DROP … WITH (FORCE) would terminate it.
    await client?.end().catch(() => {});
    client = null;
    const a = new pg.Client({ connectionString: dsn });
    await a.connect();
    await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).finally(() => a.end());
  };
  const u = new URL(dsn);
  u.pathname = `/${name}`;
  return u.toString();
}

beforeAll(async () => {
  if (!available) {
    console.warn('[adr1203-typed-tables-postgres-live] no OPENWOP_PG_TEST_DSN and no Docker — skipping.');
    return;
  }
  let dsn: string;
  if (externalDsn) {
    dsn = await useScratchDatabase(externalDsn);
  } else {
    const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
    const c = await new PostgreSqlContainer('postgres:15').start();
    dsn = c.getConnectionUri();
    cleanup = () => c.stop();
  }
  client = new pg.Client({ connectionString: dsn });
  await client.connect();
  for (const t of [TEST_TABLE, TEST_NOTE_TABLE, TEST_CHILD_TABLE, TEST_PARENT_TABLE]) {
    await client.query(`DROP TABLE IF EXISTS ${t}`);
    await client.query(`DROP SEQUENCE IF EXISTS ${t}_version_seq`);
  }
  // The fixture first, as a migration would be: the adapter caches its
  // tenant_id table list on first use.
  for (const sql of [...TEST_TABLE_DDL.postgres, ...TEST_NOTE_DDL.postgres, ...TEST_REF_DDL.postgres]) await client.query(sql);
  storage = await openPostgresStorage(dsn);
}, 180_000);

afterAll(async () => {
  await storage?.close();
  if (cleanup) await cleanup().catch(() => {});
  await client?.end().catch(() => {});
}, 60_000);

const live = available ? describe : describe.skip;

live('typed tables on real Postgres (ADR 1203)', () => {
  it('the migrated fixture equals its declaration, BIGINT exactly, with its version sequence', async () => {
    const def = compileTableDef(TEST_TABLE_SPEC);
    const shape = await postgresShape((sql, params) => client!.query(sql, params), TEST_TABLE);
    expect(diffShape(expectedShape(def, 'postgres'), shape)).toEqual([]);
    const seq = await client!.query(`SELECT 1 FROM pg_class WHERE relkind = 'S' AND relname = $1`, [tableVersionSeq(def)]);
    expect(seq.rowCount).toBe(1);
  });

  it('ADR 1222 D6: the keyed child equals its declaration, keys composite, deferred and acting as declared', async () => {
    const shape = await postgresShape((sql, params) => client!.query(sql, params), TEST_CHILD_TABLE);
    expect(diffShape(expectedShape(compileTableDef(TEST_CHILD_SPEC), 'postgres'), shape)).toEqual([]);
    expect(shape.foreignKeys).toHaveLength(2);
  });
});

if (available) typedTableContract('postgres-live', () => storage!, `-${process.pid}`);
