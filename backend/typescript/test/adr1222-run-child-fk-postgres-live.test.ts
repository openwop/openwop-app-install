/**
 * ADR 1222 P3 (D3) and the Postgres half of P2 (D2), on a REAL Postgres server
 * through the real adapter. pg-mem has no `pg_constraint` the reconciler can
 * read, no `NOT VALID`, and no lock timeout, so none of this can run there.
 *
 * Runs against `OPENWOP_PG_TEST_DSN` (a fresh database is created beside it and
 * dropped afterwards), else skips, as the other `*-postgres-live` files do.
 *
 * The boot reconcile is held off (`OPENWOP_PG_RUN_CHILD_FK=off` while the
 * adapter opens) so each case drives `reconcileRunChildFks` itself.
 *
 * Red when (sabotage-witnessed):
 *  - `NOT VALID` is dropped from `addRunChildFkSql`: with an orphan present the
 *    ADD scans, fails 23503, and case 1 reds (`failed`, no constraint) — the
 *    "fails as designed" the ADR's P3 row names;
 *  - the 23503 → `run_not_found` mapping is removed (case 3);
 *  - `ON DELETE CASCADE` is dropped (case 2);
 *  - the lock timeout is removed (case 4 waits instead of reading `pending`).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, Pool } from 'pg';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { RUN_CHILD_TABLES, runChildFkName, runChildKeyedTables, runChildKvKeys, RunChildRunMissingError, type RunChildTable } from '../src/storage/runChildren.js';
import { createRunChildFkReconciler, lastRunChildFkReconcile, reconcileRunChildFks } from '../src/storage/postgres/runChildFks.js';
import { readRunChildGaugeState, runRunChildGauge } from '../src/host/runChildGauge.js';
import { __resetBackfillsForTests } from '../src/host/backfill/backfillRunner.js';

const envDsn = process.env.OPENWOP_PG_TEST_DSN;
const OLD = '2000-01-01T00:00:00.000Z';
const COLD = runChildKeyedTables('cold');

/** One raw row per cold table (no adapter, so an orphan can be written). */
const SEED: Readonly<Partial<Record<RunChildTable, (runId: string) => [string, unknown[]]>>> = {
  interrupts: (r) => [`INSERT INTO interrupts (interrupt_id, run_id, node_id, kind, token, created_at) VALUES ($1,$2,'n','approval',$3,$4)`, [`int-${r}`, r, `tok-${r}`, OLD]],
  annotations: (r) => [`INSERT INTO annotations (annotation_id, run_id, tenant_id, payload, created_at) VALUES ($1,$2,'t','{}',$3)`, [`ann-${r}`, r, OLD]],
  agent_run_activity: (r) => [`INSERT INTO agent_run_activity (run_id, tenant_id, roster_id, source, created_at) VALUES ($1,'t','ros','heartbeat',$2)`, [r, OLD]],
  effect_escape_ledger: (r) => [`INSERT INTO effect_escape_ledger (run_id, node_id, invocation_id, effect_kind, created_at) VALUES ($1,'n','i','http',$2)`, [r, OLD]],
};

/** One raw row in EVERY cascade table (case 6: the D1 sites on real Postgres). */
const SEED_ALL: Readonly<Record<RunChildTable, (runId: string) => [string, unknown[]]>> = {
  events: (r) => [`INSERT INTO events (event_id, run_id, sequence, type, timestamp, payload) VALUES ($1,$2,0,'run.started',$3,'{}')`, [`ev-${r}`, r, OLD]],
  invocation_log: (r) => [`INSERT INTO invocation_log (run_id, node_id, attempt, invocation_id, created_at) VALUES ($1,'n',1,'i',now())`, [r]],
  invocation_claim: (r) => [`INSERT INTO invocation_claim (run_id, node_id, invocation_id, claimed_at) VALUES ($1,'n','i',1)`, [r]],
  dispatch_outbox: (r) => [`INSERT INTO dispatch_outbox (run_id, tenant_id, workflow_id, status, next_attempt_at, created_at, updated_at) VALUES ($1,'t','wf','dead',1,$2,$2)`, [r, OLD]],
  interrupts: (r) => SEED.interrupts!(r),
  annotations: (r) => SEED.annotations!(r),
  agent_run_activity: (r) => SEED.agent_run_activity!(r),
  effect_escape_ledger: (r) => SEED.effect_escape_ledger!(r),
};
const kvRowsOf = (runId: string, tenantId: string): string[] => [
  ...runChildKvKeys(runId),
  `hostext:runartifact:${runId}:node-a`,
  `hostext:runclarify:${runId}:node-a:1`,
  `hostext:agent:tool-boundary:${tenantId}:${runId}:w:1`,
  `hostext:agent:tool-boundary:${tenantId}:#x:${runId}:w:1`,
  `hostext:agent:tool-boundary-run:${tenantId}:agent-a:${runId}`,
];

describe.skipIf(!envDsn)('ADR 1222 D3 — run-child foreign keys (real Postgres)', () => {
  const dbName = `adr1222_${Date.now().toString(36)}`;
  let storage: Storage;
  let raw: Client;
  let pool: Pool;
  const dsnFor = (name: string): string => {
    const u = new URL(envDsn!);
    u.pathname = `/${name}`;
    return u.toString();
  };
  const savedMode = process.env.OPENWOP_PG_RUN_CHILD_FK;

  const seedChildren = async (runId: string): Promise<void> => {
    for (const t of COLD) {
      const [sql, params] = SEED[t]!(runId);
      await raw.query(sql, params);
    }
  };
  const childCounts = async (runId: string): Promise<Record<string, number>> => {
    const out: Record<string, number> = {};
    for (const t of COLD) out[t] = Number((await raw.query<{ n: string }>(`SELECT count(*) AS n FROM ${t} WHERE run_id = $1`, [runId])).rows[0]!.n);
    return out;
  };
  const constraints = async (): Promise<Array<{ t: string; validated: boolean; def: string }>> =>
    (await raw.query<{ t: string; validated: boolean; def: string }>(
      `SELECT t.relname::text AS t, c.convalidated AS validated, pg_get_constraintdef(c.oid) AS def
         FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
        WHERE c.contype = 'f' AND c.conname LIKE 'openwop\\_run\\_child\\_fk\\_%' ORDER BY 1`,
    )).rows;
  const allOf = (n: number): Record<string, number> => Object.fromEntries(COLD.map((t) => [t, n]));

  beforeAll(async () => {
    const admin = new Client({ connectionString: envDsn });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    process.env.OPENWOP_PG_RUN_CHILD_FK = 'off';
    storage = await openStorage(dsnFor(dbName));
    raw = new Client({ connectionString: dsnFor(dbName) });
    await raw.connect();
    pool = new Pool({ connectionString: dsnFor(dbName), max: 3 });
  }, 120_000);

  afterAll(async () => {
    if (savedMode === undefined) delete process.env.OPENWOP_PG_RUN_CHILD_FK; else process.env.OPENWOP_PG_RUN_CHILD_FK = savedMode;
    await pool?.end().catch(() => undefined);
    await raw?.end().catch(() => undefined);
    await storage?.close().catch(() => undefined);
    const admin = new Client({ connectionString: envDsn });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
    __resetBackfillsForTests();
  });

  it('0. with the flag off, boot added no key', async () => {
    expect(await constraints()).toEqual([]);
  });

  it('1. NOT VALID is added with orphans present: every cold table keyed, nothing validated, the orphans kept', async () => {
    await seedChildren('run-orphan-1'); // no run row: an orphan in every cold table
    const r = await reconcileRunChildFks(pool, { OPENWOP_PG_RUN_CHILD_FK: 'cold' });
    expect(r.applicable).toBe(true);
    expect(r.tables.filter((t) => t.state !== 'keyed' && COLD.includes(t.table)).map((t) => `${t.table}:${t.state}:${t.error ?? ''}`)).toEqual([]);
    const cs = await constraints();
    expect(cs.map((c) => c.t)).toEqual([...COLD].sort());
    for (const c of cs) {
      expect(c.validated, c.t).toBe(false);
      expect(c.def, c.t).toMatch(/FOREIGN KEY \(run_id\) REFERENCES runs\(run_id\) ON DELETE CASCADE NOT VALID/);
    }
    // Hot tables and dispatch_outbox carry none under `cold`.
    expect(cs.map((c) => c.t)).not.toContain('events');
    expect(await childCounts('run-orphan-1')).toEqual(allOf(1));
    // Compare-first: an unchanged env issues no DDL.
    expect((await reconcileRunChildFks(pool, { OPENWOP_PG_RUN_CHILD_FK: 'cold' })).ddl).toBe(0);
  }, 60_000);

  it('2. a bare DELETE FROM runs cascades to every keyed child', async () => {
    await storage.insertRun({ runId: 'run-bare', workflowId: 'wf', tenantId: 't', status: 'completed', inputs: {}, metadata: {}, configurable: {}, createdAt: OLD, updatedAt: OLD });
    await seedChildren('run-bare');
    expect(await childCounts('run-bare')).toEqual(allOf(1));
    await raw.query(`DELETE FROM runs WHERE run_id = $1`, ['run-bare']);
    expect(await childCounts('run-bare')).toEqual(allOf(0));
  });

  it('3. a child write for a missing run is run_not_found through the adapter, for each cold table', async () => {
    const r = 'run-never';
    const writes: Record<string, () => Promise<unknown>> = {
      interrupts: () => storage.insertInterrupt({ interruptId: `i-${r}`, runId: r, nodeId: 'n', kind: 'approval', token: `tk-${r}`, data: null, createdAt: OLD }),
      annotations: () => storage.insertAnnotation({ annotationId: `a-${r}`, runId: r, tenantId: 't', payload: {}, createdAt: OLD }),
      agent_run_activity: () => storage.recordAgentRunAttribution({ runId: r, tenantId: 't', rosterId: 'ros', source: 'heartbeat', createdAt: OLD }),
      effect_escape_ledger: () => storage.appendEffectEscape({ runId: r, nodeId: 'n', invocationId: 'i', effectKind: 'http', createdAt: OLD }),
    };
    expect(Object.keys(writes).sort()).toEqual([...COLD].sort());
    for (const [t, w] of Object.entries(writes)) {
      const err = await w().then(() => null, (e: unknown) => e);
      expect(err, t).toBeInstanceOf(RunChildRunMissingError);
      expect((err as RunChildRunMissingError).code, t).toBe('run_not_found');
      expect((err as RunChildRunMissingError).table, t).toBe(t);
    }
    // With the run present the same writes succeed, and deleteRun still removes them.
    await storage.insertRun({ runId: r, workflowId: 'wf', tenantId: 't', status: 'completed', inputs: {}, metadata: {}, configurable: {}, createdAt: OLD, updatedAt: OLD });
    for (const w of Object.values(writes)) await w();
    expect(await childCounts(r)).toEqual(allOf(1));
    expect(await storage.deleteRun(r)).toBe(true);
    expect(await childCounts(r)).toEqual(allOf(0));
  });

  it('4. a held lock reads `pending` within the 2 s bound, and the background retry finishes it', async () => {
    // Start from no keys.
    await reconcileRunChildFks(pool, { OPENWOP_PG_RUN_CHILD_FK: 'off' });
    expect(await constraints()).toEqual([]);
    const holder = new Client({ connectionString: dsnFor(dbName) });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE annotations IN ACCESS EXCLUSIVE MODE');
      const reconciler = createRunChildFkReconciler(pool, { OPENWOP_PG_RUN_CHILD_FK: 'cold' }, 200);
      const t0 = Date.now();
      const first = await reconciler.start();
      expect(Date.now() - t0).toBeLessThan(15_000);
      expect(first!.tables.find((t) => t.table === 'annotations')).toMatchObject({ state: 'pending', error: '55P03', present: false });
      expect(first!.tables.filter((t) => t.table !== 'annotations' && COLD.includes(t.table)).every((t) => t.state === 'keyed')).toBe(true);
      expect(reconciler.retryScheduled()).toBe(true);
      await holder.query('ROLLBACK');
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline && lastRunChildFkReconcile()?.tables.find((t) => t.table === 'annotations')?.state !== 'keyed') {
        await new Promise((res) => setTimeout(res, 100));
        await reconciler.settled();
      }
      expect(lastRunChildFkReconcile()?.tables.find((t) => t.table === 'annotations')?.state).toBe('keyed');
      reconciler.stop();
      expect((await constraints()).map((c) => c.t)).toEqual([...COLD].sort());
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
  }, 60_000);

  it('5. off drops every key (metadata only: no row is touched)', async () => {
    const before = await childCounts('run-orphan-1');
    const r = await reconcileRunChildFks(pool, { OPENWOP_PG_RUN_CHILD_FK: 'off' });
    expect(r.ddl).toBe(COLD.length);
    expect(await constraints()).toEqual([]);
    expect(await childCounts('run-orphan-1')).toEqual(before);
    for (const t of COLD) expect(runChildFkName(t)).toMatch(/^openwop_run_child_fk_/);
  });

  it('6. D1 on real Postgres, keys on: deleteRun, pruneTerminalRuns and deleteAllTenantData leave no child in any table, kv included; a decoy survives', async () => {
    await reconcileRunChildFks(pool, { OPENWOP_PG_RUN_CHILD_FK: 'cold' });
    const seedAll = async (runId: string, tenantId: string): Promise<void> => {
      await storage.insertRun({ runId, workflowId: 'wf', tenantId, status: 'completed', inputs: {}, metadata: {}, configurable: {}, createdAt: OLD, updatedAt: OLD });
      for (const t of RUN_CHILD_TABLES) {
        const [sql, params] = SEED_ALL[t](runId);
        await raw.query(sql, params);
      }
      for (const k of kvRowsOf(runId, tenantId)) await storage.kvSet(k, '{}');
    };
    const left = async (runId: string, tenantId: string): Promise<string[]> => {
      const out: string[] = [];
      for (const t of RUN_CHILD_TABLES) {
        if (Number((await raw.query<{ n: string }>(`SELECT count(*) AS n FROM ${t} WHERE run_id = $1`, [runId])).rows[0]!.n) > 0) out.push(t);
      }
      for (const k of kvRowsOf(runId, tenantId)) if ((await storage.kvGet(k)) !== null) out.push(`kv:${k}`);
      return out;
    };
    const full = RUN_CHILD_TABLES.length + kvRowsOf('x', 'y').length;
    await seedAll('run-d1-decoy', 't-d1-other');
    expect((await left('run-d1-decoy', 't-d1-other')).length).toBe(full);

    await seedAll('run-d1-del', 't-d1');
    expect(await storage.deleteRun('run-d1-del')).toBe(true);
    expect(await left('run-d1-del', 't-d1')).toEqual([]);

    // Two runs in one batch, so the multi-run (= ANY) statements run for real.
    await seedAll('run-d1-prune-a', 't-d1');
    await seedAll('run-d1-prune-b', 't-d1');
    await storage.pruneTerminalRuns(new Date().toISOString(), 1000, { heldTenantIds: ['t-d1-other', 't'] });
    expect(await left('run-d1-prune-a', 't-d1')).toEqual([]);
    expect(await left('run-d1-prune-b', 't-d1')).toEqual([]);

    await seedAll('run-d1-tenant-a', 't-d1-tenant');
    await seedAll('run-d1-tenant-b', 't-d1-tenant');
    await storage.deleteAllTenantData('t-d1-tenant');
    expect(await left('run-d1-tenant-a', 't-d1-tenant')).toEqual([]);
    expect(await left('run-d1-tenant-b', 't-d1-tenant')).toEqual([]);

    expect((await left('run-d1-decoy', 't-d1-other')).length).toBe(full);
    // Leave the database as the gauge case below expects it.
    expect(await storage.deleteRun('run-d1-decoy')).toBe(true);
    expect(await left('run-d1-decoy', 't-d1-other')).toEqual([]);
  }, 60_000);

  it('D2 on Postgres: the gauge walks the real index and counts the orphan in each cold table', async () => {
    await storage.insertRun({ runId: 'run-live-g', workflowId: 'wf', tenantId: 't', status: 'completed', inputs: {}, metadata: {}, configurable: {}, createdAt: OLD, updatedAt: OLD });
    await seedChildren('run-live-g');
    await runRunChildGauge(storage, { perTable: 1 }); // bounded: one distinct run per table
    let state = (await readRunChildGaugeState(storage))!;
    for (const t of COLD) expect(state.tables[t], t).toMatchObject({ lastPassRuns: 1, cursor: 'run-live-g' });
    await runRunChildGauge(storage, { perTable: 1 }); // resumes after the cursor: the orphan sorts after it
    state = (await readRunChildGaugeState(storage))!;
    for (const t of COLD) expect(state.tables[t], t).toMatchObject({ lastPassRuns: 1, lastPassOrphanRuns: 1, cursor: 'run-orphan-1' });
    await runRunChildGauge(storage, { perTable: 1 }); // the end: wraps
    state = (await readRunChildGaugeState(storage))!;
    for (const t of COLD) expect(state.tables[t], t).toMatchObject({ lastPassRuns: 0, cursor: '', lastCycleOrphanRuns: 1, cycles: 1 });
  });
});
