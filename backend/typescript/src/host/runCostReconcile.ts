/**
 * ADR 1226 D6 (P5b) — the daily run-cost reconcile (`run-cost`).
 *
 * Once a UTC day (the integrity-gauge lease), for yesterday's terminal runs,
 * newest first, at most `OPENWOP_ANALYTICS_RECONCILE_MAX_RUNS` (default 200) per
 * tenant:
 *
 *  1. **Stamp against events.** A version-2 stamp (`costStampV: 2`) is compared
 *     with a fresh fold of the run's own `provider.usage` events — the same
 *     `foldRunUsageEvents` the stamp ran — to 6 decimals.
 *  2. **Re-offer.** A stamped run's `run.cost` rows are offered to the analytics
 *     outbox again. The dedupe key makes this a no-op for a run whose rows are
 *     there; it adds the rows a failed insert dropped.
 *
 * D6 item 2 (rollups against stamps) needs the P3 rollups and lands with them.
 *
 * Not compared, and counted instead:
 *  - `legacyForks`: a version-1 fork stamp may hold its parent's spend, and the
 *    never-overwrite rule forbids re-folding it (ADR 1235 D2);
 *  - `cancelled`: a cancel stamps the spend so far on purpose, and a call that
 *    finishes after it is the disclosed under-count (ADR 0482 review C1);
 *  - `noEvents`: no `provider.usage` event is left (pruned, or the in-process
 *    conformance lane, which writes none), so there is nothing to compare with.
 *
 * Re-offers are skipped when the outbox is off, and when exported rows are kept
 * under 3 days (`OPENWOP_ANALYTICS_OUTBOX_RETAIN_DAYS`): a row pruned after export
 * would then be inserted again and exported twice. Yesterday's rows are at most
 * two days old, so 3 days keeps them all.
 *
 * Reads go through the host scope `analytics-reconcile` (the keyset read across
 * tenants) and then each run's own tenant scope. The stored summary and the gauge
 * line carry counts and amounts only: no tenant id, no run id.
 */
import type { Storage } from '../storage/storage.js';
import type { RunRecord } from '../types.js';
import { runUnderWorkerContract } from '../storage/eventEraAdapter.js';
import { COST_STAMP_VERSION, foldRunUsageEvents, isV1ForkStamp } from '../observability/costEmitter.js';
import { analyticsOutboxEnabled, noteAnalyticsOutboxInsertFailed, runCostOutboxRows } from '../storage/analyticsOutbox.js';
import { analyticsExportSettings } from './analytics/analyticsExporter.js';
import { RUN_COST_PARITY_STREAK_KEY, nextParityStreak, readParityStreak } from './analytics/dashboardReads.js';

export const RUN_COST_RECONCILE_KEY = 'analytics-reconcile:run-cost:v1';
export const RUN_COST_RECONCILE_DEFAULT_MAX_RUNS = 200;
/** The most runs one pass reads, across every tenant (a bound on a busy day). */
export const RUN_COST_RECONCILE_MAX_TOTAL = 20_000;
const PAGE = 500;
const DAY_MS = 86_400_000;

/** `OPENWOP_ANALYTICS_RECONCILE_MAX_RUNS`, a positive integer; else the default. */
export function reconcileMaxRunsPerTenant(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.OPENWOP_ANALYTICS_RECONCILE_MAX_RUNS);
  return Number.isInteger(n) && n > 0 ? n : RUN_COST_RECONCILE_DEFAULT_MAX_RUNS;
}

export interface RunCostReconcileSummary {
  version: 1;
  /** When the pass ran (ISO). */
  at: string;
  /** The UTC day checked, `YYYY-MM-DD`. */
  day: string;
  /** Terminal runs read in the day's window. */
  read: number;
  /** Version-2 stamps compared with their events. */
  compared: number;
  /** Compared stamps that differ from their events by more than 6 decimals. */
  mismatches: number;
  /** The largest such difference, USD, rounded to 6 decimals. */
  maxDiffUsd: number;
  legacyForks: number;
  cancelled: number;
  noEvents: number;
  /** Runs with no stamp at all (no spend, or the stamp never ran). */
  unstamped: number;
  /** Rows inserted by the re-offer (the dedupe key drops the rest). */
  reoffered: number;
  /** True when re-offers were skipped (outbox off, or retention under 3 days). */
  reofferSkipped: boolean;
  /** Tenants with more terminal runs than the per-tenant cap. */
  tenantsCapped: number;
  /** True when the pass stopped at `RUN_COST_RECONCILE_MAX_TOTAL`. */
  truncated: boolean;
  /** Runs whose reads threw (counted, never fatal). */
  failed: number;
}

export async function readRunCostReconcile(storage: Pick<Storage, 'kvGet'>): Promise<RunCostReconcileSummary | null> {
  const raw = await storage.kvGet(RUN_COST_RECONCILE_KEY);
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as Partial<RunCostReconcileSummary>;
  if (parsed.version !== 1 || typeof parsed.at !== 'string' || typeof parsed.mismatches !== 'number') throw new Error('run-cost reconcile summary unreadable');
  return parsed as RunCostReconcileSummary;
}

const round6 = (n: number): number => Number(n.toFixed(6));

/** One pass over the UTC day before `now`. Stores and returns the summary. */
export async function runRunCostReconcile(
  storage: Pick<Storage, 'kvGet' | 'kvSet' | 'listEvents' | 'listRunsCompletedBetween' | 'appendAnalyticsOutbox'>,
  opts: { now?: () => Date; env?: NodeJS.ProcessEnv } = {},
): Promise<Record<string, number>> {
  const now = (opts.now ?? (() => new Date()))();
  const env = opts.env ?? process.env;
  const perTenant = reconcileMaxRunsPerTenant(env);
  const dayStart = new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS - DAY_MS);
  const fromIso = dayStart.toISOString();
  const toIso = new Date(dayStart.getTime() + DAY_MS).toISOString();
  const canReoffer = analyticsOutboxEnabled() && analyticsExportSettings(env).retainDays >= 3 && typeof storage.appendAnalyticsOutbox === 'function';
  const s: RunCostReconcileSummary = {
    version: 1, at: now.toISOString(), day: fromIso.slice(0, 10), read: 0, compared: 0, mismatches: 0, maxDiffUsd: 0,
    legacyForks: 0, cancelled: 0, noEvents: 0, unstamped: 0, reoffered: 0, reofferSkipped: !canReoffer,
    tenantsCapped: 0, truncated: false, failed: 0,
  };
  if (typeof storage.listRunsCompletedBetween === 'function') {
    const seen = new Map<string, number>();
    const capped = new Set<string>();
    let before: { completedAt: string; runId: string } | undefined;
    walk: for (;;) {
      const page: readonly RunRecord[] = await runUnderWorkerContract(() =>
        storage.listRunsCompletedBetween!({ fromIso, toIso, limit: PAGE, ...(before ? { before } : {}) }), { job: 'analytics-reconcile' });
      for (const run of page) {
        if (s.read >= RUN_COST_RECONCILE_MAX_TOTAL) { s.truncated = true; break walk; }
        const n = (seen.get(run.tenantId) ?? 0) + 1;
        seen.set(run.tenantId, n);
        if (n > perTenant) { capped.add(run.tenantId); continue; }
        s.read += 1;
        try {
          await runUnderWorkerContract(() => checkRun(storage, run, s, canReoffer), { tenantId: run.tenantId });
        } catch {
          s.failed += 1;
        }
      }
      const last = page[page.length - 1];
      if (page.length < PAGE || !last?.completedAt) break;
      before = { completedAt: last.completedAt, runId: last.runId };
    }
    s.tenantsCapped = capped.size;
  }
  s.maxDiffUsd = round6(s.maxDiffUsd);
  await storage.kvSet(RUN_COST_RECONCILE_KEY, JSON.stringify(s));
  // ADR 1226 D2 — the streak `auto` dashboard reads wait for: a day is clean when
  // nothing it compared disagreed and no read failed.
  const streak = nextParityStreak(await readParityStreak(storage), s.day, s.mismatches === 0 && s.failed === 0);
  await storage.kvSet(RUN_COST_PARITY_STREAK_KEY, JSON.stringify(streak));
  return {
    read: s.read, compared: s.compared, mismatches: s.mismatches, maxDiffUsd: s.maxDiffUsd, legacyForks: s.legacyForks,
    cancelled: s.cancelled, noEvents: s.noEvents, unstamped: s.unstamped, reoffered: s.reoffered,
    tenantsCapped: s.tenantsCapped, truncated: s.truncated ? 1 : 0, failed: s.failed,
  };
}

async function checkRun(
  storage: Pick<Storage, 'listEvents' | 'appendAnalyticsOutbox'>,
  run: RunRecord,
  s: RunCostReconcileSummary,
  canReoffer: boolean,
): Promise<void> {
  const m = run.metadata ?? {};
  if (typeof m.costUsd !== 'number') { s.unstamped += 1; return; }
  if (isV1ForkStamp(run)) { s.legacyForks += 1; return; }
  if (m.costStampV !== COST_STAMP_VERSION) return; // a plain v1 stamp: no per-model split to check
  if (canReoffer && m.costByModel && typeof m.costByModel === 'object') {
    const rows = runCostOutboxRows(
      { runId: run.runId, tenantId: run.tenantId, workflowId: run.workflowId, forkMode: run.forkMode ?? null, terminalAt: run.completedAt ?? run.updatedAt },
      m.costByModel as Parameters<typeof runCostOutboxRows>[1],
      COST_STAMP_VERSION,
    );
    if (rows.length > 0) {
      try {
        s.reoffered += (await storage.appendAnalyticsOutbox!(rows)).inserted;
      } catch (err) {
        noteAnalyticsOutboxInsertFailed(rows.length, err);
      }
    }
  }
  if (run.status === 'cancelled') { s.cancelled += 1; return; }
  const fold = await foldRunUsageEvents(storage, run.runId, run);
  if (fold.usageEvents === 0) { s.noEvents += 1; return; }
  s.compared += 1;
  const diff = Math.abs(round6(fold.usd) - round6(m.costUsd));
  if (diff > 0) {
    s.mismatches += 1;
    if (diff > s.maxDiffUsd) s.maxDiffUsd = diff;
  }
}
