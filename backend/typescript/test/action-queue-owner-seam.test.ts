/**
 * Core-shrink S10 (ADR 1241 P5) — the host action queue's approval-owner seam.
 *
 * The queue used to call the assistant's `ensureAssistantAgent` for EVERY kind,
 * so a service-desk reply could not be drafted in a build without the assistant.
 * The owner now arrives through `host/actionQueue/owner.ts`: the assistant owns
 * every kind (attribution unchanged), and the service desk registers a FALLBACK
 * owner for `servicedesk.reply` only.
 *
 * Red when:
 *  1. with the assistant in the build, a support reply stops being attributed to
 *     the assistant's capability agent (the seam changed behaviour);
 *  2. without the assistant, a support reply is refused, unowned, or cannot be
 *     decided and executed (the service desk would break when the assistant
 *     leaves core);
 *  3. without the assistant, the service desk's fallback starts owning a kind
 *     that is not its own (a fallback that widens is an attribution leak);
 *  4. a fallback is consulted while a real owner covers the kind.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createTicket, getTicket } from '../src/features/service-desk/tickets.js';
import { enqueueActionWithApproval, decideActionViaApproval, contentHashOf } from '../src/host/actionQueue/approval.js';
import { getPendingAction } from '../src/host/actionQueue/store.js';
import { actionApprovalOwnerFor, registerActionApprovalOwner, __unregisterActionApprovalOwner } from '../src/host/actionQueue/owner.js';
import { getApproval } from '../src/host/approvalService.js';
import { ensureAssistantAgent, findAssistantAgent } from '../src/features/assistant/capability.js';
import { SERVICE_DESK_REPLY_OWNER_PERSONA } from '../src/features/service-desk/replyAction.js';

let n = 0;
const tenant = (): string => `org:owner-seam-${Date.now()}-${n++}`;

async function ticketIn(tenantId: string): Promise<string> {
  const { ticket } = await createTicket({ tenantId, orgId: `${tenantId}:org`, subject: 'Where is my order', channel: 'manual', createdBy: 'system' });
  return ticket.ticketId;
}

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  const sd = getToggleDefault('service-desk');
  if (sd) await saveConfig({ ...sd, status: 'on' }, 'test');
});

describe('the approval-owner seam', () => {
  it('1. with the assistant in the build, it owns every kind, support replies included', async () => {
    expect(actionApprovalOwnerFor('servicedesk.reply')).toBe('assistant');
    expect(actionApprovalOwnerFor('email.send')).toBe('assistant');
    const tenantId = tenant();
    const ticketId = await ticketIn(tenantId);
    const action = await enqueueActionWithApproval(tenantId, { kind: 'servicedesk.reply', payload: { ticketId }, draft: 'It ships tomorrow.' });
    const approval = await getApproval(action.approvalId!);
    const agent = await findAssistantAgent(tenantId);
    expect(agent, 'the enqueue bootstrapped the assistant agent').not.toBeNull();
    expect(approval!.rosterId).toBe(agent!.rosterId);
    expect(approval!.rosterId).not.toBe('');
  });

  describe('without the assistant', () => {
    beforeAll(() => {
      expect(__unregisterActionApprovalOwner('assistant'), 'the assistant registered itself as an owner').toBe(true);
    });
    // Case order is not guaranteed (--sequence.shuffle): case 4 re-registers the
    // assistant, so each case re-establishes "without the assistant" itself, and the
    // block puts the assistant back for case 1 if that runs after it.
    beforeEach(() => { __unregisterActionApprovalOwner('assistant'); });
    afterAll(() => { registerActionApprovalOwner('assistant', (tenantId) => ensureAssistantAgent(tenantId)); });

    it('2. a support reply is still owned (by the service desk), drafted and decidable', async () => {
      expect(actionApprovalOwnerFor('servicedesk.reply')).toBe('service-desk');
      const tenantId = tenant();
      const ticketId = await ticketIn(tenantId);
      const action = await enqueueActionWithApproval(tenantId, { kind: 'servicedesk.reply', payload: { ticketId }, draft: 'Your refund is on its way.' });
      expect(action.status).toBe('pending');
      const approval = await getApproval(action.approvalId!);
      expect(approval).toMatchObject({ kind: 'assistant-action', actionId: action.actionId, rosterId: '', persona: SERVICE_DESK_REPLY_OWNER_PERSONA, status: 'pending' });
      expect(await findAssistantAgent(tenantId), 'no assistant agent was bootstrapped').toBeNull();

      const decided = await decideActionViaApproval(tenantId, action.approvalId!, 'approved', {
        decidedByUserId: 'approver-1',
        expectedContentHash: contentHashOf(action),
        decider: { spellings: ['approver-1'], isOperator: true },
      });
      expect(decided?.changed).toBe(true);
      // The service desk's executor ran: the reply is on the ticket thread and the
      // action reached a terminal send state (never left at `approved`).
      const after = await getPendingAction(tenantId, action.actionId);
      expect(['sent', 'failed']).toContain(after!.status);
      const t = await getTicket(tenantId, ticketId);
      expect(t!.messages.some((m) => m.messageId === `reply:${action.actionId}`)).toBe(true);
    });

    it('3. the fallback owns ONLY the service desk kind', async () => {
      expect(actionApprovalOwnerFor('email.send')).toBeNull();
      await expect(enqueueActionWithApproval(tenant(), { kind: 'email.send', payload: { to: ['a@example.com'] }, draft: 'hi' }))
        .rejects.toMatchObject({ code: 'conflict', httpStatus: 409 });
    });

    it('4. a registered owner wins over the fallback again', async () => {
      registerActionApprovalOwner('assistant', (tenantId) => ensureAssistantAgent(tenantId));
      expect(actionApprovalOwnerFor('servicedesk.reply')).toBe('assistant');
    });
  });
});
