/**
 * ADR 1289 D8 (Campaign Studio ADS-10, server half) — a lead from a published
 * form is a server-side conversion.
 *
 * A form-submission sink on the forms seam (ADR 0330). When a visitor submits a
 * form on a live page, it queues one `lead` conversion on the relay, keyed by the
 * submission id, so a retried or repeated submit is one row (the relay dedups by
 * event id) and a browser event sent later with the same id can be de-duplicated
 * by the platform. It queues only when all of these hold:
 *
 *  - the live request carried a consent token the server verified (the capture's
 *    `tokenSubject`); a refused token, a quarantine release and a seed carry none;
 *  - that subject's strict `advertising` choice is a recorded yes (D1, D7);
 *  - Campaign Connectors is on for the tenant, the owner's public runtime is not
 *    lapsed, and the form's org has an active pixel (nothing to send to otherwise).
 *
 * The row stores the email's hash, never the address (the relay hashes it), and
 * the consent subject as `visitor`, so erasure and the send-time re-check find it.
 * It never changes the submission and never fails it: a failure is logged, and
 * the lead is kept by forms whatever happens here.
 */
import { resolveToggle } from '../../host/featureToggles/service.js';
import { ownerPublicRuntimeLapsed } from '../../host/publicLapse.js';
import { createLogger } from '../../observability/logger.js';
import { registerSubmissionSink } from '../forms/submissionSinks.js';
import { advertisingAllowedForSubject } from './adTags.js';
import { listPixels, relayConversion } from './pixelService.js';

const log = createLogger('features.campaign-connectors.lead-conversion');
const TOGGLE_ID = 'campaign-connectors';

/** The conversion event name a form lead is queued under (Meta's `Lead`, Google's
 *  `generate_lead`; a Google conversion action is mapped to it per pixel). */
export const LEAD_EVENT_NAME = 'lead';

/** The relay event id of a form submission's lead: the same for every attempt. */
export const leadEventId = (submissionId: string): string => `form:${submissionId}`;

export function registerLeadConversionSink(): void {
  registerSubmissionSink({
    id: 'campaign-connectors-lead',
    async onSubmission(form, submission, capture) {
      const subject = capture?.visitorConsent?.tokenSubject;
      if (!subject) return undefined;
      const { tenantId, orgId } = submission;
      try {
        // ADR 0819 §1 opt-out — a PUBLIC lane (tenant from the resource).
        if (!(await resolveToggle(TOGGLE_ID, { tenantId }))?.enabled) return undefined;
        if (await ownerPublicRuntimeLapsed(TOGGLE_ID, tenantId)) return undefined;
        if (!(await listPixels(tenantId, orgId)).some((p) => p.active)) return undefined;
        if ((await advertisingAllowedForSubject(tenantId, subject, 'conversions')) !== true) return undefined;
        const emailField = form.fields.find((f) => f.type === 'email');
        const email = emailField ? submission.values[emailField.key] : undefined;
        await relayConversion(tenantId, orgId, {
          eventId: leadEventId(submission.submissionId),
          eventName: LEAD_EVENT_NAME,
          visitor: subject,
          ...(typeof email === 'string' && email.includes('@') ? { email } : {}),
          ...(submission.meta.referrer ? { pageUrl: submission.meta.referrer } : {}),
          // ADR 1289 D9 — the click the visitor arrived with; the relay checks each shape.
          ...(capture?.adClick ?? {}),
        });
      } catch (err) {
        log.warn('lead_conversion_not_queued', { tenantId, formId: form.formId, error: err instanceof Error ? err.name : 'unknown' });
      }
      return undefined;
    },
  });
}
