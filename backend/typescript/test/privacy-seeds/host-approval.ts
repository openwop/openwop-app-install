/** ADR 1227 P1 — host approval stores: an approval the subject decided with a
 *  note, a delegation from them, the tenant SLA ladder they last edited, their
 *  Teams and email delivery choices, a review vote, and an auto-approve policy
 *  they turned on. */
import { createApproval, resolveApproval } from '../../src/host/approvalService.js';
import { createDelegation } from '../../src/host/approvalDelegations.js';
import { setApprovalSlaPolicy } from '../../src/host/approvalSla.js';
import { setTeamsDeliveryPref } from '../../src/host/teamsApprovalDelivery.js';
import { appendDecision } from '../../src/host/reviewDecisionLedger.js';
import { setEmailApprovalPref } from '../../src/host/emailApprovalDelivery.js';
import { setProposalAutoApprovePolicy } from '../../src/host/workflowProposalPolicy.js';
import { canary, subjectEvidence, type PrivacySeed } from './kit.js';

export const hostApprovalSeed: PrivacySeed = {
  id: 'host-approval',
  owner: 'host',
  covers: ['approval', 'review:decision'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    const a = await createApproval({
      tenantId, rosterId: 'host:prv5-agent', persona: 'PRV-5 agent', workflowId: 'wf.prv5', proposal: 'Send the weekly report',
    });
    // The decider's note is theirs: the eraser redacts `decidedBy` and `note`.
    const r = await resolveApproval(a.approvalId, { status: 'rejected', decidedBy: userId, note: `not this week ${ctx.canary('approval')}` });
    if (!r?.changed) throw new Error('seed approval: not resolved');
    await appendDecision({
      gateId: a.approvalId, tenantId, reviewerRef: userId, outcome: 'rejected',
      reason: `numbers look off ${ctx.canary('review:decision')}`, decidedAt: new Date().toISOString(),
    });
    return [canary(ctx, 'approval'), canary(ctx, 'review:decision')];
  },
};

export const hostApprovalDelegationSeed: PrivacySeed = {
  id: 'host-approval-delegation',
  owner: 'host',
  covers: ['approval:delegation'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    const now = Date.now();
    await createDelegation({
      tenantId, fromSubject: userId, toSubject: `user:prv5-delegate-${ctx.probe('delegate')}`,
      startsAt: new Date(now).toISOString(), endsAt: new Date(now + 7 * 86_400_000).toISOString(),
      reason: `on leave ${ctx.canary('approval:delegation')}`, createdBy: userId,
    });
    return [canary(ctx, 'approval:delegation')];
  },
};

/** `tenant-only` (one row per tenant): its evidence survives the subject erasure
 *  and goes at teardown. The row has no id or free-text field a probe could sit
 *  in, so the canary is carried in `updatedBy`, its one PII field. */
export const hostApprovalSlaSeed: PrivacySeed = {
  id: 'host-approval-sla',
  owner: 'host',
  covers: ['approval:sla-policy'],
  async run(ctx) {
    await setApprovalSlaPolicy({ tenantId: ctx.subject.tenantId, enabled: true, remindAfterMs: 3_600_000, updatedBy: ctx.canary('approval:sla-policy') });
    return [canary(ctx, 'approval:sla-policy')];
  },
};

export const hostApprovalDeliverySeed: PrivacySeed = {
  id: 'host-approval-delivery',
  owner: 'host',
  covers: ['approval:teams-delivery', 'notify:email-approval-pref'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    await setTeamsDeliveryPref({ tenantId, userId, connectionId: ctx.probe('teams-connection'), chatId: ctx.canary('approval:teams-delivery') });
    // The address the person typed for approval mail (a work alias), not the sign-in email.
    await setEmailApprovalPref({ tenantId, userId, email: `${ctx.canary('notify:email-approval-pref')}@alias.privacy.test`, enabled: true });
    return [canary(ctx, 'approval:teams-delivery'), canary(ctx, 'notify:email-approval-pref')];
  },
};

export const hostProposalPolicySeed: PrivacySeed = {
  id: 'host-proposal-policy',
  owner: 'host',
  covers: ['workflow-proposal-autoapprove'],
  async run(ctx) {
    await setProposalAutoApprovePolicy({ tenantId: ctx.subject.tenantId, agentProfileId: ctx.probe('workflow-proposal-autoapprove'), createdBy: ctx.subject.userId });
    return [subjectEvidence(ctx, 'workflow-proposal-autoapprove')];
  },
};
