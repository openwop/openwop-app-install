/**
 * ADR 1164 — the backfill framework: convert an existing install's data in the
 * background, in small resumable batches, on ONE instance at a time.
 *
 * WHY NOT `BACKGROUND_APP_JOBS` (ADR 0789). That runner starts each job ONCE PER
 * BOOT with a 30-minute deadline; a job that reports `complete: false` waits for
 * the next boot. That is right for one bounded fix-up. It is wrong for a
 * conversion proportional to data volume: on a host that boots once a week, a
 * six-hour backfill would take months. A backfill here instead:
 *
 *  - works in BATCHES and persists a CURSOR after each one, so a restart resumes
 *    where it stopped instead of starting again;
 *  - keeps going in-process until it is done (a timer re-enters it), rather than
 *    waiting for a reboot;
 *  - holds a cross-instance LEASE, so N instances do the work once, not N times;
 *  - is THROTTLED (a pause between batches) and can be PAUSED at runtime, so it
 *    is safe on the smallest database a deploy pack provisions;
 *  - records a durable DONE marker, which is what a later release checks before
 *    it removes the old data shape ({@link assertBackfillsDone}).
 *
 * THE CONTRACT A JOB MUST MEET. `runBatch` MUST be idempotent and MUST tolerate
 * a concurrent second execution of the same batch. The lease makes overlap
 * rare; it does not make it impossible (a holder that stalls past its lease
 * keeps running while a peer takes over — there is no fencing token here). A
 * batch that converts row R must therefore be a no-op when R is already
 * converted.
 *
 * State lives in `__app_meta` (one JSON value per job, key `app_backfill:<id>`);
 * the lease is a `host_ext_kv` row taken by compare-and-swap.
 */
import { randomUUID } from 'node:crypto';
import type { Storage } from '../../storage/storage.js';
import { createLogger } from '../../observability/logger.js';
import { runUnderWorkerContract } from '../../storage/eventEraAdapter.js';

const log = createLogger('host.backfill');

export interface BackfillBatchResult {
  /** Where the next batch starts. `null` means the job is complete. */
  cursor: string | null;
  /** Rows converted (or examined and found already converted) in this batch. */
  processed: number;
  /** Optional named tallies for the operator (ADR 1180 P3: rows stamped, rows
   *  no registered collection matches). Summed per PASS into
   *  {@link BackfillState.counters}. */
  counters?: Readonly<Record<string, number>>;
}

export interface BackfillJob {
  /** Stable id. NEVER rename: the done-marker is keyed on it, and a renamed job
   *  re-runs from the start on every install. */
  id: string;
  /** One line for the operator-facing Data Health page. */
  description: string;
  /**
   * Convert one batch starting at `cursor` (`null` = the beginning).
   * Idempotent; tolerant of a concurrent duplicate (see the module header).
   */
  runBatch(storage: Storage, cursor: string | null, ctx: { batchSize: number }): Promise<BackfillBatchResult>;
  /** Rows still to convert, for the Data Health page. Optional; `null` = unknown. */
  remaining?(storage: Storage): Promise<number | null>;
  /** grade-data BF-3 — when true the runner never writes done while `remaining()`
   *  counts a row (or cannot count), and the report recounts a done job live
   *  instead of reading the marker as 0. For conversions whose leftover is data
   *  loss once the old shape is retired (the ADR 1183 key re-wrap). */
  strictRemaining?: boolean;
  /** Named counts behind `remaining`, shown on Data Health (e.g. ADR 1190's
   *  quarantined originals). Optional; never values, only counts. */
  details?(storage: Storage): Promise<Record<string, number>>;
  /**
   * ADR 1190 review — asked when the job is already done. `true` clears the done
   * marker and runs the job again from the beginning: for conversions whose old
   * shape can be written again after done (a superseded revision still running).
   * Evaluated on every pass that visits the job. Once every job is done, the
   * runner keeps a slow timer while any registered job declares `reopen`
   * (`OPENWOP_BACKFILL_REOPEN_INTERVAL_MS`, default hourly), so a reopen is
   * picked up without a reboot (ADR 1190 grade W3WF-5).
   */
  reopen?(storage: Storage): Promise<boolean>;
  /**
   * ADR 1235 E1 — whether this conversion applies to THIS host (for example,
   * only Postgres has the JSONB column; only a host with object storage can move
   * media bytes). Every manifest conversion is registered on every host; when
   * this answers false the runner records `not-applicable` (never `done`) and
   * re-asks at every pass, so a host that later becomes applicable (a move to
   * Postgres, object storage switched on) runs the job then. Absent = applies.
   */
  applies?(storage: Storage): boolean | Promise<boolean>;
  /** One line for Data Health: why the job does not apply when `applies` is false. */
  notApplicableReason?: string;
}

/** ADR 1235 E1 — `not-applicable` is re-evaluated, never a terminal state: it
 *  satisfies {@link assertBackfillsDone} only while `applies` is still false. */
export type BackfillStatus = 'pending' | 'running' | 'done' | 'not-applicable';

export interface BackfillState {
  id: string;
  status: BackfillStatus;
  cursor: string | null;
  processed: number;
  batches: number;
  startedAt: string | null;
  updatedAt: string | null;
  finishedAt: string | null;
  lastError: string | null;
  consecutiveErrors: number;
  /** Review M2 — full re-walks taken because `remaining()` still found rows
   *  when the cursor ran out (rows written while the conversion ran). */
  rechecks: number;
  /** ADR 1180 P3 — the job's {@link BackfillBatchResult.counters}, summed over
   *  the current pass (reset when a pass starts from the beginning), so a
   *  re-check pass reports what is true after it, not a double count. */
  counters: Record<string, number>;
  /** ADR 1235 E1 — set while `status` is `not-applicable`. */
  notApplicableReason?: string | null;
}

export interface BackfillOptions {
  /** Rows per batch. Default `OPENWOP_BACKFILL_BATCH_SIZE`, else 200. */
  batchSize?: number;
  /** Pause between batches. Default `OPENWOP_BACKFILL_BATCH_DELAY_MS`, else 250. */
  batchDelayMs?: number;
  /** Lease lifetime; renewed after every batch. Default 120 s. */
  leaseMs?: number;
  /** Stop a slice after this long and let the timer re-enter. Default 60 s. */
  sliceMs?: number;
  /** Give up on a job for this slice after this many consecutive failed batches. */
  maxConsecutiveErrors?: number;
  /** ENV-N3 — whether a DONE job's `reopen()` is asked this slice (default
   *  true). The timer asks at most once per `reopenIntervalMs`: a reopen check
   *  can scan a whole store, and a fast tick held open by another job used to
   *  run it every 30 s. */
  checkReopen?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const JOBS = new Map<string, BackfillJob>();

/** Register a backfill. Call at module load or from a feature's `registerRoutes`. */
export function registerBackfill(job: BackfillJob): void {
  const prior = JOBS.get(job.id);
  if (prior && prior !== job) throw new Error(`Backfill id "${job.id}" is registered twice`);
  if (!/^[a-z0-9][a-z0-9-]{2,63}$/.test(job.id)) throw new Error(`Backfill id "${job.id}" must be kebab-case, 3–64 chars`);
  JOBS.set(job.id, job);
}

export function listRegisteredBackfills(): readonly BackfillJob[] {
  return [...JOBS.values()];
}

/** Test seam. */
export function __resetBackfillsForTests(): void {
  JOBS.clear();
  if (timer) { clearInterval(timer); timer = null; }
  timerMode = 'stopped';
  sliceRunning = null;
}

export const stateKey = (id: string): string => `app_backfill:${id}`;
export const leaseKey = (id: string): string => `backfill-lease:${id}`;
/** `__app_meta` key: `'1'` pauses every backfill on every instance. */
export const BACKFILL_PAUSED_KEY = 'app_backfill_paused';

const emptyState = (id: string): BackfillState => ({
  id, status: 'pending', cursor: null, processed: 0, batches: 0,
  startedAt: null, updatedAt: null, finishedAt: null, lastError: null, consecutiveErrors: 0, rechecks: 0, counters: {},
});

/** Review M2 — how many extra full passes a job may take when its cursor runs
 *  out but `remaining()` still counts unconverted rows. One catches the rows
 *  written while the first pass ran; a job that is still not clean after that
 *  is marked done anyway and the leftover is logged, so a row a peer keeps
 *  writing in the old shape cannot hold the conversion open forever. */
export const MAX_BACKFILL_RECHECKS = 1;

export async function readBackfillState(storage: Storage, id: string): Promise<BackfillState> {
  const raw = await storage.getAppMeta(stateKey(id));
  if (raw === null) return emptyState(id);
  try {
    const parsed = JSON.parse(raw) as Partial<BackfillState>;
    return { ...emptyState(id), ...parsed, id };
  } catch {
    // A corrupt state value must not strand the job: restart it. Batches are
    // idempotent, so re-walking converted rows is slow but safe.
    log.error('backfill_state_corrupt', { id, note: 'restarting from the beginning' });
    return emptyState(id);
  }
}

async function writeState(storage: Storage, state: BackfillState): Promise<void> {
  await storage.setAppMeta(stateKey(state.id), JSON.stringify(state));
}

export async function isBackfillDone(storage: Storage, id: string): Promise<boolean> {
  return (await readBackfillState(storage, id)).status === 'done';
}

export class BackfillIncompleteError extends Error {
  /**
   * @param finishOn ADR 1215 D4 — the required-stop release the conversions
   *   finish on. The binary cannot read `releases.json` (it is not in the
   *   image), so the caller passes a literal; a test pins every `finishOn`
   *   literal in `src/` to a `requiredStop` release in the manifest.
   */
  constructor(public readonly pending: readonly string[], public readonly finishOn?: string) {
    super(
      `Refusing to continue: ${pending.length === 1 ? 'a data conversion has' : 'data conversions have'} not finished ` +
        `(${pending.join(', ')}). Removing the old data shape now would lose the rows not yet converted. ` +
        (finishOn
          ? `Run release ${finishOn} until its Data Health page shows every conversion complete, then upgrade.`
          : `Run the previous release until its Data Health page shows every conversion complete, then upgrade.`),
    );
    this.name = 'BackfillIncompleteError';
  }
}

export interface AssertBackfillsDoneOptions {
  /** ADR 1215 D4 — the required-stop release to name in the refusal. Omitted,
   *  the message says "the previous release". */
  finishOn?: string;
}

/**
 * The REMOVAL GATE (plan task WL-5). A migration that drops an old column, table
 * or key shape calls this first with the backfills that moved data out of it.
 * Throws {@link BackfillIncompleteError} unless every one is marked done.
 */
export async function assertBackfillsDone(
  storage: Storage,
  ids: readonly string[],
  opts: AssertBackfillsDoneOptions = {},
): Promise<void> {
  const pending: string[] = [];
  for (const id of ids) {
    const state = await readBackfillState(storage, id);
    if (state.status === 'done') continue;
    // ADR 1235 E1 — not-applicable counts only while the predicate STILL says so.
    // An unregistered job, or a predicate that throws, fails closed.
    if (state.status === 'not-applicable' && (await stillNotApplicable(storage, id))) continue;
    pending.push(id);
  }
  if (pending.length > 0) throw new BackfillIncompleteError(pending, opts.finishOn);
}

export interface AssertShapeRetiredOptions {
  /** The conversions that retire the old shape. */
  ids: readonly string[];
  /** A LIVE count of rows still in the old shape. The authority: a done-marker
   *  can be stale (an old instance can write an old-shape row after it). */
  countOldShape: () => Promise<number>;
  /** ADR 1215 D4 — the required-stop release to name in the refusal. */
  finishOn?: string;
}

/**
 * ADR 1216 D2 — the one gate a removal calls before it drops an old data shape.
 * Passes only when the live count of the old shape is zero AND each conversion
 * is done, still not applicable, or was never registered on this install (no
 * state row: the SQLite install that never had the shape). A non-zero count
 * refuses whatever the markers say, naming every conversion when none is
 * pending, because then the marker is the stale part.
 */
export async function assertShapeRetired(storage: Storage, opts: AssertShapeRetiredOptions): Promise<void> {
  const pending: string[] = [];
  for (const id of opts.ids) {
    if ((await storage.getAppMeta(stateKey(id))) === null) continue;
    const state = await readBackfillState(storage, id);
    if (state.status === 'done') continue;
    if (state.status === 'not-applicable' && (await stillNotApplicable(storage, id))) continue;
    pending.push(id);
  }
  const old = await opts.countOldShape();
  if (pending.length > 0 || old > 0) {
    throw new BackfillIncompleteError(pending.length > 0 ? pending : [...opts.ids], opts.finishOn);
  }
}

/**
 * ADR 1235 E1 (review) — predicates that answer correctly BEFORE the host has
 * booted, so the removal gate can ask them from a schema migration, which runs
 * before any job is registered. Declared at module load and never cleared. Only
 * a predicate that reads the storage adapter alone belongs here: one that reads
 * host configuration built during boot (the media blob backend under
 * `OPENWOP_MEDIA_BYTES=auto`) could answer "does not apply" too early and let a
 * removal through, so it stays out and the gate fails closed until the job is
 * registered.
 */
const PRE_BOOT_APPLIES = new Map<string, (storage: Storage) => boolean>();

export function declarePreBootApplicability(id: string, applies: (storage: Storage) => boolean): void {
  PRE_BOOT_APPLIES.set(id, applies);
}

/** ADR 1235 E1 — true only when a predicate (the registered job's, else a
 *  pre-boot one) answers false now. Anything else (no predicate, a throw) is
 *  "applies", which fails closed everywhere this is asked. */
async function stillNotApplicable(storage: Storage, id: string): Promise<boolean> {
  const applies = JOBS.get(id)?.applies ?? PRE_BOOT_APPLIES.get(id);
  if (!applies) return false;
  try {
    return (await applies(storage)) === false;
  } catch (err) {
    log.warn('backfill_applies_failed', { id, error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

export async function isBackfillPaused(storage: Storage): Promise<boolean> {
  if (process.env.OPENWOP_BACKFILL_PAUSED === '1' || process.env.OPENWOP_BACKFILL_PAUSED === 'true') return true;
  return (await storage.getAppMeta(BACKFILL_PAUSED_KEY)) === '1';
}

export async function setBackfillPaused(storage: Storage, paused: boolean): Promise<void> {
  await storage.setAppMeta(BACKFILL_PAUSED_KEY, paused ? '1' : '0');
}

interface Lease { holder: string; expiresAt: number }

/** This process's lease identity. */
const HOLDER = randomUUID();

async function acquireLease(storage: Storage, id: string, leaseMs: number, now: number): Promise<string | null> {
  const key = leaseKey(id);
  const next = JSON.stringify({ holder: HOLDER, expiresAt: now + leaseMs } satisfies Lease);
  const current = await storage.kvGet(key);
  if (current !== null) {
    let lease: Lease | null = null;
    try { lease = JSON.parse(current) as Lease; } catch { lease = null; }
    if (lease && lease.holder !== HOLDER && lease.expiresAt > now) return null; // a live peer holds it
  }
  const { swapped } = await storage.kvCompareAndSwap(key, current, next);
  return swapped ? next : null;
}

async function renewLease(storage: Storage, id: string, held: string, leaseMs: number, now: number): Promise<string | null> {
  const next = JSON.stringify({ holder: HOLDER, expiresAt: now + leaseMs } satisfies Lease);
  const { swapped } = await storage.kvCompareAndSwap(leaseKey(id), held, next);
  return swapped ? next : null;
}

async function releaseLease(storage: Storage, id: string, held: string): Promise<void> {
  await storage.kvCompareAndDelete(leaseKey(id), held).catch(() => { /* best effort: it expires */ });
}

const envInt = (name: string, fallback: number): number => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};

export interface BackfillSliceOutcome {
  id: string;
  /** `done`: finished. `yielded`: the slice ended with work left. `skipped`: a
   *  peer holds the lease. `paused`: the pause switch is on. `errored`: gave up
   *  for this slice after repeated failures. `lost-lease`: a peer took over. */
  outcome: 'done' | 'yielded' | 'skipped' | 'paused' | 'errored' | 'lost-lease' | 'already-done' | 'not-applicable';
  batches: number;
  processed: number;
}

/**
 * Work ONE job for up to `sliceMs`. Exported for tests and for the Data Health
 * "run now" action; production enters through {@link startBackfills}.
 */
export async function runBackfillSlice(storage: Storage, job: BackfillJob, opts: BackfillOptions = {}): Promise<BackfillSliceOutcome> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); t.unref?.(); }));
  const batchSize = opts.batchSize ?? envInt('OPENWOP_BACKFILL_BATCH_SIZE', 200);
  const batchDelayMs = opts.batchDelayMs ?? envInt('OPENWOP_BACKFILL_BATCH_DELAY_MS', 250);
  const leaseMs = opts.leaseMs ?? 120_000;
  const sliceMs = opts.sliceMs ?? 60_000;
  const maxErrors = opts.maxConsecutiveErrors ?? 5;
  const out: BackfillSliceOutcome = { id: job.id, outcome: 'yielded', batches: 0, processed: 0 };

  let state = await readBackfillState(storage, job.id);
  let reopen = false;
  // ADR 1235 E1 — asked at every pass. A done job stays done: applicability
  // matters only for work not yet finished.
  const notApplicable = state.status !== 'done' && (await stillNotApplicable(storage, job.id));
  if (notApplicable) {
    // Recorded only on a job that never started here or elsewhere, and under the
    // lease. Two revisions can disagree (blob mode set on one only): the one that
    // says "does not apply" must not reset a run the other has begun.
    if (state.status === 'pending' && state.startedAt === null) {
      const held = await acquireLease(storage, job.id, opts.leaseMs ?? 120_000, now());
      if (held !== null) {
        try {
          const fresh = await readBackfillState(storage, job.id);
          if (fresh.status === 'pending' && fresh.startedAt === null) {
            await writeState(storage, { ...fresh, status: 'not-applicable', notApplicableReason: job.notApplicableReason ?? null, updatedAt: new Date(now()).toISOString() });
            log.info('backfill_not_applicable', { id: job.id, reason: job.notApplicableReason ?? null });
          }
        } finally {
          await releaseLease(storage, job.id, held);
        }
      }
    }
    return { ...out, outcome: 'not-applicable' };
  }
  if (state.status === 'done') {
    reopen = job.reopen && opts.checkReopen !== false ? await job.reopen(storage) : false;
    if (!reopen) return { ...out, outcome: 'already-done' };
  }
  if (await isBackfillPaused(storage)) return { ...out, outcome: 'paused' };

  let lease = await acquireLease(storage, job.id, leaseMs, now());
  if (lease === null) return { ...out, outcome: 'skipped' };

  const sliceStarted = now();
  try {
    // Re-read under the lease: the previous holder may have advanced or finished.
    state = await readBackfillState(storage, job.id);
    if (state.status === 'not-applicable') {
      // ADR 1235 E1 — it applies now (the host changed): run it from the top.
      state = { ...state, status: 'pending', cursor: null, notApplicableReason: null, updatedAt: new Date(now()).toISOString() };
      await writeState(storage, state);
      log.info('backfill_now_applicable', { id: job.id });
    }
    if (state.status === 'done') {
      if (!reopen) return { ...out, outcome: 'already-done' };
      // Clear the done marker under the lease and walk again from the top.
      state = { ...state, status: 'pending', cursor: null, finishedAt: null, lastError: null, consecutiveErrors: 0, updatedAt: new Date(now()).toISOString() };
      await writeState(storage, state);
      log.warn('backfill_reopened', { id: job.id });
    }
    if (state.startedAt === null) {
      state = { ...state, startedAt: new Date(now()).toISOString() };
      log.info('backfill_start', { id: job.id });
    }
    for (;;) {
      if (await isBackfillPaused(storage)) { out.outcome = 'paused'; break; }
      let result: BackfillBatchResult;
      try {
        result = await job.runBatch(storage, state.cursor, { batchSize });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        state = { ...state, status: 'running', lastError: message, consecutiveErrors: state.consecutiveErrors + 1, updatedAt: new Date(now()).toISOString() };
        await writeState(storage, state);
        log.error('backfill_batch_failed', { id: job.id, cursor: state.cursor, attempt: state.consecutiveErrors, error: message });
        if (state.consecutiveErrors >= maxErrors) { out.outcome = 'errored'; break; }
        await sleep(Math.min(30_000, batchDelayMs * 2 ** state.consecutiveErrors));
        continue;
      }
      out.batches += 1;
      out.processed += result.processed;
      const stamp = new Date(now()).toISOString();
      // A batch from the beginning starts a pass: its tallies replace the old ones.
      const counters = addCounters(state.cursor === null ? {} : state.counters, result.counters);
      if (result.cursor === null) {
        // Review M2 — before recording done, ask the job whether anything is
        // still unconverted. Rows written DURING the pass (behind the cursor)
        // would otherwise be left behind under a done-marker that a later
        // release trusts. Take one more pass from the start if so.
        let left: number | null = null;
        if (job.remaining) {
          try { left = await job.remaining(storage); } catch { left = null; }
        }
        if (left !== null && left > 0 && state.rechecks < MAX_BACKFILL_RECHECKS) {
          state = { ...state, status: 'running', cursor: null, processed: state.processed + result.processed, batches: state.batches + 1, updatedAt: stamp, lastError: null, consecutiveErrors: 0, rechecks: state.rechecks + 1, counters };
          await writeState(storage, state);
          log.info('backfill_recheck', { id: job.id, remaining: left, pass: state.rechecks + 1 });
          continue;
        }
        if (job.strictRemaining === true && job.remaining && (left === null || left > 0)) {
          // grade-data BF-3 — a strict job is never marked done over a leftover (or
          // an uncountable one): the old shape it converts is about to be retired.
          // Stay running from the top and let the next tick try again.
          state = { ...state, status: 'running', cursor: null, processed: state.processed + result.processed, batches: state.batches + 1, updatedAt: stamp, lastError: `not done: ${left === null ? 'remaining() could not count' : `${left} row(s) still unconverted`} after the full pass`, consecutiveErrors: 0, rechecks: state.rechecks + 1 };
          await writeState(storage, state);
          log.warn('backfill_strict_not_done', { id: job.id, remaining: left, pass: state.rechecks });
          out.outcome = 'yielded';
          break;
        }
        if (left !== null && left > 0) log.warn('backfill_done_with_remainder', { id: job.id, remaining: left, note: 'marked done after the allowed re-check; a later release must re-count, not trust the marker alone' });
        state = { ...state, status: 'done', cursor: null, processed: state.processed + result.processed, batches: state.batches + 1, updatedAt: stamp, finishedAt: stamp, lastError: null, consecutiveErrors: 0, counters };
        await writeState(storage, state);
        log.info('backfill_done', { id: job.id, processed: state.processed, batches: state.batches, counters: state.counters });
        out.outcome = 'done';
        break;
      }
      if (result.cursor === state.cursor && result.processed === 0) {
        // A job that neither advances nor finishes would spin forever.
        throw new Error(`Backfill "${job.id}" returned the same cursor with nothing processed`);
      }
      state = { ...state, status: 'running', cursor: result.cursor, processed: state.processed + result.processed, batches: state.batches + 1, updatedAt: stamp, lastError: null, consecutiveErrors: 0, counters };
      await writeState(storage, state);
      if (now() - sliceStarted >= sliceMs) { out.outcome = 'yielded'; break; }
      const renewed = await renewLease(storage, job.id, lease, leaseMs, now());
      if (renewed === null) { out.outcome = 'lost-lease'; log.warn('backfill_lease_lost', { id: job.id }); break; }
      lease = renewed;
      if (batchDelayMs > 0) await sleep(batchDelayMs);
    }
    return out;
  } finally {
    if (out.outcome !== 'lost-lease') await releaseLease(storage, job.id, lease);
  }
}

function addCounters(base: Readonly<Record<string, number>>, add: Readonly<Record<string, number>> | undefined): Record<string, number> {
  const out: Record<string, number> = { ...base };
  if (add) for (const [k, v] of Object.entries(add)) if (Number.isFinite(v)) out[k] = (out[k] ?? 0) + v;
  return out;
}

let timer: ReturnType<typeof setInterval> | null = null;
let sliceRunning: Promise<void> | null = null;
/** `fast`: work is open. `slow`: all done, re-checking for reopened jobs. `stopped`: no timer. */
let timerMode: 'fast' | 'slow' | 'stopped' = 'stopped';

/** Test seam: which cadence the runner is on. */
export function __backfillTimerModeForTests(): 'fast' | 'slow' | 'stopped' {
  return timerMode;
}

/** One pass over every registered job. Never throws. */
export async function runBackfillPass(storage: Storage, opts: BackfillOptions = {}): Promise<BackfillSliceOutcome[]> {
  const outcomes: BackfillSliceOutcome[] = [];
  for (const job of listRegisteredBackfills()) {
    try {
      outcomes.push(await runBackfillSlice(storage, job, opts));
    } catch (err) {
      log.error('backfill_slice_failed', { id: job.id, error: err instanceof Error ? err.message : String(err) });
      outcomes.push({ id: job.id, outcome: 'errored', batches: 0, processed: 0 });
    }
  }
  return outcomes;
}

/**
 * Start working registered backfills, and keep re-entering until all are done.
 * Call AFTER the server is listening (never before readiness). Fire-and-forget.
 * One pass at a time per process; the interval is `unref`'d so it never holds
 * the process open.
 *
 * ADR 1190 grade W3WF-5 — once every job is done, the timer used to stop, so a
 * job whose `reopen` would answer true (a legacy secret written after done by a
 * superseded revision) waited for the next boot. Now, while any registered job
 * declares `reopen`, the runner drops to a slow re-check (`reopenIntervalMs`,
 * `OPENWOP_BACKFILL_REOPEN_INTERVAL_MS`, default one hour) instead of stopping,
 * and goes back to the normal cadence as soon as a pass leaves work open.
 * Without such a job it stops as before.
 */
export function startBackfills(storage: Storage, opts: BackfillOptions & { intervalMs?: number; reopenIntervalMs?: number } = {}): void {
  const intervalMs = opts.intervalMs ?? envInt('OPENWOP_BACKFILL_INTERVAL_MS', 30_000);
  const reopenIntervalMs = opts.reopenIntervalMs ?? envInt('OPENWOP_BACKFILL_REOPEN_INTERVAL_MS', 3_600_000);
  const schedule = (mode: 'fast' | 'slow'): void => {
    if (timer) clearInterval(timer);
    timer = setInterval(tick, mode === 'fast' ? intervalMs : reopenIntervalMs);
    timer.unref?.();
    timerMode = mode;
  };
  // ENV-N3 — a done job's reopen() runs on the first pass, on every slow tick,
  // and at most once per reopenIntervalMs on fast ticks, never on each of them.
  let lastReopenCheckAt = Number.NEGATIVE_INFINITY;
  const tick = (): void => {
    if (sliceRunning) return;
    // ADR 0650 — an interval worker enters the event seat explicitly, never
    // through the ambient request contract.
    sliceRunning = runUnderWorkerContract(async () => {
      const at = Date.now();
      // A slow tick IS the re-check; a fast one asks only once per interval.
      const checkReopen = timerMode === 'slow' || at - lastReopenCheckAt >= reopenIntervalMs;
      if (checkReopen) lastReopenCheckAt = at;
      const outcomes = await runBackfillPass(storage, { ...opts, checkReopen });
      // ENV-N3 — a job that gave up after maxConsecutiveErrors is not "work in
      // progress": it used to hold the runner on the fast cadence for good,
      // re-running a blocked job (whole-store scans) every 30 s until an
      // operator acted. It is backed off to the slow cadence instead.
      const working = outcomes.some((o) => o.outcome !== 'done' && o.outcome !== 'already-done' && o.outcome !== 'errored' && o.outcome !== 'not-applicable');
      const errored = outcomes.some((o) => o.outcome === 'errored');
      if (timer === null) return; // reset while the pass ran
      if (working) {
        if (timerMode === 'slow') { schedule('fast'); log.info('backfills_reopened', { jobs: outcomes.length }); }
        return;
      }
      if (errored) {
        if (timerMode === 'fast') {
          schedule('slow');
          log.warn('backfills_backed_off', { jobs: outcomes.filter((o) => o.outcome === 'errored').map((o) => o.id), retryEveryMs: reopenIntervalMs });
        }
        return;
      }
      const reopenable = listRegisteredBackfills().some((j) => typeof j.reopen === 'function');
      // Already slow: stay there while a job can reopen; a runner that was only
      // backed off (ENV-N3) and has nothing to re-check stops as before.
      if (timerMode !== 'fast' && reopenable) return;
      if (reopenable) {
        schedule('slow');
        log.info('backfills_all_done', { jobs: outcomes.length, recheckEveryMs: reopenIntervalMs });
      } else {
        clearInterval(timer);
        timer = null;
        timerMode = 'stopped';
        log.info('backfills_all_done', { jobs: outcomes.length });
      }
    }, { job: 'backfill' }).catch((err) => {
      log.error('backfill_pass_failed', { error: err instanceof Error ? err.message : String(err) });
    }).finally(() => { sliceRunning = null; });
  };
  if (listRegisteredBackfills().length === 0) return;
  if (timer) return;
  schedule('fast');
  setImmediate(tick);
}

export interface BackfillReport extends BackfillState {
  description: string;
  remaining: number | null;
  /** The job's named counts (`details`), when it has any. */
  details?: Record<string, number>;
  /** ADR 1235 E1 (grade) — started under a revision where it applied, and does
   *  not apply on this one: it is never advanced here, and the removal gate
   *  still reads it as open, so it blocks the next required stop until it
   *  applies again (or a release retires it). `status` stays the stored one. */
  stalledHere?: { reason: string | null };
}

/** Status of every registered backfill, for Data Health and `scripts/doctor.mjs`.
 *  `withRemaining` runs each open job's `remaining()`, which may count a whole
 *  table (review H2): only the deep report asks for it. */
export async function reportBackfills(storage: Storage, opts: { withRemaining?: boolean } = {}): Promise<{ paused: boolean; jobs: BackfillReport[] }> {
  const jobs: BackfillReport[] = [];
  for (const job of listRegisteredBackfills()) {
    const state = await readBackfillState(storage, job.id);
    // ADR 1235 E1 (review, then grade) — a job another revision started that does
    // not apply on THIS one (blob mode turned off) is never advanced here. It is
    // neither running (nothing runs it) nor not-applicable (the gate still reads
    // it as open). Report it as stalled, with its stored status, so Data Health
    // and the doctor say what the gate will do. The stored state is untouched.
    const stalled = state.status !== 'done' && state.status !== 'not-applicable' && (await stillNotApplicable(storage, job.id));
    let remaining: number | null = null;
    if (state.status === 'done' && job.strictRemaining === true && job.remaining) {
      // grade-data BF-3 — a strict job's done-marker is not proof of zero: a row
      // in the old shape can arrive after it. Recount live (deep report only).
      if (opts.withRemaining === true) {
        try { remaining = await job.remaining(storage); } catch { remaining = null; }
      }
    } else if (opts.withRemaining === true && !stalled && state.status !== 'done' && state.status !== 'not-applicable' && job.remaining) {
      try { remaining = await job.remaining(storage); } catch { remaining = null; }
    } else if (state.status === 'done') {
      remaining = 0;
    }
    // Asked in every state, so work that appears after done (ADR 1190) shows. A job
    // may cache its counts (ADR 1190's are at most 60 s old, grade ENV-4).
    let details: Record<string, number> | undefined;
    if (job.details) {
      try { details = await job.details(storage); } catch { details = undefined; }
    }
    jobs.push({ ...state, description: job.description, remaining, ...(details ? { details } : {}), ...(stalled ? { stalledHere: { reason: job.notApplicableReason ?? null } } : {}) });
  }
  return { paused: await isBackfillPaused(storage), jobs };
}
