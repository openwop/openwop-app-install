/**
 * ADR 1172 correction (grade-workflows, 2026-11-28) — what retention must KEEP now
 * that the new-install default (180 days) turns both destructive run lanes on:
 *
 *  1. The SOURCE run of a non-terminal fork. A resumed replay fork re-reads its
 *     source's events and resolved interrupts (`executor.ts` `replaySourceRunId`,
 *     `forkReplayResolutions.ts`); with the source deleted, inherited side effects
 *     fire for real. Both lanes keep it while the fork is live and release it once
 *     the fork is terminal.
 *  2. Pinned runs and legal-held tenants' runs in the ENGINE-table prune
 *     (`pruneTerminalRuns`), which used to filter only status + age (`CNWF-16`),
 *     while the run-retention sweeper already honoured both.
 *
 * The adapter cases run on SQLite always and on real Postgres when
 * OPENWOP_PG_TEST_DSN is set (the default gate has none, so the Postgres half
 * reports SKIPPED there, never passed). Postgres rows are dated 1999 and the
 * cutoff is 2000, so the prune cannot reach any other test's rows in a shared DB.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { __runRetentionSweepOnce, setRetentionHold, clearRetentionHold } from '../src/host/runRetentionSweeper.js';
import { pruneEngineTables } from '../src/host/retentionSweepDaemon.js';

const OLD = '1999-06-01T00:00:00.000Z';
const CUTOFF = '2000-01-01T00:00:00.000Z';
const pgDsn = process.env.OPENWOP_PG_TEST_DSN;

function mkRun(over: Partial<RunRecord> & { runId: string }): RunRecord {
  return {
    workflowId: 'wf-keep', tenantId: 't-keep', status: 'completed',
    inputs: {}, metadata: {}, configurable: {},
    createdAt: OLD, updatedAt: OLD,
    ...over,
  };
}

const backends: Array<{ name: string; dsn: string | undefined }> = [
  { name: 'sqlite', dsn: 'memory://' },
  { name: 'postgres', dsn: pgDsn },
];

describe.each(backends)('pruneTerminalRuns keeps (ADR 1172 correction) — $name', ({ name, dsn }) => {
  let s: Storage | null = null;
  const created: string[] = [];
  beforeAll(async () => {
    if (!dsn) return;
    s = await openStorage(dsn);
  });
  afterAll(async () => {
    if (!s) return;
    for (const id of created) await s.deleteRun(id).catch(() => {});
    await s.close?.().catch(() => {});
  });
  async function seed(over: Partial<RunRecord> = {}): Promise<string> {
    if (!s) throw new Error('storage not opened');
    const runId = `keep-${name}-${randomUUID()}`;
    created.push(runId);
    await s.insertRun(mkRun({ ...over, runId }));
    return runId;
  }

  it.skipIf(!dsn)('keeps a live fork\'s source; releases it once the fork is terminal', async () => {
    const st = s!;
    const tenantId = `t-fork-${randomUUID()}`;
    const source = await seed({ tenantId });
    const fork = await seed({ tenantId, status: 'waiting-approval', parentRunId: source, parentSeq: 3, forkMode: 'replay', updatedAt: new Date().toISOString() });
    await st.appendEvent({ runId: source, eventId: `ev-${source}`, type: 'run.started', payload: {}, timestamp: OLD });

    expect(await st.listRunIdsWithLiveDependents([source, fork])).toEqual(new Set([source]));
    const before = await st.countPrunableEngineRows(CUTOFF, 0);
    const kept = await st.pruneTerminalRuns(CUTOFF, 100);
    expect(kept.runs).toBe(before.terminalRuns); // dry-run count and prune share one predicate
    expect(await st.getRun(source)).not.toBeNull();
    expect((await st.listEvents(source)).length).toBe(1);

    await st.updateRun(fork, { status: 'completed', completedAt: new Date().toISOString() });
    expect(await st.listRunIdsWithLiveDependents([source])).toEqual(new Set());
    await st.pruneTerminalRuns(CUTOFF, 100);
    expect(await st.getRun(source)).toBeNull();
    expect(await st.getRun(fork)).not.toBeNull(); // fresh — not past the cutoff
  });

  it.skipIf(!dsn)('keeps pinned runs and held tenants\' runs; prunes the rest', async () => {
    const st = s!;
    const held = `t-held-${randomUUID()}`;
    const free = `t-free-${randomUUID()}`;
    const pinned = await seed({ tenantId: free, metadata: { pinned: true } });
    const pinnedStr = await seed({ tenantId: free, metadata: { pinned: 'true' } });
    const heldRun = await seed({ tenantId: held });
    const plain = await seed({ tenantId: free, metadata: { pinned: false } });

    const count = await st.countPrunableEngineRows(CUTOFF, 0, { heldTenantIds: [held] });
    const res = await st.pruneTerminalRuns(CUTOFF, 100, { heldTenantIds: [held] });
    expect(res.runs).toBe(count.terminalRuns);
    expect(await st.getRun(pinned)).not.toBeNull();
    expect(await st.getRun(pinnedStr)).not.toBeNull();
    expect(await st.getRun(heldRun)).not.toBeNull();
    expect(await st.getRun(plain)).toBeNull();

    // Without the hold, the held tenant's run is ordinary again; the pins still hold.
    await st.pruneTerminalRuns(CUTOFF, 100);
    expect(await st.getRun(heldRun)).toBeNull();
    expect(await st.getRun(pinned)).not.toBeNull();
  });

  it.skipIf(!dsn)('kept rows do not fill the batch: a limit of 1 still reaches the prunable run behind them', async () => {
    const st = s!;
    const tenantId = `t-batch-${randomUUID()}`;
    const pinned = await seed({ tenantId, metadata: { pinned: true }, updatedAt: '1999-01-01T00:00:00.000Z' });
    const plain = await seed({ tenantId, updatedAt: '1999-02-01T00:00:00.000Z' });
    await st.pruneTerminalRuns(CUTOFF, 1);
    expect(await st.getRun(pinned)).not.toBeNull();
    expect(await st.getRun(plain)).toBeNull();
  });
});

describe('the two retention lanes keep a live fork\'s source and a held tenant (ADR 1172 correction)', () => {
  let storage: Storage;
  const PAST = '2026-01-01T00:00:00.000Z';
  beforeAll(async () => {
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    storage = await openStorage('memory://');
    initHostExtPersistence(storage);
  });
  beforeEach(() => {
    delete process.env.OPENWOP_RUN_RETENTION_DAYS;
    delete process.env.OPENWOP_RUN_RETENTION_WINDOW;
  });

  async function seedStamped(over: Partial<RunRecord> = {}): Promise<string> {
    const runId = randomUUID();
    const now = new Date().toISOString();
    await storage.insertRun(mkRun({ ...over, runId, status: 'running', createdAt: now, updatedAt: now }));
    await storage.updateRun(runId, { status: 'completed', completedAt: PAST, removalAt: PAST });
    return runId;
  }

  it('the run-retention sweeper keeps a live fork\'s source, pushes its deadline, and sweeps it once the fork ends', async () => {
    const source = await seedStamped({ tenantId: 'org:fork-src' });
    const fork = randomUUID();
    const now = new Date().toISOString();
    await storage.insertRun(mkRun({ runId: fork, tenantId: 'org:fork-src', status: 'waiting-approval', parentRunId: source, parentSeq: 2, forkMode: 'replay', createdAt: now, updatedAt: now }));

    const at = new Date('2026-06-01T00:00:00.000Z');
    const first = await __runRetentionSweepOnce(storage, at);
    expect(first.skippedLiveFork).toBe(1);
    expect(first.swept).toBe(0);
    const kept = await storage.getRun(source);
    expect(kept).not.toBeNull();
    expect(Date.parse(kept!.removalAt ?? '')).toBeGreaterThan(at.getTime()); // off the head of the feed

    await storage.updateRun(fork, { status: 'completed', completedAt: now, removalAt: '2099-01-01T00:00:00.000Z' });
    const later = new Date(at.getTime() + 2 * 86_400_000);
    const second = await __runRetentionSweepOnce(storage, later);
    expect(second.skippedLiveFork).toBe(0);
    expect(second.swept).toBe(1);
    expect(await storage.getRun(source)).toBeNull();
    await storage.deleteRun(fork);
  });

  it('the run-retention sweeper keeps the whole batch when the live-fork read fails', async () => {
    const source = await seedStamped({ tenantId: 'org:fork-fail' });
    const failing: Storage = { ...storage, listRunIdsWithLiveDependents: async () => { throw new Error('boom'); } };
    const c = await __runRetentionSweepOnce(failing, new Date('2026-06-01T00:00:00.000Z'));
    expect(c.swept).toBe(0);
    expect(await storage.getRun(source)).not.toBeNull();
    await storage.deleteRun(source);
  });

  it('pruneEngineTables honours a legal hold (CNWF-16), and skips the run prune when the hold read fails', async () => {
    process.env.OPENWOP_RUN_RETENTION_DAYS = '30';
    const old = new Date(Date.now() - 100 * 86_400_000).toISOString();
    const heldRun = randomUUID();
    const freeRun = randomUUID();
    await storage.insertRun(mkRun({ runId: heldRun, tenantId: 'org:engine-held', createdAt: old, updatedAt: old }));
    await storage.insertRun(mkRun({ runId: freeRun, tenantId: 'org:engine-free', createdAt: old, updatedAt: old }));
    await setRetentionHold('org:engine-held', 'litigation');
    try {
      // A hold read that throws: nothing is pruned this tick (fail closed).
      const blind: Storage = { ...storage, kvList: async () => { throw new Error('kv down'); } };
      expect((await pruneEngineTables({ storage: blind })).runs).toBe(0);
      expect(await storage.getRun(freeRun)).not.toBeNull();

      const res = await pruneEngineTables({ storage });
      expect(res.runs).toBeGreaterThanOrEqual(1);
      expect(await storage.getRun(freeRun)).toBeNull();
      expect(await storage.getRun(heldRun)).not.toBeNull();
    } finally {
      await clearRetentionHold('org:engine-held');
      await storage.deleteRun(heldRun).catch(() => {});
    }
  });
});
