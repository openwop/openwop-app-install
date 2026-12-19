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
 */
import { createHash } from 'node:crypto';
import { getNotificationEmitter } from '../../notifications/emitter.js';
import { resolveEffectiveAccess } from '../../host/accessControlService.js';
import { createLogger } from '../../observability/logger.js';
import { registerSubmissionSink } from './submissionSinks.js';
import type { FormDef, Submission } from './formsService.js';

const log = createLogger('forms.submissionAlert');

export const FORM_SUBMITTED_TYPE = 'form.submitted';

/** The stable id of a submission's alert. */
export function submissionAlertId(tenantId: string, submissionId: string): string {
  return `form-submission-${createHash('sha256').update(`${tenantId}\u0000${submissionId}`).digest('hex').slice(0, 32)}`;
}

export async function alertFormOwner(form: FormDef, submission: Submission): Promise<'sent' | 'off' | 'no_access'> {
  if (form.alertOnSubmission !== true || submission.orgId !== form.orgId || submission.tenantId !== form.tenantId) return 'off';
  const access = await resolveEffectiveAccess(form.tenantId, { subject: form.createdBy, orgId: form.orgId });
  if (!access.scopes.includes('workspace:read')) return 'no_access';
  const title = form.title || 'Untitled form';
  await getNotificationEmitter().emit({
    notificationId: submissionAlertId(form.tenantId, submission.submissionId),
    tenantId: form.tenantId,
    recipientUserId: form.createdBy,
    type: FORM_SUBMITTED_TYPE,
    priority: 'normal',
    title: `New response: ${title}`.slice(0, 200),
    message: `Someone filled in “${title}”. Open the form to read the response.`.slice(0, 400),
    actionUrl: `/forms/${encodeURIComponent(form.formId)}`,
    metadata: { kind: 'forms.submission', formId: form.formId, submissionId: submission.submissionId, orgId: form.orgId },
  });
  return 'sent';
}

/** Register the alert sink (called from the forms feature's boot; idempotent). */
export function registerSubmissionAlertSink(): void {
  registerSubmissionSink({
    id: 'forms-owner-alert',
    async onSubmission(form, submission) {
      try {
        await alertFormOwner(form, submission);
      } catch (err) {
        log.warn('form_submission_alert_failed', { formId: form.formId, error: err instanceof Error ? err.name : 'unknown' });
      }
      return undefined;
    },
  });
}
