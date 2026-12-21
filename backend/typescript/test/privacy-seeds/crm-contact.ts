/** ADR 1227 P1 — the subject as a CRM contact: the contact row, its identifier
 *  index, its primary-email claim and a merge into it; then the stores that hang
 *  off the contact (bookings, signatures, suppressions, lead intelligence).
 *
 *  The contact reaches the CRM eraser by the subject's EMAIL: the users resolver
 *  expands the user id to the email, and `resolveCrmSubjectKeys` expands the
 *  email to the contact id through the identifier index. The subject's email is
 *  therefore an `email` identifier on the contact. */
import { createContact, type Contact } from '../../src/features/crm/contactsService.js';
import { validateIdentifier, resolveContactIdByIdentifier } from '../../src/features/crm/contactIdentityService.js';
import { mergeContacts } from '../../src/features/crm/crmMergeService.js';
import { createBookingLink } from '../../src/features/crm/entities/bookingLinks.js';
import { bookingIdFor, claimBooking } from '../../src/features/crm/entities/bookings.js';
import { appendSignatureRecord, createSignRequest } from '../../src/features/crm/entities/signRequests.js';
import { addSuppression } from '../../src/features/crm/suppressionService.js';
import { bindLead, commitLeadStatedSubmission, freezeQualificationRead, getLeadBindingId, stampPendingGrade, type GradeReservationPin } from '../../src/features/crm/leadIntel/leadStore.js';
import { canary, subjectEvidence, type Evidence, type PrivacySeed, type SeedContext } from './kit.js';

/** Not the subject: the workspace's own actor on rows the subject does not own. */
const SEED_ADMIN = 'prv5-seed-admin';

/** The contact's PRIMARY email: the claim row (`crm:contactkeyclaim`) is keyed by
 *  it, lower-cased, so it carries the claim canary in its lower-case form. The
 *  subject's own email is an `email` identifier on the same contact. */
const claimEmail = (ctx: SeedContext): string => `${ctx.canary('crm:contactkeyclaim').toLowerCase()}@privacy.test`;
/** A second address the subject is reachable at (the suppression is on it). */
const altEmail = (ctx: SeedContext): string => `alt-${ctx.probe('crm:suppression')}@privacy.test`;

/** The subject's contact in this workspace, created once (idempotent by id). */
export async function subjectContact(ctx: SeedContext): Promise<Contact> {
  const { tenantId, email } = ctx.subject;
  const contactId = `crm:${ctx.probe('crm:lead-profile')}`;
  const c = await createContact({
    tenantId, contactId, name: 'Pat Example', stage: 'lead', email: claimEmail(ctx),
    title: `Buyer ${ctx.canary('crm:contact')}`,
    identifiers: [
      validateIdentifier({ type: 'email', value: email, source: 'manual' }),
      validateIdentifier({ type: 'email', value: altEmail(ctx), source: 'manual' }),
      validateIdentifier({ type: 'external', value: ctx.canary('cdp:contact-ident'), source: 'manual' }),
    ],
  });
  const resolved = await resolveContactIdByIdentifier(tenantId, 'email', email, {});
  if (resolved !== c.contactId) throw new Error(`seed crm contact: the email resolves to ${String(resolved)}, not ${c.contactId}`);
  return c;
}

export const crmContactSeed: PrivacySeed = {
  id: 'crm-contact',
  owner: 'crm',
  covers: ['crm:contact', 'cdp:contact-ident', 'crm:contactkeyclaim', 'crm:merge-event'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    const survivor = await subjectContact(ctx);
    // An older duplicate record, merged into the subject's contact by the subject
    // (a member): the merge event keeps the absorbed identifier and the actor.
    const source = await createContact({
      tenantId, name: 'Pat (old record)', stage: 'lead',
      identifiers: [validateIdentifier({ type: 'external', value: ctx.canary('crm:merge-event'), source: 'import' })],
    });
    await mergeContacts(tenantId, survivor.contactId, source.contactId, userId);
    const claim: Evidence = { namespace: 'crm:contactkeyclaim', kind: 'canary', value: ctx.canary('crm:contactkeyclaim').toLowerCase() };
    return [canary(ctx, 'crm:contact'), canary(ctx, 'cdp:contact-ident'), claim, canary(ctx, 'crm:merge-event')];
  },
};

export const crmBookingSeed: PrivacySeed = {
  id: 'crm-booking',
  owner: 'crm',
  covers: ['crm:booking', 'crm:booking-link', 'crm:booking-link-slug'],
  async run(ctx) {
    const { tenantId, orgId, userId, email } = ctx.subject;
    const contact = await subjectContact(ctx);
    // The subject's own availability page (a member's link): the slug is the
    // public URL and carries the canary (lower-cased by `slugify`).
    const link = await createBookingLink({
      tenantId, orgId, ownerUserId: userId, createdBy: userId, title: 'Intro call', status: 'published',
      timezone: 'UTC', weeklyHours: [{ day: 1, start: '09:00', end: '17:00' }], durations: [30],
      slug: ctx.canary('crm:booking-link'),
    });
    if (!link.slug.includes(ctx.subject.tag)) throw new Error(`seed crm booking: the slug ${link.slug} lost the canary`);
    // The subject booked a slot as an invitee, by email, with a note.
    const slot = Date.UTC(2030, 0, 7, 10, 0, 0);
    const now = new Date().toISOString();
    const r = await claimBooking({
      bookingId: bookingIdFor(link.bookingLinkId, slot), tenantId, orgId, bookingLinkId: link.bookingLinkId,
      slotStartUtcMs: slot, durationMin: 30, status: 'confirmed', inviteeName: 'Pat Example', inviteeEmail: email,
      inviteeNote: `please call ${ctx.canary('crm:booking')}`, contactId: contact.contactId, createdAt: now, updatedAt: now,
    });
    if (r.outcome !== 'claimed') throw new Error(`seed crm booking: ${r.outcome}`);
    const slugEvidence = (ns: string): Evidence => ({ namespace: ns, kind: 'canary', value: link.slug });
    return [canary(ctx, 'crm:booking'), slugEvidence('crm:booking-link'), slugEvidence('crm:booking-link-slug')];
  },
};

async function signRequestFor(ctx: SeedContext): Promise<string> {
  const { tenantId, orgId, email } = ctx.subject;
  await subjectContact(ctx);
  const req = await createSignRequest({
    tenantId, orgId, title: 'Service agreement', target: { kind: 'document', id: `doc-${ctx.probe('crm:sign-request')}` },
    contentHash: 'a'.repeat(64), createdBy: SEED_ADMIN, status: 'sent',
    signers: [{ signerId: 'signer-1', email, name: ctx.canary('crm:sign-request'), status: 'pending' }],
  });
  return req.signRequestId;
}

export const crmSignSeed: PrivacySeed = {
  id: 'crm-sign',
  owner: 'crm',
  covers: ['crm:sign-request'],
  async run(ctx) {
    await signRequestFor(ctx);
    return [canary(ctx, 'crm:sign-request')];
  },
};

export const crmSignatureRecordSeed: PrivacySeed = {
  id: 'crm-signature-record',
  owner: 'crm',
  covers: ['crm:signature-record'],
  async run(ctx) {
    const signRequestId = await signRequestFor(ctx);
    await appendSignatureRecord({
      tenantId: ctx.subject.tenantId, signRequestId, signerId: 'signer-1', signedAt: new Date().toISOString(),
      ipHash: 'b'.repeat(64), userAgentHash: 'c'.repeat(64), contentHashAtSign: 'a'.repeat(64), method: 'click-to-sign',
      acknowledgedLegalNotice: true, typedName: ctx.canary('crm:signature-record'),
    });
    return [canary(ctx, 'crm:signature-record')];
  },
};

export const crmSuppressionSeed: PrivacySeed = {
  id: 'crm-suppression',
  owner: 'crm',
  covers: ['crm:suppression'],
  async run(ctx) {
    await subjectContact(ctx);
    // On the subject's second address: the eraser keeps the address (it is the
    // key that honours the refusal) and clears the note and the actor.
    await addSuppression(ctx.subject.tenantId, altEmail(ctx), 'unsubscribed', SEED_ADMIN, `asked by phone ${ctx.canary('crm:suppression')}`);
    return [canary(ctx, 'crm:suppression')];
  },
};

/** A suppression on the subject's OWN email (the realistic case: they
 *  unsubscribed). The eraser keeps `email`/`address` by design. */
export const crmSuppressionOwnAddressSeed: PrivacySeed = {
  id: 'crm-suppression-own-address',
  owner: 'crm',
  covers: ['crm:suppression'],
  async run(ctx) {
    await subjectContact(ctx);
    await addSuppression(ctx.subject.tenantId, ctx.subject.email, 'unsubscribed', SEED_ADMIN, `asked by phone ${ctx.canary('crm:suppression')}`);
    return [canary(ctx, 'crm:suppression')];
  },
};

export const crmLeadSeed: PrivacySeed = {
  id: 'crm-lead',
  owner: 'crm',
  covers: ['crm:lead-profile', 'crm:lead-profile-of', 'crm:lead-grade'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    const contact = await subjectContact(ctx);
    const contactId = contact.contactId; // `crm:<lead-profile probe>`
    // The subject (a member) bound their own contact as a lead of the org.
    await bindLead({ tenantId, orgId, contactId, source: 'manual', boundBy: userId });
    await commitLeadStatedSubmission(tenantId, contactId, {
      submissionId: 'sub-1', at: new Date().toISOString(), answers: [{ criterionId: 'budget', value: `about 5k ${ctx.canary('crm:lead-profile-of')}` }],
    });
    const runId = `run-${ctx.probe('crm:lead-grade')}`;
    const pin: GradeReservationPin = {
      qualification: true, bindingId: await getLeadBindingId(tenantId, orgId, contactId),
      modelId: 'v0', modelVersion: 0, modelHash: 'm', definitionHash: 'd', requesterHash: 'r',
    };
    await stampPendingGrade(tenantId, orgId, contactId, runId, pin);
    const read = await freezeQualificationRead(tenantId, orgId, contactId, runId, pin, [
      { kind: 'contact-field', ref: 'title', label: 'Title', text: `said ${ctx.canary('crm:lead-grade')}`, fingerprint: 'f' },
    ]);
    if (!read) throw new Error('seed crm lead: the qualification read was not frozen');
    return [subjectEvidence(ctx, 'crm:lead-profile'), canary(ctx, 'crm:lead-profile-of'), canary(ctx, 'crm:lead-grade')];
  },
};
