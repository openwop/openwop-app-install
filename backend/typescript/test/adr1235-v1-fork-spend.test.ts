/**
 * ADR 1235 D2 (RCOST-2) — spend sums leave out forks whose cost stamp predates
 * ADR 1226 D4, and say how many.
 *
 * WHY THIS EXISTS. Before ADR 1226 D4 (#6652), a fork's `costUsd` held its
 * parent's spend as well as its own. The never-overwrite rule forbids
 * re-folding those stamps, so a reader that sums v1 forks with their parents
 * double-counts. ADR 0482 chose under-counting over double-counting, so:
 *  1. `isV1ForkStamp` is true only for a fork (parentRunId + forkMode) with a
 *     stamped `costUsd` and no `costStampV`; a plain v1 run, a child run with no
 *     fork mode, a v2 fork and an unstamped fork are all false;
 *  2. fleet stats leave such a run out of every cost figure (total, median,
 *     p95, daily) and report it in `excludedV1Forks`;
 *  3. workforce metrics leave it out of the sum AND the divisor, so the
 *     averages are not dragged down, and report it in `excludedV1Forks`.
 * Goals keep counting it (a budget bound: over-counting is the safe side).
 *
 * PROBE-W4-2 (how many such rows exist) was NOT measured: it needs production
 * row reads. With none, every case here still holds and nothing changes.
 *
 * Sabotage witnesses: `isV1ForkStamp` returning false reds 2 and 3; dropping the
 * `forkMode` test (any child run) reds 1.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';
import { isV1ForkStamp } from '../src/observability/costEmitter.js';
import { aggregateFleetStats, clearFleetStatsCache } from '../src/host/workflowFleetStats.js';
import { aggregateWorkforceMetrics } from '../src/host/workforceService.js';

const T = 'tenant-cost';
const WF = 'wf-cost';
const at = (min: number): string => new Date(Date.UTC(2026, 11, 1, 12, min)).toISOString();

function run(id: string, over: Partial<RunRecord> & { metadata?: Record<string, unknown> }): RunRecord {
  return {
    runId: id, workflowId: WF, tenantId: T, status: 'completed', inputs: {}, configurable: {},
    createdAt: at(0), updatedAt: at(1), completedAt: at(1), ...over, metadata: { ...(over.metadata ?? {}) },
  };
}

describe('ADR 1235 D2 — v1 fork stamps are left out of spend sums', () => {
  let storage: Storage;
  beforeEach(() => { storage = openSqliteStorage(':memory:'); clearFleetStatsCache(); });
  afterEach(async () => { await storage.close(); });

  it('1. only a fork with a stamped cost and no costStampV is a v1 fork stamp', () => {
    expect(isV1ForkStamp(run('a', { parentRunId: 'p', forkMode: 'branch', metadata: { costUsd: 2 } }))).toBe(true);
    expect(isV1ForkStamp(run('b', { parentRunId: 'p', forkMode: 'replay', metadata: { costUsd: 0 } }))).toBe(true);
    expect(isV1ForkStamp(run('c', { metadata: { costUsd: 2 } }))).toBe(false); // a plain v1 run owns its spend
    expect(isV1ForkStamp(run('d', { parentRunId: 'p', metadata: { costUsd: 2 } }))).toBe(false); // a child run, not a fork
    expect(isV1ForkStamp(run('e', { parentRunId: 'p', forkMode: 'branch', metadata: { costUsd: 2, costStampV: 2 } }))).toBe(false);
    expect(isV1ForkStamp(run('f', { parentRunId: 'p', forkMode: 'branch' }))).toBe(false); // no stamp yet
  });

  it('2. fleet stats leave a v1 fork out of every cost figure and count it', async () => {
    await storage.insertRun(run('parent', { metadata: { costUsd: 1 } }));
    await storage.insertRun(run('v1fork', { parentRunId: 'parent', forkMode: 'branch', parentSeq: 3, metadata: { costUsd: 1.5 } }));
    await storage.insertRun(run('v2fork', { parentRunId: 'parent', forkMode: 'branch', parentSeq: 3, metadata: { costUsd: 0.25, costStampV: 2, costInheritedUsd: 1 } }));
    const row = (await aggregateFleetStats(storage, T)).workflows.find((w) => w.workflowId === WF);
    expect(row).toMatchObject({ costUsdTotal: 1.25, costSamples: 2, excludedV1Forks: 1 });
    expect(row?.costDaily).toEqual([{ day: at(1).slice(0, 10), usd: 1.25 }]);
  });

  it('3. workforce metrics leave a v1 fork out of the cost sum and its divisor, and count it', () => {
    const wfMeta = (costUsd: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ workforceId: 'wf1', outcome: 'clean', costUsd, ...extra });
    const runs = [
      { status: 'completed', createdAt: at(0), metadata: wfMeta(1) },
      { status: 'completed', createdAt: at(2), metadata: wfMeta(3) },
      { status: 'completed', createdAt: at(4), parentRunId: 'x', forkMode: 'branch' as const, metadata: wfMeta(4) },
    ];
    const m = aggregateWorkforceMetrics(runs, 'wf1');
    expect(m.excludedV1Forks).toBe(1);
    expect(m.weekly).toEqual([expect.objectContaining({ runs: 3, avgCostUsd: 2 })]);
    expect(m.costPerClearedUsd).toBe(2); // (1 + 3) / 2, not (1 + 3 + 4) / 3 and not (1 + 3) / 3
    expect(m.totalRuns).toBe(3); // the run still counts as a run; only its cost is left out
  });
});
