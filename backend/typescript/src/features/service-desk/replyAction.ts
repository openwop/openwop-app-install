/**
 * The service desk's kind on the host action queue: `servicedesk.reply`, a
 * drafted support reply waiting on human approval (ADR 0422 P3, ADR 0878).
 *
 * Core-shrink S10 (ADR 1241 P5) — both halves used to live inside the assistant
 * feature (`actionApproval.orgOfAction` and the `servicedesk.reply` branch of
 * `actionExecution.executeApprovedAction`), each reaching back into this feature
 * with a dynamic import: a core↔support cycle (SYNTHESIS #43). The queue is host
 * now, so the service desk registers its own kind there. Behaviour identical.
 */

import type { StartRunDeps } from '../../host/runStarter.js';
import { decidePendingAction, type PendingAction } from '../../host/actionQueue/store.js';
import { registerActionOrgResolver } from '../../host/actionQueue/approval.js';
import { notifyActionFailed, registerActionExecutor } from '../../host/actionQueue/execution.js';
import { registerActionApprovalOwner } from '../../host/actionQueue/owner.js';
import { registerActionEditRule } from '../../host/actionQueue/editRules.js';
import { sanitizeFreeText } from '../../byok/textRedaction.js';
import { createLogger } from '../../observability/logger.js';

// The logger the reply execution logged under while it lived in the assistant.
const log = createLogger('features.assistant.execution');

/**
 * ADR 0878 D6 — a `servicedesk.reply` belongs to its TICKET's org, re-read here —
 * never `payload.orgId` (tool-written) — so a row enqueued before `orgId` existed
 * is judged the same way. A ticket that no longer exists returns undefined, and
 * the queue falls back to the row's stamp.
 */
async function ticketOrgOf(tenantId: string, action: Pick<PendingAction, 'payload'>): Promise<string | undefined> {
  const id = (action.payload as { ticketId?: unknown }).ticketId;
  if (typeof id === 'string' && id) {
    const { getTicket } = await import('./tickets.js');
    const t = await getTicket(tenantId, id);
    if (t) return t.orgId;
  }
  return undefined;
}

async function executeServiceDeskReply(_deps: StartRunDeps, tenantId: string, action: PendingAction, decidedByUserId?: string): Promise<string | null> {
  // ADR 0422 P3 — the approved support reply: append the OUTBOUND message to
  // the ticket thread (idempotent by actionId) and emit the reply-approved
  // host event; CHANNEL DELIVERY composes via the operator's event→workflow
  // binding (openwop-app.servicedesk.ticket-reply-approved → e.g. the whatsapp send
  // node) — the executor stays decoupled from channel adapters, and the send
  // itself runs on a recorded governed run.
  // CORRECTED (ADR 0878 D3): no such binding could ever be written — the event
  // carries `{ ticketId, actionId }` and the ticket stored no address — so every
  // approved reply stopped at the thread. Delivery is now the service desk's own
  // (`deliverOutbound`); the event stays for automation only.
  try {
    const { appendMessageResult, getTicket, userAuthorRef } = await import('./tickets.js');
    const { deliverOutbound, listDeliveries } = await import('./delivery.js');
    const p = action.payload as { ticketId?: unknown };
    const ticketId = typeof p.ticketId === 'string' ? p.ticketId : '';
    if (!ticketId) throw new Error('servicedesk.reply payload missing ticketId');
    // ADR 0878 D6 — the decide gate verified the decider in the TICKET's org; a
    // ticket that has since gone is not resurrected, and a stamped org that no
    // longer matches the ticket is refused (the payload is immutable, so this is
    // the backstop, not the gate).
    const ticket = await getTicket(tenantId, ticketId);
    if (!ticket) throw new Error('servicedesk.reply ticket not found');
    if (action.orgId && action.orgId !== ticket.orgId) throw new Error('servicedesk.reply ticket is not in the action\'s org');
    const messageId = `reply:${action.actionId}`;
    const { appended } = await appendMessageResult(tenantId, ticketId, {
      messageId,
      body: sanitizeFreeText(action.draft),
      author: decidedByUserId ? userAuthorRef(decidedByUserId) : 'agent:service-desk',
      direction: 'outbound',
    });
    // ADR 0878 D3 — the approved reply is DELIVERED (it used to stop at the
    // thread). Only on the append that wrote it: a re-execution reads the
    // recorded result instead of sending again.
    const delivery = appended
      ? await deliverOutbound({ tenantId, ticketId, messageId, ...(decidedByUserId ? { actor: decidedByUserId } : {}) })
      : (await listDeliveries(tenantId, ticketId))[messageId];
    const { emitHostEvent } = await import('../../host/hostEventDispatcher.js');
    void emitHostEvent({ type: 'openwop-app.servicedesk.ticket-reply-approved', tenantId, payload: { ticketId, actionId: action.actionId } });
    // UX_UPGRADE-assistant R2 (AST2-B2) — `decidePendingAction`, NOT
    // `setPendingActionExecution`. The latter writes `executionRunId` and
    // never touches `status`, so this branch used to leave the row at
    // `approved` forever while stamping the STRING 'sent' into the run-id
    // field. Three lies followed from one wrong setter: a failed reply read
    // as a clean approval (health counted `sent:0, failed:0`; the model's
    // `list-pending-actions` said `approved`, which its prompt reads as
    // en-route); the caller's truthy return made `attachRunId` write
    // `runId:'sent'` onto the approval, so `/reviews` rendered a pointer to a
    // run that does not exist; and the happy path never reached `sent`
    // either. The `nudge` branch below has always done this correctly — this
    // one simply never matched it.
    //
    // ADR 0878 grade-code SD2CD-1 — and `sent` only when the customer can actually
    // see it. The first cut stamped `sent` whatever delivery did, so a reply refused
    // for consent (the usual WhatsApp result) read as sent on the action, in health,
    // and to the model. The reply is on the thread either way; what failed is the
    // send, and the approver is told so (the inbox toast promises exactly that).
    const reached = !delivery || delivery.state === 'sent' || delivery.state === 'visible' || delivery.state === 'pending';
    if (!reached) {
      await decidePendingAction(tenantId, action.actionId, { status: 'failed' });
      await notifyActionFailed(tenantId, action, decidedByUserId, {
        reason: `the reply is on the ticket but was not sent to the customer${delivery?.message ? `: ${delivery.message}` : ''}`,
      });
      return null;
    }
    await decidePendingAction(tenantId, action.actionId, { status: 'sent' });
    return null;
  } catch (err) {
    await decidePendingAction(tenantId, action.actionId, { status: 'failed' });
    log.warn('servicedesk reply execution failed', { actionId: action.actionId, error: err instanceof Error ? err.message : String(err) });
    // AST-UX-1 — the approver hears about it. No run exists on this branch,
    // so the receipt carries no link (see `notifyActionFailed`).
    await notifyActionFailed(tenantId, action, decidedByUserId, { reason: 'the reply could not be appended to the ticket' });
    return null;
  }
}

/**
 * The persona a support-reply approval carries when no agent owns it. Not a
 * roster agent: the approval shows in the inbox (and the ticket org's deciders
 * are notified) but in no agent's "Waiting on me" lane.
 */
export const SERVICE_DESK_REPLY_OWNER_PERSONA = 'Service desk';

/** Boot: register the reply kind's org resolver, executor and fallback owner on
 *  the host queue. */
export function registerServiceDeskReplyAction(): void {
  registerActionOrgResolver('servicedesk.reply', ticketOrgOf);
  registerActionExecutor('servicedesk.reply', executeServiceDeskReply);
  // ADR 0878 D6 — a reply's target ticket is fixed at draft time; the draft text is
  // editable. The host edit route reads this rule (core-shrink, ADR 1241).
  registerActionEditRule('servicedesk.reply', { payloadLocked: 'A support reply\'s ticket cannot be changed — edit the reply text, or draft a new reply on the other ticket.' });
  // Core-shrink S10 — a support reply is owned by the assistant's capability
  // agent when the assistant is in the build (it owns every kind, so nothing
  // changes there). Without it, this fallback keeps the reply drafted, owned and
  // decidable instead of refusing with "no agent owns this kind".
  registerActionApprovalOwner(
    'service-desk',
    async () => ({ rosterId: '', persona: SERVICE_DESK_REPLY_OWNER_PERSONA }),
    { kinds: ['servicedesk.reply'], fallback: true },
  );
}
