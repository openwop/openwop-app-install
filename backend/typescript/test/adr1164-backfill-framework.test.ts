/**
 * ADR 1164 — the backfill framework, install provenance, and the release
 * manifest's conversion fields.
 *
 * WHY THIS EXISTS. The Data A+ plan converts data that already sits in every
 * install (tenant columns, media bytes, document shape). `BACKGROUND_APP_JOBS`
 * runs a job once per boot, which cannot carry a conversion proportional to data
 * volume. Everything a later release relies on is asserted here on the REAL
 * SQLite adapter: that a conversion resumes instead of restarting, that only one
 * instance works it, that it can be paused, and that nothing can remove an old
 * data shape before the conversion out of it is marked done.
 *
 * Red when: the cursor is not persisted per batch (2); the lease does not
 * exclude a second holder (4) or never expires (5); the pause switch is ignored
 * (6); the removal gate lets an unfinished conversion through (8); a pre-stamp
 * install is treated as new (10); the manifest accepts a release that requires
 * a conversion with no required stop above its starter (12).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import {
  registerBackfill,
  runBackfillSlice,
  runBackfillPass,
  readBackfillState,
  reportBackfills,
  assertBackfillsDone,
  assertShapeRetired,
  isBackfillDone,
  setBackfillPaused,
  leaseKey,
  BackfillIncompleteError,
  __resetBackfillsForTests,
  type BackfillJob,
} from '../src/host/backfill/backfillRunner.js';
import { recordAppVersion, readInstallProvenance, installPredates, APP_VERSION_KEY, FIRST_INSTALL_VERSION_KEY } from '../src/host/appVersion.js';
import { APP_VERSION } from '../src/version.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { validateReleases, planUpgrade, formatPlan, type ReleaseEntry, type ReleaseManifest } from '../../../scripts/upgrade-plan.mjs';

const noSleep = { batchDelayMs: 0, sleep: async (): Promise<void> => {} };

/** A conversion over rows 0..total-1. `converted` is the observable effect;
 *  re-converting a row is a no-op, as the contract requires. */
function rowsJob(id: string, total: number, converted: Set<number>, opts: { failAt?: number[]; calls?: Array<string | null> } = {}): BackfillJob {
  const failAt = [...(opts.failAt ?? [])];
  return {
    id,
    description: `convert ${total} rows`,
    async runBatch(_storage, cursor, { batchSize }) {
      opts.calls?.push(cursor);
      const start = cursor === null ? 0 : Number(cursor);
      if (failAt.includes(start)) { failAt.splice(failAt.indexOf(start), 1); throw new Error(`boom at ${start}`); }
      const end = Math.min(total, start + batchSize);
      for (let i = start; i < end; i++) converted.add(i);
      return { cursor: end >= total ? null : String(end), processed: end - start };
    },
    async remaining() { return total - converted.size; },
  };
}

describe('ADR 1164 — backfill runner (real SQLite adapter)', () => {
  let storage: Storage;
  beforeEach(async () => { __resetBackfillsForTests(); storage = await openStorage('memory://'); });
  afterEach(() => { __resetBackfillsForTests(); });

  it('1. runs to completion in batches and records a done marker', async () => {
    const converted = new Set<number>();
    const job = rowsJob('rows-a', 25, converted);
    const out = await runBackfillSlice(storage, job, { ...noSleep, batchSize: 10 });
    expect(out).toMatchObject({ outcome: 'done', batches: 3, processed: 25 });
    expect(converted.size).toBe(25);
    const state = await readBackfillState(storage, 'rows-a');
    expect(state).toMatchObject({ status: 'done', cursor: null, processed: 25, batches: 3, lastError: null });
    expect(state.finishedAt).not.toBeNull();
    expect(await isBackfillDone(storage, 'rows-a')).toBe(true);
    // A later slice does no work.
    const calls: Array<string | null> = [];
    expect((await runBackfillSlice(storage, rowsJob('rows-a', 25, converted, { calls }), noSleep)).outcome).toBe('already-done');
    expect(calls).toEqual([]);
  });

  it('2. a slice that yields resumes from the saved cursor, not from the start', async () => {
    const converted = new Set<number>();
    const calls: Array<string | null> = [];
    const job = rowsJob('rows-b', 30, converted, { calls });
    let t = 0;
    // sliceMs 0 ⇒ every slice does exactly one batch, then yields.
    const first = await runBackfillSlice(storage, job, { ...noSleep, batchSize: 10, sliceMs: 0, now: () => (t += 1) });
    expect(first).toMatchObject({ outcome: 'yielded', batches: 1, processed: 10 });
    expect((await readBackfillState(storage, 'rows-b'))).toMatchObject({ status: 'running', cursor: '10', processed: 10 });
    const second = await runBackfillSlice(storage, job, { ...noSleep, batchSize: 10, sliceMs: 0, now: () => (t += 1) });
    expect(second.outcome).toBe('yielded');
    const third = await runBackfillSlice(storage, job, { ...noSleep, batchSize: 10, sliceMs: 0, now: () => (t += 1) });
    expect(third.outcome).toBe('done');
    expect(calls).toEqual([null, '10', '20']);
    expect(converted.size).toBe(30);
  });

  it('3. a failing batch is retried, the error is recorded, and the cursor does not advance past it', async () => {
    const converted = new Set<number>();
    const calls: Array<string | null> = [];
    const job = rowsJob('rows-c', 20, converted, { failAt: [10], calls });
    const out = await runBackfillSlice(storage, job, { ...noSleep, batchSize: 10 });
    expect(out.outcome).toBe('done');
    expect(calls).toEqual([null, '10', '10']);
    expect(converted.size).toBe(20);

    // Repeated failure gives up for the slice and leaves the job resumable.
    const stuck: BackfillJob = { id: 'rows-stuck', description: 'always fails', async runBatch() { throw new Error('nope'); } };
    const gaveUp = await runBackfillSlice(storage, stuck, { ...noSleep, maxConsecutiveErrors: 3 });
    expect(gaveUp.outcome).toBe('errored');
    expect(await readBackfillState(storage, 'rows-stuck')).toMatchObject({ status: 'running', lastError: 'nope', consecutiveErrors: 3 });
    expect(await isBackfillDone(storage, 'rows-stuck')).toBe(false);
  });

  it('4. a live lease held by another instance is respected: no batch runs', async () => {
    await storage.kvSet(leaseKey('rows-d'), JSON.stringify({ holder: 'another-instance', expiresAt: Date.now() + 60_000 }));
    const calls: Array<string | null> = [];
    const out = await runBackfillSlice(storage, rowsJob('rows-d', 10, new Set(), { calls }), noSleep);
    expect(out.outcome).toBe('skipped');
    expect(calls).toEqual([]);
  });

  it('5. an EXPIRED lease is taken over (a dead holder cannot strand the job)', async () => {
    await storage.kvSet(leaseKey('rows-e'), JSON.stringify({ holder: 'dead-instance', expiresAt: Date.now() - 1 }));
    const converted = new Set<number>();
    const out = await runBackfillSlice(storage, rowsJob('rows-e', 10, converted), noSleep);
    expect(out.outcome).toBe('done');
    expect(converted.size).toBe(10);
    // The lease is released on the way out.
    expect(await storage.kvGet(leaseKey('rows-e'))).toBeNull();
  });

  it('6. the pause switch stops work before any batch, and resumes when cleared', async () => {
    const converted = new Set<number>();
    const job = rowsJob('rows-f', 10, converted);
    await setBackfillPaused(storage, true);
    expect((await runBackfillSlice(storage, job, noSleep)).outcome).toBe('paused');
    expect(converted.size).toBe(0);
    expect((await reportBackfills(storage)).paused).toBe(true);
    await setBackfillPaused(storage, false);
    expect((await runBackfillSlice(storage, job, noSleep)).outcome).toBe('done');
  });

  it('7. a job that neither advances nor finishes is stopped, not spun', async () => {
    const spin: BackfillJob = { id: 'rows-spin', description: 'spins', async runBatch(_s, cursor) { return { cursor: cursor ?? 'x', processed: 0 }; } };
    registerBackfill(spin);
    // First batch moves null → 'x' (an advance); the second returns 'x' again.
    const outcomes = await runBackfillPass(storage, noSleep);
    expect(outcomes).toEqual([{ id: 'rows-spin', outcome: 'errored', batches: 0, processed: 0 }]);
    expect(await isBackfillDone(storage, 'rows-spin')).toBe(false);
  });

  it('8. the removal gate refuses while a conversion is unfinished, and names it', async () => {
    const converted = new Set<number>();
    await runBackfillSlice(storage, rowsJob('gate-done', 5, converted), noSleep);
    await expect(assertBackfillsDone(storage, ['gate-done'])).resolves.toBeUndefined();
    const err = await assertBackfillsDone(storage, ['gate-done', 'gate-never-ran', 'gate-also-not']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BackfillIncompleteError);
    expect((err as BackfillIncompleteError).pending).toEqual(['gate-never-ran', 'gate-also-not']);
    expect((err as Error).message).toMatch(/would lose the rows not yet converted/);
    // ADR 1215 D4 — omitted, the refusal says "the previous release"; with
    // `finishOn`, it names the stop release to run, and nothing else changes.
    expect((err as Error).message).toMatch(/Run the previous release until/);
    const named = await assertBackfillsDone(storage, ['gate-done', 'gate-never-ran'], { finishOn: '0.25.0' }).catch((e: unknown) => e);
    expect(named).toBeInstanceOf(BackfillIncompleteError);
    expect((named as BackfillIncompleteError).pending).toEqual(['gate-never-ran']);
    expect((named as BackfillIncompleteError).finishOn).toBe('0.25.0');
    expect((named as Error).message).toMatch(/Run release 0\.25\.0 until its Data Health page shows every conversion complete, then upgrade\./);
    expect((named as Error).message).not.toMatch(/previous release/);
    await expect(assertBackfillsDone(storage, ['gate-done'], { finishOn: '0.25.0' })).resolves.toBeUndefined();
  });

  it('8b. assertShapeRetired (ADR 1216 D2): the live count decides; an unregistered conversion passes only on zero', async () => {
    const converted = new Set<number>();
    await runBackfillSlice(storage, rowsJob('shape-done', 3, converted), noSleep);
    const count = (n: number) => async (): Promise<number> => n;
    // done + zero passes.
    await expect(assertShapeRetired(storage, { ids: ['shape-done'], countOldShape: count(0) })).resolves.toBeUndefined();
    // done + non-zero refuses: the marker is stale, so every id is named.
    const stale = await assertShapeRetired(storage, { ids: ['shape-done'], countOldShape: count(2), finishOn: '0.25.0' }).catch((e: unknown) => e);
    expect(stale).toBeInstanceOf(BackfillIncompleteError);
    expect((stale as BackfillIncompleteError).pending).toEqual(['shape-done']);
    expect((stale as BackfillIncompleteError).finishOn).toBe('0.25.0');
    // never registered here + zero passes (the install that never had the shape).
    await expect(assertShapeRetired(storage, { ids: ['shape-never'], countOldShape: count(0) })).resolves.toBeUndefined();
    // never registered + non-zero refuses.
    await expect(assertShapeRetired(storage, { ids: ['shape-never'], countOldShape: count(1) })).rejects.toBeInstanceOf(BackfillIncompleteError);
    // registered and still running + zero refuses, naming only the running one.
    let t = 0;
    expect((await runBackfillSlice(storage, rowsJob('shape-running', 10, new Set<number>()), { ...noSleep, batchSize: 2, sliceMs: 0, now: () => (t += 1) })).outcome).toBe('yielded');
    const running = await assertShapeRetired(storage, { ids: ['shape-done', 'shape-running'], countOldShape: count(0) }).catch((e: unknown) => e);
    expect((running as BackfillIncompleteError).pending).toEqual(['shape-running']);
  });

  it('9b. rows written during a pass are caught by one re-check before the job is marked done (review M2)', async () => {
    // Rows 10..19 exist at the start. When the first pass reaches the end, rows 0
    // and 1 arrive — BEHIND the cursor, where that pass will never look again.
    const rows = new Set<number>([...Array(10).keys()].map((i) => i + 10));
    const converted = new Set<number>();
    let walks = 0;
    let lateAdded = false;
    const job: BackfillJob = {
      id: 'rows-late',
      description: 'rows arrive mid-pass',
      async runBatch(_s, cursor, { batchSize }) {
        if (cursor === null) walks += 1;
        const after = cursor === null ? -Infinity : Number(cursor);
        const page = [...rows].sort((a, b) => a - b).filter((r) => r > after).slice(0, batchSize);
        for (const r of page) converted.add(r);
        const done = page.length < batchSize;
        if (done && !lateAdded) { lateAdded = true; rows.add(0); rows.add(1); }
        return { cursor: done ? null : String(page[page.length - 1]), processed: page.length };
      },
      async remaining() { return [...rows].filter((r) => !converted.has(r)).length; },
    };
    const out = await runBackfillSlice(storage, job, { ...noSleep, batchSize: 4 });
    expect(out.outcome).toBe('done');
    expect(walks).toBe(2);
    expect(converted.size).toBe(12);
    expect(await readBackfillState(storage, 'rows-late')).toMatchObject({ status: 'done', rechecks: 1 });

    // A job that can never get clean takes exactly one re-check, then finishes.
    let spins = 0;
    const stubborn: BackfillJob = {
      id: 'rows-stubborn',
      description: 'a peer keeps writing old rows',
      async runBatch(_s, cursor) { if (cursor === null) spins += 1; return { cursor: null, processed: 1 }; },
      async remaining() { return 3; },
    };
    expect((await runBackfillSlice(storage, stubborn, noSleep)).outcome).toBe('done');
    expect(spins).toBe(2);
  });

  it('9c. a strictRemaining job is never marked done while remaining() > 0 (or uncountable), and its report recounts live (grade-data BF-3)', async () => {
    let left: number | null = 3;
    let walks = 0;
    const job: BackfillJob = {
      id: 'rows-strict',
      description: 'a peer keeps writing old rows',
      strictRemaining: true,
      async runBatch(_s, cursor) { if (cursor === null) walks += 1; return { cursor: null, processed: 1 }; },
      async remaining() { if (left === null) throw new Error('count failed'); return left; },
    };
    registerBackfill(job);
    const first = await runBackfillSlice(storage, job, noSleep);
    expect(first.outcome).toBe('yielded');
    expect(walks).toBe(2); // the generic re-check, then it refuses done
    const st = await readBackfillState(storage, 'rows-strict');
    expect(st.status).toBe('running');
    expect(st.lastError).toMatch(/3 row\(s\) still unconverted/);
    left = null; // an uncountable leftover is not a clean count
    expect((await runBackfillSlice(storage, job, noSleep)).outcome).toBe('yielded');
    expect((await readBackfillState(storage, 'rows-strict')).status).toBe('running');
    left = 0;
    expect((await runBackfillSlice(storage, job, noSleep)).outcome).toBe('done');
    // A leftover appears after done: the deep report recounts, the cheap one never claims 0.
    left = 2;
    expect((await reportBackfills(storage, { withRemaining: true })).jobs[0]).toMatchObject({ status: 'done', remaining: 2 });
    expect((await reportBackfills(storage)).jobs[0]).toMatchObject({ status: 'done', remaining: null });
  });

  it('9. the report lists every registered job with its remaining count', async () => {
    const a = new Set<number>();
    const b = new Set<number>();
    registerBackfill(rowsJob('rep-a', 4, a));
    registerBackfill(rowsJob('rep-b', 9, b));
    await runBackfillSlice(storage, rowsJob('rep-a', 4, a), noSleep);
    const report = await reportBackfills(storage, { withRemaining: true });
    expect(report.jobs.map((j) => [j.id, j.status, j.remaining])).toEqual([['rep-a', 'done', 0], ['rep-b', 'pending', 9]]);
    // Review H2: the cheap report never runs remaining(), which may scan a table.
    const cheap = await reportBackfills(storage);
    expect(cheap.jobs.map((j) => [j.id, j.remaining])).toEqual([['rep-a', 0], ['rep-b', null]]);
    expect(() => registerBackfill(rowsJob('rep-a', 1, new Set()))).toThrow(/registered twice/);
    expect(() => registerBackfill({ ...rowsJob('x', 1, new Set()), id: 'Bad Id' })).toThrow(/kebab-case/);
  });
});

describe('ADR 1164 — install provenance', () => {
  it('10. a fresh install records its own version; an existing one records what it came from', async () => {
    // recordAppVersion runs the real APP_MIGRATIONS, which read host-ext stores.
    const fresh = await openStorage('memory://');
    initHostExtPersistence(fresh);
    await recordAppVersion(fresh);
    expect(await readInstallProvenance(fresh)).toEqual({ stamp: APP_VERSION, predatesStamp: false, version: APP_VERSION });
    expect(await installPredates(fresh, '999.0.0')).toBe(true);
    expect(await installPredates(fresh, APP_VERSION)).toBe(false);
    expect(await installPredates(fresh, '0.0.1')).toBe(false);

    // An install that already ran an older release when the stamp arrived.
    const old = await openStorage('memory://');
    await old.setAppMeta(APP_VERSION_KEY, '0.9.0');
    initHostExtPersistence(old);
    await recordAppVersion(old);
    expect(await readInstallProvenance(old)).toEqual({ stamp: 'pre:0.9.0', predatesStamp: true, version: '0.9.0' });
    // Older than EVERY version: the answer that preserves its behaviour.
    expect(await installPredates(old, '0.0.1')).toBe(true);

    // Written once: a later boot never changes it.
    await recordAppVersion(old);
    expect(await old.getAppMeta(FIRST_INSTALL_VERSION_KEY)).toBe('pre:0.9.0');
  });

  it('11. an install with no stamp at all counts as older than everything', async () => {
    const bare = await openStorage('memory://');
    expect(await readInstallProvenance(bare)).toEqual({ stamp: null, predatesStamp: false, version: null });
    expect(await installPredates(bare, '0.0.1')).toBe(true);
  });
});

describe('ADR 1164 — release manifest conversion fields', () => {
  const rel = (version: string, extra: Partial<ReleaseEntry> = {}): ReleaseEntry => ({
    version, date: '2026-12-01', requiredStop: false, requiredStopReason: null, rollingSafe: true, rollingUnsafeReason: null,
    schemaVersion: { sqlite: 54, postgres: 52 }, appMigrationVersion: 27, breakingConfig: [], notes: `CHANGELOG.md#${version}`, ...extra,
  });
  const manifest = (releases: ReleaseEntry[]): ReleaseManifest => ({ latest: releases[0]!.version, releases });

  it('12. a release that requires a conversion needs a required stop above the release that starts it', () => {
    const ok = manifest([
      rel('1.3.0', { requiresBackfills: ['doc-shape'], rollingSafe: false, rollingUnsafeReason: 'removes the old column' }),
      rel('1.2.0', { requiredStop: true, requiredStopReason: 'finish the doc-shape conversion' }),
      rel('1.1.0', { backfills: ['doc-shape'] }),
      rel('1.0.0'),
    ]);
    expect(validateReleases(ok)).toEqual([]);

    const noStop = manifest([rel('1.3.0', { requiresBackfills: ['doc-shape'] }), rel('1.2.0'), rel('1.1.0', { backfills: ['doc-shape'] }), rel('1.0.0')]);
    expect(validateReleases(noStop)).toEqual([expect.stringMatching(/1\.3\.0.*requires backfill "doc-shape" but no release between it and 1\.1\.0 is a required stop/)]);

    const noStarter = manifest([rel('1.1.0', { requiresBackfills: ['ghost'] }), rel('1.0.0')]);
    expect(validateReleases(noStarter)).toEqual([expect.stringMatching(/requiresBackfills names "ghost", which no earlier release starts/)]);

    const badShape = manifest([rel('1.1.0', { backfills: [''] as string[] }), rel('1.0.0')]);
    expect(validateReleases(badShape)).toEqual([expect.stringMatching(/backfills must be an array of non-empty strings/)]);
  });

  it('13. the plan carries conversions and operator actions per hop, and tells the operator to wait at a required stop', () => {
    const m = manifest([
      rel('1.3.0', { requiresBackfills: ['doc-shape'], rollingSafe: false, rollingUnsafeReason: 'removes the old column' }),
      rel('1.2.0', { requiredStop: true, requiredStopReason: 'finish the doc-shape conversion', operatorActions: ['apply the storage pack update'] }),
      rel('1.1.0', { backfills: ['doc-shape'], breakingConfig: ['set OPENWOP_X'] }),
      rel('1.0.0'),
    ]);
    const plan = planUpgrade(m, '1.0.0', '1.3.0');
    expect(plan.steps.map((s) => [s.from, s.to, s.requiredStop])).toEqual([['1.0.0', '1.2.0', true], ['1.2.0', '1.3.0', false]]);
    expect(plan.steps[0]!.backfills).toEqual(['1.1.0: doc-shape']);
    expect(plan.steps[0]!.operatorActions).toEqual(['1.1.0: set OPENWOP_X', '1.2.0: apply the storage pack update']);
    expect(plan.steps[1]!.backfills).toEqual([]);
    const text = formatPlan(plan);
    expect(text).toMatch(/1\.1\.0: doc-shape/);
    expect(text).toMatch(/WAIT here until the Data Health page/);
  });
});
