/**
 * Campaign Studio EXP-09 — the hourly split watch for every client (user decision
 * 2026-12-19). Before this, the check ran only for a client whose operator had
 * scheduled the `experiments.split-watch` chain.
 *
 * Each hour, one instance (a per-hour `claimOnce`) pages through the experiment
 * store, collects the clients with a running Decide experiment, and runs the same
 * `stopBrokenSplits` the chain runs, for each client of a workspace that may use
 * Experiments (toggle and plan). The client's own choice (`stop` or `notify`)
 * applies there. The cms publish sweep is the pattern (an unref'd interval).
 *
 * A failure on one client is logged and the rest are still checked.
 */
import { hostExtStorage } from '../../host/hostExtPersistence.js';
import { runUnderWorkerContract } from '../../storage/eventEraAdapter.js';
import { createLogger } from '../../observability/logger.js';
import { tenantFeatureCheck } from '../../host/tenantFeatureGate.js';
import { listExperimentIdsWhere, listRunningDecideClients } from '../../host/experiments/store.js';
import { outcomeDue, recordOutcome } from '../../host/experiments/outcome.js';
import { stopBrokenSplits } from './experimentsService.js';

const log = createLogger('experiments.split-watch');

export const SPLIT_WATCH_ACTOR = 'system:experiments-split-watch';
const HOUR_MS = 3_600_000;
/** Hourly by default; operator-tunable, floor one minute. */
const intervalMs = (): number => Math.max(60_000, Number(process.env.OPENWOP_EXPERIMENTS_SPLIT_WATCH_MS ?? '') || HOUR_MS);
/** The first pass runs this long after boot, not one full interval later: a fresh
 *  revision would otherwise check nothing for an hour (post-merge review of #7088).
 *  The per-hour claim still makes it a no-op when another instance already ran
 *  this hour. */
const FIRST_TICK_MS = 60_000;

export interface SplitWatchSweepReport { claimed: boolean; clients: number; stopped: number; noticed: number; failed: number;
  /** ADR 0949 D14 — ended tests whose stored outcome was worked out again. */
  outcomes: number }

/** Each outcome re-reads one test's events, so a pass does a bounded number of them. */
const OUTCOMES_PER_PASS = 50;
/** This hour's share of the tests that are due. The start moves every hour, so tests
 *  that keep failing cannot hold the others back. */
export function outcomeBatch<T>(due: readonly T[], slot: number, size = OUTCOMES_PER_PASS): T[] {
  if (due.length <= size) return [...due];
  const start = (slot * size) % due.length;
  return [...due.slice(start), ...due.slice(0, start)].slice(0, size);
}

/** One pass. `nowMs` picks the hour slot that the claim is keyed on. */
export async function sweepSplitWatch(nowMs: number = Date.now()): Promise<SplitWatchSweepReport> {
  const report: SplitWatchSweepReport = { claimed: false, clients: 0, stopped: 0, noticed: 0, failed: 0, outcomes: 0 };
  const slot = Math.floor(nowMs / intervalMs());
  const claim = await hostExtStorage().claimOnce(`experiments:split-watch:${slot}`, new Date(nowMs).toISOString());
  if (!claim.claimed) return report;
  report.claimed = true;
  const mayUse = tenantFeatureCheck('experiments');
  for (const { tenantId, orgId } of await listRunningDecideClients()) {
    try {
      if (!(await mayUse(tenantId))) continue;
      report.clients += 1;
      const out = await stopBrokenSplits(tenantId, orgId, SPLIT_WATCH_ACTOR, new Date(nowMs).toISOString());
      report.stopped += out.stopped.length;
      report.noticed += out.noticed.length;
    } catch (err) {
      report.failed += 1;
      log.warn('split_watch_client_failed', { orgId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  for (const { tenantId, orgId, experimentId } of outcomeBatch(await listExperimentIdsWhere((e) => outcomeDue(e, nowMs)), slot)) {
    try {
      if (!(await mayUse(tenantId))) continue;
      await recordOutcome(tenantId, orgId, experimentId, new Date(nowMs).toISOString());
      report.outcomes += 1;
    } catch (err) {
      report.failed += 1;
      log.warn('experiment_outcome_failed', { orgId, experimentId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (report.stopped + report.noticed + report.failed + report.outcomes > 0) log.info('split_watch_pass', { ...report });
  return report;
}

export interface SplitWatchSweepDaemon { stop(): void }
let started: SplitWatchSweepDaemon | null = null;

/** Whether boot started the sweep in this process (the witness that it runs at all). */
export function isSplitWatchSweepRunning(): boolean {
  return started !== null;
}

/** Start once per process (feature registration may run more than once in tests). */
export function startSplitWatchSweep(opts: { firstTickMs?: number } = {}): SplitWatchSweepDaemon {
  if (started) return started;
  const firstTickMs = opts.firstTickMs ?? FIRST_TICK_MS;
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try { await sweepSplitWatch(); } catch (err) {
      log.warn('split_watch_tick_error', { error: err instanceof Error ? err.message : String(err) });
    } finally { running = false; }
  };
  const run = (): void => void runUnderWorkerContract(tick, { job: 'experiments-split-watch' });
  const first = setTimeout(run, firstTickMs);
  if (typeof first.unref === 'function') first.unref();
  const timer = setInterval(run, intervalMs());
  if (typeof timer.unref === 'function') timer.unref();
  log.info('experiments split watch started', { intervalMs: intervalMs(), firstTickMs });
  started = { stop: () => { clearTimeout(first); clearInterval(timer); started = null; } };
  return started;
}
