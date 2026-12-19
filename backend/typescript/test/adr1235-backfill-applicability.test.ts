/**
 * ADR 1235 E1 (MAN-W4-1) — a conversion that does not apply to a host is
 * registered anyway and recorded `not-applicable`, never `done`.
 *
 * `kv-json-copy` exists only on Postgres and the media move only with object
 * storage. Registering them conditionally made the release manifest's two-way
 * check host-dependent, and a future `requiresBackfills` naming one of them
 * would refuse to boot forever on a host where it never registers. Marking such
 * a job `done` instead would break "done means it ran": a host that later
 * becomes applicable (a move to Postgres, object storage switched on) would
 * skip the work. So:
 *
 *  1. a job whose `applies` answers false records `not-applicable` with its
 *     reason, runs no batch, and is not `done`;
 *  2. the removal gate accepts it only while the predicate is STILL false, and
 *     refuses (fail closed) when it is true again, unregistered, or throws;
 *  3. when the predicate turns true the job runs from the beginning;
 *  4. a host that says "does not apply" never resets a job another revision
 *     has started;
 *  5. the two conditional registrars register on every host and report whether
 *     the job applies here;
 *  6. (review) a schema migration can ask the gate before any job is
 *     registered: kv-json-copy's storage-only predicate is declared pre-boot,
 *     the media one (it reads boot-time blob config) is not and fails closed;
 *  7. (review, then grade) a job started by another revision that does not
 *     apply on this one keeps its stored status and is reported STALLED: the
 *     removal gate still reads it as open, so Data Health says it blocks the
 *     next required stop (attention), its rows are not counted, and doctor
 *     prints it as stalled, never as n/a or running.
 *
 * Sabotage witnesses: marking a non-applicable job `done` reds 1 and 3; letting
 * the gate accept `not-applicable` without re-asking reds 2; dropping the
 * `startedAt === null` guard reds 4; restoring the conditional `return false`
 * in a registrar reds 5; dropping the pre-boot declaration reds 6; reporting
 * it as not-applicable (or plain running) reds 7.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import {
  registerBackfill,
  runBackfillSlice,
  readBackfillState,
  assertBackfillsDone,
  isBackfillDone,
  listRegisteredBackfills,
  BackfillIncompleteError,
  __resetBackfillsForTests,
  stateKey,
  reportBackfills,
  type BackfillJob,
} from '../src/host/backfill/backfillRunner.js';
import { formatReport } from '../../../scripts/doctor.mjs';
import { buildDataHealthReport } from '../src/features/data-health/service.js';
import { registerMediaBytesBackfill, MEDIA_BYTES_BACKFILL_ID } from '../src/host/backfill/mediaBytesBackfill.js';
import { registerKvJsonCopyBackfill, KV_JSON_COPY_BACKFILL_ID } from '../src/host/backfill/kvJsonCopyBackfill.js';

const noSleep = { batchDelayMs: 0, sleep: async (): Promise<void> => {} };

function job(id: string, applies: { now: boolean | 'throw' }, batches: number[]): BackfillJob {
  return {
    id,
    description: 'test conversion',
    notApplicableReason: 'not on this backend',
    applies: () => {
      if (applies.now === 'throw') throw new Error('cannot tell');
      return applies.now;
    },
    async runBatch(_s, cursor) {
      batches.push(cursor === null ? 0 : Number(cursor));
      return { cursor: null, processed: 1 };
    },
  };
}

describe('ADR 1235 E1 — backfill applicability', () => {
  let storage: Storage;
  beforeEach(async () => { __resetBackfillsForTests(); storage = await openStorage('memory://'); });
  afterEach(() => { __resetBackfillsForTests(); delete process.env.OPENWOP_MEDIA_BYTES; });

  it('1. a job that does not apply records not-applicable with its reason, runs nothing, and is not done', async () => {
    const batches: number[] = [];
    const flag = { now: false as boolean | 'throw' };
    const j = job('na-one', flag, batches);
    registerBackfill(j);
    expect((await runBackfillSlice(storage, j, noSleep)).outcome).toBe('not-applicable');
    expect(batches).toEqual([]);
    expect(await readBackfillState(storage, 'na-one')).toMatchObject({ status: 'not-applicable', notApplicableReason: 'not on this backend', startedAt: null });
    expect(await isBackfillDone(storage, 'na-one')).toBe(false);
  });

  it('2. the removal gate accepts not-applicable only while the predicate still says so; otherwise it fails closed', async () => {
    const flag = { now: false as boolean | 'throw' };
    const j = job('na-gate', flag, []);
    registerBackfill(j);
    await runBackfillSlice(storage, j, noSleep);
    await expect(assertBackfillsDone(storage, ['na-gate'])).resolves.toBeUndefined();

    flag.now = true; // the host changed: the job applies now
    const err = await assertBackfillsDone(storage, ['na-gate']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BackfillIncompleteError);

    flag.now = 'throw'; // a predicate that cannot answer is "applies"
    await expect(assertBackfillsDone(storage, ['na-gate'])).rejects.toBeInstanceOf(BackfillIncompleteError);

    // A recorded not-applicable state with no registered job is not proof of anything.
    __resetBackfillsForTests();
    await expect(assertBackfillsDone(storage, ['na-gate'])).rejects.toBeInstanceOf(BackfillIncompleteError);
  });

  it('3. when the predicate turns true the job runs from the beginning and finishes', async () => {
    const batches: number[] = [];
    const flag = { now: false as boolean | 'throw' };
    const j = job('na-later', flag, batches);
    registerBackfill(j);
    await runBackfillSlice(storage, j, noSleep);
    flag.now = true;
    expect((await runBackfillSlice(storage, j, noSleep)).outcome).toBe('done');
    expect(batches).toEqual([0]);
    expect(await readBackfillState(storage, 'na-later')).toMatchObject({ status: 'done', notApplicableReason: null });
  });

  it('4. a host that says "does not apply" never resets a job another revision has started', async () => {
    const started = { id: 'na-shared', status: 'running', cursor: '40', processed: 40, batches: 4, startedAt: '2026-12-07T00:00:00.000Z', updatedAt: '2026-12-07T00:01:00.000Z', finishedAt: null, lastError: null, consecutiveErrors: 0, rechecks: 0, counters: {} };
    await storage.setAppMeta(stateKey('na-shared'), JSON.stringify(started));
    const j = job('na-shared', { now: false }, []);
    registerBackfill(j);
    expect((await runBackfillSlice(storage, j, noSleep)).outcome).toBe('not-applicable');
    expect(await readBackfillState(storage, 'na-shared')).toMatchObject({ status: 'running', cursor: '40', processed: 40 });
  });

  it('6. before registration, the gate answers from a storage-only pre-boot predicate, and fails closed without one', async () => {
    await storage.setAppMeta(stateKey(KV_JSON_COPY_BACKFILL_ID), JSON.stringify({ id: KV_JSON_COPY_BACKFILL_ID, status: 'not-applicable', startedAt: null }));
    await storage.setAppMeta(stateKey(MEDIA_BYTES_BACKFILL_ID), JSON.stringify({ id: MEDIA_BYTES_BACKFILL_ID, status: 'not-applicable', startedAt: null }));
    expect(listRegisteredBackfills()).toEqual([]);
    // memory:// has no JSONB column: kv-json-copy still does not apply, so the gate passes.
    await expect(assertBackfillsDone(storage, [KV_JSON_COPY_BACKFILL_ID])).resolves.toBeUndefined();
    // A Postgres-shaped adapter has the column: the recorded not-applicable is stale, so it refuses.
    const pgShaped = Object.assign(Object.create(storage) as Storage, { kvListWithoutJsonCopy: async () => [], kvFillJsonCopyBatch: async () => 0 });
    await expect(assertBackfillsDone(pgShaped, [KV_JSON_COPY_BACKFILL_ID])).rejects.toBeInstanceOf(BackfillIncompleteError);
    // The media predicate reads blob config built during boot: no pre-boot answer, so it fails closed.
    await expect(assertBackfillsDone(storage, [MEDIA_BYTES_BACKFILL_ID])).rejects.toBeInstanceOf(BackfillIncompleteError);
  });

  it('7. a job another revision started that does not apply here is reported stalled, uncounted, blocking, and stalled in doctor', async () => {
    const started = { id: 'na-report', status: 'running', cursor: '40', processed: 40, batches: 4, startedAt: '2026-12-07T00:00:00.000Z', updatedAt: '2026-12-07T00:01:00.000Z', finishedAt: null, lastError: null, consecutiveErrors: 0, rechecks: 0, counters: {} };
    await storage.setAppMeta(stateKey('na-report'), JSON.stringify(started));
    let counted = 0;
    registerBackfill({ ...job('na-report', { now: false }, []), remaining: async () => { counted += 1; return 7; } });
    const report = await reportBackfills(storage, { withRemaining: true });
    expect(report.jobs[0]).toMatchObject({ id: 'na-report', status: 'running', stalledHere: { reason: 'not on this backend' }, remaining: null });
    // The gate agrees: it is open, so the next required stop refuses.
    await expect(assertBackfillsDone(storage, ['na-report'])).rejects.toBeInstanceOf(BackfillIncompleteError);
    const conv = (await buildDataHealthReport({ storage, env: {} })).checks.find((c) => c.id === 'conversions');
    expect(conv).toMatchObject({ status: 'attention', code: 'stalled', params: { count: 1, ids: 'na-report' } });
    expect(counted).toBe(0);
    expect(await readBackfillState(storage, 'na-report')).toMatchObject({ status: 'running', cursor: '40' }); // stored state untouched
    const text = formatReport({ checks: [], conversions: report });
    expect(text).toMatch(/stalled\s+na-report .*does not apply here: not on this backend; blocks the next required stop/);
    expect(text).not.toMatch(/(n\/a|running|pending)\s+na-report/);
  });

  it('5. the conditional conversions register on every host and report whether they apply', async () => {
    const memory = await openStorage('memory://');
    delete process.env.OPENWOP_MEDIA_BYTES;
    expect(registerKvJsonCopyBackfill(memory)).toBe(false);
    expect(registerMediaBytesBackfill()).toBe(false);
    const ids = listRegisteredBackfills().map((b) => b.id);
    expect(ids).toContain(KV_JSON_COPY_BACKFILL_ID);
    expect(ids).toContain(MEDIA_BYTES_BACKFILL_ID);
    for (const b of listRegisteredBackfills()) {
      expect((await runBackfillSlice(memory, b, noSleep)).outcome).toBe('not-applicable');
    }
    process.env.OPENWOP_MEDIA_BYTES = 'blob';
    expect(registerMediaBytesBackfill()).toBe(true);
  });
});
