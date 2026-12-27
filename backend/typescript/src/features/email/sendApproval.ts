/**
 * ADR 0905 D3 — the `email-campaign-send` approval: submit, withdraw, and decide.
 *
 * Composes the ONE approval queue (`host/approvalService`, ADR 0025 §4) the way CMS
 * does (`features/cms/contentApproval.ts`, the reference consumer): the content is
 * versioned on the subject (the template version, P1), the version is pinned on the
 * row, there is one open row per campaign (a resubmit repins it), the row id is
 * deterministic and created by CAS, and the decide handler runs in CMS order:
 *
 *   IDOR → authority → subject re-read (`review_closed`) → pin check (`stale_review`)
 *   → separation of duties → CAS resolve → campaign transition (compensated).
 *
 * The send itself is gated in `emailService.sendCampaign` (the service every caller
 * goes through), from the campaign's mirrored `review` — this module only moves the
 * campaign between `draft`, `in_review` and `approved`.
 *
 * Who may approve: the org's admins (`host:members:manage`, the CMS bar), or a member
 * of the org's configured approver roles/groups (ADR 0075 refs, stamped on the row).
 * No new scope: a mintable `host:email:approve` would break the protocol-scope-only
 * custom-role invariant (ADR 0905 E1).
 */

import { createHash } from 'node:crypto';
import { OpenwopError } from '../../types.js';
import {
  createEmailSendApprovalOnce, getApproval, registerEmailSendApprovalHandler, reopenApproval, repinEmailSendApproval,
  resolveApproval, type PendingApproval,
} from '../../host/approvalService.js';
import { getOrg, hasDistinctScopeHolder, resolveEffectiveAccess } from '../../host/accessControlService.js';
import { isEligibleApprover, resolveEligibleApprovers } from '../../host/approverResolution.js';
import { selfApprovalRefusal, selfApprovalVerdict, type SelfApprovalVerdict } from '../../host/approvalSelfCheck.js';
import { actsOnlyForThem, type DeciderIdentity } from '../../host/approvalIdentity.js';
import { approvalRecipients } from '../../host/approvalAudience.js';
import { canonicalDecider } from '../../host/delegatedSubject.js';
import { getNotificationEmitter } from '../../notifications/emitter.js';
import { createLogger } from '../../observability/logger.js';
import { getSegment } from '../crm/segmentsService.js';
import {
  assertSendAllowed, emailApprovalGateOn, getCampaign, getEmailSettings, getTemplate, getTemplateVersion, liveApprovalPin, returnToDraft,
  marketingCampaignStop, campaignAudienceDetail, samePin, sendCampaign, updateCampaignRow, type Campaign, type CampaignApprovalPin,
} from './emailService.js';
import { makeBrokeredCampaignProvider } from './brokeredProvider.js';
import { hostExtStorage } from '../../host/hostExtPersistence.js';

const log = createLogger('email.sendApproval');
const ADMIN_SCOPE = 'host:members:manage';

/** Template contentHash alone cannot identify a sender/audience repin. */
export function emailSendReviewHash(review: NonNullable<PendingApproval['emailSend']>): string {
  return createHash('sha256').update(JSON.stringify([
    review.campaignId, review.templateId, review.templateVersion, review.contentHash,
    review.senderAddress, review.audienceHash, review.subject, review.body, review.format ?? 'text',
    // ADR 1154 D8 — appended only when set, so every earlier row's digest is unchanged.
    ...(review.sendOnApproval === true ? ['send-on-approval'] : []),
  ])).digest('hex');
}

/** The row's id for this campaign's review cycle. JSON, not a `:` join (ids contain
 *  `:`); `createdAt` because a deleted campaign re-created at one id restarts its cycle. */
export function sendReviewApprovalId(tenantId: string, campaign: Pick<Campaign, 'campaignId' | 'createdAt'>, cycle: number): string {
  const h = createHash('sha256').update(JSON.stringify([tenantId, campaign.campaignId, campaign.createdAt, cycle])).digest('hex');
  return `appr:email:${h.slice(0, 40)}`;
}

/** ADR 1256 P4 — the same audience the send will use (`campaignAudienceDetail`). */
async function estimateAudience(tenantId: string, campaign: Campaign): Promise<{ reached: number; leftOutNotAssigned: number } | undefined> {
  try {
    const a = await campaignAudienceDetail(tenantId, campaign);
    return { reached: a.reached.length, leftOutNotAssigned: a.leftOutNotAssigned };
  } catch { return undefined; } // an estimate is decoration; never block a submit on it
}

/** The approver reads this label (it is in the review digest). ADR 1256 P4: it
 *  also says when not-assigned contacts are left out, so the approver knows the
 *  audience is narrower than the stage or segment alone. */
async function audienceLabel(tenantId: string, campaign: Campaign, leftOutNotAssigned = 0): Promise<string> {
  const base = campaign.audience.segmentId
    ? `segment: ${(await getSegment(tenantId, campaign.audience.segmentId))?.name ?? campaign.audience.segmentId}`
    : campaign.audience.stage ? `stage: ${campaign.audience.stage}` : 'all contacts';
  return leftOutNotAssigned > 0
    ? `${base} (this client's contacts only; ${leftOutNotAssigned} not-assigned contact${leftOutNotAssigned === 1 ? '' : 's'} left out)`
    : base;
}

/**
 * Submit a campaign for send review (ADR 0905 D3). Allowed from `draft` (including
 * "changes requested") and from `sent` (a review for a RESEND); a campaign already
 * `in_review` is RE-PINNED to its current content (one open row per campaign).
 */
export async function submitForReview(
  tenantId: string, orgId: string, campaignId: string, submittedBy: string | undefined,
  causedBy?: string,
  opts: { sendOnApproval?: boolean } = {},
): Promise<{ campaign: Campaign; approval: PendingApproval }> {
  const campaign = await getCampaign(tenantId, orgId, campaignId);
  if (!campaign) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId });
  if (campaign.status === 'approved' || campaign.status === 'sending') {
    throw new OpenwopError('conflict', `This campaign is ${campaign.status}; it cannot be submitted for review now.`, 409, { reason: 'not_submittable', status: campaign.status, campaignId });
  }
  const pin = await liveApprovalPin(tenantId, orgId, campaign);
  if (!pin) throw new OpenwopError('validation_error', 'Campaign template not found.', 400, { templateId: campaign.templateId });
  if (!pin.senderAddress) {
    throw new OpenwopError('validation_error', 'Set the sender address before submitting a campaign for review — the approval covers who it is sent from.', 400, { field: 'senderAddress' });
  }
  const version = await getTemplateVersion(tenantId, orgId, campaign.templateId, pin.templateVersion);
  const tpl = await getTemplate(tenantId, orgId, campaign.templateId);
  if (!version || !tpl) throw new OpenwopError('validation_error', 'Campaign template not found.', 400, { templateId: campaign.templateId });
  const settings = await getEmailSettings(tenantId, orgId);
  const estimate = await estimateAudience(tenantId, campaign);
  const emailSend: NonNullable<PendingApproval['emailSend']> = {
    campaignId, templateId: tpl.templateId, templateVersion: pin.templateVersion, contentHash: pin.contentHash,
    senderAddress: pin.senderAddress, audienceHash: pin.audienceHash, audienceLabel: await audienceLabel(tenantId, campaign, estimate?.leftOutNotAssigned),
    templateName: tpl.name, subject: version.subject, body: version.body, ...(version.format ? { format: version.format } : {}),
    ...(opts.sendOnApproval === true ? { sendOnApproval: true as const } : {}),
  };
  const estimated = estimate?.reached;
  emailSend.reviewHash = emailSendReviewHash(emailSend);
  if (estimated !== undefined) emailSend.estimatedRecipients = estimated;
  const proposal = `Send email campaign "${tpl.name}" (${emailSend.audienceLabel}) from ${pin.senderAddress}${opts.sendOnApproval === true ? ' (approving sends it)' : ''}`;
  const refs = {
    ...(settings?.approverRoleRefs ? { approverRoleRefs: settings.approverRoleRefs } : {}),
    ...(settings?.approverGroupRefs ? { approverGroupRefs: settings.approverGroupRefs } : {}),
  };
  const submitters = submittedBy ? [submittedBy] : [];
  // Cause only narrows separation of duties. It is never an actor or recipient.
  const submitterCauses = !submittedBy && causedBy ? [causedBy] : [];

  // A resubmit while in review repins the open row and the mirrored pin.
  if (campaign.status === 'in_review' && campaign.review) {
    const repinned = await repinEmailSendApproval(campaign.review.approvalId, { emailSend, proposal, submitters, submitterCauses, ...refs });
    if (repinned) {
      const moved = await updateCampaignRow(tenantId, orgId, campaignId, (cur) =>
        cur.status === 'in_review' && cur.review?.approvalId === repinned.approvalId && cur.review.cycle === campaign.review!.cycle
          && samePin(cur.review.pin, campaign.review!.pin)
          ? { ...cur, review: { ...cur.review, pin, submittedAt: new Date().toISOString(), ...(submittedBy ? { submittedBy } : {}) } }
          : null);
      if (moved?.after.status === 'in_review' && moved.after.review?.approvalId === repinned.approvalId
        && moved.after.review.cycle === campaign.review.cycle && samePin(moved.after.review.pin, pin)) return { campaign: moved.after, approval: repinned };
    }
    throw new OpenwopError('conflict', 'The review changed during resubmission. Reload and submit again.', 409, { reason: 'concurrent_change', campaignId });
  }

  const base = (await getCampaign(tenantId, orgId, campaignId)) ?? campaign;
  const fromStatus: 'draft' | 'sent' = base.status === 'sent' ? 'sent' : 'draft';
  const cycle = (base.review?.cycle ?? 0) + 1;
  const approvalId = sendReviewApprovalId(tenantId, base, cycle);
  // Row FIRST (CAS on the deterministic id), campaign second: a campaign can then never
  // be `in_review` without its row. If the campaign moved meanwhile, the row is closed.
  let created = await createEmailSendApprovalOnce({ tenantId, orgId, approvalId, emailSend, proposal, submitters, submitterCauses, ...refs });
  if (!created.created) {
    const row = created.approval;
    const ours = row.kind === 'email-campaign-send' && row.tenantId === tenantId && row.emailSend?.campaignId === campaignId && row.status === 'pending';
    if (ours) {
      const repinned = await repinEmailSendApproval(row.approvalId, { emailSend, proposal, submitters, submitterCauses, ...refs });
      if (!repinned) throw new OpenwopError('conflict', 'The review changed during submission. Reload and submit again.', 409, { reason: 'concurrent_change', campaignId });
      created = { approval: repinned, created: false };
    } else {
      log.warn('email_review_id_taken', { tenantId, campaignId, approvalId, heldBy: row.kind, status: row.status });
      created = await createEmailSendApprovalOnce({ tenantId, orgId, approvalId: `appr:email:${createHash('sha256').update(`${approvalId}:${Date.now()}:${Math.random()}`).digest('hex').slice(0, 40)}`, emailSend, proposal, submitters, submitterCauses, ...refs });
    }
  }
  const approval = created.approval;
  const moved = await updateCampaignRow(tenantId, orgId, campaignId, (cur) =>
    (cur.status === 'draft' || cur.status === 'sent') && (cur.review?.cycle ?? 0) === cycle - 1
      ? { ...cur, status: 'in_review', review: { cycle, approvalId: approval.approvalId, pin, fromStatus, submittedAt: new Date().toISOString(), ...(submittedBy ? { submittedBy } : {}) } }
      : null).catch(async (error: unknown) => {
        // A lost acknowledgement can follow a committed mirror. Preserve it,
        // including a subsequent decision/send on that same review generation.
        const current = await getCampaign(tenantId, orgId, campaignId);
        if (current?.review?.approvalId === approval.approvalId && current.review.cycle === cycle && samePin(current.review.pin, pin)) {
          return { before: base, after: current };
        }
        if (created.created) await resolveApproval(approval.approvalId, { status: 'rejected', note: 'Closed automatically — submission mirror failed.', chainOutcome: 'superseded' }, approval);
        throw error;
      });
  if (!moved || !['in_review', 'approved', 'sending', 'sent'].includes(moved.after.status) || moved.after.review?.approvalId !== approval.approvalId
    || moved.after.review.cycle !== cycle || !samePin(moved.after.review.pin, pin)) {
    if (created.created) await resolveApproval(approval.approvalId, { status: 'rejected', note: 'Closed automatically — the campaign changed while it was being submitted.', chainOutcome: 'superseded' }, approval);
    throw new OpenwopError('conflict', 'The campaign changed while it was being submitted. Reload it and submit again.', 409, { reason: 'concurrent_change', campaignId });
  }
  if (moved.after.status === 'in_review') await notifyReviewRequested(approval, submittedBy);
  return { campaign: moved.after, approval };
}

/** Withdraw an open review: the campaign returns to `draft`, the row is closed. */
export async function withdrawReview(tenantId: string, orgId: string, campaignId: string): Promise<Campaign> {
  const campaign = await getCampaign(tenantId, orgId, campaignId);
  if (!campaign) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId });
  if ((campaign.status !== 'in_review' && campaign.status !== 'approved') || !campaign.review) {
    throw new OpenwopError('conflict', 'This campaign has no open review to withdraw.', 409, { reason: 'not_in_review', status: campaign.status, campaignId });
  }
  await returnToDraft(tenantId, orgId, campaignId, campaign.review.approvalId, 'Withdrawn by the submitter.');
  return (await getCampaign(tenantId, orgId, campaignId)) ?? campaign;
}

const refsOf = (a: PendingApproval): { approverGroupRefs?: string[]; approverRoleRefs?: string[] } => ({
  ...(a.policy?.approverGroupRefs ? { approverGroupRefs: a.policy.approverGroupRefs } : {}),
  ...(a.policy?.approverRoleRefs ? { approverRoleRefs: a.policy.approverRoleRefs } : {}),
});

async function isAdmin(tenantId: string, orgId: string, subject: string): Promise<boolean> {
  const access = await resolveEffectiveAccess(tenantId, { subject, orgId });
  return (access.scopes as readonly string[]).includes(ADMIN_SCOPE);
}

/** May `subject` decide this row? An org admin, or a member the row's refs name. */
async function mayDecide(tenantId: string, orgId: string, subject: string, approval: PendingApproval): Promise<boolean> {
  if (await isAdmin(tenantId, orgId, subject)) return true;
  return (await isEligibleApprover(subject, refsOf(approval), { tenantId, orgId })).eligible;
}

/** ADR 0905 D3 — separation of duties, while the gate is in force (with it OFF the
 *  submitter may simply send, so refusing would only push them to the bypass). */
export async function emailSelfApproval(tenantId: string, orgId: string, decider: DeciderIdentity, approval: PendingApproval): Promise<SelfApprovalVerdict> {
  if (approval.kind !== 'email-campaign-send' || approval.status !== 'pending') return 'allowed';
  if (!(await emailApprovalGateOn(tenantId))) return 'allowed';
  const submitters = [...(approval.submitters ?? []), ...(approval.submitterCauses ?? [])];
  // ADR 1355 — a delegate who may decide only by covering the submitter is not a second person.
  if (!(await isAdmin(tenantId, orgId, decider.ref))) {
    const via = (await isEligibleApprover(decider.ref, refsOf(approval), { tenantId, orgId })).viaPrincipals ?? [];
    if (await actsOnlyForThem(tenantId, via, submitters)) return 'other_approver';
  }
  return selfApprovalVerdict({
    tenantId, approvalId: approval.approvalId, decider, logTag: 'email_review', submitters,
    otherApproverExists: async (self, exclude) => {
      if (await hasDistinctScopeHolder(tenantId, ADMIN_SCOPE, self, { orgId, alsoExclude: exclude })) return true;
      const named = await resolveEligibleApprovers(refsOf(approval), { tenantId, orgId }, { includeDelegates: false });
      if (named.openGate) return false;
      const excluded = new Set([self, ...exclude]);
      for (const s of named.subjects) {
        const canon = await canonicalDecider(tenantId, s);
        if (!excluded.has(s) && (canon === null || !excluded.has(canon))) return true;
      }
      return false;
    },
  });
}

async function decideEmailSend(
  tenantId: string, approvalId: string, outcome: 'approved' | 'rejected', opts: { decider: DeciderIdentity | undefined; note?: string; expectedContentHash?: string },
): Promise<{ approval: PendingApproval; changed: boolean } | null> {
  const approval = await getApproval(approvalId);
  if (!approval || approval.tenantId !== tenantId || approval.kind !== 'email-campaign-send' || !approval.emailSend) return null;
  const orgId = approval.orgId ?? '';
  const campaignId = approval.emailSend.campaignId;
  const decidedBy = opts.decider?.ref;
  if (!opts.decider || !decidedBy) throw new OpenwopError('forbidden_scope', 'A signed-in member is required to decide an approval.', 403, {});

  // IDOR first: a cross-org/tenant row is a uniform not-found, never "exists but no".
  const org = await getOrg(orgId);
  if (!org || org.tenantId !== tenantId) return null;
  if (!(await mayDecide(tenantId, orgId, decidedBy, approval))) {
    throw new OpenwopError('forbidden_scope', 'Only an organization admin or a configured email approver can decide a campaign send.', 403, { requiredScope: ADMIN_SCOPE });
  }
  if (approval.status !== 'pending') return { approval, changed: false };

  // Subject re-read — the terminal backstop (CMS ADR 0593 D2): a review whose campaign
  // is gone, or no longer under THIS review, is closed with one chain entry and said so.
  const campaign = await getCampaign(tenantId, orgId, campaignId);
  if (!campaign || campaign.status !== 'in_review' || campaign.review?.approvalId !== approvalId) {
    const why = !campaign ? 'the campaign was deleted' : `the campaign is \`${campaign.status}\` and is no longer under this review`;
    await resolveApproval(approvalId, { status: 'rejected', note: `Closed automatically — ${why}.`, chainOutcome: 'superseded' }, approval);
    throw new OpenwopError('conflict', `This review was closed automatically: ${why}.`, 409, { reason: 'review_closed', campaignId });
  }

  if (outcome === 'approved') {
    if (!approval.emailSend.reviewHash || approval.emailSend.reviewHash !== emailSendReviewHash(approval.emailSend)
      || opts.expectedContentHash !== approval.emailSend.reviewHash) {
      throw new OpenwopError('conflict', 'This send review changed or was not displayed. Reload the review before approving.', 409, { reason: 'stale_review', campaignId });
    }
    // Approve what you see: the template version, sender and audience definition on the
    // row must still be what the campaign would send. Checked BEFORE the CAS, so a stale
    // review consumes nothing; the submitter resubmits. A REJECT is never blocked.
    const live = await liveApprovalPin(tenantId, orgId, campaign);
    const rowPin: CampaignApprovalPin = {
      templateId: approval.emailSend.templateId, templateVersion: approval.emailSend.templateVersion, contentHash: approval.emailSend.contentHash,
      senderAddress: approval.emailSend.senderAddress, audienceHash: approval.emailSend.audienceHash,
    };
    if (!samePin(live, rowPin) || !samePin(campaign.review.pin, rowPin)) {
      throw new OpenwopError('conflict', 'This campaign changed after it was submitted for review. Ask the submitter to submit it again.', 409, {
        reason: 'stale_review', approvedVersion: rowPin.templateVersion, currentVersion: live?.templateVersion,
      });
    }
    const verdict = await emailSelfApproval(tenantId, orgId, opts.decider, approval);
    if (verdict !== 'allowed') {
      log.info('email_review_self_approval_refused', { tenantId, approvalId });
      throw selfApprovalRefusal(verdict, 'You submitted this campaign for review, so someone else has to approve it.');
    }
  }

  const lock = await resolveApproval(approvalId, { status: outcome, decidedBy, ...(opts.note !== undefined ? { note: opts.note } : {}) }, approval);
  if (!lock) return null;
  if (!lock.changed) return { approval: lock.approval, changed: false };

  const now = new Date().toISOString();
  const isOurDecision = (row: Campaign | null): boolean => !!row?.review && row.review.approvalId === approvalId
    && row.review.cycle === campaign.review!.cycle && samePin(row.review.pin, campaign.review!.pin)
    && row.review.outcome === (outcome === 'approved' ? 'approved' : 'changes_requested')
    && row.review.decidedBy === decidedBy && row.review.decidedAt === now;
  const canReopen = (row: Campaign | null): boolean => row?.status === 'in_review'
    && row.review?.approvalId === approvalId && row.review.cycle === campaign.review!.cycle;
  const moved = await updateCampaignRow(tenantId, orgId, campaignId, (cur) =>
    cur.status === 'in_review' && cur.review?.approvalId === approvalId && cur.review.cycle === campaign.review!.cycle
      && samePin(cur.review.pin, campaign.review!.pin)
      ? {
          ...cur,
          status: outcome === 'approved' ? 'approved' : 'draft',
          review: { ...cur.review, outcome: outcome === 'approved' ? 'approved' : 'changes_requested', decidedBy, decidedAt: now, ...(opts.note ? { note: opts.note } : {}) },
        }
      : null).catch(async (error: unknown) => {
        const current = await getCampaign(tenantId, orgId, campaignId);
        if (isOurDecision(current)) return { before: campaign, after: current! };
        // An unreadable or already closed subject is ambiguous: retain the
        // resolved row rather than reviving a review after a committed effect.
        if (canReopen(current)) await reopenApproval(approvalId, lock.approval);
        throw error;
      });
  if (!moved || !isOurDecision(moved.after)) {
    // The campaign left this review between the re-read and the write: undo the resolve
    // so the row never claims a decision the campaign did not take.
    if (canReopen(moved?.after ?? null)) await reopenApproval(approvalId, lock.approval);
    throw new OpenwopError('conflict', 'The campaign changed while this decision was being recorded. Reload and decide again.', 409, { reason: 'review_closed', campaignId });
  }
  if (outcome === 'approved' && approval.emailSend.sendOnApproval === true) await sendApprovedCampaign(tenantId, orgId, campaignId, decidedBy, lock.approval);
  return { approval: lock.approval, changed: true };
}

/**
 * ADR 1154 D8 — a review submitted with `sendOnApproval` sends once approved, the
 * way approving a CMS page publishes it. The send is the SAME path as the Send
 * button (`assertSendAllowed`, the approver's brokered connection, `sendCampaign`),
 * never a second egress. A send that cannot happen (no connection, warm-up cap,
 * paused sender, a paused marketing campaign) leaves the campaign `approved` for a
 * person to send from Email: the decision stands, and the approver and the submitter
 * are told it was not sent and why.
 */
async function sendApprovedCampaign(tenantId: string, orgId: string, campaignId: string, decidedBy: string, approval: PendingApproval): Promise<void> {
  const { approvalId } = approval;
  try {
    const approved = await getCampaign(tenantId, orgId, campaignId);
    if (!approved || approved.status !== 'approved') return;
    await assertSendAllowed(tenantId, orgId, approved, false);
    const settings = await getEmailSettings(tenantId, orgId);
    const provider = settings?.senderAddress
      ? await makeBrokeredCampaignProvider({ storage: hostExtStorage(), tenantId, orgId, actingUserId: decidedBy, purpose: 'marketing' })
      : undefined;
    const sent = await sendCampaign(tenantId, orgId, campaignId, provider ? { provider } : {});
    log.info('email_review_sent_on_approval', { tenantId, campaignId, approvalId, status: sent?.status });
    // Held part-way (the marketing campaign was stopped) or a failed address needs someone to
    // look; a list longer than one batch only has the rest still to go.
    if (sent?.status === 'sending') await notifyNotSent(approval, decidedBy, (sent.stats?.failed ?? 0) > 0 || (await marketingCampaignStop(sent)) ? 'partial' : 'next-batch', 'Some people have not been sent this email yet. Open it on the Email page to see where it stands and continue.');
  } catch (err) {
    log.warn('email_review_send_on_approval_failed', {
      tenantId, campaignId, approvalId,
      code: err instanceof OpenwopError ? err.code : 'internal_error',
      error: err instanceof Error ? err.message : String(err),
    });
    await notifyNotSent(approval, decidedBy, 'held', err instanceof OpenwopError ? err.message : 'Something went wrong while sending. Open the email on the Email page to send it.');
  }
}

/** An approval that promised a send did not finish one: tell the person who approved and
 *  the ones who submitted it (those who can still write in the org). The email waits on
 *  the Email page, `approved` or `sending`. */
async function notifyNotSent(approval: PendingApproval, decidedBy: string, kind: 'held' | 'partial' | 'next-batch', why: string): Promise<void> {
  const { tenantId, approvalId } = approval;
  const name = approval.emailSend?.templateName ?? 'an email';
  const told = new Set<string>();
  for (const s of [decidedBy, ...(approval.submitters ?? [])]) {
    try { // one person's failure never keeps the notice from the others
      const person = await canonicalDecider(tenantId, s);
      if (person === null || told.has(person)) continue;
      // The decider just passed `mayDecide`; a submitter may have left the org since.
      if (s !== decidedBy && !(await resolveEffectiveAccess(tenantId, { subject: person, orgId: approval.orgId ?? '' })).scopes.includes('workspace:write')) continue;
      told.add(person);
      await getNotificationEmitter().emit({
        tenantId,
        recipientUserId: person,
        type: 'approval.email-send-held',
        priority: kind === 'next-batch' ? 'normal' : 'high',
        title: kind === 'held' ? `Approved, but not sent: ${name}` : `Approved, but not fully sent: ${name}`,
        message: why,
        actionUrl: '/email',
        metadata: { approvalId, kind: 'email-campaign-send', campaignId: approval.emailSend?.campaignId ?? '' },
      });
    } catch (err) {
      log.warn('email_review_not_sent_notify_failed', { tenantId, approvalId, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

/** Tell the row's audience a review is waiting (addressed only — ADR 0672 D1). */
async function notifyReviewRequested(approval: PendingApproval, submittedBy: string | undefined): Promise<void> {
  try {
    const { addressed, refs } = await approvalRecipients(approval.tenantId, approval);
    if (!addressed) return;
    const submitter = submittedBy ? await canonicalDecider(approval.tenantId, submittedBy) : null;
    for (const ref of refs) {
      if (submitter !== null && ref === submitter) continue;
      await getNotificationEmitter().emit({
        tenantId: approval.tenantId,
        recipientUserId: ref,
        type: 'approval.email-send-review-requested',
        priority: 'normal',
        title: `Review requested: ${approval.emailSend?.templateName ?? 'an email campaign'}`,
        message: 'An email campaign was submitted for review and is waiting for an approver.',
        actionUrl: `/inbox?approval=${encodeURIComponent(approval.approvalId)}`,
        metadata: { approvalId: approval.approvalId, kind: 'email-campaign-send', campaignId: approval.emailSend?.campaignId ?? '' },
      });
    }
  } catch (err) {
    log.warn('email_review_requested_notify_failed', { tenantId: approval.tenantId, approvalId: approval.approvalId, error: err instanceof Error ? err.message : String(err) });
  }
}

/** Register the decide handler on the core approvals hook (email feature boot). */
export function registerEmailSendApprovalGate(): void {
  registerEmailSendApprovalHandler(decideEmailSend);
}
