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
import { HOSTEXT_NOCOPY_INDEX, hostExtIndexName, postgresHostExtIndexRead } from '../src/storage/hostExtIndexDdl.js';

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

// ADR 1220 P8c — the live plan check. Each leg of the Postgres indexed read must
// search its own index: the first leg the declared `hek_i_` index, the second the
// shared no-copy index the reconciler builds. Sequential scans are switched off so
// a small table cannot hide a leg that no index serves.
describe.skipIf(!dsn)('ADR 1220 P8c: each leg of the indexed read searches its index (real Postgres)', () => {
  it('replaces a stale no-copy index, keeps a current one, and the plans name both indexes', async () => {
    const s = storage!;
    const ns = `c-p8c${Date.now().toString(36)}`;
    const spec = { ns, name: 'by_status', fields: ['status'], hostGlobal: false };
    for (let i = 0; i < 40; i++) {
      const status = i % 2 ? 'open' : 'won';
      // Every fourth row has no copy: jsonb refuses a \u0000 escape.
      const v = i % 4 === 0 ? `{"status":"${status}","tenantId":"t1","note":"\\u0000"}` : JSON.stringify({ status, tenantId: 't1' });
      await s.kvSet(`hostext:${ns}:r${String(i).padStart(2, '0')}`, v, { ns, tenantId: 't1' });
    }
    await s.buildHostExtIndex!(spec);
    const c = new Client({ connectionString: dsn });
    await c.connect();
    try {
      // Start from a stale build (a definition this release does not use), so the
      // check does not depend on what an earlier run left in this database:
      // ensure must replace it, then keep it.
      await c.query(`DROP INDEX IF EXISTS ${HOSTEXT_NOCOPY_INDEX}`);
      await c.query(`CREATE INDEX ${HOSTEXT_NOCOPY_INDEX} ON host_ext_kv (ns, tenant_id, k text_pattern_ops) WHERE v_json IS NOT NULL`);
      expect(await s.ensureHostExtNoCopyIndex!()).toBe('rebuilt');
      expect(await s.ensureHostExtNoCopyIndex!()).toBe('ready');
      await c.query('ANALYZE host_ext_kv');
      await c.query('SET enable_seqscan = off');
      const plan = async (part: { where: string; params: unknown[] }): Promise<string> =>
        (await c.query(`EXPLAIN SELECT k, v, version FROM host_ext_kv WHERE ${part.where} ORDER BY k USING ~<~ LIMIT $${part.params.length}`, part.params))
          .rows.map((r: Record<string, string>) => r['QUERY PLAN']).join('\n');
      const read = postgresHostExtIndexRead(spec, { tenantId: 't1', equals: ['open'], limit: 5 });
      expect(await plan(read.indexed)).toContain(hostExtIndexName(spec));
      expect(await plan(read.noCopy('', null, 500))).toContain(HOSTEXT_NOCOPY_INDEX);
    } finally {
      await c.end();
      await s.dropHostExtIndex!(hostExtIndexName(spec));
    }
  });
});
