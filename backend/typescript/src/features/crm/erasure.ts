/**
 * CRM-2 — subject erasure for CRM.
 *
 * WHAT WAS WRONG. CRM registered ZERO erasers while eight of its collections hold
 * contact PII. The opt-out was explicit, in `contactsService.ts`: crm is
 * "retention-only", and "erase the third party I hold a record about" is "a
 * distinct DSAR-by-email path (its own route/ADR)". **That path was never built** —
 * grepping `features/crm/` for `dsar|erase|forget` returned nothing — and the
 * absence was PINNED by a negative test asserting the contact survives. Meanwhile
 * `contactId` IS a live subject key in the fan-out (`analytics/identityLinkService`
 * expands to it; `email/emailService` erases by it), so the seam was already
 * delivering a CRM contactId to every registered eraser. CRM simply was not
 * listening. `eraseSubject` returned `{failed: 0}`, consent wrote
 * `reason: 'erasure_complete'`, and the route returned `ok: true` — failure
 * rendered as success, on a compliance path.
 *
 * ANONYMIZE, DO NOT DELETE — the `features/documents/erasure.ts` precedent, and it
 * is the reason the original opt-out was half-right. A CRM contact is the anchor
 * for the workspace's own business records: deals, tasks, timeline activities,
 * orders. Deleting the row to erase someone's name from it would destroy the
 * org's records and strand every reference. The host contract sanctions the
 * alternative directly — `SubjectEraser` "deletes or anonymizes this tenant's rows
 * keyed by `subjectKey`" — so the identifying FIELDS go and the row survives.
 *
 * THE ONE STORE DELIBERATELY NOT PURGED IS `crm:suppression`, and the reasoning is
 * the whole point of getting this right. A suppression row is the mechanism that
 * HONOURS an unsubscribe, a bounce or a spam complaint: the address is the key an
 * egress path looks up. Deleting it on erasure would make the person mailable
 * again — erasing the record of a refusal by removing the refusal. So the address
 * stays and the free-text context (`note`, `actor`) is redacted, which is the
 * minimum that keeps the protection working. That decision is recorded in the
 * erasure-coverage ratchet rather than left as a silent omission.
 *
 * REACHING CRM FROM AN EMAIL-KEYED DSAR. Rather than build the never-built
 * "DSAR-by-email route", CRM registers a `SubjectKeyResolver`: an email-shaped
 * subject key resolves — through the authoritative, store-backed
 * `cdp:contact-ident` index, never a heuristic match — to the contactId. That is
 * exactly what the seam's contract asks a resolver to be, and it makes an erasure
 * keyed by ANY of the identity spaces reach all of them.
 *
 * Idempotent by construction (the contract requires it — the eraser runs once per
 * linked identity key, so a non-idempotent side effect would fire K times): every
 * write sets a field to the tombstone, which is a no-op the second time.
 */

import { companyMergesBy, scrubCompanyMergeActor } from './crmCompanyMergeEventsService.js';
import { clearDealOwner, dealsOwnedBy, scrubStageHistoryActor, stageMovesBy } from './entities/deals.js';
import { scrubSegmentCreator, segmentsCreatedBy } from './segmentsService.js';
import { scrubSenderStateResumer, senderResumesBy } from './senderHealth.js';
import { scrubSmsSenderBinder, smsSendersBoundBy } from './smsSenders.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { currentErasureRequest, currentSubjectRequest, isChargeStopRequest, registerSubjectEraser, registerSubjectKeyResolver, subjectEraserRowGuard } from '../../host/subjectErasure.js';
import { unmergeContacts } from './crmMergeService.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { subjectKeyForms, ERASED_USER_REF } from '../../host/subjectErasureRedaction.js';
import { onMemberAuthorityLost } from '../../host/accessControlService.js';
import { clearTaskAssignee, scrubTaskCreator, tasksNaming } from './entities/tasks.js';
import { bookingLinksNaming, eraseBookingLinkSubject } from './entities/bookingLinks.js';
import { redactNamesInDealTitles, eraseStageHistoryActors } from './entities/deals.js';
import { redactCompaniesNamedAfter } from './entities/companies.js';
import { createLogger } from '../../observability/logger.js';
import { resolveContactIdByIdentifier, resolveContactIdsByIdentifier, normalizeIdentifierValue, type ContactIdentifier } from './contactIdentityService.js';
import { claimAddressOf, clearContactOwner, contactsOwnedBy, contactWithoutRun, resolveContactSurvivor, type Contact, type ContactKeyClaim } from './contactsService.js';
import type { Booking } from './entities/bookings.js';
import type { SignRequest, SignatureRecord } from './entities/signRequests.js';
import { listScopedSuppressions, type SuppressionEntry } from './suppressionService.js';
import { eraseOwnYesForAddresses, exportOwnYesForAddresses } from '../consent/clientChannelConsent.js';
import { eraseTopicOptOutsForAddresses, exportTopicOptOutsForAddresses } from '../consent/topicOptOuts.js';
import { listGmailSyncs, deleteGmailSync } from './gmailSyncService.js';
import { eraseModelAttribution, modelAttributionFor } from './leadIntel/modelStore.js';
import { closeLeadBinding, eraseLeadAttribution, hasLeadBinding, leadAttributionFor } from './leadIntel/leadStore.js';
import { eraseSlaSettingsSubjects, slaSettingsSubjectsFor } from './leadIntel/speedToLead.js';
import { eraseRoutingPolicySubjects, routingPolicySubjectsFor } from './leadIntel/routingPolicy.js';
import { eraseLeadRoutingOwnerSubject, leadRoutingOwnerPoolsFor } from './leadIntel/routing.js';
import { onCrmRecordDeleted } from '../../host/crmRecordLifecycle.js';
import { eraseSenderHealthSeen, eraseSenderStateResumers } from './senderHealth.js';
import { eraseSmsSenderBinders } from './smsSenders.js';
import { eraseCompanyMergeEventActors } from './crmCompanyMergeEventsService.js';

const log = createLogger('features.crm.erasure');

/** What an erased identifier becomes. Not `''` — an empty name reads as "unknown
 *  because nobody set it", which is a different fact from "erased on request".
 *  Mirrors `documents/erasure.ts`'s `ERASED_SUBJECT`. */
export const ERASED_VALUE = 'erased:subject';

// Same namespaces + key functions as the owning services — this module reads and
// writes the SAME rows. Declared here rather than exported from each service so the
// erasure seam does not widen five public surfaces (the documents precedent).
const contacts = new DurableCollection<Contact>('crm:contact', (c) => c.contactId, undefined, (c) => c.tenantId);
const idents = new DurableCollection<{ key: string; tenantId: string; type: string; value: string; contactId: string }>(
  'cdp:contact-ident', (r) => r.key, undefined, (r) => r.tenantId,
);
const mergeEvents = new DurableCollection<{
  mergeEventId: string; tenantId: string; survivorId: string; sourceId: string;
  filledFields: Record<string, string>; absorbedIdentifiers: ContactIdentifier[];
  survivorHeldIdentifiers?: ContactIdentifier[];
  mergedAt?: string;
  unmergedAt?: string;
  actor?: string;
}>('crm:merge-event', (e) => e.mergeEventId, undefined, (e) => e.tenantId);
const bookings = new DurableCollection<Booking>('crm:booking', (b) => b.bookingId, undefined, (b) => b.tenantId);
const signRequests = new DurableCollection<SignRequest>('crm:sign-request', (r) => r.signRequestId, undefined, (r) => r.tenantId);
const signatureRecords = new DurableCollection<SignatureRecord>('crm:signature-record', (r) => r.recordId, undefined, (r) => r.tenantId);
const suppressions = new DurableCollection<SuppressionEntry>('crm:suppression', (s) => s.key);
/** The row with its free text and the people who acted removed, both for the reason and for the
 *  opt-out it may carry. The address, the reason and the dates stay. Null when already done. */
function withoutPeople(row: SuppressionEntry): SuppressionEntry | null {
  const done = row.actor === ERASED_VALUE && row.note === undefined && row.unsubscribedNote === undefined
    && (row.unsubscribedBy ?? ERASED_VALUE) === ERASED_VALUE;
  if (done) return null;
  const { note: _note, unsubscribedNote: _optOutNote, ...rest } = row;
  return { ...rest, actor: ERASED_VALUE, ...(row.unsubscribedAt ? { unsubscribedBy: ERASED_VALUE } : {}) };
}
/** Every suppression row for these normalized addresses: the workspace-wide email rows by key,
 *  and the scoped ones. ADR 0955 D2 — SMS and client-sender rows live under the `#` keyspace,
 *  keyed by an org the caller does not know, so they are read by that prefix (tenant-bounded,
 *  the DSAR path only) and matched on their own normalized address. */
async function suppressionsFor(tenantId: string, values: ReadonlySet<string>): Promise<SuppressionEntry[]> {
  const out: SuppressionEntry[] = [];
  for (const v of values) { const row = await suppressions.get(`${tenantId}::${v}`); if (row && row.tenantId === tenantId) out.push(row); }
  for (const row of await listScopedSuppressions(tenantId)) if (values.has(row.address ?? row.email)) out.push(row);
  return out;
}

/** Take the people and the free text off those rows; the address stays. Returns how many changed. */
async function redactSuppressions(tenantId: string, values: ReadonlySet<string>, guard: ReturnType<typeof subjectEraserRowGuard>): Promise<number> {
  let touched = 0;
  for (const { key } of await suppressionsFor(tenantId, values)) {
    await guard.row(async () => {
      const row = await suppressions.get(key); // as it is now, not as it was listed
      const next = row ? withoutPeople(row) : null;
      if (!next) return;
      await suppressions.put(next);
      touched += 1;
    }, undefined);
  }
  return touched;
}
// ADR 0627 D6 — the primary-email claim rows (`contactsService.ContactKeyClaim`):
// the KEY embeds the address, so they go the way `cdp:contact-ident` rows go.
const keyClaims = new DurableCollection<ContactKeyClaim>('crm:contactkeyclaim', (c) => c.claimId, undefined, (c) => c.tenantId);

/** Bound on the survivor→source tombstone walk (the `resolveContactSurvivor`
 *  guard shape: a visited set is the real protection, the hop bound is defensive). */
const MAX_TOMBSTONE_HOPS = 32;

/**
 * ADR 0627 D4 (`CRM-20`) — every tombstone whose `mergedInto` chain resolves to
 * `contactId`, walked over the merge-event survivor→source edges (A→B→C: erasing
 * C reaches B and A). Only rows that ARE tombstones (`mergedInto` set) of this
 * tenant are returned — an unmerged event's source is live again and is not one.
 * Cycles cannot arise (`mergeContacts` refuses a tombstoned source or survivor;
 * unmerge deletes `mergedInto`), but the walk is guarded anyway: a malformed
 * chain terminates instead of looping.
 */
async function tombstonesMergedInto(tenantId: string, contactId: string): Promise<Contact[]> {
  const sourcesOf = new Map<string, string[]>();
  for (const ev of await mergeEvents.listForTenantIndexed(tenantId)) {
    if (ev.tenantId !== tenantId) continue;
    // ADR 1024 D5.1 — an UNMERGED event names a source that is a person in their own
    // right again; it is not this subject's tombstone. (The row check below could not
    // tell: a source unmerged and then merged into SOMEONE ELSE has `mergedInto` set.)
    if (ev.unmergedAt) continue;
    const arr = sourcesOf.get(ev.survivorId);
    if (arr) arr.push(ev.sourceId); else sourcesOf.set(ev.survivorId, [ev.sourceId]);
  }
  const out: Contact[] = [];
  const seen = new Set<string>([contactId]);
  let frontier = [contactId];
  for (let hops = 0; frontier.length > 0 && hops < MAX_TOMBSTONE_HOPS; hops++) {
    const next: string[] = [];
    for (const survivor of frontier) {
      for (const sourceId of sourcesOf.get(survivor) ?? []) {
        if (seen.has(sourceId)) continue; // cycle / diamond ⇒ visit once
        seen.add(sourceId);
        const row = await contacts.get(sourceId);
        // ADR 1024 D5.1 — the tombstone must point at THIS survivor: a row merged
        // elsewhere since is another person's data (pre-fix over-erasure).
        if (!row || row.tenantId !== tenantId || row.mergedInto !== survivor) continue; // gone / foreign / un-merged / merged elsewhere
        out.push(row);
        next.push(sourceId);
      }
    }
    frontier = next;
  }
  return out;
}

// ── ADR 1245 — an address that reached a contact ONLY through a merge ──────────
//
// A merge re-points the source's identifiers at the survivor (ADR 0263), so after
// B (address b) is folded into A, `b` resolves to A. A DSAR filed for b — by a
// spouse or an assistant whose record was merged into the client's — then erased A,
// the client's whole record. The address is B's, not A's: the merge record says so.
// So an erasure by such an address first UNMERGES (B is restored with its own
// fields, identifiers and refs) and then erases only B. A's own addresses resolve
// exactly as before.

type AddressKeyType = 'email' | 'phone';

function addressKeyType(subjectKey: string): AddressKeyType | null {
  return subjectKey.includes('@') ? 'email' : subjectKey.startsWith('+') ? 'phone' : null;
}

/**
 * The live (not unmerged) merge into `holderId` that brought `norm` onto it, or null
 * when `norm` is the holder's own. A merge "brought" an address when the address is
 * in the event's absorbed identifiers or is the email the merge filled in. The
 * holder's own primary email, not filled by any merge, is always its own. The most
 * recent such merge wins; a deeper one is found from its source on the next step.
 */
type MergeStep =
  | { kind: 'merge'; mergeEventId: string; sourceId: string; survivorHeld: ContactIdentifier[] }
  /** ADR 1245 D5 — both contacts held the address before the merge (or, on an event
   *  recorded before D5, a non-email identifier whose sharing is unknown). Whose
   *  request it is cannot be told, so nothing may be treated as the source's alone. */
  | { kind: 'ambiguous'; mergeEventId: string };

async function mergeThatBrought(
  tenantId: string, holderId: string, keyType: AddressKeyType, norm: string,
): Promise<MergeStep | null> {
  const holder = await contacts.get(holderId);
  if (!holder || holder.tenantId !== tenantId) return null;
  const sameKey = (i: ContactIdentifier): boolean => i.type === keyType && normalizeIdentifierValue(i.type, i.value) === norm;
  const filledHere = (ev: { filledFields?: Record<string, string> }): boolean =>
    keyType === 'email' && !!ev.filledFields?.email && normalizeIdentifierValue('email', ev.filledFields.email) === norm;
  const brought = (await mergeEvents.listForTenantIndexed(tenantId))
    .filter((ev) => ev.tenantId === tenantId && !ev.unmergedAt && ev.survivorId === holderId)
    .filter((ev) => filledHere(ev) || (ev.absorbedIdentifiers ?? []).some(sameKey));
  if (brought.length === 0) return null;
  const ownPrimary = keyType === 'email' && !!holder.email && normalizeIdentifierValue('email', holder.email) === norm;
  if (ownPrimary && !brought.some(filledHere)) return null;
  // ADR 1245 D5 (user decisions 2026-12-14). An address brought by a merge was the
  // source's alone only when it is known the survivor did not hold it too.
  // - An event recorded since D5 says so: `survivorHeldIdentifiers` lists every
  //   absorbed identifier, and a filled-in primary email, that the survivor already
  //   held (identifiers accept type 'email', so "blank primary email" is not enough).
  // - An event recorded before D5 does not. A phone or other identifier is then
  //   ambiguous. An email is the source's only when the survivor's own entry for it
  //   is the one the merge appended (`source: 'merge'`): a union keeps the survivor's
  //   entry when both held it, so any other source means the survivor had it first,
  //   or that it cannot be told (both ambiguous; the safe direction).
  const holderOwnEmailEntry = keyType === 'email' && (holder.identifiers ?? []).some((i) => sameKey(i) && i.source !== 'merge');
  // Review of #6817 (third block): the unmerge an erasure triggers takes back EVERY
  // absorbed identifier from the survivor. Since D5 the event lists the ones the
  // survivor held first, and `unmergeRestore` leaves those on it. A pre-D5 event
  // cannot say, so an unmerge would strip and re-point to the source any identifier
  // the survivor held too (a shared phone), and hop 2 would erase the survivor's
  // phone-keyed data on the source's request. Such an event is ambiguous for ANY
  // key unless every absorbed identifier is attributable to the source: an email
  // whose survivor entry is the merge's own (`source: 'merge'`).
  const attributableToSource = (i: ContactIdentifier): boolean =>
    i.type === 'email' && !(holder.identifiers ?? []).some((h) => h.type === 'email'
      && normalizeIdentifierValue('email', h.value) === normalizeIdentifierValue('email', i.value) && h.source !== 'merge');
  const sharedHere = (ev: { filledFields?: Record<string, string>; absorbedIdentifiers?: ContactIdentifier[]; survivorHeldIdentifiers?: ContactIdentifier[] }): boolean => {
    if (ev.survivorHeldIdentifiers) return ev.survivorHeldIdentifiers.some(sameKey);
    if (!(ev.absorbedIdentifiers ?? []).every(attributableToSource)) return true;
    return holderOwnEmailEntry;
  };
  // The source must still be this holder's tombstone; a source unmerged or merged
  // elsewhere since is not on this chain (the ADR 1024 D5.1 double guard).
  const live: { mergeEventId: string; sourceId: string; mergedAt: string; shared: boolean; survivorHeld: ContactIdentifier[] }[] = [];
  for (const ev of brought) {
    const src = await contacts.get(ev.sourceId);
    if (src && src.tenantId === tenantId && src.mergedInto === holderId) {
      live.push({ mergeEventId: ev.mergeEventId, sourceId: ev.sourceId, mergedAt: ev.mergedAt ?? '', shared: sharedHere(ev), survivorHeld: ev.survivorHeldIdentifiers ?? [] });
    }
  }
  if (live.length === 0) return null;
  // Any live merge that shared the address makes it ambiguous, whichever is newest.
  const shared = live.find((s) => s.shared);
  if (shared) return { kind: 'ambiguous', mergeEventId: shared.mergeEventId };
  // Two live merges into this holder that each brought the address: two merged-away
  // contacts held it, so whose request it is cannot be told either.
  if (live.length > 1) return { kind: 'ambiguous', mergeEventId: live[0]!.mergeEventId };
  live.sort((a, b) => b.mergedAt.localeCompare(a.mergedAt) || b.mergeEventId.localeCompare(a.mergeEventId));
  return { kind: 'merge', mergeEventId: live[0]!.mergeEventId, sourceId: live[0]!.sourceId, survivorHeld: live[0]!.survivorHeld };
}

/**
 * The contacts an address names. The `cdp:contact-ident` index answers when it can. When
 * it has no live contact for an EMAIL, the contact rows themselves are read: a process
 * that died between writing a contact and its index entry, or a contact older than the
 * index, must not make an erasure report success over a person it did not find (ADR 0464
 * correction 2026-12-16). Exact match on the contact's own address, never a guess.
 * Not for a phone: two people can list one number, and once the index entry of the one
 * erased is gone, the rows would name the other.
 *
 * A contact found by its row may hold the address only because a merge brought it
 * (ADR 1245 correction 2026-12-17). One such contact is returned: `addressHolder` hands
 * it to the same merge walk as an indexed one, which steps down to the real owner. With
 * another live contact beside it, the address is two people's, so this throws.
 */
async function contactIdsByAddress(tenantId: string, type: AddressKeyType, value: string): Promise<string[]> {
  // ADR 1256 P3 — one address is one contact PER CLIENT, and an erasure is the person's
  // across the workspace (D6): every client's index entry, the not-assigned one first.
  const indexed = await resolveContactIdsByIdentifier(tenantId, type, value);
  if (type === 'phone') return indexed;
  const answered = new Set<string>(); // the namespaces whose index entry names a live contact
  const live: string[] = [];
  const dead: string[] = [];
  for (const id of indexed) {
    const survivor = await resolveContactSurvivor(tenantId, id);
    if (survivor) { answered.add(survivor.orgId ?? ''); live.push(id); } else dead.push(id);
  }
  const wanted = normalizeIdentifierValue('email', value);
  // A malformed row matches nothing and stops nothing (ADR 1237 P5).
  const isTheirs = (v: unknown): boolean => typeof v === 'string' && normalizeIdentifierValue('email', v) === wanted;
  // The rows are read for every namespace the index did not answer for: a contact
  // with no entry (a writer that died, a row older than the index) is still a person.
  const found = (await contacts.listForTenantIndexed(tenantId)).filter((c) => c.tenantId === tenantId && !c.mergedInto
    && !answered.has(c.orgId ?? '')
    && (isTheirs(c.email) || (Array.isArray(c.identifiers) && c.identifiers.some((i) => i?.type === 'email' && isTheirs(i.value)))));
  const byNamespace = new Map<string, Contact[]>();
  for (const c of found) byNamespace.set(c.orgId ?? '', [...(byNamespace.get(c.orgId ?? '') ?? []), c]);
  for (const group of byNamespace.values()) {
    if (group.length < 2) continue;
    for (const c of group) {
      const step = await mergeThatBrought(tenantId, c.contactId, 'email', wanted);
      if (step) throw new CrmAmbiguousAddressError(step.mergeEventId);
    }
  }
  // An index entry left on a merged-away contact whose survivor is gone still names a person.
  return [...live, ...found.map((c) => c.contactId), ...dead];
}

/**
 * ADR 1328 D7 — is it certain whose address this is? Two unmerged contacts can list one
 * phone, or one email as a second address, and the index then names whichever was saved
 * last. That is not enough to cancel a person's subscription.
 *  - email: exactly one live contact in each client. The same email in two clients is one
 *    person (ADR 1256 D6).
 *  - phone: exactly one live contact in the whole workspace, and the index names it. Two
 *    people in different clients can share a number (a family, an office).
 * Read only.
 */
async function addressIsOnePersons(tenantId: string, type: AddressKeyType, value: string): Promise<boolean> {
  const wanted = normalizeIdentifierValue(type, value);
  const isIt = (v: unknown): boolean => typeof v === 'string' && normalizeIdentifierValue(type, v) === wanted;
  const byClient = new Map<string, Set<string>>();
  const add = (c: Contact): void => { byClient.set(c.orgId ?? '', (byClient.get(c.orgId ?? '') ?? new Set<string>()).add(c.contactId)); };
  const indexed = new Set<string>();
  for (const id of await resolveContactIdsByIdentifier(tenantId, type, value)) {
    const live = await resolveContactSurvivor(tenantId, id);
    if (!live) return false;
    indexed.add(live.orgId ?? '');
    add(live);
  }
  for (const c of await contacts.listForTenantIndexed(tenantId)) {
    if (c.tenantId !== tenantId || c.mergedInto) continue;
    if ((type === 'email' && isIt(c.email)) || (Array.isArray(c.identifiers) && c.identifiers.some((i) => i?.type === type && isIt(i.value)))) add(c);
  }
  if (type === 'phone' && byClient.size > 1) return false;
  // A phone is looked up in the index alone, so a client the index does not answer for would be missed.
  return [...byClient].every(([client, ids]) => ids.size === 1 && (type === 'email' || indexed.has(client)));
}

/** The live contact an address-keyed subject resolves to today, or null. */
async function addressHolder(tenantId: string, keyType: AddressKeyType, subjectKey: string): Promise<string | null> {
  return (await addressHolders(tenantId, keyType, subjectKey))[0] ?? null;
}

/** ADR 1256 P3 — every live contact an address-keyed subject resolves to today, at most
 *  one per client (the not-assigned one first). A merge never crosses clients, so each
 *  holder's merge chain is walked on its own. */
async function addressHolders(tenantId: string, keyType: AddressKeyType, subjectKey: string): Promise<string[]> {
  const out: string[] = [];
  for (const id of await contactIdsByAddress(tenantId, keyType, subjectKey)) {
    const holder = (await resolveContactSurvivor(tenantId, id))?.contactId ?? id;
    if (!out.includes(holder)) out.push(holder);
  }
  return out;
}

/**
 * READ ONLY (the access export, and the resolver outside an erasure). The contact an
 * address really belongs to: walk the merges that brought it, survivor → source, to
 * the contact that held it as its own. Null when the address is its holder's own
 * (the answer is then the holder, as before) or no contact holds it.
 */
async function mergedAddressOwner(tenantId: string, keyType: AddressKeyType, subjectKey: string): Promise<{ owner: string; shared: Set<string> } | null> {
  const first = await addressHolder(tenantId, keyType, subjectKey);
  return first ? walkToAddressOwner(tenantId, keyType, normalizeIdentifierValue(keyType, subjectKey), first) : null;
}

/** ADR 1256 P3 — `mergedAddressOwner` from EVERY holder: one per client the address
 *  names. An ambiguous step on any of them throws, as it does for one. */
async function mergedAddressOwners(tenantId: string, keyType: AddressKeyType, subjectKey: string): Promise<Array<{ holder: string; found: { owner: string; shared: Set<string> } | null }>> {
  const norm = normalizeIdentifierValue(keyType, subjectKey);
  const out: Array<{ holder: string; found: { owner: string; shared: Set<string> } | null }> = [];
  for (const holder of await addressHolders(tenantId, keyType, subjectKey)) out.push({ holder, found: await walkToAddressOwner(tenantId, keyType, norm, holder) });
  return out;
}

async function walkToAddressOwner(tenantId: string, keyType: AddressKeyType, norm: string, start: string): Promise<{ owner: string; shared: Set<string> } | null> {
  let holder: string | null = start;
  let owner: string | null = null;
  // ADR 1245 D5 — the identifiers the survivors on the walked chain held too: the
  // owner's tombstone still lists them, but they are not this person's alone.
  const shared = new Set<string>();
  for (let hops = 0; holder && hops < MAX_TOMBSTONE_HOPS; hops++) {
    const step = await mergeThatBrought(tenantId, holder, keyType, norm);
    if (!step) break;
    // ADR 1245 D5 — an export must not hand either contact's record to a request that
    // may be the other person's. Throwing makes the export report itself incomplete.
    if (step.kind === 'ambiguous') throw new CrmAmbiguousAddressError(step.mergeEventId);
    for (const i of step.survivorHeld) shared.add(normalizeIdentifierValue(i.type, i.value));
    owner = step.sourceId;
    holder = step.sourceId;
  }
  return owner ? { owner, shared } : null;
}

/** Thrown when an address reached its contact only through a merge and that merge
 *  could not be reversed. CRM then erases nothing for the request (user decision,
 *  ADR 1245 D3): erasing the holder would wipe another person's record. */
export class CrmMergedAddressError extends Error {
  constructor(readonly mergeEventId: string, cause: unknown) {
    super(`crm erasure refused: the address reached its contact only through merge ${mergeEventId}, and the unmerge failed (${cause instanceof Error ? cause.message : String(cause)}). Resolve the conflict, then retry the erasure.`);
    this.name = 'CrmMergedAddressError';
  }
}

/**
 * ADR 1245 D5 (review of #6817, fifth and sixth blocks) — the keys CRM ITSELF
 * derived, per DSAR, from a contact it had already resolved: that contact's own
 * phones and its merged-away contacts (`resolveCrmSubjectKeys`). Such a key belongs
 * to the subject already resolved, so it is resolved and erased as before ADR 1245:
 * a client's own shared phone must not turn the client's own clean erasure into
 * `erasure_partial` (fifth block).
 *
 * Every OTHER key gets the full treatment (unmerge, ambiguity refusal, D4 owner
 * walk): the address a person named, and any key another feature derived, such as
 * the email `usersEmailKeyResolver` derives from a user id. That email is CRM's first
 * sight of the person, not a key of a contact CRM resolved (sixth block: gating on
 * "equals the requested key" reopened the original bug for an erasure by user id).
 */
const crmDerivedKeys = new WeakMap<object, Set<string>>();

function markCrmDerived(keys: readonly string[]): void {
  const request = currentSubjectRequest();
  if (!request) return;
  const set = crmDerivedKeys.get(request) ?? new Set<string>();
  for (const k of keys) set.add(k);
  crmDerivedKeys.set(request, set);
}

/**
 * ADR 1245 D4/D5 (review of #6817, seventh block) — per DSAR, the identifiers a
 * still-merged owner's survivors held too, keyed by the owner's contact id. The
 * address walk finds them; the export is then ALSO asked for the owner by its contact
 * id (a key CRM derived), where no walk runs. Recorded here, that call leaves the
 * same shared identifiers out, so a row keyed by a shared phone (a suppression note)
 * never reaches the other person's export.
 */
const crmSharedForOwner = new WeakMap<object, Map<string, Set<string>>>();

function recordSharedForOwner(ownerId: string, shared: Set<string>): void {
  const request = currentSubjectRequest();
  if (!request || shared.size === 0) return;
  const byOwner = crmSharedForOwner.get(request) ?? new Map<string, Set<string>>();
  const set = byOwner.get(ownerId) ?? new Set<string>();
  for (const v of shared) set.add(v);
  byOwner.set(ownerId, set);
  crmSharedForOwner.set(request, byOwner);
}

function sharedForOwner(ownerId: string): Set<string> | undefined {
  const request = currentSubjectRequest();
  return request ? crmSharedForOwner.get(request)?.get(ownerId) : undefined;
}

/** True unless CRM itself derived `subjectKey` in the current DSAR. Outside any DSAR
 *  (a direct call) every key is treated as named. */
function isRequestedKey(subjectKey: string): boolean {
  const request = currentSubjectRequest();
  if (!request) return true;
  return !crmDerivedKeys.get(request)?.has(subjectKey);
}

/** ADR 1245 D5 — thrown when both contacts held the address before a merge (or, on a
 *  merge recorded before D5, a non-email identifier whose sharing is unknown). The
 *  request may be either person's, so CRM erases (or exports) nothing for it and the
 *  run reports itself incomplete (user decision 2026-12-14). */
export class CrmAmbiguousAddressError extends Error {
  constructor(readonly mergeEventId: string) {
    super(`crm erasure refused: both contacts of merge ${mergeEventId} held this address, so the request cannot be attributed to one of them. A person must decide which record to erase.`);
    this.name = 'CrmAmbiguousAddressError';
  }
}

/**
 * ADR 1245 D1 — WRITES. Unmerge every merge that brought `subjectKey` onto the
 * contact it resolves to, outermost first, until the address resolves to the contact
 * that holds it as its own. Each unmerge re-points the restored source's identifiers
 * back at it (`unmergeRestore` → `reindexContact`), so the next step resolves one
 * level deeper. Idempotent: an address that is already its holder's own does nothing.
 * A refused unmerge throws `CrmMergedAddressError` before anything is erased.
 */
export async function unmergeAddressForErasure(tenantId: string, subjectKey: string): Promise<number> {
  const keyType = addressKeyType(subjectKey);
  if (!tenantId || !keyType) return 0;
  const norm = normalizeIdentifierValue(keyType, subjectKey);
  // ADR 1245 D5 — walk the whole chain READ ONLY first: a shared address anywhere on
  // it throws CrmAmbiguousAddressError here, before the first unmerge writes anything.
  // ADR 1256 P3 — every client's chain: the address is one contact per client.
  const chains = await mergedAddressOwners(tenantId, keyType, subjectKey);
  if (!chains.some((c) => c.found)) return 0;
  let unmerged = 0;
  for (let hops = 0; hops < MAX_TOMBSTONE_HOPS * chains.length; hops++) {
    let step: Awaited<ReturnType<typeof mergeThatBrought>> = null;
    for (const holder of await addressHolders(tenantId, keyType, subjectKey)) {
      step = await mergeThatBrought(tenantId, holder, keyType, norm);
      if (step) break;
    }
    if (!step) {
      if (unmerged > 0) log.info('crm_erasure_unmerged_address', { tenantId, unmerged });
      return unmerged;
    }
    if (step.kind === 'ambiguous') {
      // ADR 1245 D5 (user decision 2026-12-14) — erase nothing in CRM and say so: the
      // DSAR reports erasure_partial with this eraser named, and a person decides.
      log.warn('crm_erasure_ambiguous_shared_address', { tenantId, mergeEventId: step.mergeEventId, unmergedBefore: unmerged });
      throw new CrmAmbiguousAddressError(step.mergeEventId);
    }
    try {
      await unmergeContacts(tenantId, step.mergeEventId, { actor: 'system:crm-erasure' });
    } catch (err) {
      log.error('crm_erasure_unmerge_refused', { tenantId, mergeEventId: step.mergeEventId, error: err instanceof Error ? err.message : String(err) });
      throw new CrmMergedAddressError(step.mergeEventId, err);
    }
    unmerged += 1;
  }
  throw new CrmMergedAddressError('(chain)', new Error(`more than ${MAX_TOMBSTONE_HOPS} merges deep`));
}

/** The identifying fields, gone; the row and its relationship attributes, kept.
 *  Shared by the live-contact leg and the tombstone leg so the two cannot drift. */
function anonymizedContact(contact: Contact): Contact {
  const next: Contact = { ...contact, name: ERASED_VALUE };
  delete next.email;
  delete next.identifiers;
  delete next.address;
  delete next.title;
  return next;
}

/**
 * ADR 1245 D5 — remove from `values` the identifiers a REVERSED merge records the
 * survivor as holding first (`survivorHeldIdentifiers`), while that survivor still
 * holds them: the unmerge left them on the survivor, so they are its rows, not the
 * restored source's. Never removes `ownEmail` or `requested`. Shared by the eraser
 * and the access export, so the export reaches exactly what the erasure would.
 */
async function leaveOutSurvivorHeld(
  tenantId: string, chainIds: Set<string>, values: Set<string>, ownEmail: string | undefined, requested: string | undefined,
): Promise<void> {
  const keep = new Set<string>();
  if (ownEmail?.trim()) keep.add(normalizeIdentifierValue('email', ownEmail));
  if (requested) keep.add(requested);
  for (const ev of await mergeEvents.listForTenantIndexed(tenantId)) {
    if (ev.tenantId !== tenantId || !ev.unmergedAt || !chainIds.has(ev.sourceId) || !ev.survivorHeldIdentifiers?.length) continue;
    const survivor = await contacts.get(ev.survivorId);
    if (!survivor || survivor.tenantId !== tenantId) continue;
    const survivorHolds = reachableValues(survivor);
    for (const i of ev.survivorHeldIdentifiers) {
      const v = normalizeIdentifierValue(i.type, i.value);
      if (survivorHolds.has(v) && !keep.has(v)) values.delete(v);
    }
  }
}

/** The set of addresses/identifier values a contact is reachable at, normalized —
 *  what the address-keyed stores below must be matched on. */
function reachableValues(contact: Contact): Set<string> {
  const out = new Set<string>();
  if (contact.email?.trim()) out.add(normalizeIdentifierValue('email', contact.email));
  for (const id of contact.identifiers ?? []) {
    if (id.value?.trim()) out.add(normalizeIdentifierValue(id.type, id.value));
  }
  return out;
}

/**
 * The registered eraser. `subjectKey` is treated as a CANDIDATE contactId: a key
 * from another identity space simply matches no row, which is the harmless no-op
 * the contract describes.
 *
 * ADR 0627 D4 (`CRM-20`) — EXCEPT an email/phone-shaped key, which is first
 * resolved through the tenant-scoped `cdp:contact-ident` index (ONE contactId per
 * `(tenant, type, norm)` — the live survivor) and only then treated as a
 * contactId. The seam expands a by-userId erasure ONE hop (userId → the user's
 * email, `usersEmailKeyResolver`) and deliberately not two (ADR 0622's
 * over-erasure reasoning), so this eraser used to receive the email and match
 * nothing. Resolving here reaches the contact without widening the host fan-out.
 * Store-backed, never heuristic: an address on no contact resolves to nothing. When
 * several unindexed contacts hold it, this takes the first and the resolver below hands
 * the others over as keys of their own.
 */
export async function eraseCrmSubject(tenantId: string, subjectKey: string): Promise<void> {
  if (!tenantId || !subjectKey) return; // fail-closed — never a tenant-wide sweep
  // ADR 1237 P5 — one malformed row is a failed row, never the end of this erasure.
  // ADR 1245 D1 — an address that reached its contact only through a merge belongs to
  // the merged-away contact: unmerge first, so the resolution below lands on THAT
  // contact and never on the survivor. Runs before any write; a refused unmerge
  // throws here, so the survivor is never erased on another person's request. (Under
  // a DSAR the resolver already did this, and this call finds nothing left to do.)
  // D5 — never for a key CRM itself derived from a contact it already resolved.
  if (isRequestedKey(subjectKey)) await unmergeAddressForErasure(tenantId, subjectKey);
  const guard = subjectEraserRowGuard('eraseCrmSubject');
  const keyType = addressKeyType(subjectKey);
  const resolvedId = keyType ? (await contactIdsByAddress(tenantId, keyType, subjectKey))[0] ?? null : null;
  // CHAN-F19 — the sender-health bounce dedup rows are keyed by the bounced ADDRESS, which
  // need not be an indexed contact (a bounce can arrive for an address no contact holds
  // any more). So an email-keyed erasure reaches them before the no-contact return below.
  if (keyType === 'email') await eraseSenderHealthSeen(tenantId, [subjectKey]);
  // An address no contact holds. Its suppression rows outlive a deleted contact and can still
  // name people and carry free text, so they are redacted here; the address stays, to go on
  // not contacting it. Nothing else of ours is keyed by an address without a contact.
  if (keyType && !resolvedId) {
    await redactSuppressions(tenantId, new Set([normalizeIdentifierValue(keyType, subjectKey)]), guard);
    guard.done();
    return;
  }
  // Review N2 — an index key can point at a TOMBSTONE (last-writer-wins, never
  // pruned); follow `mergedInto` to the live survivor, the same way
  // `findContactByEmail` does. A dead chain falls back to the indexed id.
  const contactId = resolvedId ? ((await resolveContactSurvivor(tenantId, resolvedId))?.contactId ?? resolvedId) : subjectKey;
  const contact = await contacts.get(contactId);
  const isOurs = !!contact && contact.tenantId === tenantId;
  let touched = 0;

  // ADR 0627 D4 (`CRM-19`/`CRM-20`) — the merge tombstones that resolve to this
  // contact. `reindexContact` re-points a source's identifier keys at the
  // survivor on merge, so an address-keyed DSAR lands on the SURVIVOR while the
  // source row keeps its raw name/email/address/phone as a tombstone that no key
  // reaches. Walked here, BEFORE the key-set is derived, so their addresses join
  // `values` and every address-keyed leg below sees them too.
  const tombstones = isOurs ? await tombstonesMergedInto(tenantId, contactId) : [];
  const chainIds = new Set<string>([contactId, ...tombstones.map((t) => t.contactId)]);
  // Close production authority and fence pending/absent companions BEFORE the
  // contact cleanup can report success. A late grade/profile CAS must fail.
  for (const id of chainIds) {
    if (isOurs || await hasLeadBinding(tenantId, id)) await closeLeadBinding(tenantId, id);
  }

  // ── THE ADDRESS KEY-SET, AND WHY THE LEG ORDER BELOW IS LOAD-BEARING ────────
  //
  // Fold-in B2. The first cut derived `values` from the LIVE contact row, then
  // anonymized that row as leg 2, and only THEN ran the three address-keyed legs
  // (bookings-by-invitee-address, sign-requests, suppression). That is a retry
  // trap, not a style point: a run that partial-failed after the anonymize
  // reported `erasure_partial`, and the RETRY re-read an already-anonymized
  // contact, computed `values = ∅`, found nothing to match, returned `failed: 0`,
  // and consent wrote `erasure_complete` — `ok: true` with the person's address
  // still sitting in every address-keyed store. Success reported over data that
  // is still there is the exact class this whole module exists to close.
  //
  // Two independent repairs, because one alone is not enough:
  //
  //  (a) The key-set is sourced from BOTH the contact row AND the authoritative
  //      `cdp:contact-ident` rows. Either survivor re-derives it.
  //  (b) The legs are ordered so that everything the key-set is DERIVED FROM is
  //      erased LAST: every address-keyed and id-keyed pass runs first, then the
  //      contact is anonymized, then the ident rows go. So a failure anywhere
  //      leaves at least one derivation source intact for the retry — and the
  //      idents (which are also what resolves an EMAIL-keyed erasure back to this
  //      contactId in `resolveCrmSubjectKeys`) are the very last thing removed,
  //      so a retry can still find its way here at all.
  const identRows = (await idents.listForTenantIndexed(tenantId))
    .filter((row) => row.tenantId === tenantId && chainIds.has(row.contactId));
  const values = isOurs ? reachableValues(contact) : new Set<string>();
  for (const t of tombstones) for (const v of reachableValues(t)) values.add(v);
  for (const row of identRows) {
    if (row.value?.trim()) values.add(normalizeIdentifierValue(row.type, row.value));
  }
  // ADR 1245 D5 (review of #6817, third and fourth blocks) — a reversed merge whose
  // record says the survivor held an identifier FIRST (`survivorHeldIdentifiers`)
  // left that identifier on the survivor (`unmergeRestore`). Erasing the restored
  // source must not sweep the survivor's rows keyed by it, while the survivor still
  // holds it. Only that proven case is left out: never the contact's own primary
  // email, never the requested address, and never an address merely because the
  // last-writer-wins index points it elsewhere.
  if (isOurs) await leaveOutSurvivorHeld(tenantId, chainIds, values, contact.email, keyType ? normalizeIdentifierValue(keyType, subjectKey) : undefined);

  // 1. crm:merge-event — the audit snapshot carries the SOURCE's email in
  //    `filledFields` and raw emails/phones in `absorbedIdentifiers[]`. The event
  //    is the substrate an unmerge replays, so the row survives; the identifying
  //    values are tombstoned. (An unmerge after an erasure restores a contact
  //    without the erased fields, which is correct: they were erased on request.)
  //    ADR 0627 D4 — an event anywhere on the tombstone chain counts (A→B's
  //    snapshot holds A's email even when the subject is C).
  for (const ev of await mergeEvents.listForTenantIndexed(tenantId)) {
    await guard.row(async () => {
      if (ev.tenantId !== tenantId) return;
      if (!chainIds.has(ev.survivorId) && !chainIds.has(ev.sourceId)) return;
      const filled = Object.fromEntries(Object.keys(ev.filledFields ?? {}).map((k) => [k, ERASED_VALUE]));
      const absorbed = (ev.absorbedIdentifiers ?? []).map((i) => ({ ...i, value: ERASED_VALUE }));
      // ADR 1245 D5 — the shared-identifier record names the same values.
      const held = ev.survivorHeldIdentifiers?.map((i) => ({ ...i, value: ERASED_VALUE }));
      if (JSON.stringify(filled) === JSON.stringify(ev.filledFields) && JSON.stringify(absorbed) === JSON.stringify(ev.absorbedIdentifiers)
        && JSON.stringify(held) === JSON.stringify(ev.survivorHeldIdentifiers)) return;
      await mergeEvents.put({ ...ev, filledFields: filled, absorbedIdentifiers: absorbed, ...(held ? { survivorHeldIdentifiers: held } : {}) });
      touched += 1;
    }, ev.mergeEventId);
  }

  // 2. crm:booking — invitee name/email/note captured from a PUBLIC,
  //    unauthenticated link. Matched by `contactId` when the booking was linked to
  //    one, and by the invitee address otherwise (a public booking often has no
  //    contactId at all, which is exactly the case a contactId-only match would
  //    miss). The slot, status and timings survive: they are the org's calendar.
  for (const b of await bookings.listForTenantIndexed(tenantId)) {
    await guard.row(async () => {
      if (b.tenantId !== tenantId) return;
      const byId = !!b.contactId && chainIds.has(b.contactId);
      const byAddress = !!b.inviteeEmail && values.has(normalizeIdentifierValue('email', b.inviteeEmail));
      if (!byId && !byAddress) return;
      if (b.inviteeName === ERASED_VALUE && b.inviteeEmail === ERASED_VALUE && b.inviteeNote === undefined && b.inviteeTimezone === undefined && b.cancelReason === undefined) return;
      const next: Booking = { ...b, inviteeName: ERASED_VALUE, inviteeEmail: ERASED_VALUE, updatedAt: new Date().toISOString() };
      delete next.inviteeNote;
      delete next.inviteeTimezone;
      delete next.cancelReason; // ADR 0837 D4
      await bookings.put(next);
      touched += 1;
    }, b.bookingId);
  }

  // 3. crm:sign-request + crm:signature-record — `signers[].email`/`.name` and the
  //    signature's `typedName` (whose own comment says signature records "MUST be
  //    purgeable on erasure"). The signer's IDENTITY goes; the evidence that a
  //    signature happened — timestamps, the content hash, the hashed IP/UA — stays,
  //    because that is the org's legal record of its own transaction and holds no
  //    plaintext PII.
  for (const r of await signRequests.listForTenantIndexed(tenantId)) {
    await guard.row(async () => {
      if (r.tenantId !== tenantId) return;
      const hit = (r.signers ?? []).some((s) => !!s.email && values.has(normalizeIdentifierValue('email', s.email)));
      if (!hit) return;
      const signers = r.signers.map((s) => {
        if (!s.email || !values.has(normalizeIdentifierValue('email', s.email))) return s;
        const next = { ...s, email: ERASED_VALUE, name: ERASED_VALUE };
        return next;
      });
      const requestedBy = r.requestedBy?.email && values.has(normalizeIdentifierValue('email', r.requestedBy.email))
        ? { name: ERASED_VALUE, email: ERASED_VALUE }
        : r.requestedBy;
      await signRequests.put({ ...r, signers, ...(requestedBy ? { requestedBy } : {}), updatedAt: new Date().toISOString() });
      touched += 1;

      const erasedSignerIds = new Set(r.signers.filter((s) => !!s.email && values.has(normalizeIdentifierValue('email', s.email))).map((s) => s.signerId));
      for (const rec of await signatureRecords.listForTenantIndexed(tenantId)) {
        if (rec.tenantId !== tenantId || rec.signRequestId !== r.signRequestId) continue;
        if (!erasedSignerIds.has(rec.signerId) || rec.typedName === undefined) continue;
        const next: SignatureRecord = { ...rec };
        delete next.typedName;
        await signatureRecords.put(next);
        touched += 1;
      }
    }, r.signRequestId);
  }

  // 4. crm:suppression — the address is RETAINED on purpose (see the docblock: it
  //    is the key that honours the refusal). Only the free-text context goes.
  touched += await redactSuppressions(tenantId, values, guard);
  //    A topic opt-out kept under the address (its contact was deleted) goes, as the ones
  //    kept under the contact id do (`eraseTopicOptOuts`).
  await guard.row(async () => { touched += await eraseTopicOptOutsForAddresses(tenantId, [...values]); }, undefined);
  //    So do the yeses they gave by address; without one, a kept no simply blocks.
  await guard.row(async () => { touched += await eraseOwnYesForAddresses(tenantId, [...values]); }, undefined);

  // 5. crm:gmailsync — per-APP-USER mailbox sync state (cursor + the bound
  //    connectionId + a scheduler job). The subject key here is a `User.userId`,
  //    not a contactId, so this leg fires on the OTHER identity space the eraser
  //    receives. `deleteGmailSync` removes the sync row AND its scheduler job — a
  //    surviving job would keep firing a sync for an erased person's mailbox. (It
  //    ARCHIVES rather than deletes the per-sync workflow definition, which is the
  //    ADR 0369 rule for a definition a run may replay against; the definition
  //    holds no subject PII — the mailbox binding lives on the row and the
  //    connection, both of which are gone.) This was RECORDED_DEBT in the coverage
  //    ratchet on the grounds that "a re-sync from empty" needed confirming; that
  //    concern is about a user who still EXISTS, which by construction is not this
  //    case.
  for (const sync of await listGmailSyncs(tenantId, { userId: subjectKey })) {
    await deleteGmailSync(tenantId, sync.syncId);
    touched += 1;
  }

  // 5c. CHAN-F19 #9 (user decision 2026-11-18) — the person's NAME in the org's deal
  //     and company records. Convert titles a deal `<company> — <contact name>` and,
  //     when no company name was given, used to name the company after the contact.
  //     Each exact former name (the contact's and every tombstone's on the chain) is
  //     replaced in the titles of deals linked to the chain, and a company those deals
  //     point at that IS named exactly that is renamed. The deals and companies stay.
  //     MUST run before leg 6: it reads the names leg 6 erases, so after it a retry
  //     would find nothing to match (the fold-in B2 retry trap).
  if (isOurs && contact) {
    const names = [contact.name, ...tombstones.map((t) => t.name)];
    const { touched: titled, companyIds } = await redactNamesInDealTitles(tenantId, chainIds, names, ERASED_VALUE);
    touched += titled;
    touched += await redactCompaniesNamedAfter(tenantId, companyIds, names, ERASED_VALUE);
  }

  // ADR 1237 P5 — from here on every leg removes something a RETRY needs to find
  // the subject again: the contact row (its addresses and phone feed `values` and
  // `resolveCrmSubjectKeys`), then the key claims and the identifier index. The legs
  // above go on past a failed row; these run only once nothing above failed.
  guard.done();

  // 6. The contact row itself — anonymized, never deleted (see the docblock). It
  //    runs LATE, after every address-keyed leg above, because it is one of the two
  //    sources `values` is derived from (fold-in B2).
  if (isOurs && contact.name !== ERASED_VALUE) {
    // `company`, `stage`, `owner`, `leadSource` and `customFields` are business
    // attributes of the RELATIONSHIP, not person PII (`declarePiiFields` below
    // names exactly `name`/`email`/`identifiers`/`address`), so they stay — the
    // org keeps a usable record of the deal it did.
    await contacts.put({ ...anonymizedContact(contact), updatedAt: new Date().toISOString() });
    touched += 1;
  }
  //    ADR 0627 D4 (`CRM-19`/`CRM-20`) — and every tombstone on the chain, same
  //    fields. `updatedAt` is left as-is on a tombstone: its purge clock is its
  //    pre-merge `updatedAt` (D4a), and an anonymized tombstone holds nothing a
  //    longer window could retain. Idempotent: an already-erased one is skipped.
  for (const t of tombstones) {
    await guard.row(async () => {
      if (t.name === ERASED_VALUE) return;
      await contacts.put(anonymizedContact(t));
      touched += 1;
    }, t.contactId);
  }

  // 6b. crm:contactkeyclaim — the ADR 0627 D6 primary-email claim, whose KEY
  //     embeds the address (`${tenantId}::email::<address>`). Every claim held by
  //     a contact on the chain goes. A claim on an address in the key-set that
  //     ANOTHER contact holds goes only when that holder is not live (review
  //     S3: the first cut deleted it regardless, so erasing a survivor whose
  //     former address a new contact Z had legitimately re-created stripped Z's
  //     claim — a different person's record). A live holder outside the chain
  //     keeps its claim; the address itself is not this subject's anymore.
  for (const row of await keyClaims.listForTenantIndexed(tenantId)) {
    await guard.row(async () => {
      if (row.tenantId !== tenantId) return;
      const addr = claimAddressOf(row); // ADR 1256 P3 — a client's claim ends in `::org::<orgId>`
      if (!chainIds.has(row.contactId)) {
        if (!values.has(addr)) return;
        const holder = await contacts.get(row.contactId);
        if (holder && holder.tenantId === tenantId && !holder.mergedInto) return; // Z's — not ours to strip
      }
      await keyClaims.delete(row.claimId);
      touched += 1;
    }, row.claimId);
  }

  // 6c. crm:sender-health-seen (CHAN-F19) — the bounce/complaint dedup rows, whose KEY
  //     ends in the address: hashed since CHAN-F19, raw before it (legacy rows, until the
  //     2-day age-out removes them). Both shapes go, for every address in the key-set.
  //     Not a derivation source for `values`, so its place before leg 7 is free.
  touched += await eraseSenderHealthSeen(tenantId, [...values].filter((v) => v.includes('@')));

  // 7. cdp:contact-ident — the index whose KEY is `${tenantId}::email::<address>`
  //    and whose value field holds the normalized email/phone. Deleted outright: it
  //    is a derived lookup structure, not a business record, and leaving it would
  //    keep the erased person resolvable by the very address they asked to have
  //    removed.
  //
  //    DEAD LAST, and that is deliberate (fold-in B2). These rows are both the
  //    second derivation source for `values` AND what `resolveCrmSubjectKeys` uses
  //    to turn an email-shaped DSAR key back into this contactId. Delete them early
  //    and a partial failure leaves a retry that cannot even find the contact, let
  //    alone the addresses.
  //
  //    ADR 1237 P5 — the row guard lets the legs above go on past a failed row, so
  //    "dead last" alone no longer means "only after everything else worked". If any
  //    row above failed, stop here: the index stays, the eraser fails, and the retry
  //    can still resolve the contact by address.
  guard.done();
  //    Listed again, now the contact is anonymized: `completeContactIndex` may have
  //    written an entry since `identRows` was read. It re-reads the contact after its
  //    write, so one of the two always removes the entry.
  for (const row of await idents.listForTenantIndexed(tenantId)) {
    if (row.tenantId !== tenantId || !chainIds.has(row.contactId)) continue;
    await guard.row(async () => {
      await idents.delete(row.key);
      touched += 1;
    }, row.key);
  }

  // Logged because a silent erasure is indistinguishable from one that never ran —
  // which is exactly how this package's absence went unnoticed.
  log.info('crm_subject_erased', { tenantId, rows: touched, matchedContact: isOurs });
  guard.done();
}

/**
 * ADR 0381 subject-key resolver. Given an email/phone-shaped key, return the CRM
 * contactId it resolves to (`contactIdsByAddress`: the `cdp:contact-ident` index, then
 * for an email the contact rows). MUST NOT be a heuristic match (that is what prevents
 * over-erasure), and it is not: a value no contact holds resolves to nothing.
 *
 * This is what replaces the "distinct DSAR-by-email path (its own route/ADR)" the
 * old opt-out promised and never built. A route would have been a second erasure
 * entry point with its own authorization surface; a resolver reuses the one that
 * already exists.
 */
export async function resolveCrmSubjectKeys(tenantId: string, subjectKey: string): Promise<readonly string[]> {
  if (!tenantId || !subjectKey) return [];
  const out: string[] = [];
  const type = addressKeyType(subjectKey);
  let contactIds: string[] = [];
  if (type) {
    if (isChargeStopRequest() && !(await addressIsOnePersons(tenantId, type, subjectKey))) {
      // A number CRM took from a contact it already resolved leads nowhere further; that
      // contact is among the keys by its own id.
      if (!isRequestedKey(subjectKey)) return [];
      throw new Error('crm: the address is not one contact\'s, so whose charges to stop is not certain');
    }
    if (currentErasureRequest()) {
      // ADR 1245 D2 — under an erasure, an address that reached its contact only
      // through a merge is unmerged HERE, before any eraser runs, so every eraser is
      // handed the restored contact (with its refs back) instead of the survivor.
      // Resolvers run in registration order and CRM's runs first, so no adopter's
      // resolver sees the merged state. A refused unmerge throws: the seam counts a
      // resolver failure and the survivor is never among the keys.
      // D5 — never for a key CRM itself derived from a contact it already resolved.
      if (isRequestedKey(subjectKey)) await unmergeAddressForErasure(tenantId, subjectKey);
    } else {
      // ADR 1245 D4 — read only (the access export): the address's real owner, never
      // the survivor it was merged into. D5 — never for a key CRM itself derived.
      // ADR 1256 P3 — from every holder: one per client the address names.
      const chains = isRequestedKey(subjectKey) ? await mergedAddressOwners(tenantId, type, subjectKey) : [];
      for (const { found } of chains) {
        if (!found) continue;
        const ids = [found.owner, ...(await tombstonesMergedInto(tenantId, found.owner)).map((t) => t.contactId)];
        out.push(...ids);
        // Eighth block — every contact on the owner's chain is asked for by its own
        // contact id too, so each carries the same shared set.
        for (const id of ids) recordSharedForOwner(id, found.shared);
      }
      if (chains.some((c) => c.found)) {
        if (chains.every((c) => c.found)) {
          markCrmDerived(out);
          return out;
        }
        // A holder in another client that was never merged takes the ordinary path below.
        contactIds = chains.filter((c) => !c.found).map((c) => c.holder);
      }
    }
    if (contactIds.length === 0) contactIds = await contactIdsByAddress(tenantId, type, subjectKey);
    out.push(...contactIds);
  } else {
    // A contact-id key: expand it only when it IS a live contact of this tenant (a
    // userId, session key or any other shape matches nothing and adds nothing).
    const row = await contacts.get(subjectKey);
    if (row && row.tenantId === tenantId && !row.mergedInto) contactIds.push(subjectKey);
  }
  // ADR 1024 D5.2 (`CDP2WF-7`) — and every contact merged INTO it. A merge re-points
  // the source's identifiers at the survivor, so a DSAR by email lands on the survivor
  // alone; the merged-away contact's own id never reached the other erasers. The
  // analytics sessions linked to it, the CDP events and the journey enrollments keyed
  // on it all survived an erasure that reported clean (prod: 2 real merges,
  // 2026-11-02). Returned here, the seam's hop 2 then expands each of them too.
  // The walk is CRM's own (`tombstonesMergedInto`, unmerge- and re-merge-aware).
  for (const contactId of contactIds) for (const t of await tombstonesMergedInto(tenantId, contactId)) out.push(t.contactId);
  // Census wave E (user decision 2026-11-26) — and the contact's own phone numbers, so a
  // DSAR filed by email or contact id reaches the stores keyed by number (WhatsApp's
  // conversation and dispatch rows; before this only a phone-number DSAR reached them).
  // A number is returned only when the identifier index resolves it back to THIS contact:
  // the index is last-writer-wins, so two contacts can list one number while it belongs to
  // the other in the index, and hop 2 would then erase that other person (review, 76). That
  // is the authority a phone-keyed DSAR already uses. A shared number indexed to someone
  // else is not reached (stated limit, ADR 0464 §9). Only E.164 values: they start with
  // `+`, which analytics' session-key grammar (ADR 0857 D1) refuses.
  for (const contactId of contactIds) for (const phone of await contactPhoneKeys(tenantId, contactId)) if (phone !== subjectKey) out.push(phone);
  // ADR 1245 D5 — everything returned here was derived by CRM from a contact it has
  // already resolved; hop 2 must not treat it as a newly named address.
  markCrmDerived(out);
  return out;
}

/**
 * ADR 1170 P2 — the CRM data an erasure would reach, for the access export: the
 * contact (and every contact merged into it), its identifier rows, the bookings
 * it made, the e-signature requests that name its address, and its suppression
 * entries. Same key resolution and the same matching rules as
 * `eraseCrmSubject`, so an export shows exactly what an erasure deletes. Read only.
 */
export async function exportCrmSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  // ADR 1227 P2 (found by the PRV-5 harness) — the USER-ID lane. The eraser deletes
  // the subject's Gmail syncs by `userId === subjectKey` (leg 5 of `eraseCrmSubject`)
  // whether or not a contact resolves, so the export reads them the same way, before
  // the contact lookup below can return early. It used to return `{}` for a user-id
  // key, so a person could have their mailbox syncs deleted but never see them.
  const gmailSyncs = (await listGmailSyncs(tenantId, { userId: subjectKey })).filter((s) => s.tenantId === tenantId);
  const userLane: SubjectExportSections = gmailSyncs.length ? { gmailSyncs } : {};
  const keyType = addressKeyType(subjectKey);
  const resolvedId = keyType ? (await contactIdsByAddress(tenantId, keyType, subjectKey))[0] ?? null : null;
  if (keyType && !resolvedId) { // as the eraser: the rows that outlived the contact
    const kept = await suppressionsFor(tenantId, new Set([normalizeIdentifierValue(keyType, subjectKey)]));
    return { ...(kept.length ? { suppressions: kept } : {}), ...userLane };
  }
  // ADR 1245 D4 — an address that reached its contact only through a merge exports
  // the contact it was merged FROM (still a tombstone: an export never unmerges),
  // never the survivor's record. Its identifier row points at the survivor and is
  // the survivor's index entry, so it is not part of this person's export.
  const found = keyType && isRequestedKey(subjectKey) ? await mergedAddressOwner(tenantId, keyType, subjectKey) : null;
  const owner = found?.owner ?? null;
  const contactId = owner ?? (resolvedId ? ((await resolveContactSurvivor(tenantId, resolvedId))?.contactId ?? resolvedId) : subjectKey);
  const contact = await contacts.get(contactId);
  if (!contact || contact.tenantId !== tenantId) return userLane;
  const tombstones = await tombstonesMergedInto(tenantId, contactId);
  const chainIds = new Set<string>([contactId, ...tombstones.map((t) => t.contactId)]);
  const identRows = (await idents.listForTenantIndexed(tenantId)).filter((r) => r.tenantId === tenantId && chainIds.has(r.contactId));
  const values = reachableValues(contact);
  for (const t of tombstones) for (const v of reachableValues(t)) values.add(v);
  for (const r of identRows) if (r.value?.trim()) values.add(normalizeIdentifierValue(r.type, r.value));
  if (found) {
    // ADR 1245 D4/D5 — the owner is still a tombstone (an export never unmerges), so
    // the index points ALL its identifiers at the survivor; the index cannot say what
    // is its own. The merge events can: leave out what the survivors held too, and
    // keep the requested address itself.
    for (const v of found.shared) values.delete(v);
    values.add(normalizeIdentifierValue(keyType!, subjectKey));
    // Eighth block — for the owner AND every contact merged into it.
    for (const id of chainIds) recordSharedForOwner(id, found.shared);
  } else {
    // ADR 1245 D5 — the eraser's rule for a merge already reversed.
    await leaveOutSurvivorHeld(tenantId, chainIds, values, contact.email, keyType ? normalizeIdentifierValue(keyType, subjectKey) : undefined);
    // Seventh and eighth blocks — a still-merged owner, or a contact merged into it,
    // asked for by its contact id in the same export: leave out what the survivors
    // held too (recorded by the walk for every contact on the owner's chain).
    for (const id of chainIds) for (const v of sharedForOwner(id) ?? []) values.delete(v);
  }
  const byEmail = (e: string | undefined): boolean => !!e && values.has(normalizeIdentifierValue('email', e));
  const bookingRows = (await bookings.listForTenantIndexed(tenantId))
    .filter((b) => b.tenantId === tenantId && ((!!b.contactId && chainIds.has(b.contactId)) || byEmail(b.inviteeEmail)));
  const signRows = (await signRequests.listForTenantIndexed(tenantId))
    .filter((r) => (r.signers ?? []).some((s) => byEmail(s.email)) || byEmail(r.requestedBy?.email))
    .map((r) => ({ ...r, signers: (r.signers ?? []).filter((s) => byEmail(s.email)) })); // only this person's signer entries
  // ADR 1227 P2 (found by the PRV-5 harness) — the signature events of this person's
  // signer entries: the typed name the eraser strips (`typedName`) and the signing
  // metadata (when, hashed IP/UA, the content hash signed, the notice they accepted).
  const signerKeys = new Set(signRows.flatMap((r) => r.signers.map((s) => `${r.signRequestId}:${s.signerId}`)));
  const signatureRows = (await signatureRecords.listForTenantIndexed(tenantId))
    .filter((rec) => rec.tenantId === tenantId && signerKeys.has(`${rec.signRequestId}:${rec.signerId}`));
  const suppressionRows = await suppressionsFor(tenantId, values);
  const addressTopics = await exportTopicOptOutsForAddresses(tenantId, [...values]);
  const ownYeses = await exportOwnYesForAddresses(tenantId, [...values]);
  return {
    contact: [contactWithoutRun(contact)],
    ...(tombstones.length ? { mergedContacts: tombstones.map(contactWithoutRun) } : {}),
    ...(identRows.length ? { identifiers: identRows } : {}),
    ...(bookingRows.length ? { bookings: bookingRows } : {}),
    ...(signRows.length ? { signatureRequests: signRows } : {}),
    ...(signatureRows.length ? { signatureRecords: signatureRows } : {}),
    ...(suppressionRows.length ? { suppressions: suppressionRows } : {}),
    ...(addressTopics.length ? { addressTopicOptOuts: addressTopics } : {}),
    ...(ownYeses.length ? { addressOwnYes: ownYeses } : {}),
    ...userLane,
  };
}

const E164 = /^\+[1-9]\d{6,14}$/;
async function contactPhoneKeys(tenantId: string, contactId: string): Promise<string[]> {
  const row = await contacts.get(contactId);
  if (!row || row.tenantId !== tenantId) return [];
  const out = new Set<string>();
  for (const id of row.identifiers ?? []) {
    if (id.type !== 'phone') continue;
    const n = normalizeIdentifierValue('phone', id.value);
    if (E164.test(n) && (await resolveContactIdByIdentifier(tenantId, 'phone', n, { orgId: row.orgId })) === contactId) out.add(n);
  }
  return [...out];
}

/** Did this contact merge fill the survivor's owner with this member? */
function ownerFilledBy(ev: { filledFields?: Record<string, string> }, matches: (id: string) => boolean): boolean {
  const owner = ev.filledFields?.owner;
  return typeof owner === 'string' && matches(owner);
}

/** ADR 0882 D4 — a task's member assignee (CSM plays write member subjects
 *  there). Matched against every form of the subject key; the task is kept. */
export async function eraseCrmTaskAssignees(tenantId: string, subjectKey: string): Promise<void> {
  if (!tenantId || !subjectKey) return; // fail-closed — never a tenant-wide sweep
  // ADR 1237 P5 — one malformed row is a failed row, never the end of this erasure.
  const guard = subjectEraserRowGuard('eraseCrmTaskAssignees');
  const { forms } = subjectKeyForms(subjectKey);
  await guard.row(() => clearTaskAssignee(tenantId, (a) => forms.has(a), false), 'clearTaskAssignee');
  // RI-3 (Data A+ assessment) — the member who created a task, and the member
  // who performed a merge, are named in those rows too. The rows stay (the org's
  // records); the person's id is redacted.
  await guard.row(() => scrubTaskCreator(tenantId, (c) => forms.has(c), ERASED_VALUE), 'scrubTaskCreator');
  // RI-2 — the acting member named in company merges, deal stage history,
  // segments, sender resumes and SMS sender bindings. Company merges, stage
  // history, sender resumes and SMS bindings take `ERASED_USER_REF`, the member
  // marker census wave E (ADR 0464 §9, user decision 2026-11-26) chose for the same
  // four fields below; the wave E calls then find nothing left to rewrite.
  const isThem = (id: string): boolean => forms.has(id);
  await guard.row(() => scrubCompanyMergeActor(tenantId, isThem, ERASED_USER_REF), 'scrubCompanyMergeActor');
  await guard.row(() => scrubStageHistoryActor(tenantId, isThem, ERASED_USER_REF), 'scrubStageHistoryActor');
  await guard.row(() => scrubSegmentCreator(tenantId, isThem, ERASED_VALUE), 'scrubSegmentCreator');
  await guard.row(() => scrubSenderStateResumer(tenantId, isThem, ERASED_USER_REF), 'scrubSenderStateResumer');
  await guard.row(() => scrubSmsSenderBinder(tenantId, isThem, ERASED_USER_REF), 'scrubSmsSenderBinder');
  for (const ev of await mergeEvents.listForTenantIndexed(tenantId)) {
    await guard.row(async () => {
      // ADR 0464 §11 — a merge that filled the survivor's owner recorded the owner's id.
      // The key stays: an unmerge reads it to know which field the merge filled.
      const actor = ev.actor !== undefined && forms.has(ev.actor);
      const owner = ownerFilledBy(ev, isThem);
      if (actor || owner) await mergeEvents.put({ ...ev, ...(actor ? { actor: ERASED_VALUE } : {}), ...(owner ? { filledFields: { ...ev.filledFields, owner: ERASED_USER_REF } } : {}) });
    }, ev.mergeEventId);
  }
  await guard.row(() => eraseModelAttribution(tenantId, subjectKey), 'eraseModelAttribution');
  await guard.row(() => eraseLeadAttribution(tenantId, subjectKey), 'eraseLeadAttribution');
  // ADR 0464 §11 — after `eraseLeadAttribution`, which writes the erasure tombstone: a
  // routing round that sets an owner while this runs checks the tombstone after its write,
  // so one of the two always removes the id.
  await guard.row(() => clearContactOwner(tenantId, isThem), 'clearContactOwner');
  await guard.row(() => clearDealOwner(tenantId, isThem), 'clearDealOwner');
  await guard.row(() => eraseRoutingPolicySubjects(tenantId, subjectKey), 'eraseRoutingPolicySubjects');
  await guard.row(() => eraseSlaSettingsSubjects(tenantId, subjectKey), 'eraseSlaSettingsSubjects');
  await guard.row(() => eraseLeadRoutingOwnerSubject(tenantId, subjectKey), 'eraseLeadRoutingOwnerSubject'); // CHAN-F19 #7 — the owner's capacity pools
  await guard.row(() => eraseBookingLinkSubject(tenantId, forms), 'eraseBookingLinkSubject'); // CHAN-F19 follow-up B — their booking links
  // Census wave E (ADR 0464 §9, user decision 2026-11-26): four workspace records that name
  // the member who acted. The id becomes the erased marker; each row is kept.
  await guard.row(() => eraseCompanyMergeEventActors(tenantId, forms), 'eraseCompanyMergeEventActors');
  await guard.row(() => eraseSenderStateResumers(tenantId, forms), 'eraseSenderStateResumers');
  await guard.row(() => eraseSmsSenderBinders(tenantId, forms), 'eraseSmsSenderBinders');
  await guard.row(() => eraseStageHistoryActors(tenantId, forms), 'eraseStageHistoryActors');
  guard.done();
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseCrmTaskAssignees`, through the
 * read half of every helper it calls (same tenant, same forms):
 *  - `crmTasks`: tasks the person is assigned to or created.
 *  - `crmCompanyMerges` / `crmContactMerges`: merges they performed (which
 *    records, when, undone or not; never the merged field values), and contact
 *    merges that made them the owner (`madeYouOwner`).
 *  - `crmContactsOwned` / `crmDealsOwned`: contacts and deals they own.
 *  - `crmDealStageMoves`: deal stage moves they made.
 *  - `crmSegmentsCreated`: segments they created (name; not the filters).
 *  - `crmSenderResumes`: paused senders they resumed.
 *  - `crmSmsSenderBindings`: SMS numbers they bound to a client.
 *  - `crmLeadModelVersions` / `crmLeadModelActivations`: scoring-model versions
 *    they saved and activated (metadata; not the weights).
 *  - `crmLeadAssignments`: leads they bound, own, or were routed against.
 *  - `crmLeadRoutingPolicies`: routing-policy versions that name them.
 *  - `crmLeadSlaNotices` / `crmLeadSlaSettings`: escalation notices addressed to
 *    them and speed-to-lead settings that name them.
 *  - `crmLeadCapacityPools`: per client, how many pending leads count against
 *    their capacity.
 *  - `crmBookingLinks`: booking links they own or created.
 * Leads, contacts and other members read `other-participant`. The erasure
 * tombstones the eraser writes are not exported. Read only.
 */
export async function exportCrmTaskAssignees(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const isThem = (id: string): boolean => forms.has(id);
  const contactMerges = (await mergeEvents.listForTenantIndexed(tenantId))
    .filter((ev) => ev.tenantId === tenantId && ((ev.actor !== undefined && forms.has(ev.actor)) || ownerFilledBy(ev, isThem)))
    .sort((a, b) => a.mergeEventId.localeCompare(b.mergeEventId))
    .map((ev) => ({ mergeEventId: ev.mergeEventId, survivorId: 'other-participant', sourceId: 'other-participant', actor: ev.actor !== undefined && forms.has(ev.actor) ? ev.actor : 'other-participant', ...(ownerFilledBy(ev, isThem) ? { madeYouOwner: true } : {}), ...(ev.unmergedAt ? { unmergedAt: ev.unmergedAt } : {}) }));
  const models = await modelAttributionFor(tenantId, subjectKey);
  const sla = await slaSettingsSubjectsFor(tenantId, subjectKey);
  const sections: Record<string, readonly unknown[]> = {
    crmTasks: await tasksNaming(tenantId, isThem),
    crmCompanyMerges: await companyMergesBy(tenantId, isThem),
    crmContactMerges: contactMerges,
    crmContactsOwned: await contactsOwnedBy(tenantId, isThem),
    crmDealsOwned: await dealsOwnedBy(tenantId, isThem),
    crmDealStageMoves: await stageMovesBy(tenantId, isThem),
    crmSegmentsCreated: await segmentsCreatedBy(tenantId, isThem),
    crmSenderResumes: await senderResumesBy(tenantId, isThem),
    crmSmsSenderBindings: await smsSendersBoundBy(tenantId, isThem),
    crmLeadModelVersions: models.saved,
    crmLeadModelActivations: models.activated,
    crmLeadAssignments: await leadAttributionFor(tenantId, subjectKey),
    crmLeadRoutingPolicies: await routingPolicySubjectsFor(tenantId, subjectKey),
    crmLeadSlaNotices: sla.notices,
    crmLeadSlaSettings: sla.settings,
    crmLeadCapacityPools: await leadRoutingOwnerPoolsFor(tenantId, subjectKey),
    crmBookingLinks: await bookingLinksNaming(tenantId, forms),
  };
  return Object.fromEntries(Object.entries(sections).filter(([, rows]) => rows.length > 0));
}

export function registerCrmErasure(): void {
  onCrmRecordDeleted('crm-lead-intelligence', async (event) => {
    if (event.entity === 'contact') await closeLeadBinding(event.tenantId, event.recordId);
  });
  registerSubjectEraser(eraseCrmSubject);
  registerSubjectExporter(exportCrmSubject, { mirrors: ['eraseCrmSubject'] });
  registerSubjectKeyResolver(resolveCrmSubjectKeys);
  registerSubjectEraser(eraseCrmTaskAssignees);
  registerSubjectExporter(exportCrmTaskAssignees, { mirrors: ['eraseCrmTaskAssignees'] }); // ADR 1170 P2
  // Not declared PII: a member subject is an opaque id (this module's own rule
  // above), and declaring it would reclassify the whole `crm:task` store. The
  // DSAR still reaches it through the eraser.
  onMemberAuthorityLost('crm-task-assignee', async (lost) => {
    if (lost.reason !== 'removed' || lost.orgId !== lost.tenantId) return 0;
    return clearTaskAssignee(lost.tenantId, (a) => a === lost.subject, true);
  });

  // Field-level declarations for the stores this module erases, following the
  // repo's existing reasoning: declare the person-identifying values and the free
  // text that may name people; do NOT declare opaque ids (`contactId`,
  // `signerId`), which the comments feature already settled as not-PII.
  // `crm.contact` is declared by `contactsService` itself and is not repeated.
  declarePiiFields('crm:booking', ['inviteeName', 'inviteeEmail', 'inviteeNote', 'cancelReason']);
  declarePiiFields('crm:sign-request', ['signers', 'requestedBy']);
  declarePiiFields('crm:signature-record', ['typedName']);
  declarePiiFields('crm:suppression', ['email', 'note', 'unsubscribedNote']);
  // CHAN-F19 — the PII is in the row KEY (the address segment), and `key` is a generic
  // field name, so it is NOT masked globally by name.
  declarePiiFields('crm:sender-health-seen', ['key'], { maskGloballyByFieldName: false });
  // CHAN-F19 follow-up B — a booking link's owner and creator, and its slug (typed by the
  // owner, so it can carry their name). `eraseBookingLinkSubject` handles both stores.
  declarePiiFields('crm:booking-link', ['ownerUserId', 'createdBy'], { maskGloballyByFieldName: false });
  declarePiiFields('crm:booking-link-slug', ['slug'], { maskGloballyByFieldName: false });
  declarePiiFields('crm:merge-event', ['filledFields', 'absorbedIdentifiers', 'survivorHeldIdentifiers']);
  declarePiiFields('cdp:contact-ident', ['value']);
  declarePiiFields('crm:lead-model', ['createdBy']);
  declarePiiFields('crm:lead-model-active', ['activatedBy']);
  declarePiiFields('crm:lead-sla-settings', ['agencyLead', 'updatedBy']);
  // ADR 0627 D6 — the claim's `claimId` KEY embeds the normalized address.
  // `maskGloballyByFieldName:false` — `claimId` is a generic name (`crm:companykeyclaim`
  // and `crm:dealkeyclaim` carry non-PII claimIds); only THIS entity's is masked.
  declarePiiFields('crm:contactkeyclaim', ['claimId'], { maskGloballyByFieldName: false });
  // A timeline activity's `body` is author free text that may name or quote
  // people — the same case `comments` declares its `body` for. It is declared
  // (so log masking and retention see it) but NOT erased: an activity is the
  // org's record of an interaction, and blanket-redacting a tenant's timeline
  // to remove one person's name is the disproportionate move `documents`
  // reasoned its way out of. Stated here rather than left implicit.
  declarePiiFields('crm:activity', ['body']);
  // Census wave E — member ids on workspace records (`eraseCrmTaskAssignees` tombstones
  // each), and a routing policy's author and named reps (`eraseRoutingPolicySubjects`).
  // `rules` carries `pool[]` and `named`, which hold member ids.
  declarePiiFields('crm:company-merge-event', ['actor'], { maskGloballyByFieldName: false });
  declarePiiFields('crm:sender-state', ['resumedBy'], { maskGloballyByFieldName: false });
  declarePiiFields('crm:sms-sender', ['boundBy'], { maskGloballyByFieldName: false });
  declarePiiFields('crm:stagehistory', ['actor'], { maskGloballyByFieldName: false });
  declarePiiFields('crm:lead-routing', ['createdBy', 'rules'], { maskGloballyByFieldName: false });
}
