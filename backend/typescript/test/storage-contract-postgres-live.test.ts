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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { applyMigrations, MIGRATIONS } from '../src/storage/postgres/schema.js';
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

// MSG-2 VALIDATE (postgres mig 67): the routing-rule CHECK is validated when no row
// breaks it, and left NOT VALID (with the boot going on) when a row written before
// mig 66 does. Each leg gets its own fresh database, migrated by the real runner.
describe.skipIf(!dsn)('MSG-2: mig 67 validates the routing-rule check only when no row breaks it (real Postgres)', () => {
  const dsnFor = (name: string): string => { const u = new URL(dsn!); u.pathname = `/${name}`; return u.toString(); };
  const made: string[] = [];
  const fresh = async (tag: string): Promise<Client> => {
    const name = `msg2v_${tag}_${Date.now().toString(36)}`;
    const admin = new Client({ connectionString: dsn });
    await admin.connect();
    try { await admin.query(`CREATE DATABASE ${name}`); } finally { await admin.end(); }
    made.push(name);
    const c = new Client({ connectionString: dsnFor(name) });
    await c.connect();
    return c;
  };
  const upTo = (v: number) => Object.fromEntries(Object.entries(MIGRATIONS).filter(([k]) => Number(k) <= v));
  const state = async (c: Client): Promise<string> => {
    const r = await c.query(`SELECT convalidated FROM pg_constraint WHERE conname = 'messaging_routing_rules_target'`);
    return r.rows.length === 0 ? 'absent' : r.rows[0].convalidated ? 'validated' : 'not-valid';
  };
  const insertRule = (c: Client, id: string, workflowId: string | null) => c.query(
    `INSERT INTO messaging_routing_rules (rule_id, tenant_id, channel, pattern, workflow_id, agent_id, priority, created_at) VALUES ($1, 't', NULL, 'p', $2, NULL, 0, '2026-12-26T00:00:00.000Z')`, [id, workflowId]);

  afterAll(async () => {
    const admin = new Client({ connectionString: dsn });
    await admin.connect();
    try { for (const n of made) await admin.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`); } finally { await admin.end(); }
  });

  it('no breaking row: the check ends validated', async () => {
    const c = await fresh('clean');
    try {
      await applyMigrations(c, upTo(65));
      await insertRule(c, 'r-ok', 'wf-1');
      await applyMigrations(c);
      expect(await state(c)).toBe('validated');
    } finally { await c.end(); }
  });

  it('a row written before mig 66 with neither target: the boot goes on, the check stays NOT VALID, and new bad rows are still refused', async () => {
    const c = await fresh('bad');
    try {
      await applyMigrations(c, upTo(65));
      await insertRule(c, 'r-bad', null);
      const out = await applyMigrations(c);
      expect(out.applied).toContain(67);
      expect(await state(c)).toBe('not-valid');
      await expect(insertRule(c, 'r-bad-2', null)).rejects.toThrow(/messaging_routing_rules_target/);
    } finally { await c.end(); }
  });
});
