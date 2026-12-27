/**
 * ADR 0330 correction 2026-12-15 — a captured lead whose destination failed is tried
 * again until it lands or the attempts run out.
 *
 * Before this, a failed CRM write was a marker on the submission and nothing else: a
 * database blip at the wrong second lost the lead to CRM for good, and no one was told.
 *
 * - The state is a field on the submission (`Submission.sinkRetry`), so it is deleted,
 *   erased and purged with the lead. There is no queue store.
 * - An attempt is CLAIMED by a compare-and-swap that moves `nextAt` forward, so two
 *   instances do not run the same one, and a crash leaves it due again.
 * - Only the failed sink runs again, then the sinks that needed its contact. The
 *   other destinations and the submission event ran at capture and never repeat.
 * - The row is read again around the attempt: a lead deleted or erased meanwhile is
 *   not delivered, and a contact made in that window is taken back.
 * - It rides the existing 30-second timer sweep (`host/timerSweepDaemon.ts`). A tick
 *   reads the leads this process knows are due, by id; the scan of the whole store that
 *   finds the others runs every ten minutes, outage or not.
 */
import { OpenwopError } from '../../types.js';
import { createLogger } from '../../observability/logger.js';
import { onTimerSweep } from '../../host/timerSweepPasses.js';
import {
  getForm, getSubmission, getSubmissionsAwaitingRetry, isErasedSubmission, listSubmissionsAwaitingRetry, patchSubmission,
  type FormDef, type Submission,
} from './formsService.js';
import {
  afterFailedAttempt, clearTrackedSinkRetries, MAX_SINK_ATTEMPTS, retryableSinkFor, runContactDependentSinks,
  runRetryableSink, SINK_ATTEMPT_LEASE_MS, sinkRetryWakeAt, sleepSinkRetryUntil, submissionSink, takeDueSinkRetries,
  trackSinkRetry, wakeSinkRetryBy, type SubmissionSink,
} from './submissionSinks.js';

const log = createLogger('forms.sinkRetry');
const BATCH = 25;
const SCAN_EVERY_MS = 10 * 60_000;

const settled = (s: Submission): Submission => { const next = { ...s }; delete next.sinkRetry; return next; };
/** Nothing to deliver: it landed, it is held, or the person was erased. */
const undeliverable = (s: Submission): boolean => Boolean(s.contactId) || Boolean(s.flagged) || isErasedSubmission(s);

/** One attempt. `null` when there was nothing to attempt. */
async function attempt(form: FormDef, submissionId: string, sink: SubmissionSink, now: number, manual: boolean): Promise<Submission | null> {
  const failed = sink.retry?.errors[0] ?? 'delivery_failed';
  let claimed: Submission | null = null;
  await patchSubmission(submissionId, (cur) => {
    claimed = null;
    if (undeliverable(cur)) return cur.sinkRetry ? settled(cur) : null;
    const state = cur.sinkRetry;
    if (!manual) {
      if (!state?.nextAt || Date.parse(state.nextAt) > now) return null; // another instance has it
      // Every attempt was claimed and the last one never reported back.
      if (state.attempts >= MAX_SINK_ATTEMPTS) return { ...cur, error: cur.error ?? failed, sinkRetry: { sinkId: sink.id, attempts: state.attempts } };
    }
    // A failure recorded before retries existed had one attempt, at capture.
    const attempts = (state?.attempts ?? 1) + 1;
    claimed = { ...cur, sinkRetry: { sinkId: sink.id, attempts, nextAt: new Date(now + SINK_ATTEMPT_LEASE_MS).toISOString() } };
    return claimed;
  });
  const row = claimed as Submission | null; // assigned in the callback, which the compiler does not follow
  if (!row) return null;
  const attempts = row.sinkRetry?.attempts ?? 1;

  const res = await runRetryableSink(sink, form, { ...row });
  const error = res?.contactId ? undefined : res?.error;
  let gone = true; // stays true when the row no longer exists
  const after = await patchSubmission(submissionId, (cur) => {
    gone = isErasedSubmission(cur);
    if (undeliverable(cur)) return cur.sinkRetry ? settled(cur) : null;
    const next = settled(cur);
    if (res?.contactId) {
      delete next.error;
      next.contactId = res.contactId;
      if (res.contactCreated) next.contactCreated = true;
      if (res.contactMapDropped?.length && !cur.contactMapDropped) next.contactMapDropped = res.contactMapDropped;
    } else if (error !== undefined) {
      next.error = error;
      if (sink.retry?.errors.includes(error)) next.sinkRetry = afterFailedAttempt(submissionId, sink.id, attempts, now);
    } else if (cur.error) {
      // The destination is switched off now. Keep the failure visible and stop.
      next.sinkRetry = { sinkId: sink.id, attempts };
    }
    return next;
  });
  if (gone) {
    if (res?.undo) {
      await res.undo().catch((err) => log.error('sink_retry_undo_failed', { tenantId: form.tenantId, formId: form.formId, submissionId, error: err instanceof Error ? err.message : String(err) }));
    }
    return null;
  }
  log.info('sink_retry_attempted', { tenantId: form.tenantId, formId: form.formId, submissionId, sink: sink.id, attempts, manual, outcome: after?.contactId ? 'delivered' : after?.error ?? 'skipped' });
  if (after && res?.contactId) await runContactDependentSinks(form, after);
  return after;
}

/** The leads to look at now: a scan of the store when one is due, else the ones this
 *  process knows of. A failed read is tried again after one lease, not on every tick. */
async function waitingLeads(now: number): Promise<Submission[]> {
  const retryAt = now + SINK_ATTEMPT_LEASE_MS;
  if (now >= sinkRetryWakeAt()) {
    sleepSinkRetryUntil(now + SCAN_EVERY_MS);
    clearTrackedSinkRetries(); // the scan finds them all again; one captured meanwhile is kept
    try {
      return await listSubmissionsAwaitingRetry();
    } catch (err) {
      wakeSinkRetryBy(retryAt);
      throw err;
    }
  }
  const ids = takeDueSinkRetries(now, BATCH);
  if (ids.length === 0) return [];
  try {
    return await getSubmissionsAwaitingRetry(ids);
  } catch (err) {
    for (const id of ids) trackSinkRetry(id, retryAt);
    throw err;
  }
}

/** Work off what is due, across workspaces. Returns how many attempts were made. */
export async function sweepSinkRetries(now: number = Date.now()): Promise<number> {
  let made = 0;
  const startedAt = Date.now();
  const waiting = (await waitingLeads(now))
    .map((s) => ({ s, at: Date.parse(s.sinkRetry?.nextAt ?? '') }))
    .sort((a, b) => a.at - b.at);
  const due = waiting.filter((w) => w.at <= now).slice(0, BATCH);
  for (const w of waiting.slice(due.length)) trackSinkRetry(w.s.submissionId, w.at);
  for (const { s } of due) {
    try {
      const form = await getForm(s.tenantId, s.orgId, s.formId);
      const sink = s.sinkRetry ? submissionSink(s.sinkRetry.sinkId) : undefined;
      if (!form || !sink) { await patchSubmission(s.submissionId, (cur) => (cur.sinkRetry ? settled(cur) : null)); continue; }
      // The lease runs from THIS attempt: earlier ones in the batch may have been slow.
      if (await attempt(form, s.submissionId, sink, now + (Date.now() - startedAt), false)) made += 1;
    } catch (err) {
      // The store failed again; the row is still due, or due when its claim ends.
      trackSinkRetry(s.submissionId, now + SINK_ATTEMPT_LEASE_MS);
      log.warn('sink_retry_attempt_failed', { tenantId: s.tenantId, formId: s.formId, submissionId: s.submissionId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return made;
}

/**
 * A person asks for another attempt (`workspace:write`, checked by the route). `null`
 * for a submission this form does not have. A lead that already landed is returned as
 * it is; a failure that cannot pass is refused with its reason.
 */
export async function retrySubmission(form: FormDef, submissionId: string): Promise<{ delivered: boolean; submission: Submission } | null> {
  const cur = await getSubmission(form.tenantId, form.orgId, form.formId, submissionId);
  if (!cur) return null;
  const refuse = (message: string, reason: string): OpenwopError => new OpenwopError('conflict', message, 409, { reason, submissionId });
  if (isErasedSubmission(cur)) throw refuse('This submission was erased on request and cannot be sent.', 'submission_erased');
  if (cur.flagged) throw refuse('This submission is held; release it first.', 'submission_held');
  if (cur.contactId) return { delivered: true, submission: cur };
  const sink = retryableSinkFor(cur.error);
  if (!sink) throw refuse('This submission has no failed delivery to try again.', 'not_retryable');
  await attempt(form, submissionId, sink, Date.now(), true);
  const after = await getSubmission(form.tenantId, form.orgId, form.formId, submissionId);
  return after ? { delivered: Boolean(after.contactId), submission: after } : null;
}

export function registerSinkRetrySweep(): void {
  onTimerSweep('forms-sink-retry', async () => { await sweepSinkRetries(); });
}
