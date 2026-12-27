/**
 * Submission sinks (ADR 0330 §D1) — the inversion seam that makes Forms a
 * standalone capture primitive. A sink is a post-persist, in-process consumer
 * of a just-recorded submission, registered by ANOTHER feature at boot (the
 * integrator depends on the primitive: crm → forms for the `crm-contact`
 * sink, funnels → forms for `funnel-attribution` per ADR 0332). Forms itself
 * imports no destination feature.
 *
 * Contract: sinks run AFTER the submission row is durably persisted (ADR 0017
 * capture-ordering invariant) and are fail-soft — a sink may return markers
 * to annotate the submission (`contactId` / `error`) or `undefined` for pure
 * side-effect consumers; a thrown sink is logged and skipped, never failing
 * the capture. Not the ADR 0208 host-event seam: that dispatcher has no
 * in-process subscriber lane, and its trigger lane costs a workflow run per
 * event — this seam exists for synchronous, at-capture annotation.
 *
 * ORDERING (ADR 0338 §D3): sinks run in REGISTRATION order and markers apply
 * in-loop, so a later sink observes an earlier sink's `contactId` (crm
 * registers before email via BACKEND_FEATURES order). A sink that depends on
 * a marker MUST still fail-soft when it's absent.
 */

import { createLogger } from '../../observability/logger.js';
import type { FormDef, Submission, SubmissionValue } from './formsService.js';
import type { VisitorConsentContext } from '../../host/consentSeam.js';

/** ADR 1323 D1 — the answers a person typed or chose, without the `hidden` ones. A hidden
 *  value comes from the link, which anyone can write, so it is never an identity: every
 *  reader that derives a contact's name, email or company reads through this. */
export function answersWithoutHidden(form: Pick<FormDef, 'fields'>, values: Record<string, SubmissionValue>): Record<string, SubmissionValue> {
  const hidden = new Set(form.fields.filter((f) => f.type === 'hidden').map((f) => f.key));
  if (hidden.size === 0) return values;
  return Object.fromEntries(Object.entries(values).filter(([k]) => !hidden.has(k)));
}

/** ADR 1323 D1 — one answer as text for a person to read: a multiple-choice answer joined
 *  with commas, anything else as it is. */
export function answerText(v: SubmissionValue): string {
  return Array.isArray(v) ? v.join(', ') : String(v);
}

const log = createLogger('forms.submissionSinks');

export interface SubmissionSinkResult {
  /** Set when the sink linked the submission to a CRM contact. First
   *  marker-returning sink wins (ADR 0330 open question — single slot v1). */
  contactId?: string;
  /** ADR 0860 D7 — the sink CREATED `contactId` (not an attach to an existing
   *  contact). Honoured only together with this sink's own `contactId`. */
  contactCreated?: true;
  /** A recorded (non-fatal) failure marker, e.g. `contact_create_failed`. */
  error?: string;
  /** ADR 1323 D5 — contact custom fields the form's map named that the new contact
   *  could not take. Recorded on the submission, never on the contact. */
  contactMapDropped?: string[];
  /** Takes back what this run created. Called only when the submission was deleted
   *  or erased while the sink ran (ADR 0330 correction 2026-12-15). */
  undo?: () => Promise<void>;
}

/** ADR 0330 correction 2026-12-15 — where a submission's retry stands. Stored on
 *  the submission, ids and times only. `nextAt` absent ⇒ the automatic attempts are
 *  over and a person decides. */
export interface SinkRetryState {
  sinkId: string;
  /** Attempts made so far, the one at capture included. */
  attempts: number;
  nextAt?: string;
}

/** A sink whose failure can pass. Declaring it makes a CONTRACT: `onSubmission` may
 *  run again for the same submission and must not create, notify or trigger twice. */
export interface SubmissionSinkRetry {
  /** The failure markers worth another attempt; any other marker is final. The first
   *  is recorded when the sink throws. */
  errors: readonly [string, ...string[]];
  /** The form sends to this sink, so a capture that dies half-way is picked up too. */
  wants(form: FormDef): boolean;
}

/** One attempt at capture, then five more over about 15 hours: long enough to outlast
 *  a deploy, a database restart or an overnight incident. */
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 12 * 3_600_000];
export const MAX_SINK_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
/** How long an attempt may run before another process may take it over. */
export const SINK_ATTEMPT_LEASE_MS = 2 * 60_000;

/** The state after a failed attempt: due again later, or out of attempts. */
export function afterFailedAttempt(submissionId: string, sinkId: string, attempts: number, now: number): SinkRetryState {
  const delay = RETRY_DELAYS_MS[attempts - 1];
  if (delay === undefined) return { sinkId, attempts };
  trackSinkRetry(submissionId, now + delay);
  return { sinkId, attempts, nextAt: new Date(now + delay).toISOString() };
}

// Finding every waiting lead is a text scan of the whole submission store, so this
// process remembers the ones it knows of and reads those by id. The scan runs only at
// `wakeAt`: at boot, then every ten minutes, for leads another process left behind.
const MAX_TRACKED = 1000; // past this the next scan finds the rest
const tracked = new Map<string, number>();
export function trackSinkRetry(submissionId: string, at: number): void {
  if (tracked.has(submissionId) || tracked.size < MAX_TRACKED) tracked.set(submissionId, at);
}
/** Up to `limit` tracked leads that are due, earliest first. They stop being tracked. */
export function takeDueSinkRetries(now: number, limit: number): string[] {
  const due = [...tracked].filter(([, at]) => at <= now).sort((a, b) => a[1] - b[1]).slice(0, limit).map(([id]) => id);
  for (const id of due) tracked.delete(id);
  return due;
}
export function clearTrackedSinkRetries(): void { tracked.clear(); }
let wakeAt = 0;
export function wakeSinkRetryBy(at: number): void { wakeAt = Math.min(wakeAt, at); }
export function sinkRetryWakeAt(): number { return wakeAt; }
export function sleepSinkRetryUntil(at: number): void { wakeAt = at; }

/** ADR 0860 D3 — TRANSIENT request context handed to the sinks of a live submit.
 *  Never persisted (it never enters `meta`). Absent on a quarantine release or a
 *  seeded submission, which have no visitor request. */
/** ADR 1289 D9 — an ad platform's click id, shape-checked (`adClickOf`). */
export interface AdClick { gclid?: string; gbraid?: string; wbraid?: string; fbclid?: string; fbclidAt?: number }

export interface SubmissionCapture {
  /** The visitor's resolved consent context, or `null` when the request carried a
   *  token the server refused — which every sink must treat as NOT consented
   *  (never as "no context", which falls back to the legacy decision). */
  visitorConsent?: VisitorConsentContext | null;
  /** ADR 1289 D9 — the ad click this visitor arrived with, which the site runtime
   *  sends only after an advertising yes. Transient: handed to the sinks and never
   *  stored on the submission. Present only with a verified consent token; a sink
   *  that uses it still checks the advertising choice itself. */
  adClick?: AdClick;
  /** OUT — set by `recordSubmission` when THIS request stored a new, clean submission.
   *  Unset for a held one and for a repeat of the same `clientKey`, so the caller can
   *  do something once per submission. */
  delivered?: true;
}

export interface SubmissionSink {
  /** Stable id, e.g. `crm-contact`, `funnel-attribution`. Re-registering an
   *  id replaces the prior sink (idempotent boot). */
  id: string;
  retry?: SubmissionSinkRetry;
  /** This sink needs the contact another sink links, and is safe to run again: it
   *  runs once more when a retry supplies that contact. */
  needsContact?: true;
  onSubmission(form: FormDef, submission: Submission, capture?: SubmissionCapture): Promise<SubmissionSinkResult | undefined>;
}

const sinks: SubmissionSink[] = [];

export function registerSubmissionSink(sink: SubmissionSink): void {
  const i = sinks.findIndex((s) => s.id === sink.id);
  if (i >= 0) sinks[i] = sink;
  else sinks.push(sink);
}

export function submissionSink(id: string): SubmissionSink | undefined {
  return sinks.find((s) => s.id === id);
}
/** The sink a failure marker came from, when that failure is worth another attempt. */
export function retryableSinkFor(error: string | undefined): SubmissionSink | undefined {
  return error === undefined ? undefined : sinks.find((s) => s.retry?.errors.includes(error));
}
/** The state a capture is stored with, BEFORE its sinks run: if the process dies or
 *  the marker write fails, the sweep still finds the lead. `deliver` settles it. */
export function pendingSinkRetry(form: FormDef): SinkRetryState | undefined {
  const sink = sinks.find((s) => s.retry?.wants(form));
  return sink ? { sinkId: sink.id, attempts: 0, nextAt: new Date(Date.now() + SINK_ATTEMPT_LEASE_MS).toISOString() } : undefined;
}

/** Run one sink, with a throw recorded as its first retryable failure. */
export async function runRetryableSink(sink: SubmissionSink, form: FormDef, submission: Submission): Promise<SubmissionSinkResult | undefined> {
  try {
    return await sink.onSubmission(form, submission);
  } catch (err) {
    log.warn('submission sink failed', { sink: sink.id, formId: form.formId, error: err instanceof Error ? err.message : String(err) });
    return sink.retry ? { error: sink.retry.errors[0] } : undefined;
  }
}

/** After a retry linked a contact: the sinks that had nothing to work on without it. */
export async function runContactDependentSinks(form: FormDef, submission: Submission): Promise<void> {
  for (const sink of sinks) if (sink.needsContact) await runRetryableSink(sink, form, submission);
}

/** Test seam — boot registration is module-level, so tests reset between cases. */
export function clearSubmissionSinksForTest(): void {
  sinks.length = 0;
  wakeAt = 0;
  tracked.clear();
}

/**
 * Run every registered sink against a persisted submission, merging returned
 * markers (first `contactId` wins; first `error` wins). Fail-soft: a thrown
 * sink logs and contributes nothing. Returns whether any marker was applied
 * so the caller knows to re-persist.
 *
 * A sink that declares `retry` also leaves `submission.sinkRetry` as it now stands:
 * due again after a failure that can pass, gone after anything else.
 */
export async function runSubmissionSinks(form: FormDef, submission: Submission, capture?: SubmissionCapture): Promise<boolean> {
  let changed = false;
  for (const sink of sinks) {
    const settleRetry = (error: string | undefined): void => {
      if (error !== undefined && sink.retry?.errors.includes(error)) {
        submission.sinkRetry = afterFailedAttempt(submission.submissionId, sink.id, 1, Date.now());
        changed = true;
      } else if (submission.sinkRetry?.sinkId === sink.id) {
        delete submission.sinkRetry;
        changed = true;
      }
    };
    try {
      const res = await sink.onSubmission(form, submission, capture);
      settleRetry(res?.error);
      if (res?.contactId && !submission.contactId) {
        submission.contactId = res.contactId;
        // ADR 0860 D7 — only in the branch that adopts THIS sink's contactId.
        if (res.contactCreated) submission.contactCreated = true;
        changed = true;
      }
      if (res?.error && !submission.error) { submission.error = res.error; changed = true; }
      if (res?.contactMapDropped?.length && !submission.contactMapDropped) { submission.contactMapDropped = res.contactMapDropped; changed = true; }
    } catch (err) {
      log.warn('submission sink failed', { sink: sink.id, formId: form.formId, error: err instanceof Error ? err.message : String(err) });
      if (sink.retry) {
        settleRetry(sink.retry.errors[0]);
        if (!submission.error) submission.error = sink.retry.errors[0];
      }
    }
  }
  return changed;
}
