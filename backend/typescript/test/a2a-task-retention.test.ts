/**
 * RI-11 — `a2a:task` and `a2a:msgclaim` had no retention: one row per A2A task
 * and per SendMessage claim, forever. The default-window sweep (ADR 0951 D3) now
 * ages out a FINISHED task 90 days after its last update and a claim 14 days
 * after it was written, once its task is finished or gone.
 *
 *  1. an old terminal task goes; an old IN-FLIGHT task (working / input-required)
 *     stays, however old; a recent terminal task stays;
 *  2. an old claim whose task is finished or gone goes; an old claim whose task
 *     is still in flight stays (its idempotency still guards a live run); a
 *     recent claim stays;
 *  3. a tenant under legal hold keeps everything.
 *
 * Sabotage: drop the `isTerminalTaskState` check and 1's in-flight task goes;
 * drop the claim's live-task check and 2's in-flight claim goes; drop the hold
 * check and 3 reds.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import {
  __resetA2aTaskStore, getA2aMessageClaim, getA2aTask, setA2aMessageClaim, upsertA2aTask, type A2aTaskState,
} from '../src/host/a2aTaskStore.js';
import { runDefaultWindowSweeps } from '../src/host/retentionPurger.js';
import { clearRetentionHold, setRetentionHold } from '../src/host/retentionHold.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-11-28T00:00:00.000Z');
const ago = (days: number): string => new Date(NOW - days * DAY).toISOString();

beforeAll(async () => { initHostExtPersistence(await openStorage('memory://')); });
beforeEach(async () => { await __resetA2aTaskStore(); });

const task = (taskId: string, state: A2aTaskState, updatedAt: string, tenantId = 't-a2a') =>
  upsertA2aTask({ taskId, runId: taskId, state, updatedAt, tenantId, ...(state === 'input-required' ? { interruptKind: 'approval' as const } : {}) });

interface RawClaim { claimKey: string; taskId: string; updatedAt: string; tenantId: string }
const rawClaims = (): DurableCollection<RawClaim> => new DurableCollection<RawClaim>('a2a:msgclaim', (c) => c.claimKey);
async function claimAt(tenantId: string, messageId: string, taskId: string, updatedAt: string): Promise<void> {
  await setA2aMessageClaim(tenantId, 'peer', messageId, taskId);
  const c = rawClaims();
  const row = (await c.list()).find((r) => r.taskId === taskId && r.tenantId === tenantId);
  if (!row) throw new Error('claim not written');
  await c.put({ ...row, updatedAt });
}

describe('RI-11 — A2A task + message-claim age-out', () => {
  it('1. ages out old finished tasks only', async () => {
    await task('old-done', 'completed', ago(120));
    await task('old-failed', 'failed', ago(120));
    await task('old-working', 'working', ago(400));
    await task('old-waiting', 'input-required', ago(400));
    await task('new-done', 'completed', ago(10));
    await runDefaultWindowSweeps(NOW);
    expect(await getA2aTask('old-done')).toBeNull();
    expect(await getA2aTask('old-failed')).toBeNull();
    expect(await getA2aTask('old-working')).not.toBeNull();
    expect(await getA2aTask('old-waiting')).not.toBeNull();
    expect(await getA2aTask('new-done')).not.toBeNull();
  });

  it('2. ages out old claims whose task is finished or gone, never one guarding a live task', async () => {
    await task('live', 'working', ago(30));
    await task('done', 'completed', ago(30));
    await claimAt('t-a2a', 'm-live', 'live', ago(30));
    await claimAt('t-a2a', 'm-done', 'done', ago(30));
    await claimAt('t-a2a', 'm-gone', 'no-such-task', ago(30));
    await claimAt('t-a2a', 'm-new', 'no-such-task-2', ago(2));
    await runDefaultWindowSweeps(NOW);
    expect(await getA2aMessageClaim('t-a2a', 'peer', 'm-live')).toBe('live');
    expect(await getA2aMessageClaim('t-a2a', 'peer', 'm-done')).toBeNull();
    expect(await getA2aMessageClaim('t-a2a', 'peer', 'm-gone')).toBeNull();
    expect(await getA2aMessageClaim('t-a2a', 'peer', 'm-new')).toBe('no-such-task-2');
  });

  it('3. a tenant under legal hold keeps its tasks and claims', async () => {
    await setRetentionHold('t-held', 'litigation');
    try {
      await task('held-done', 'completed', ago(200), 't-held');
      await claimAt('t-held', 'm-held', 'held-done', ago(200));
      await runDefaultWindowSweeps(NOW);
      expect(await getA2aTask('held-done')).not.toBeNull();
      expect(await getA2aMessageClaim('t-held', 'peer', 'm-held')).toBe('held-done');
    } finally {
      await clearRetentionHold('t-held');
    }
  });
});
