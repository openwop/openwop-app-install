/**
 * A "no" outlives the contact it was recorded on.
 *
 * Consent is keyed by contact id. Deleting a contact and importing the same address again
 * makes a new id with no record, so a refusal kept only in consent was lost. Changing or
 * removing one of its addresses, and moving it to another client, lose it the same way.
 * Before any of those, its refusals are written to the records that are keyed by address:
 *  - email and SMS: an `unsubscribed` row in `crm:suppression`, the list an erasure already
 *    keeps for the same reason (the address is what honours the refusal);
 *  - email topics: the topic opt-out, kept under the address (`consent/topicOptOuts.ts`).
 * Nothing else about the person is kept: no name, no contact id, no note.
 *
 * Scope follows an unsubscribe (ADR 1256 D7): a contact of a Campaign Studio client stops
 * that client, any other contact stops the workspace. A refusal is, for email, the channel's
 * own no, else a `marketing: false` that someone sent (`marketingRefusal`: the stored default is
 * no answer, and an old row that cannot say which adds no stop); for SMS (strict opt-in, where an umbrella decides nothing) only
 * an explicit no, plus each client they withdrew from.
 *
 * A write that fails stops the change: it can be tried again, a lost no cannot be recovered.
 * A full suppression list says so and what to do. An ERASURE request never comes through here:
 * it redacts the contact in place (`crm/erasure.ts`) and adds no row, so a full list cannot
 * hold it up. A merged-away contact writes nothing: its refusals and its address moved to the
 * survivor, who may have said yes since.
 */
import { campaignClientOf } from '../../host/campaignClients.js';
import { getConsent, marketingRefusal } from '../consent/consentService.js';
import { clientsWithdrawnFrom } from '../consent/clientChannelConsent.js';
import { keepTopicOptOutsForAddresses } from '../consent/topicOptOuts.js';
import { OpenwopError } from '../../types.js';
import type { Contact } from './contactsService.js';
import { addSuppression, CONTACT_CHANGED_ACTOR, CONTACT_DELETED_ACTOR, isKeptCopy, normalizeChannelAddress, removeSuppressionIf, suppressionBlock, SUPPRESSION_LIST_FULL, type SuppressionChannel } from './suppressionService.js';

/** Every address of the contact on a channel, normalized; an unusable value is left out. */
export function contactAddresses(contact: Pick<Contact, 'email' | 'identifiers'>, channel: SuppressionChannel): string[] {
  const type = channel === 'sms' ? 'phone' : 'email';
  const raw = (contact.identifiers ?? []).filter((i) => i.type === type).map((i) => i.value);
  if (channel === 'email' && contact.email) raw.push(contact.email);
  return [...new Set(raw.map((v) => normalizeChannelAddress(channel, v)).filter(Boolean))];
}

interface Leaving {
  /** The addresses this contact stops holding, per channel. */
  addresses: Record<SuppressionChannel, string[]>;
  actor: string;
  /** Keep only the withdrawal from this client (a move out of it). Absent: from every client. */
  onlyClient?: string;
}

async function keepRefusals(contact: Contact, { addresses, actor, onlyClient }: Leaving): Promise<void> {
  if (contact.mergedInto || (addresses.email.length === 0 && addresses.sms.length === 0)) return;
  const { tenantId, contactId } = contact;
  const said = await getConsent(tenantId, contactId);
  const client = contact.orgId && (await campaignClientOf(tenantId, contact.orgId)) ? { senderOrgId: contact.orgId } : {};
  const stop = async (channel: SuppressionChannel, scope: { senderOrgId?: string }): Promise<void> => {
    for (const address of addresses[channel]) {
      try {
        await addSuppression(tenantId, address, 'unsubscribed', actor, undefined, { channel, ...scope }, { keepOptOut: true });
      } catch (err) {
        if (!(err instanceof OpenwopError) || err.details?.reason !== SUPPRESSION_LIST_FULL) throw err;
        throw new OpenwopError('conflict', 'This contact asked not to be contacted, and the suppression list that would keep that answer is full. Release holds you no longer need, or raise OPENWOP_SUPPRESSION_MAX, then try again.', 409, { ...err.details });
      }
    }
  };
  if (said && marketingRefusal(said, 'email') === 'refused') await stop('email', client);
  if (said?.categories['marketing.sms'] === false) await stop('sms', client);
  for (const orgId of await clientsWithdrawnFrom(tenantId, contactId, 'sms')) {
    if (!onlyClient || orgId === onlyClient) await stop('sms', { senderOrgId: orgId });
  }
  await keepTopicOptOutsForAddresses(tenantId, contactId, addresses.email, actor);
}

/** Before a contact is deleted, by staff or by retention. */
export async function keepRefusalsOfDeleted(contact: Contact): Promise<void> {
  await keepRefusals(contact, { addresses: { email: contactAddresses(contact, 'email'), sms: contactAddresses(contact, 'sms') }, actor: CONTACT_DELETED_ACTOR });
}

/** Before an edit lands: for each address `prev` holds and `next` does not. */
export async function keepRefusalsOfDropped(prev: Contact, next: Contact): Promise<void> {
  const dropped = (channel: SuppressionChannel): string[] => {
    const still = new Set(contactAddresses(next, channel));
    return contactAddresses(prev, channel).filter((a) => !still.has(a));
  };
  await keepRefusals(prev, { addresses: { email: dropped('email'), sms: dropped('sms') }, actor: CONTACT_CHANGED_ACTOR });
}

/** Before a contact moves out of a client: that client was told no, and the contact that says
 *  so is leaving it. Deleting the contact later then stops both clients. Contacts of an org
 *  that is not a client, and not-assigned ones, write nothing: their no names no client, and a
 *  workspace-wide row would stop clients they may have said yes to. */
export async function keepRefusalsOfMoved(contact: Contact): Promise<void> {
  if (!contact.orgId || !(await campaignClientOf(contact.tenantId, contact.orgId))) return;
  await keepRefusals(contact, { addresses: { email: contactAddresses(contact, 'email'), sms: contactAddresses(contact, 'sms') }, actor: CONTACT_CHANGED_ACTOR, onlyClient: contact.orgId });
}

/**
 * What stands between a person's yes and one client's sender (no `orgId`: the workspace's), on
 * one channel. `'kept'`: only a copy of an earlier refusal, which their own yes ends: it lifts
 * the client's copy (`liftKeptRefusals`), and once recorded (`recordOwnYes`) a workspace-wide
 * copy no longer stops that sender. `'blocked'`: anything else (a bounce, a complaint, a hold, an unsubscribe,
 * or a list that could not be read), which a yes does not lift.
 */
export async function standingRefusal(tenantId: string, orgId: string | undefined, channel: SuppressionChannel, addresses: readonly string[]): Promise<'clear' | 'kept' | 'blocked'> {
  let kept = false;
  for (const address of addresses) {
    const row = await suppressionBlock(tenantId, { channel, address, ...(orgId ? { senderOrgId: orgId } : {}) });
    if (row === 'clear') continue;
    if (row === 'unreadable' || !isKeptCopy(row)) return 'blocked';
    kept = true;
  }
  return kept ? 'kept' : 'clear';
}

/**
 * The person said yes to this client on this channel, themselves (a preference page, a form's
 * opt-in box): the copy of their earlier no ends, for this client only. No `orgId`: they said it
 * on a fresh preference link of a sender that is no client, and the workspace-wide copy ends. A
 * form never does that: nobody checked who typed the address. Never called for a workflow's
 * write or a teammate's edit. `saidAt`: a refusal kept after the yes stands.
 */
export async function liftKeptRefusals(tenantId: string, orgId: string | undefined, channel: SuppressionChannel, addresses: readonly string[], saidAt?: string): Promise<void> {
  for (const address of addresses) {
    await removeSuppressionIf(tenantId, address, { channel, ...(orgId ? { senderOrgId: orgId } : {}) }, (r) => isKeptCopy(r) && (!saidAt || r.at <= saidAt));
  }
}

/**
 * The person turned a channel off for a sender that does not hold their contact (an old link):
 * that sender keeps the no, as a move out of it does. The contact
 * belongs to another client now, so its consent is not this link's to change. Email from an org
 * that is no client is the workspace's own, so that no is workspace-wide, and yields to a client
 * they said yes to themselves.
 */
export async function keepRefusalFor(tenantId: string, orgId: string, channel: SuppressionChannel, addresses: readonly string[]): Promise<void> {
  const scope = channel === 'sms' || (await campaignClientOf(tenantId, orgId)) ? { senderOrgId: orgId } : {};
  for (const address of addresses) await addSuppression(tenantId, address, 'unsubscribed', CONTACT_CHANGED_ACTOR, undefined, { channel, ...scope }, { keepOptOut: true });
}
