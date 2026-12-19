/**
 * A form submission as a conversion (ADR 0236 correction 2026-12-15): the visitor who
 * submitted is recorded as `form.submitted`, so a page test and campaign attribution
 * can count it.
 *
 * Written by the SERVER, once, from the one public submit path (`publicSubmit.ts`) and
 * only for a submission that was really stored and passed the form's abuse controls. A
 * repeat of the same `clientKey`, a held row and a CRM retry never get here. The public
 * beacon refuses this event's name. It still takes other conversions from anyone, and one
 * sent with no name counts for any goal, so a test's total is not proof against forgery.
 *
 * CONSENT: only for a submission that carries the visitor's key, and `publicSubmit.ts`
 * keeps the key only when the ONE visitor decision (ADR 0860 D3) allows analytics for
 * this request. No form content is copied. The submission is read again AFTER the write:
 * an erasure in between has cleared it, and then the visit comes off the event too. So it
 * does when the submission is gone or cannot be read (ADR 0584 correction 2026-12-16).
 *
 * Best-effort: the lead is already stored, so a failure here is logged and the visitor
 * still gets their thank-you.
 */
import { createLogger } from '../../observability/logger.js';
import { OpenwopError } from '../../types.js';
import { resolveToggle } from '../../host/featureToggles/service.js';
import { clearFormEventVisits, FORM_SUBMITTED_EVENT, recordEvent } from '../analytics/analyticsService.js';
import { getSubmission, isErasedSubmission, type FormDef, type Submission } from './formsService.js';

const log = createLogger('forms.conversion');

/** The erasure half: take the visit off the events of these submissions. `erasure.ts`
 *  calls it here, so this file stays the one place Forms touches analytics. */
export const clearFormConversionVisits = (tenantId: string, submissionIds: ReadonlySet<string>): Promise<number> =>
  clearFormEventVisits(tenantId, submissionIds);

export async function recordFormConversion(form: FormDef, submission: Submission): Promise<void> {
  const { sessionKey, utm, referrer } = submission.meta;
  if (!sessionKey) return;
  try {
    // ADR 0819 §1 opt-out — a PUBLIC lane (tenant from the resource): ADR 0419 never paywalls a shopper/visitor on the operator's plan.
    const analytics = await resolveToggle('analytics', { tenantId: form.tenantId });
    if (!analytics?.enabled) return;
    await recordEvent({
      tenantId: form.tenantId,
      orgId: form.orgId,
      raw: {
        type: 'conversion',
        name: FORM_SUBMITTED_EVENT,
        sessionKey,
        // Forms keep the `utm_*` spelling; analytics reads the bare one.
        ...(utm ? { utm: Object.fromEntries(Object.entries(utm).map(([k, v]) => [k.replace(/^utm_/, ''), v])) } : {}),
        ...(referrer ? { referrer } : {}),
        props: { formId: form.formId, submissionId: submission.submissionId },
      },
    });
    let kept = false;
    try {
      const now = await getSubmission(form.tenantId, form.orgId, form.formId, submission.submissionId);
      kept = now !== null && !isErasedSubmission(now);
    } finally {
      if (!kept) await clearFormConversionVisits(form.tenantId, new Set([submission.submissionId]));
    }
  } catch (err) {
    log.warn('form_conversion_skipped', { tenantId: form.tenantId, formId: form.formId, reason: err instanceof OpenwopError ? err.code : 'error' });
  }
}
