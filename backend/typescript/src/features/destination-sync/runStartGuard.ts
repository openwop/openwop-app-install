/**
 * ADR 1268 (review finding on #7151) — refuse a BRANCH fork or REDRIVE of a sync run
 * whose sync has changed under it since the parent ran.
 *
 * The onward workflow is `prepare-onward → egress`. A branch fork taken after
 * `prepare-onward` re-runs `egress` with the body the parent recorded: neither the
 * pause check (ADR 1268) nor the erasure drop (ADR 1024 D2.4) runs again, both live in
 * `prepare-onward`, and the fork's new run id changes the Idempotency-Key, so the peer
 * does not dedupe the resend. This guard re-checks the sync's current state at run
 * start, from the run's own `inputs` (the `syncId` and `records` the parent ran with).
 * The pause half needs the sync; the erasure half does not:
 *  - the sync is paused → `409 conflict`, `reason: 'sync_disabled'` (only while the run-records sub-flag is
 *    on, the same rule as every other pause check: a stored `false` is not honoured
 *    with the flag off);
 *  - any record's subject is erasure-tombstoned now → `409 conflict`, `reason:
 *    'subject_erased'`. Checked first and without the sync, so it holds even when the
 *    sync was deleted since the parent ran. This half
 *    is not flag-gated: it holds the live ADR 1024 promise. It is conservative: it
 *    also refuses when the subject was already erased (and dropped) when the parent
 *    ran. A fresh run of the sync re-applies the drop and is the way forward;
 *  - the sync no longer exists in the run's tenant → `409 conflict`, `reason:
 *    'sync_deleted'` (ADR 1268 (j) follow-up, user decision 2026-12-20), for a
 *    destination-sync id (`dsync:`) only. Not flag-gated: a deleted sync is not a
 *    run-records feature, and its recorded egress must not be replayed.
 *
 * The code is the protocol's own `conflict` with a `reason`, the precedent the `:fork`
 * route already sets for a run it will not fork (`management_run_not_forkable`), so the
 * v2 fork endpoint gains no host-invented error code (no wire change).
 *
 * Generic: any workflow whose run inputs name a sync id, not only the stock onward
 * workflow (the erasure half even when that sync no longer exists). A replay fork is never guarded (host seam, `RunStartGuard`).
 */
import { OpenwopError, type RunRecord } from '../../types.js';
import { anySubjectErased, getDestinationSync } from './destinationSyncService.js';
import { isSyncDisabled } from './syncRunRecords.js';

/** The id prefix `createDestinationSync` mints (`dsync:<uuid>`). */
const SYNC_ID_PREFIX = 'dsync:';

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export async function destinationSyncRunStartGuard(run: Readonly<RunRecord>, ctx: { kind: 'branch-fork' | 'redrive' }): Promise<void> {
  const inputs = isRecord(run.inputs) ? run.inputs : undefined;
  const syncId = typeof inputs?.syncId === 'string' ? inputs.syncId : '';
  if (!syncId) return;
  // The erasure half first, and without the sync: it needs only the tenant and the
  // records, and a sync deleted since the parent ran must not let a branch fork resend
  // an erased subject's recorded body to the recorded peer URL (ADR 1024 D2.4).
  const records = Array.isArray(inputs?.records) ? inputs.records.filter(isRecord) : [];
  if (records.length > 0 && (await anySubjectErased(run.tenantId, records))) {
    throw new OpenwopError('conflict', 'A record in this run belongs to a subject who has since been erased. Start a fresh sync run instead.', 409, { reason: 'subject_erased', syncId, kind: ctx.kind });
  }
  const sync = await getDestinationSync(run.tenantId, syncId);
  if (!sync) {
    // ADR 1268 (j) follow-up (user decision 2026-12-20): a sync that no longer exists in
    // the run's tenant cannot be re-checked, and a branch fork past `prepare-onward` would
    // still resend the recorded body to the recorded peer URL. Refused. Only a
    // destination-sync id (`dsync:`) counts, so another workflow's unrelated `syncId`
    // input is not caught.
    if (syncId.startsWith(SYNC_ID_PREFIX)) {
      throw new OpenwopError('conflict', 'This sync no longer exists. Its run cannot be forked or redriven.', 409, { reason: 'sync_deleted', syncId, kind: ctx.kind });
    }
    return;
  }
  if (await isSyncDisabled(sync)) {
    throw new OpenwopError('conflict', 'This sync is paused. Turn it back on before forking or redriving its run.', 409, { reason: 'sync_disabled', syncId: sync.syncId, kind: ctx.kind });
  }
}
