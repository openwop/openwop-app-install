/**
 * CRM's forms submission sink (ADR 0330 §D1) — the `crm-contact` destination
 * on the forms submission-sink seam. This inverts ADR 0017's forms→crm
 * import: CRM (the integrator) now depends on Forms (the primitive) and owns
 * the values→contact mapping. Behavior is ADR 0017's, gated one step further:
 * the contact is created only when the form opted in (`createToContact`) AND
 * the submission tenant's `crm` toggle resolves on (ADR 0017's open question
 * "gate createToContact on the CRM toggle?" — resolved: yes, here). A skip is
 * silent (no marker); only a real create failure records
 * `contact_create_failed`, and unmappable values record `no_contact_fields`.
 *
 * CORRECTED 2026-12-15 (ADR 0330): a create failure was recorded and never tried
 * again, so the lead never reached CRM. It is retried now (`forms/sinkRetry.ts`), and
 * this sink may therefore run more than once for one submission. The contact id and
 * the note id are derived from the submission, so a second run finds what the first
 * one made. `no_contact_fields`, `suppressed` and `erased` are final.
 *
 * ADR 0627 D6 — a submission from an address that already has a contact is
 * ATTACHED to that contact (the duplicate 409 names it; followed to the live
 * survivor). The attach writes NO contact fields: the submission's name/company
 * never overwrite the existing record — an anonymous form is not an authority
 * over a contact the org already keeps. Only the marker's `contactId` is set.
 */

import { resolveToggle } from '../../host/featureToggles/service.js';
import { registerSubmissionSink } from '../forms/submissionSinks.js';
import { registerContactFieldTypesReader, type FormDef, type Submission } from '../forms/formsService.js';
import { createHash } from 'node:crypto';
import { createLogger } from '../../observability/logger.js';
import { OpenwopError } from '../../types.js';
import { captureClient, createContact, deleteContact, duplicateEmailContactIdOf, getContact, resolveContactSurvivor, subjectErasureState } from './contactsService.js';
import { createActivity, listContactFieldDefs, resolveContactCustomFields } from './crmEntitiesService.js';
import { mappedValuesOf, newContactFields, NO_FORM_CONTACT } from './formContactMap.js';
import { validateIdentifier } from './contactIdentityService.js';
import type { FieldDef } from './entities/fieldDefs.js';
import { suppressionBlocksSend } from './suppressionService.js';
import { standingRefusal } from './refusalsOnDelete.js';

const log = createLogger('crm.formsSink');

/**
 * ADR 1323 D5 (FRM-05) — what a NEW contact is created with, by the form's map (or the
 * old rule when it has none). Each custom value is checked against its live definition
 * here, at delivery: one that no longer fits is dropped and named, and the contact is
 * still created with the rest.
 */
async function deriveContact(form: FormDef, posted: Submission['values']): Promise<{ fields: NonNullable<ReturnType<typeof newContactFields>>; dropped: string[] } | null> {
  const needsDefs = (form.contactMap ?? []).some((m) => m.to.startsWith('custom:'));
  const defList: FieldDef[] = needsDefs ? await listContactFieldDefs(form.tenantId) : [];
  const defs = new Map(defList.map((d) => [d.key, d]));
  const { values, dropped } = mappedValuesOf(form, posted, defs);
  const fields = newContactFields(values);
  if (!fields) return null;
  const custom: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(fields.custom)) {
    try {
      Object.assign(custom, await resolveContactCustomFields(form.tenantId, { [key]: value }, false, NO_FORM_CONTACT, { defs: defList }));
    } catch { dropped.push(key); }
  }
  // A visitor's phone that is not a phone number is dropped like a custom value, so a
  // typo never costs the lead (createContact would refuse the whole contact).
  let phone = fields.phone;
  if (phone !== undefined) {
    try { validateIdentifier({ type: 'phone', value: phone }); } catch { phone = undefined; dropped.push('phone'); }
  }
  const out = { ...fields, custom };
  if (phone) out.phone = phone; else delete out.phone;
  return { fields: out, dropped };
}

const SOURCE_PART_MAX = 45;
/** Letters, digits and the punctuation a source name uses. Everything else an
 *  anonymous visitor put in a tag is dropped, never stored on a contact. */
const cleanSourcePart = (v: string | undefined): string =>
  (v ?? '').replace(/[^\p{L}\p{N} ._+-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, SOURCE_PART_MAX).trim();

/** The referring site's host, without `www.`. Never the path or query: a referrer
 *  URL can carry someone's token or search terms. */
function referrerHost(referrer: string | undefined): string {
  if (!referrer) return '';
  try {
    const u = new URL(referrer);
    return u.protocol === 'http:' || u.protocol === 'https:' ? cleanSourcePart(u.hostname.replace(/^www\./i, '')) : '';
  } catch { return ''; }
}

/**
 * Campaign Studio FRM-05 / CRM-01 — where a form's NEW contact came from, written to
 * the contact's `leadSource` so the lead is not sourceless in CRM. First of:
 *   1. the visit's tags: `utm_source`, with ` / utm_medium` when present;
 *   2. the referring site's host;
 *   3. the form itself: `Form: <title>`.
 * Always a value, so a contact made by a form always says so. Pure. Only ever applied
 * to a contact this sink CREATES: an existing contact keeps its own source (ADR 0627
 * D6 — an anonymous form is not an authority over a record the org already keeps).
 */
export function leadSourceOf(form: Pick<FormDef, 'title'>, meta: Submission['meta'] | undefined): string {
  const source = cleanSourcePart(meta?.utm?.utm_source);
  if (source) {
    const medium = cleanSourcePart(meta?.utm?.utm_medium);
    return medium ? `${source} / ${medium}` : source;
  }
  const host = referrerHost(meta?.referrer);
  if (host) return host;
  const title = cleanSourcePart(form.title);
  return title ? `Form: ${title}` : 'Form';
}

/**
 * ADR 0860 D7 — the existing contact still learns that the form was submitted: one
 * timeline note, with the form's TITLE only (an anonymous form is not an authority
 * over the contact's record, ADR 0627 D6, so no submitted value is written).
 *
 * Architect H2 — this is an anonymous write into a store capped per org, so the id
 * is per (form, contact, UTC day): a bot replaying known emails adds at most one
 * note per form, per contact, per day, and a re-run of the sinks is idempotent.
 * Best-effort: a failure (the cap included) is logged and never fails the capture.
 */
async function noteSubmissionOnExistingContact(form: FormDef, contactId: string, submittedAt: string): Promise<void> {
  const day = submittedAt.slice(0, 10); // the submission's day, so a retry the next day is the same note
  const key = createHash('sha256').update(`${form.formId}\n${contactId}\n${day}`).digest('hex').slice(0, 40);
  try {
    await createActivity({
      tenantId: form.tenantId, orgId: form.orgId, kind: 'note',
      body: `Submitted the form "${form.title}".`,
      contactId,
      createdBy: `system:forms:${form.formId}`,
      activityId: `act:form-sub-${key}`,
      validators: {
        validateDeal: async () => false,
        validateCompany: async () => false,
        validateContact: async (id) => { const c = await getContact(id); return c !== null && c.tenantId === form.tenantId; },
      },
    });
  } catch (err) {
    log.warn('form_submission_activity_failed', { tenantId: form.tenantId, formId: form.formId, error: err instanceof OpenwopError ? err.code : err instanceof Error ? err.name : 'unknown' });
  }
}

/** Did the visitor tick the form's own, optional opt-in? (The `email-consent` sink's rule.) */
const tickedOptIn = ({ optIn, values }: Submission): boolean => !!optIn && !optIn.required && values[optIn.field] === true;

/** One submission makes at most one contact, however often this sink runs.
 *  32 hex characters, not 40: `scrubSecretShaped` redacts any 40+ character token,
 *  and a redacted id can never link the visitor's session to the contact. */
function contactIdOf(submission: Submission): string {
  return `crm:form-${createHash('sha256').update(submission.submissionId).digest('hex').slice(0, 32)}`;
}

/** Register the `crm-contact` sink. Called once from crm's boot path. */
export function registerCrmFormsSink(): void {
  // ADR 1323 D5 — the form builder's save check for `custom:` map rows.
  registerContactFieldTypesReader(async (tenantId) => new Map((await listContactFieldDefs(tenantId)).map((d) => [d.key, d.type])));
  registerSubmissionSink({
    id: 'crm-contact',
    retry: { errors: ['contact_create_failed', 'suppression_unreadable'], wants: (form) => form.createToContact },
    async onSubmission(form, submission) {
      if (!form.createToContact) return undefined;
      // ADR 0819 §1 opt-out — a PUBLIC lane (tenant from the resource): ADR 0419 never paywalls a shopper/visitor on the operator's plan.
      const crm = await resolveToggle('crm', { tenantId: submission.tenantId });
      if (!crm || !crm.enabled) return undefined; // CRM off ⇒ silent skip, never an error
      const derived = await deriveContact(form, submission.values);
      if (!derived) return { error: 'no_contact_fields' };
      const mapped = derived.fields;
      const dropped = derived.dropped.length ? { contactMapDropped: [...new Set(derived.dropped)] } : {};
      // FRMWF-2 / ADR 0648 D2 — REFUSE TO RESURRECT a suppressed OR erased subject.
      //
      // CORRECTED (FRMCD-1, same day): the first cut called `isSuppressed` and
      // claimed both halves. It closed ONLY the suppression half — no erasure path
      // writes a suppression row (the DSAR fan-out merely REDACTS an existing one),
      // so a respondent who became a contact and then filed a DSAR without ever
      // unsubscribing was still re-created from an anonymous write. The predicate
      // for that case already existed: `isErasureTombstoned`, a PII-free tombstone
      // written BEFORE the fan-out for exactly this. The first witness could not see
      // the gap because it seeded suppression by hand instead of running the eraser.
      //
      // CORRECTED (FRMCD-2, same day): `isSuppressed` PROPAGATES storage errors by
      // design, and the call sat outside the try below — so a KV blip threw out of
      // the sink, the loop swallowed it, and the row carried NO marker at all,
      // indistinguishable from "CRM toggled off". `suppressionBlocksSend` is the
      // purpose-built wrapper with a third state for exactly that.
      //
      // Both stay MARKERS, not throws: sink throws are swallowed by design
      // (capture-before-effect, ADR 0017), and the submission must still land with a
      // clean 201 so neither suppression nor erasure becomes an oracle. The checks
      // live HERE, not in `createContact`: an operator re-adding a contact through
      // the authenticated route is allowed to; an anonymous form is not.
      if (mapped.email) {
        const sup = await suppressionBlocksSend(submission.tenantId, mapped.email);
        if (sup === 'unreadable') return { error: 'suppression_unreadable' };
        // ADR 0905 (correction 2026-12-23) — a copy of a no from a contact that is gone ends with the
        // person's own yes, and a ticked opt-in is one (the `email-consent` sink records it next,
        // for the form's own sender: the copy itself stays, and stops every other).
        // A bounce, a complaint, a hold or an unsubscribe still refuses, ticked or not.
        if (sup === 'suppressed' && !(tickedOptIn(submission) && (await standingRefusal(submission.tenantId, undefined, 'email', [mapped.email])) === 'kept')) return { error: 'suppressed' };
        // ADR 0837 D4 — the ONE erasure predicate the unattended lanes share
        // (a tombstone read error fails closed and is logged).
        const erasure = await subjectErasureState(submission.tenantId, mapped.email);
        if (erasure === 'erased') return { error: 'erased' };
        if (erasure === 'unreadable') return { error: 'suppression_unreadable' }; // CRM2CD-4: unreadable is not "erased"
      }
      try {
        // ADR 0627 D2 — `contact.created` fires inside `createContact` (this lane emitted nothing before).
        const actor = `system:forms:${form.formId}`;
        const contact = await createContact({ contactId: contactIdOf(submission), tenantId: submission.tenantId, ...(await captureClient(submission.tenantId, form.orgId)), name: mapped.name, ...(mapped.email ? { email: mapped.email } : {}), ...(mapped.company ? { company: mapped.company } : {}), ...(mapped.phone ? { phone: mapped.phone } : {}), ...(Object.keys(mapped.custom).length ? { customFields: mapped.custom } : {}), leadSource: leadSourceOf(form, submission.meta), actor });
        return { contactId: contact.contactId, contactCreated: true, ...dropped, undo: async () => { await deleteContact(contact.contactId, { actor }); } }; // ADR 0860 D7 — the ONLY branch that may link a session
      } catch (err) {
        // ADR 0627 D6 — a repeat submission from an address that already has a
        // contact is the EXISTING contact, not a failure (the claim 409 names it).
        const existingId = duplicateEmailContactIdOf(err);
        const existing = existingId ? await resolveContactSurvivor(submission.tenantId, existingId) : null;
        if (existing) {
          await noteSubmissionOnExistingContact(form, existing.contactId, submission.createdAt);
          return { contactId: existing.contactId }; // ADR 0860 D7 — NOT `contactCreated`: no session link
        }
        log.warn('form_contact_create_failed', { tenantId: form.tenantId, formId: form.formId, submissionId: submission.submissionId, error: err instanceof OpenwopError ? err.code : err instanceof Error ? err.name : 'unknown' });
        return { error: 'contact_create_failed' };
      }
    },
  });
}
