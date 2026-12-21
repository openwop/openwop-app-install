/**
 * One marketing message to several people, as one message each (ADR 0848 D7).
 *
 * Each person has their own opt-out link, so they cannot share a body. They do not share a
 * verdict either: someone who opted out is SKIPPED and reported, and everyone else is still
 * sent to. `planGroup` decides who is left (delivered people first, so a retry never asks
 * about them again); `sendGroup` sends to each through the adapter's ordinary single-person
 * path, which reads suppression and consent again immediately before that person's egress.
 * `emailAdapter.ts` is the one caller.
 */
import { createLogger } from '../observability/logger.js';
import { priorSend, recordSend } from './emailSentLedger.js';
import { consultRecipientEgressGuard, type RecipientEgressRefusal, type RecipientEgressVerdict } from './recipientEgressGuard.js';
import { recipientSendKey } from './marketingUnsubscribe.js';
import type { EmailSendArgs, EmailSendResult } from './emailAdapter.js';

const log = createLogger('host.marketingGroupSend');

/** The refusals that are about ONE person. Everything else (an unreadable store, no guard) is
 *  about the host, so it refuses the message: it is never read as "skip and carry on". */
const PERSONAL = ['email_recipient_suppressed', 'email_recipient_erased', 'email_recipient_no_consent'] as const satisfies readonly RecipientEgressRefusal[];
export type RecipientSkipReason = (typeof PERSONAL)[number];
const personalReason = (code: string | undefined): RecipientSkipReason | undefined => PERSONAL.find((p) => p === code);

/** A person the message did not go to, and why. `position` is their 1-based place among the
 *  message's people (to, then cc, then bcc, repeats removed): a result never carries an address. */
export interface RecipientSkip { position: number; reason: RecipientSkipReason }

interface Person { address: string; position: number }
export interface GroupPlan {
  pending: Person[];
  skipped: RecipientSkip[];
  /** A message id already delivered to someone in this group, when a retry finds one. */
  deliveredId?: string;
  /** People whose send is unconfirmed (ADR 1266 D2): never sent again, and the group cannot
   *  report "sent" while any remain. They do not block the people after them. */
  unconfirmed?: number;
  verdict: RecipientEgressVerdict;
}

/** Who still has to get this message. `key` is the whole message's ledger key. */
export async function planGroup(tenantId: string, key: string, people: readonly string[], orgId?: string): Promise<GroupPlan> {
  const plan: GroupPlan = { pending: [], skipped: [], verdict: { ok: true } };
  for (const [i, address] of people.entries()) {
    const person = { address, position: i + 1 };
    const prior = await priorSend(recipientSendKey(key, address));
    if (prior && prior.messageId !== '') { plan.deliveredId ??= prior.messageId; continue; }
    // Post-merge review of #7105 — a dropped connection now leaves a person unconfirmed. A
    // retry must reach everyone after them, not stop again at the same person.
    if (prior?.state === 'unknown') { plan.unconfirmed = (plan.unconfirmed ?? 0) + 1; continue; }
    const v = await consultRecipientEgressGuard({ channel: 'email', tenantId, addresses: [address.toLowerCase()], purpose: 'marketing', ...(orgId ? { orgId } : {}) });
    if (v.ok) { plan.pending.push(person); continue; }
    const reason = personalReason(v.code);
    if (!reason) return { ...plan, verdict: v };
    plan.skipped.push({ position: person.position, reason });
  }
  const first = plan.skipped[0];
  if (first && plan.pending.length === 0 && plan.deliveredId === undefined && !plan.unconfirmed) {
    plan.verdict = { ok: false, code: first.reason, refused: plan.skipped.length };
  }
  return plan;
}

/** Did this failure concern one message, so the next person may still be reached? The provider
 *  answered about this message (its own text, not one of our codes), or the SMTP server
 *  rejected it. Anything else (no connection, a timeout, a paused campaign, an unreadable
 *  store) would only repeat for everyone after them. */
function concernsOneMessage(out: EmailSendResult): boolean {
  const error = out.error ?? '';
  return out.rejected === true
    || (error !== '' && !/^[a-z_]+$/.test(error) && !error.startsWith('email_stream_missing'));
}

/** Send to everyone in the plan. People not reached keep no ledger row, so a retry reaches them. */
export async function sendGroup(input: {
  tenantId: string; provider: string; key: string; plan: GroupPlan; args: EmailSendArgs;
  signal?: AbortSignal;
  sendOne: (args: EmailSendArgs) => Promise<EmailSendResult>;
}): Promise<EmailSendResult> {
  const { tenantId, provider, key, plan } = input;
  const { cc: _cc, bcc: _bcc, listUnsubscribe: _shared, ...rest } = input.args;
  const base = key.slice(tenantId.length + 1); // the adapter adds the tenant prefix again
  const skipped = [...plan.skipped];
  let messageId = plan.deliveredId;
  let error: string | undefined;
  const inFlight: string[] = [];
  for (const { address, position } of plan.pending) {
    if (input.signal?.aborted) { error ??= 'email_send_cancelled'; break; }
    const out = await input.sendOne({ ...rest, to: address, provider, purpose: 'marketing', idempotencyKey: recipientSendKey(base, address) });
    if (out.sent) { messageId ??= out.messageId ?? ''; continue; }
    const reason = personalReason(out.error); // they opted out between the plan and their turn
    if (reason) { skipped.push({ position, reason }); continue; }
    if (out.error === 'email_send_in_flight') { inFlight.push(address); continue; }
    error ??= out.error ?? 'email_send_failed';
    if (!concernsOneMessage(out)) break;
  }
  // Another worker held these people's sends. By now it has usually finished, and two identical
  // sends that split the group between them must not both report a failure: look once more.
  for (const address of inFlight) {
    const other = await priorSend(recipientSendKey(key, address));
    if (other && other.messageId !== '') messageId ??= other.messageId;
    else error ??= 'email_send_in_flight';
  }
  if (skipped.length > 0) {
    log.info('email_recipients_skipped', { tenantId, skipped: skipped.length, reasons: [...new Set(skipped.map((s) => s.reason))] });
  }
  const report = skipped.length > 0 ? { skipped } : {};
  if (error === undefined && (plan.unconfirmed ?? 0) > 0) error = 'email_unconfirmed';
  if (error !== undefined) return { sent: false, provider, error, ...report };
  if (messageId === undefined) return { sent: false, provider, error: skipped[0]?.reason ?? 'email_send_failed', ...report };
  // An empty id means "in flight" in the ledger, and SendGrid may accept without one.
  await recordSend({ key, tenantId, provider, messageId: messageId || 'split', createdAt: new Date().toISOString(), ...report });
  return { sent: true, provider, messageId, ...report };
}
