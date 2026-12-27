/**
 * Campaign Studio FRM-11 (part) — tell the form's owner when a response arrives.
 *
 * A form that opted in (`alertOnSubmission`, default off) sends its creator ONE
 * addressed in-app notification per clean submission. It rides the submission-sink
 * seam, so a held (quarantined) submission alerts nobody until a person releases
 * it, and a released one alerts exactly as a clean one does.
 *
 * - The notification carries the form's title and a link to the form. It carries
 *   NONE of the submitted values: a notification is stored and pushed outside the
 *   submissions' own access rule, so a lead's answers stay in the inbox.
 * - Once per submission: the notification id is derived from the submission, so a
 *   sink retry or a repeated capture cannot alert twice.
 * - Only while the creator can still read the form's workspace. A person who left
 *   gets nothing.
 * - Best-effort: the capture is already durable, and an alert that cannot be sent
 *   never fails it (the sink seam's contract).
 *
 * ADR 0330 addition A1 — the people told are the form's `alertUserIds` (absent: the
 * creator). Each is checked on its own: read access on the form's workspace, and the
 * person's mute of `form.submitted`, so a muted person gets nothing, by app, push or
 * email. One notification per (submission, person). The creator keeps the id it had,
 * so a retry that straddles the deploy does not alert twice. With `alertEmail` the
 * notification also asks the opt-in email lane for a copy (`metadata.email`).
 */
import { createHash } from 'node:crypto';
import { getNotificationEmitter } from '../../notifications/emitter.js';
import { resolveEffectiveAccess } from '../../host/accessControlService.js';
import { isNotificationMuted } from '../../host/notificationPolicy.js';
import { createLogger } from '../../observability/logger.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { FORM_ALERT_EMAILS_PER_HOUR } from '../../host/formResponseNoticeTemplates.js';
import { onFormDeleted } from '../../host/formLifecycle.js';
import { getEmailApprovalPref } from '../../host/emailApprovalDelivery.js';
import { registerSubmissionSink } from './submissionSinks.js';
import type { FormDef, Submission } from './formsService.js';

const log = createLogger('forms.submissionAlert');

export const FORM_SUBMITTED_TYPE = 'form.submitted';

/** The stable id of a submission's alert. */
export function submissionAlertId(tenantId: string, submissionId: string): string {
  return `form-submission-${createHash('sha256').update(`${tenantId}\u0000${submissionId}`).digest('hex').slice(0, 32)}`;
}

/** A1 — the stable id of one person's alert for a submission. The creator keeps the
 *  pre-A1 id, so an alert sent before this change is never sent again. */
export function recipientAlertId(form: Pick<FormDef, 'tenantId' | 'createdBy'>, submissionId: string, userId: string): string {
  return userId === form.createdBy
    ? submissionAlertId(form.tenantId, submissionId)
    : submissionAlertId(form.tenantId, `${submissionId}\u0000${userId}`);
}

export type AlertOutcome = 'sent' | 'no_access' | 'muted';

/** A1 — the most response emails one form sends in an hour (the ADR's default). The
 *  next one says so, and later ones that hour are in the app only. */
export const ALERT_EMAILS_PER_HOUR = FORM_ALERT_EMAILS_PER_HOUR;

/** The submissions of one form and hour that got an email slot, in order. Keyed by
 *  submission, so a sink retry takes the slot it already had instead of a new one. */
interface AlertMailWindow { key: string; tenantId: string; formId: string; hour: string; ids: string[] }
const mailWindows = new DurableCollection<AlertMailWindow>('forms:alert-mail', (w) => w.key, undefined, (w) => w.tenantId);
declareCollection('forms:alert-mail', { // ADR 0330 addition A1
  owner: 'forms', description: 'The submission ids of one form and hour that were given a response-alert email, to cap the emails per hour', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'scratch', hours: 24 }, references: [{ field: 'formId', target: 'forms:def', onDelete: 'cascade' }],
  schema: {
    type: 'object',
    required: ['key', 'tenantId', 'formId', 'hour', 'ids'],
    additionalProperties: false,
    properties: {
      key: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      formId: { type: 'string', minLength: 1 },
      hour: { type: 'string', minLength: 13, maxLength: 13 },
      ids: { type: 'array', items: { type: 'string', minLength: 1 } },
    },
  },
});

/** `mail`: email as usual; `last`: email, and say no more come this hour; `none`. */
async function mailSlot(form: FormDef, submission: Submission): Promise<'mail' | 'last' | 'none'> {
  const hour = (submission.releasedAt ?? submission.createdAt).slice(0, 13);
  const key = `${form.tenantId}:${form.formId}:${hour}`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const cur = await mailWindows.get(key);
    const ids = cur?.ids ?? [];
    const at = ids.indexOf(submission.submissionId);
    const pos = at >= 0 ? at : ids.length;
    const slot = pos < ALERT_EMAILS_PER_HOUR ? 'mail' : pos === ALERT_EMAILS_PER_HOUR ? 'last' : 'none';
    if (at >= 0 || slot === 'none') return slot;
    if (await mailWindows.compareAndSwap(cur, { key, tenantId: form.tenantId, formId: form.formId, hour, ids: [...ids, submission.submissionId] })) return slot;
  }
  return 'none'; // contended: fewer emails, never more
}

/** Tell each person the form names (absent: its creator). `off` when the form does
 *  not alert or the submission is not this form's. */
export async function alertFormPeople(form: FormDef, submission: Submission): Promise<'off' | Record<string, AlertOutcome>> {
  if (form.alertOnSubmission !== true || submission.orgId !== form.orgId || submission.tenantId !== form.tenantId) return 'off';
  const people = form.alertUserIds?.length ? form.alertUserIds : [form.createdBy];
  const title = form.title || 'Untitled form';
  const slot = form.alertEmail === true ? await mailSlot(form, submission) : 'none';
  const out: Record<string, AlertOutcome> = {};
  for (const userId of people) {
    const access = await resolveEffectiveAccess(form.tenantId, { subject: userId, orgId: form.orgId });
    if (!access.scopes.includes('workspace:read')) { out[userId] = 'no_access'; continue; }
    if (await isNotificationMuted(form.tenantId, userId, { type: FORM_SUBMITTED_TYPE, priority: 'normal' })) { out[userId] = 'muted'; continue; }
    await getNotificationEmitter().emit({
      notificationId: recipientAlertId(form, submission.submissionId, userId),
      tenantId: form.tenantId,
      recipientUserId: userId,
      type: FORM_SUBMITTED_TYPE,
      priority: 'normal',
      title: `New response: ${title}`.slice(0, 200),
      message: `Someone filled in “${title}”. Open the form to read the response.`.slice(0, 400),
      actionUrl: `/forms/${encodeURIComponent(form.formId)}`,
      metadata: { kind: 'forms.submission', formId: form.formId, submissionId: submission.submissionId, orgId: form.orgId, ...(slot !== 'none' ? { email: true, formTitle: title.slice(0, 200), ...(slot === 'last' ? { emailLast: true } : {}) } : {}) },
    });
    out[userId] = 'sent';
  }
  return out;
}

/** A1 — for the form page: whether each person told would get the email copy, which
 *  needs their own email preference on. Names no address. */
export async function alertEmailStatus(form: FormDef): Promise<Array<{ userId: string; emailOn: boolean }>> {
  const people = form.alertUserIds?.length ? form.alertUserIds : [form.createdBy];
  return Promise.all(people.map(async (userId) => ({ userId, emailOn: (await getEmailApprovalPref(form.tenantId, userId))?.enabled === true })));
}

/** Register the alert sink (called from the forms feature's boot; idempotent). */
export function registerSubmissionAlertSink(): void {
  // The declared cascade: a deleted form's email windows go with it.
  onFormDeleted('forms-alert-mail', async ({ tenantId, formId }) => {
    for (const w of await mailWindows.listByPrefix(`${tenantId}:${formId}:`)) await mailWindows.delete(w.key);
  });
  registerSubmissionSink({
    id: 'forms-owner-alert',
    async onSubmission(form, submission) {
      try {
        await alertFormPeople(form, submission);
      } catch (err) {
        log.warn('form_submission_alert_failed', { formId: form.formId, error: err instanceof Error ? err.name : 'unknown' });
      }
      return undefined;
    },
  });
}
