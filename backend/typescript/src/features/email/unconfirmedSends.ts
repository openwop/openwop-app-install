/**
 * ADR 1266 D6 (Campaign Studio LIF-06, P4) — what a person can do about an email the
 * provider never confirmed, once the reconcile sweep held it.
 *
 * - **Send again** releases it like the sweep does (the ledger row becomes `retry`, the
 *   campaign goes back to `sending`). The next pass sends it: "Continue sending", or the
 *   next batch of a schedule still running. It stays `retried`, so a timeout on this
 *   send is held again, never released by the sweep.
 * - **Drop** records the person as not sent, for good, in this send.
 *
 * Both act only on a `held` person, need `workspace:write` on the campaign's org (the
 * route), and are audited. Drop tells nobody else: the audit chain and the person who
 * pressed it (the ADR's proposal, adopted in P4).
 *
 * The org's admins and the campaign's author are told once per campaign send, when its
 * first person is held (`tellFirstHold`, called by the sweep).
 */
import { OpenwopError } from '../../types.js';
import { appendAudit } from '../../host/auditChainService.js';
import { resolveEffectiveAccess } from '../../host/accessControlService.js';
import { getNotificationEmitter } from '../../notifications/emitter.js';
import { ERASED_USER_REF } from '../../host/subjectErasureRedaction.js';
import { dropHeldSend, priorSend, releaseHeldForResend } from '../../host/emailSentLedger.js';
import { createLogger } from '../../observability/logger.js';
import { listUnconfirmedPeople, markCampaignSendDropped, reopenCampaignSendForRetry } from './emailService.js';

const log = createLogger('email.unconfirmedSends');

/** The held person `contactId` in this campaign's current send, or a 404/409. */
async function heldPerson(tenantId: string, orgId: string, campaignId: string, contactId: string): Promise<{ ledgerKey: string }> {
  const people = await listUnconfirmedPeople(tenantId, orgId, campaignId);
  if (!people) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId });
  const person = people.find((p) => p.contactId === contactId);
  if (!person) throw new OpenwopError('not_found', 'This person has no unconfirmed email in this send.', 404, { campaignId, contactId });
  if (person.state !== 'held') {
    throw new OpenwopError('conflict', 'Only a held email can be sent again or dropped; this one is still being checked with the provider.', 409, { campaignId, contactId, reason: `unconfirmed_${person.state}` });
  }
  const row = await priorSend(person.ledgerKey);
  if (!row || row.state !== 'held' || row.dropped) {
    throw new OpenwopError('conflict', 'This email is no longer held.', 409, { campaignId, contactId, reason: 'unconfirmed_not_held' });
  }
  return { ledgerKey: person.ledgerKey };
}

async function audit(tenantId: string, kind: 'send-again' | 'drop', payload: Record<string, unknown>): Promise<void> {
  // The audit write is the record of a person's decision: a failure to write it fails
  // the request after the change, and is logged, rather than being dropped silently.
  try { await appendAudit(tenantId, `email.unconfirmed.${kind}`, payload); } catch (e) {
    log.warn('email_unconfirmed_audit_failed', { kind, error: e instanceof Error ? e.message : String(e) });
    throw e;
  }
}

/** Send again: release the held email for one more send. */
export async function sendHeldAgain(tenantId: string, orgId: string, campaignId: string, contactId: string, actor: string): Promise<void> {
  const { ledgerKey } = await heldPerson(tenantId, orgId, campaignId, contactId);
  if (!(await releaseHeldForResend(ledgerKey))) throw new OpenwopError('conflict', 'This email is no longer held.', 409, { campaignId, contactId, reason: 'unconfirmed_not_held' });
  await reopenCampaignSendForRetry(tenantId, ledgerKey);
  await audit(tenantId, 'send-again', { orgId, campaignId, contactId, actor });
}

/** Drop: record the held email as not sent, for good. */
export async function dropHeld(tenantId: string, orgId: string, campaignId: string, contactId: string, actor: string): Promise<void> {
  const { ledgerKey } = await heldPerson(tenantId, orgId, campaignId, contactId);
  if (!(await dropHeldSend(ledgerKey))) throw new OpenwopError('conflict', 'This email is no longer held.', 409, { campaignId, contactId, reason: 'unconfirmed_not_held' });
  await markCampaignSendDropped(tenantId, ledgerKey);
  await audit(tenantId, 'drop', { orgId, campaignId, contactId, actor });
}

/** The sweep held the first person of a campaign send: tell its author and the org's
 *  admins, once. A courtesy; a failure is logged, never thrown into the sweep. */
export async function tellFirstHold(tenantId: string, orgId: string, campaignId: string, createdBy: string): Promise<void> {
  const people = new Set<string>([createdBy]);
  try {
    const { listMembers } = await import('../../host/accessControlService.js');
    for (const m of await listMembers(tenantId, orgId)) if ((m.roles.includes('admin') || m.roles.includes('owner')) && m.subject) people.add(m.subject);
  } catch { /* the admins are a courtesy; the author is still told */ }
  for (const person of people) {
    if (!person || person === ERASED_USER_REF) continue;
    try {
      const access = await resolveEffectiveAccess(tenantId, { subject: person, orgId });
      if (!access.scopes.includes('workspace:read')) continue;
      await getNotificationEmitter().emit({
        tenantId, recipientUserId: person, type: 'email.unconfirmed', priority: 'normal',
        title: 'Some emails could not be confirmed',
        message: 'The email provider did not confirm some emails of a campaign, and could not show whether they were sent. They are held: open the campaign to send them again or drop them.',
        actionUrl: `/email?org=${encodeURIComponent(orgId)}`, metadata: { campaignId },
      });
    } catch (e) {
      log.warn('email_unconfirmed_notify_failed', { tenantId, campaignId, error: e instanceof Error ? e.message : String(e) });
    }
  }
}
