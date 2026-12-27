/**
 * ADR 1226 D5 (P6) — the run-cost history backfill.
 *
 * Runs stamped before the `run.cost` outbox lane existed never offered their
 * rows. This job walks every tenant's completed runs, newest first, through
 * the keyset read the reconcile uses (`listRunsCompletedBetween`), and offers
 * each stamp's rows through `appendAnalyticsOutbox`. It reads stamps as they
 * are and deletes nothing:
 *   - a version-2 stamp offers one row per `costByModel` entry, `stampV: 2`;
 *   - a version-1 stamp has no per-model split, so it offers ONE `__other` row
 *     from `costUsd` and `costTokens`, `stampV: 1`. A version-1 fork stamp keeps
 *     its parent's spend; `stampV: 1` is how a reader tells (ADR 1226 D4);
 *   - a replay fork owns no spend and offers none (`runCostOutboxRows`).
 * The dedupe key (`run-events:cost:<runId>:<n>`) is the stamper's own, so a
 * second pass, a restart mid-walk, or a race with the live stamper or the D6
 * re-offer inserts nothing twice.
 *
 * It applies only while the outbox is on and the storage has both methods;
 * otherwise the runner records `not-applicable` and asks again each pass, so
 * turning the outbox on later runs it then.
 */
import { registerBackfill, type BackfillJob } from './backfillRunner.js';
import type { Storage } from '../../storage/storage.js';
import type { RunRecord } from '../../types.js';
import { runUnderWorkerContract } from '../../storage/eventEraAdapter.js';
import { analyticsOutboxEnabled, noteAnalyticsOutboxInsertFailed, runCostOutboxRows, type RunCostModelEntry } from '../../storage/analyticsOutbox.js';

export const RUN_COST_HISTORY_BACKFILL_ID = 'analytics-run-cost-history';

/** The whole retained history: every completed run sorts before this bound. */
const FROM_ISO = '1970-01-01T00:00:00.000Z';
const TO_ISO = '9999-12-31T23:59:59.999Z';

interface Cursor { completedAt: string; runId: string }

function parseCursor(raw: string | null): Cursor | undefined {
  if (!raw) return undefined;
  try {
    const c = JSON.parse(raw) as Partial<Cursor>;
    return typeof c.completedAt === 'string' && typeof c.runId === 'string' ? { completedAt: c.completedAt, runId: c.runId } : undefined;
  } catch {
    return undefined;
  }
}

/** The per-model entries a stamp holds, and the rule it was written under. Null = unstamped. */
export function historyEntries(run: RunRecord): { entries: Record<string, RunCostModelEntry>; stampV: number } | null {
  const m = (run.metadata ?? {}) as Record<string, unknown>;
  if (typeof m.costUsd !== 'number') return null;
  const stampV = typeof m.costStampV === 'number' ? m.costStampV : 1;
  if (m.costByModel && typeof m.costByModel === 'object') {
    return { entries: m.costByModel as Record<string, RunCostModelEntry>, stampV };
  }
  const t = (m.costTokens && typeof m.costTokens === 'object' ? m.costTokens : {}) as { input?: unknown; output?: unknown };
  return {
    entries: { __other: { usd: m.costUsd, in: typeof t.input === 'number' ? t.input : 0, out: typeof t.output === 'number' ? t.output : 0 } },
    stampV,
  };
}

export const runCostHistoryBackfill: BackfillJob = {
  id: RUN_COST_HISTORY_BACKFILL_ID,
  description: 'Offer the cost of runs finished before the analytics cost rows existed to the analytics outbox',
  applies: (storage) => analyticsOutboxEnabled()
    && typeof storage.listRunsCompletedBetween === 'function'
    && typeof storage.appendAnalyticsOutbox === 'function',
  notApplicableReason: 'The analytics outbox is off (OPENWOP_ANALYTICS_OUTBOX), or this storage cannot list completed runs.',
  async runBatch(storage: Storage, cursor: string | null, ctx: { batchSize: number }) {
    const before = parseCursor(cursor);
    const limit = Math.max(1, ctx.batchSize);
    // The job name is RUN_COST_HISTORY_BACKFILL_ID written as a literal (ADR 1189).
    const page: readonly RunRecord[] = await runUnderWorkerContract(
      () => storage.listRunsCompletedBetween!({ fromIso: FROM_ISO, toIso: TO_ISO, limit, ...(before ? { before } : {}) }),
      { job: 'analytics-run-cost-history' },
    );
    let offered = 0; let inserted = 0; let unstamped = 0;
    for (const run of page) {
      const h = historyEntries(run);
      if (!h) { unstamped += 1; continue; }
      const rows = runCostOutboxRows(
        { runId: run.runId, tenantId: run.tenantId, workflowId: run.workflowId, forkMode: run.forkMode ?? null, terminalAt: run.completedAt ?? run.updatedAt },
        h.entries,
        h.stampV,
      );
      if (rows.length === 0) continue;
      offered += rows.length;
      try {
        inserted += (await runUnderWorkerContract(() => storage.appendAnalyticsOutbox!(rows), { tenantId: run.tenantId })).inserted;
      } catch (err) {
        // The runner records the error and retries this batch from the same cursor;
        // the dedupe key makes the rows this page already offered free the second time.
        noteAnalyticsOutboxInsertFailed(rows.length, err);
        throw err;
      }
    }
    const last = page[page.length - 1];
    const next = page.length < limit || !last?.completedAt ? null : JSON.stringify({ completedAt: last.completedAt, runId: last.runId });
    return { cursor: next, processed: page.length, counters: { offered, inserted, unstamped } };
  },
};

export function registerRunCostHistoryBackfill(): void {
  registerBackfill(runCostHistoryBackfill);
}
