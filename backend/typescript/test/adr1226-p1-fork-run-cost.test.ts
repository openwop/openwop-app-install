/**
 * ADR 1226 D4 / P1 — a run's cost stamp is its OWN spend. A fork's copied and
 * replayed `provider.usage` events go to `costInheritedUsd`, never `costUsd`,
 * and the stamp's return (the ADR 0482 §2 daily budget counter's input) is the
 * own figure. The fold reads the whole log, not the first 5,000 events.
 *
 * Real app on a SQLite file, real storage, real budget counter.
 *
 * Why the fold can classify by sequence: the `:fork` copy loop appends the
 * source's first `fromSeq` events into the new run's log before anything else,
 * so they take sequences `0 … fromSeq-1` and the row records `parentSeq =
 * fromSeq`. The first case pins that against the real route. A copied event is
 * therefore `sequence < parentSeq` (strictly: the fork's own first event is AT
 * `parentSeq`, which the branch-tail case puts a usage event on).
 *
 * Red on the pre-ADR-1226 fold: a fork's `costUsd` held the copied spend (the
 * branch cases), a replay fork's held the replayed spend, the budget counter
 * moved by the parent's spend, and a 6,000-event run stamped only the first
 * 5,000 events. Sabotage: drop the `sequence < parentSeq` test ⇒ the branch
 * cases red; drop the replay rule ⇒ the replay case reds; restore
 * `limit: 5000` ⇒ the long-run case reds.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/index.js';
import { stampRunCostOnTerminal } from '../src/observability/costEmitter.js';
import { foldWorkflowSpendOnTerminal, getTodaySpendUsd } from '../src/host/workflowBudgets.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';
import { bareRunId } from './support/bareRunId.js';

let server: http.Server;
let BASE = '';
let storage: Storage;
let dir = '';
const TENANT = 'default';
const H = { 'content-type': 'application/json', authorization: 'Bearer dev-token' };
const ENV_KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_RATELIMIT_DISABLED'] as const;
const SAVED = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'adr1226-cost-'));
  const dsn = `sqlite://${join(dir, 'db.sqlite')}`;
  process.env.OPENWOP_STORAGE_DSN = dsn;
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
  process.env.OPENWOP_RATELIMIT_DISABLED = 'true';
  const app = await createApp({ port: 0, storageDsn: dsn, serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
}, 60_000);
afterAll(async () => {
  for (const k of ENV_KEYS) { if (SAVED[k] === undefined) delete process.env[k]; else process.env[k] = SAVED[k]; }
  await new Promise<void>((res) => server.close(() => res()));
  await storage?.close().catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
});

type Json = Record<string, unknown>;
async function api<T = Json>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${path}`, { ...init, headers: { ...H, ...(init.headers ?? {}) } });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}
async function waitTerminal(runId: string): Promise<string> {
  let status = '';
  for (let i = 0; i < 300; i++) {
    status = (await api<{ status: string }>(`/runs/${runId}`)).body.status;
    if (['completed', 'failed', 'cancelled'].includes(status)) return status;
    await new Promise((r) => setTimeout(r, 20));
  }
  return status;
}

/* ── seeding: a run row and its log, written through the real storage ─────── */

type Ev = { type: string; nodeId?: string; payload?: Json };
const usage = (nodeId: string, provider: string, model: string, usd: number, inTok: number, outTok: number): Ev =>
  ({ type: 'provider.usage', nodeId, payload: { provider, model, inputTokens: inTok, outputTokens: outTok, costEstimateUsd: usd } });
const filler = (i: number): Ev => ({ type: 'log.message', payload: { message: `step ${i}` } });

async function seedRun(fork?: { parentRunId: string; parentSeq: number; forkMode: 'replay' | 'branch' }): Promise<{ runId: string; workflowId: string }> {
  const runId = randomUUID();
  const workflowId = `adr1226-wf-${runId.slice(0, 8)}`;
  const now = new Date().toISOString();
  const run: RunRecord = {
    runId, workflowId, tenantId: TENANT, status: 'running', inputs: {}, metadata: {}, configurable: {},
    createdAt: now, updatedAt: now, ...(fork ?? {}),
  };
  await storage.insertRun(run);
  return { runId, workflowId };
}
async function appendAll(runId: string, events: readonly Ev[]): Promise<void> {
  const ts = new Date().toISOString();
  // Batches keep the 6,000-event case fast; the adapter numbers them exactly
  // as N single appends would.
  for (let i = 0; i < events.length; i += 500) {
    await storage.appendEventsBatch(events.slice(i, i + 500).map((e) => ({
      eventId: randomUUID(), runId, type: e.type, ...(e.nodeId ? { nodeId: e.nodeId } : {}), payload: e.payload ?? {}, timestamp: ts,
    })));
  }
}
async function meta(runId: string): Promise<Json> {
  return ((await storage.getRun(runId))?.metadata ?? {}) as Json;
}
/** Stamp, then feed the return to the budget counter exactly as every
 *  terminal seam does; answer what the stamp returned and how far the
 *  workflow's daily spend moved. */
async function stampAndFold(runId: string, workflowId: string): Promise<{ returned: number; budgetMoved: number }> {
  const before = await getTodaySpendUsd(TENANT, workflowId);
  const returned = await stampRunCostOnTerminal(storage, runId);
  await foldWorkflowSpendOnTerminal(storage, runId, returned);
  const after = await getTodaySpendUsd(TENANT, workflowId);
  return { returned, budgetMoved: Number((after - before).toFixed(6)) };
}

// The source's spend: X = 0.4 over two models, at sequences 1 and 2.
const SOURCE_PREFIX: Ev[] = [
  { type: 'run.started', payload: {} },
  usage('plan', 'openai', 'gpt-4o', 0.3, 1000, 200),
  usage('write', 'anthropic', 'claude-sonnet', 0.1, 400, 100),
];

describe('ADR 1226 D4 — the fork copy loop keeps the source sequence numbers', () => {
  it('a branch fork holds the source events 0 … fromSeq-1 at the same sequences, and drops the new cost keys', async () => {
    const r = await api<{ runId: string }>('/runs', { method: 'POST', body: JSON.stringify({ workflowId: 'conformance-multi-node' }) });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(await waitTerminal(r.body.runId)).toBe('completed');
    const srcBare = bareRunId(r.body.runId);
    // A v2 stamp on the source must not ride into the fork's row (the copied
    // keys would survive the fork's own merge, which only writes what it has).
    await storage.mergeRunMetadata(srcBare, { costStampV: 2, costInheritedUsd: 9, costByModel: { 'x/y': { usd: 9, in: 1, out: 1 } } });
    const src = await storage.listEvents(srcBare, { fromSeq: -1, limit: 10_000 });
    const fromSeq = src.find((e) => e.type === 'node.completed')!.sequence + 1;
    const f = await api<{ runId: string }>(`/runs/${r.body.runId}:fork`, { method: 'POST', body: JSON.stringify({ mode: 'branch', fromSeq }) });
    expect(f.status, JSON.stringify(f.body)).toBe(201);
    const forkBare = bareRunId(f.body.runId);
    await waitTerminal(f.body.runId);
    const forkRow = (await storage.getRun(forkBare))!;
    expect(forkRow.parentSeq).toBe(fromSeq);
    const copied = (await storage.listEvents(forkBare, { fromSeq: -1, limit: 10_000 })).filter((e) => e.sequence < fromSeq);
    expect(copied.map((e) => [e.sequence, e.type])).toEqual(src.filter((e) => e.sequence < fromSeq).map((e) => [e.sequence, e.type]));
    const m = forkRow.metadata as Json;
    expect(m.costStampV).toBeUndefined();
    expect(m.costInheritedUsd).toBeUndefined();
    expect(m.costByModel).toBeUndefined();
  }, 60_000);
});

describe('ADR 1226 D4 — own vs inherited spend', () => {
  it('(a) a plain run: cost unchanged, stamped v2 with a per-model split, budget moves by the whole spend', async () => {
    const { runId, workflowId } = await seedRun();
    await appendAll(runId, [...SOURCE_PREFIX, { type: 'run.completed', payload: {} }]);
    const { returned, budgetMoved } = await stampAndFold(runId, workflowId);
    expect(returned).toBe(0.4);
    expect(budgetMoved).toBe(0.4);
    const m = await meta(runId);
    expect(m.costUsd).toBe(0.4);
    expect(m.costTokens).toEqual({ input: 1400, output: 300 });
    expect(m.costByNode).toEqual({ plan: 0.3, write: 0.1 });
    expect(m.costStampV).toBe(2);
    expect(m.costInheritedUsd).toBeUndefined();
    expect(m.costByModel).toEqual({
      'openai/gpt-4o': { usd: 0.3, in: 1000, out: 200 },
      'anthropic/claude-sonnet': { usd: 0.1, in: 400, out: 100 },
    });
  });

  it('(b) a branch fork that spends nothing: own 0, inherited X, the budget does not move', async () => {
    const src = await seedRun();
    await appendAll(src.runId, SOURCE_PREFIX);
    const fork = await seedRun({ parentRunId: src.runId, parentSeq: SOURCE_PREFIX.length, forkMode: 'branch' });
    await appendAll(fork.runId, [...SOURCE_PREFIX, { type: 'run.cancelled', payload: {} }]);
    const { returned, budgetMoved } = await stampAndFold(fork.runId, fork.workflowId);
    expect(returned).toBe(0);
    expect(budgetMoved).toBe(0);
    const m = await meta(fork.runId);
    expect(m.costUsd).toBe(0);
    expect(m.costInheritedUsd).toBe(0.4);
    expect(m.costStampV).toBe(2);
    expect(m.costByNode).toBeUndefined();
    expect(m.costByModel).toBeUndefined();
  });

  it('(c) a branch fork that then spends Y: own Y (its first own event sits AT parentSeq), inherited X', async () => {
    const src = await seedRun();
    await appendAll(src.runId, SOURCE_PREFIX);
    const fork = await seedRun({ parentRunId: src.runId, parentSeq: SOURCE_PREFIX.length, forkMode: 'branch' });
    await appendAll(fork.runId, [
      ...SOURCE_PREFIX,
      usage('revise', 'openai', 'gpt-4o', 0.25, 500, 50), // sequence === parentSeq: the fork's own
      { type: 'run.completed', payload: {} },
    ]);
    const { returned, budgetMoved } = await stampAndFold(fork.runId, fork.workflowId);
    expect(returned).toBe(0.25);
    expect(budgetMoved).toBe(0.25);
    const m = await meta(fork.runId);
    expect(m.costUsd).toBe(0.25);
    expect(m.costInheritedUsd).toBe(0.4);
    expect(m.costTokens).toEqual({ input: 500, output: 50 });
    expect(m.costByNode).toEqual({ revise: 0.25 });
    expect(m.costByModel).toEqual({ 'openai/gpt-4o': { usd: 0.25, in: 500, out: 50 } });
  });

  it('(d) a replay fork that re-emits the parent\'s usage counts none of it as own', async () => {
    const src = await seedRun();
    await appendAll(src.runId, SOURCE_PREFIX);
    // Replay from 0: nothing copied; the tail serves the recorded calls again
    // and re-emits their `provider.usage` payloads verbatim (RFC 0041 §C).
    const fork = await seedRun({ parentRunId: src.runId, parentSeq: 0, forkMode: 'replay' });
    await appendAll(fork.runId, [...SOURCE_PREFIX, { type: 'run.completed', payload: {} }]);
    const { returned, budgetMoved } = await stampAndFold(fork.runId, fork.workflowId);
    expect(returned).toBe(0);
    expect(budgetMoved).toBe(0);
    const m = await meta(fork.runId);
    expect(m.costUsd).toBe(0);
    expect(m.costInheritedUsd).toBe(0.4);
    expect(m.costStampV).toBe(2);
  });

  it('(e) a run of 6,000 events is folded whole, not cut at 5,000', async () => {
    const { runId, workflowId } = await seedRun();
    const events: Ev[] = [];
    for (let i = 0; i < 6000; i++) events.push(filler(i));
    events[10] = usage('early', 'openai', 'gpt-4o', 0.1, 10, 1);
    events[5500] = usage('late', 'openai', 'gpt-4o', 0.2, 20, 2);
    events[5999] = usage('last', 'anthropic', 'claude-sonnet', 0.3, 30, 3);
    await appendAll(runId, events);
    expect((await storage.listEvents(runId, { fromSeq: 5998, limit: 10 }))[0]?.sequence).toBe(5999);
    const { returned, budgetMoved } = await stampAndFold(runId, workflowId);
    expect(returned).toBe(0.6);
    expect(budgetMoved).toBe(0.6);
    const m = await meta(runId);
    expect(m.costUsd).toBe(0.6);
    expect(m.costTokens).toEqual({ input: 60, output: 6 });
  }, 60_000);

  it('a second stamp never overwrites and returns 0 (the fold ticket holds on forks too)', async () => {
    const src = await seedRun();
    await appendAll(src.runId, SOURCE_PREFIX);
    const fork = await seedRun({ parentRunId: src.runId, parentSeq: 0, forkMode: 'replay' });
    await appendAll(fork.runId, SOURCE_PREFIX);
    await stampRunCostOnTerminal(storage, fork.runId);
    await storage.appendEvent({ eventId: randomUUID(), runId: fork.runId, type: 'provider.usage', nodeId: 'x', payload: { provider: 'openai', model: 'gpt-4o', costEstimateUsd: 5 }, timestamp: new Date().toISOString() });
    expect(await stampRunCostOnTerminal(storage, fork.runId)).toBe(0);
    expect((await meta(fork.runId)).costInheritedUsd).toBe(0.4);
  });

  it('the new keys are reserved: a client cannot supply them', async () => {
    const { buildRunRecord } = await import('../src/host/runDispatch.js');
    const run = buildRunRecord({ workflowId: 'x', tenantId: 't', metadata: { costStampV: 1, costInheritedUsd: 0, costByModel: {}, keep: 'me' } });
    expect(run.metadata.costStampV).toBeUndefined();
    expect(run.metadata.costInheritedUsd).toBeUndefined();
    expect(run.metadata.costByModel).toBeUndefined();
    expect(run.metadata.keep).toBe('me');
  });
});

/* ── ADR 1226 D6 (P5b) — the daily run-cost reconcile ──────────────────────── */

describe('ADR 1226 D6 — the daily run-cost reconcile and the `run-cost` check', () => {
  // A day no other case writes in: 2012-06-09, checked on the 10th.
  const NOW = new Date(Date.UTC(2012, 5, 10, 3));
  const DAY = (h: number) => new Date(Date.UTC(2012, 5, 9, h)).toISOString();
  const V2 = (usd: number) => ({ costUsd: usd, costStampV: 2, costByModel: { 'openai/gpt-4o': { usd, in: 10, out: 2 } } });
  async function seedDone(tenantId: string, status: RunRecord['status'], hour: number, metadata: Json, events: readonly Ev[], fork?: Partial<RunRecord>): Promise<string> {
    const runId = randomUUID();
    await storage.insertRun({
      runId, workflowId: `adr1226-rc-${runId.slice(0, 8)}`, tenantId, status, inputs: {}, metadata, configurable: {},
      createdAt: DAY(hour), updatedAt: DAY(hour), completedAt: DAY(hour), ...(fork ?? {}),
    });
    if (events.length > 0) await appendAll(runId, events);
    return runId;
  }

  it('compares v2 stamps with their own events; legacy forks, cancelled and event-less runs are counted, not compared', async () => {
    const { runRunCostReconcile, readRunCostReconcile } = await import('../src/host/runCostReconcile.js');
    const { runCostCheck } = await import('../src/features/data-health/service.js');
    const saved = process.env.OPENWOP_ANALYTICS_OUTBOX;
    process.env.OPENWOP_ANALYTICS_OUTBOX = 'on';
    try {
      // Clean: the real stamp of a 0.4 log.
      const clean = await seedDone(TENANT, 'completed', 1, {}, SOURCE_PREFIX);
      await stampRunCostOnTerminal(storage, clean);
      // Mismatch: a v2 stamp of 0.5 over a 0.4 log, in a second tenant.
      const bad = await seedDone('adr1226-rc-t2', 'completed', 2, V2(0.5), SOURCE_PREFIX);
      // Not compared: a cancelled run's partial stamp, a v1 fork, a stamp with no usage left, no stamp.
      await seedDone(TENANT, 'cancelled', 3, V2(0.1), SOURCE_PREFIX);
      await seedDone(TENANT, 'completed', 4, { costUsd: 1 }, [], { parentRunId: clean, parentSeq: 2, forkMode: 'branch' });
      await seedDone(TENANT, 'failed', 5, V2(0.2), [{ type: 'run.started', payload: {} }]);
      await seedDone(TENANT, 'completed', 6, {}, []);
      // Outside the window: the day before, and the day itself (exclusive upper bound).
      await seedDone(TENANT, 'completed', -1, V2(9), SOURCE_PREFIX);
      await seedDone(TENANT, 'completed', 24, V2(9), SOURCE_PREFIX);

      const counts = await runRunCostReconcile(storage, { now: () => NOW });
      expect(counts).toMatchObject({ read: 6, compared: 2, mismatches: 1, maxDiffUsd: 0.1, legacyForks: 1, cancelled: 1, noEvents: 1, unstamped: 1, failed: 0, truncated: 0 });
      // The mismatching run's rows were never offered: the re-offer adds them, once.
      expect(counts.reoffered).toBeGreaterThan(0);
      expect((await runRunCostReconcile(storage, { now: () => NOW })).reoffered).toBe(0);

      const summary = await readRunCostReconcile(storage);
      expect(summary?.day).toBe('2012-06-09');
      const check = await runCostCheck(storage);
      expect(check).toMatchObject({ id: 'run-cost', status: 'attention', code: 'mismatch', params: { mismatches: 1, compared: 2, maxDiffUsd: 0.1 } });
      // Counts and amounts only: no run id, no tenant id.
      const said = JSON.stringify({ summary, check });
      for (const secret of [clean, bad, 'adr1226-rc-t2']) expect(said).not.toContain(secret);
    } finally {
      if (saved === undefined) delete process.env.OPENWOP_ANALYTICS_OUTBOX; else process.env.OPENWOP_ANALYTICS_OUTBOX = saved;
    }
  });

  it('the per-tenant cap reads the newest runs only, and the check reads not-run, legacy-forks and unreadable', async () => {
    const { runRunCostReconcile, RUN_COST_RECONCILE_KEY } = await import('../src/host/runCostReconcile.js');
    const { runCostCheck } = await import('../src/features/data-health/service.js');
    await storage.kvDelete(RUN_COST_RECONCILE_KEY);
    expect(await runCostCheck(storage)).toMatchObject({ status: 'info', code: 'not-run' });
    const now = new Date(Date.UTC(2012, 7, 20, 3));
    const at = (h: number) => new Date(Date.UTC(2012, 7, 19, h)).toISOString();
    const t = `adr1226-rc-cap-${randomUUID().slice(0, 8)}`;
    for (let h = 1; h <= 3; h++) {
      const runId = randomUUID();
      // The oldest one is a mismatch: past the cap of 2, so never read.
      await storage.insertRun({ runId, workflowId: 'adr1226-rc-cap', tenantId: t, status: 'completed', inputs: {}, metadata: h === 1 ? V2(5) : { costUsd: 1 }, configurable: {}, createdAt: at(h), updatedAt: at(h), completedAt: at(h), ...(h === 1 ? {} : { parentRunId: 'x', parentSeq: 1, forkMode: 'branch' as const }) });
      if (h === 1) await appendAll(runId, SOURCE_PREFIX);
    }
    const counts = await runRunCostReconcile(storage, { now: () => now, env: { OPENWOP_ANALYTICS_RECONCILE_MAX_RUNS: '2' } });
    expect(counts).toMatchObject({ read: 2, legacyForks: 2, mismatches: 0, tenantsCapped: 1 });
    expect(await runCostCheck(storage)).toMatchObject({ status: 'info', code: 'legacy-forks', params: { legacyForks: 2 } });
    await storage.kvSet(RUN_COST_RECONCILE_KEY, '{"version":9}');
    expect(await runCostCheck(storage)).toMatchObject({ status: 'unknown', code: 'unreadable' });
    await storage.kvDelete(RUN_COST_RECONCILE_KEY);
  });
});

describe('ADR 1226 D5 (P6) — the run-cost history backfill', () => {
  it('walks every tenant, resumes after a restart, honours the pause, and a second pass adds nothing', async () => {
    const { runCostHistoryBackfill, historyEntries } = await import('../src/host/backfill/runCostHistoryBackfill.js');
    const { runBackfillSlice, setBackfillPaused, readBackfillState } = await import('../src/host/backfill/backfillRunner.js');
    const { runCostOutboxRows } = await import('../src/storage/analyticsOutbox.js');
    const saved = process.env.OPENWOP_ANALYTICS_OUTBOX;
    process.env.OPENWOP_ANALYTICS_OUTBOX = 'on';
    const at = (d: number) => new Date(Date.UTC(2003, 2, d)).toISOString();
    async function done(tenantId: string, d: number, metadata: Json, extra: Partial<RunRecord> = {}): Promise<RunRecord> {
      const run: RunRecord = {
        runId: randomUUID(), workflowId: `adr1226-h-${d}`, tenantId, status: 'completed', inputs: {}, metadata, configurable: {},
        createdAt: at(d), updatedAt: at(d), completedAt: at(d), ...extra,
      };
      await storage.insertRun(run);
      return run;
    }
    const opts = { sleep: async () => undefined, batchDelayMs: 0 };
    try {
      const v2 = await done(TENANT, 1, { costUsd: 0.4, costStampV: 2, costByModel: { 'openai/gpt-4o': { usd: 0.3, in: 1000, out: 200 }, 'anthropic/claude-sonnet': { usd: 0.1, in: 400, out: 100 } } });
      const v1 = await done('adr1226-h-t2', 2, { costUsd: 0.7, costTokens: { input: 50, output: 9 } });
      const v1Replay = await done('adr1226-h-t2', 3, { costUsd: 0.7 }, { parentRunId: v1.runId, parentSeq: 0, forkMode: 'replay' });
      await done('adr1226-h-t3', 4, {});

      // Paused: no batch runs.
      await setBackfillPaused(storage, true);
      expect((await runBackfillSlice(storage, runCostHistoryBackfill, opts)).outcome).toBe('paused');
      expect((await readBackfillState(storage, runCostHistoryBackfill.id)).batches).toBe(0);
      await setBackfillPaused(storage, false);

      // A slice that stops after its first batch keeps its cursor; the next one resumes there.
      const first = await runBackfillSlice(storage, runCostHistoryBackfill, { ...opts, batchSize: 1, sliceMs: 0 });
      expect(first.outcome).toBe('yielded');
      expect((await readBackfillState(storage, runCostHistoryBackfill.id)).cursor).not.toBeNull();
      expect((await runBackfillSlice(storage, runCostHistoryBackfill, { ...opts, batchSize: 2, sliceMs: 60_000 })).outcome).toBe('done');

      // Every tenant's stamp was offered: offering the same rows again inserts none.
      const rowsOf = (r: RunRecord) => { const h = historyEntries(r)!; return runCostOutboxRows({ runId: r.runId, tenantId: r.tenantId, workflowId: r.workflowId, forkMode: r.forkMode ?? null, terminalAt: r.completedAt! }, h.entries, h.stampV); };
      const v2Rows = rowsOf(v2); const v1Rows = rowsOf(v1);
      expect(v2Rows).toHaveLength(2);
      expect(v1Rows).toHaveLength(1);
      expect(v1Rows[0]!.properties).toMatchObject({ model: '__other', provider: null, costUsd: 0.7, tokensIn: 50, tokensOut: 9, stampV: 1 });
      expect((await storage.appendAnalyticsOutbox!([...v2Rows, ...v1Rows])).inserted).toBe(0);
      // A replay fork owns no spend and offers nothing; an unstamped run offers nothing.
      expect(rowsOf(v1Replay)).toEqual([]);

      // A second full pass offers every row again and inserts none.
      const again = await runCostHistoryBackfill.runBatch(storage, null, { batchSize: 100_000 });
      expect(again.cursor).toBeNull();
      expect(again.counters).toMatchObject({ inserted: 0 });
      expect(Number(again.counters?.offered)).toBeGreaterThanOrEqual(3);
    } finally {
      await setBackfillPaused(storage, false);
      if (saved === undefined) delete process.env.OPENWOP_ANALYTICS_OUTBOX; else process.env.OPENWOP_ANALYTICS_OUTBOX = saved;
    }
  });
});
