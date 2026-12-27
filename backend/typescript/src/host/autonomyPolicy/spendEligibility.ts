/**
 * ADR 0942 D5 / D10.2 — decide-time eligibility for an autonomy-gated
 * `campaign-spend` row.
 *
 * `evaluateQuorum` finalizes a single-approver row without reading its
 * `approverRoleRefs`, so before this check a spend row that NAMED its approvers was
 * decidable by any `approvals:respond` holder. When the row carries policy approver
 * refs (written only by the autonomy chokepoint), the decider must be eligible on
 * the row's client org (the one ADR 0075 authority, `isEligibleApprover`), and may
 * not be one of the run's requesters, in either direction. A requester who wants to
 * stop the spend cancels the run.
 *
 * > CORRECTED 2026-11-19: the one exception is the sole-admin self-approval ADR (D1,
 * > v0.15.0): a requester who is the only admin able to decide may APPROVE, checked
 * > below via `soleAdminSelfApproval`. A reject by a requester is still refused.
 *
 * > CORRECTED 2026-11-20 (ADR 1022 CP71WF-23, user decision 2026-11-20): "a
 * > requester who wants to stop the spend cancels the run" has no run to cancel for
 * > an ADR 0952 reallocation plan proposed from the Campaign Intelligence route or
 * > the Analyst's chat tool, so a mistaken plan sat for its 7-day TTL. One more
 * > narrow exception: on a `campaign-spend` row whose `spendKind` is
 * > `'reallocation'`, a requester may REJECT (withdraw) when they are a person
 * > voting in their own interactive session (`isInteractivePersonVote`, never the
 * > wildcard operator lane, a delegated key, an agent or an MCP principal). The
 * > precedent is ADR 1024 D3.4 (`approvalService.ts`, "separation of duties binds
 * > approve only; a submitter may withdraw") and the agent-deployments requester
 * > withdraw. Approve is unchanged; every other campaign-spend row (launch,
 * > budget, publish, audience) still refuses a requester's reject. The plan
 * > records the withdrawal (`status: 'withdrawn'`, `withdrawnBy`, `withdrawnAt`,
 * > `campaign-intel/reallocation.ts`).
 *
 * Rows WITHOUT policy approver refs (the pre-0942 governance threshold, any
 * non-campaign spend) keep today's behaviour: no check here.
 *
 * > CORRECTED 2026-12-23 (ADR 1022 follow-up): except an audience upload
 * > (`spendKind: 'audience'`). It records who asked, and that person may not approve
 * > it while someone else who can decide approvals exists (the ADR 0905 D3 rule: a
 * > sole approver is never locked out). This rule does not stop them rejecting it.
 * > "Someone else" is one person who passes every check this row's decider must pass:
 * > the role (`memberMayDecide`) and, when the workspace asks for a spender, that right.
 *
 * ADR 0942 D13 (Campaign Studio GOV-01) — the spender. When the workspace's
 * governance sets `adSpend.requireSpender`, deciding ANY `campaign-spend` row also
 * needs `host:ads:spend` on the row's org, before every check above. An audience row
 * also takes the right held on the workspace itself (`holdsSpendRight`). Off by default.
 * A governance read that fails refuses the decision rather than skipping the rule.
 * The one exception is the reallocation withdrawal above: taking back your own plan
 * spends nothing.
 */
import { OpenwopError } from '../../types.js';
import { registerApprovalEligibility, type ApprovalEligibilityCheck, type PendingApproval } from '../approvalService.js';
import { isEligibleApprover } from '../approverResolution.js';
import { hasDistinctScopeHolder } from '../accessControlService.js';
import { memberMayDecide } from '../approvalDecideScope.js';
import { selfApprovalBlockedCore } from '../approvalSelfCheck.js';
import { canonicalDecider } from '../delegatedSubject.js';
import { recordedIdentity } from '../approvalIdentity.js';
import type { Storage } from '../../storage/storage.js';
import { isAutonomyRequester, isInteractivePersonVote, soleAdminSelfApproval } from './selfApproval.js';
import { policyApproverRefs } from '../approverResolution.js';
import { approvalWaiterRunIds } from './waiters.js';
import { getGovernancePolicy } from '../governanceService.js';
import { resolveEffectiveAccess } from '../accessControlService.js';

export function registerAutonomySpendEligibility(storage: Pick<Storage, 'getRun'>): void {
  const policyRow = policyRowEligibility(storage, false);
  registerApprovalEligibility('campaign-spend', async (tenantId, decider, approval, opts) => {
    await assertSpender(tenantId, decider, approval, opts);
    await policyRow(tenantId, decider, approval, opts);
  });
  registerApprovalEligibility('creative-publish-review', policyRowEligibility(storage, true));
}

/**
 * ADR 0948 P1b × ADR 0942 — the same decide-time eligibility for an approval kind a
 * FEATURE owns (registered at that feature's boot, so the check exists whenever the
 * kind does). A row the autonomy chokepoint stamped with named approvers is
 * decidable only by an eligible non-requester; a row without them keeps the kind's
 * own authority. Never a replacement for the kind's own floor, always in addition.
 */
export function registerAutonomyPolicyRowEligibility(kind: string, storage: Pick<Storage, 'getRun'>): void {
  registerApprovalEligibility(kind, policyRowEligibility(storage, false));
}

/** ADR 0942 D13 — does this workspace ask for a spender? A failed read refuses. */
async function spenderRequired(tenantId: string): Promise<boolean> {
  try {
    return (await getGovernancePolicy(tenantId))?.adSpend?.requireSpender === true;
  } catch {
    throw new OpenwopError('forbidden_scope', 'The spend rules could not be read, so this spend cannot be decided now.', 403, { reason: 'governance_unreadable' });
  }
}

/** `host:ads:spend` on the row's org. An audience row names its ad account's client, and
 *  workspace staff may run any client's campaign, so there the workspace's own
 *  membership counts too (asked by id: a role in another client is neither). */
async function holdsSpendRight(tenantId: string, who: string, approval: PendingApproval): Promise<boolean> {
  const holds = async (orgId?: string): Promise<boolean> =>
    (await resolveEffectiveAccess(tenantId, { subject: who, ...(orgId ? { orgId } : {}) })).scopes.includes('host:ads:spend');
  if (await holds(approval.orgId)) return true;
  return approval.spendKind === 'audience' && approval.orgId !== undefined && (await holds(tenantId));
}

/** ADR 0942 D13 — when the workspace asks for a spender, the decider must hold
 *  `host:ads:spend` (see `holdsSpendRight` for where). A grant (ADR 1355), so only the id the request presents counts. */
export async function assertSpender(tenantId: string, decider: Parameters<ApprovalEligibilityCheck>[1], approval: PendingApproval, opts: Parameters<ApprovalEligibilityCheck>[3]): Promise<void> {
  if (!(await spenderRequired(tenantId))) return;
  if (decider && reallocationWithdraw(approval, decider.ref, opts)) return;
  if (!decider) {
    throw new OpenwopError('forbidden_scope', 'This workspace asks for a spender to decide ad spend.', 403, { reason: 'spender_required' });
  }
  if (!(await holdsSpendRight(tenantId, decider.ref, approval))) {
    throw new OpenwopError('forbidden_scope', 'This workspace asks for a spender to decide ad spend, and you do not have that right.', 403, { reason: 'spender_required', requiredScope: 'host:ads:spend' });
  }
}

/** A requester's reject that is a withdrawal of their own reallocation plan (see the
 *  2026-11-20 correction above). An absent `outcome` is the stricter `approved`. */
function reallocationWithdraw(approval: PendingApproval, voter: string, opts: Parameters<ApprovalEligibilityCheck>[3]): boolean {
  return approval.kind === 'campaign-spend'
    && approval.spendKind === 'reallocation'
    && opts?.outcome === 'rejected'
    && opts.isOperator !== true
    && isInteractivePersonVote(voter, opts.humanSession === true);
}

/** The audience arm of the 2026-12-23 correction above. REFUSE direction (ADR 1355):
 *  every id the decider is known by counts, and a decision that names nobody is
 *  always refused, whether or not the row says who asked. */
async function refuseAudienceSelfApproval(tenantId: string, decider: Parameters<ApprovalEligibilityCheck>[1], approval: PendingApproval, opts: Parameters<ApprovalEligibilityCheck>[3]): Promise<void> {
  if (approval.kind !== 'campaign-spend' || approval.spendKind !== 'audience' || opts?.outcome === 'rejected') return;
  if (!decider) {
    throw new OpenwopError('forbidden_scope', 'An audience upload needs a named person to approve it.', 403, { reason: 'autonomy_self_approval_refused' });
  }
  const asked = [...(approval.submitters ?? []), ...(approval.submitterCauses ?? [])];
  if (asked.length === 0) return;
  let requested = false;
  for (const who of asked) requested ||= await isAutonomyRequester({ tenantId, metadata: { actingUserId: who } }, [decider]);
  if (!requested) return;
  // Another approver is one person who would pass both `assertDeciderScope` and `assertSpender`.
  const spender = await spenderRequired(tenantId);
  const alsoHolds = async (who: string): Promise<boolean> =>
    (await memberMayDecide(approval, who)) && (!spender || (await holdsSpendRight(tenantId, who, approval)));
  const blocked = await selfApprovalBlockedCore({
    tenantId, approvalId: approval.approvalId, decider, submitters: [...new Set([decider.ref, ...asked])], logTag: 'ads_audience',
    // The role is held on the workspace, or by a seat in the client the row names.
    otherApproverExists: async (self, exclude) => {
      const opts = { alsoExclude: exclude, alsoHolds };
      return (await hasDistinctScopeHolder(tenantId, 'approvals:respond', self, opts))
        || (approval.orgId !== undefined && (await hasDistinctScopeHolder(tenantId, 'approvals:respond', self, { ...opts, orgId: approval.orgId })));
    },
  });
  // The reason the review card already has words for.
  if (blocked) throw new OpenwopError('forbidden_scope', 'You asked for this audience upload, so someone else has to approve it.', 403, { reason: 'autonomy_self_approval_refused' });
}

function policyRowEligibility(storage: Pick<Storage, 'getRun'>, required: boolean): Parameters<typeof registerApprovalEligibility>[1] {
  return async (tenantId, decider, approval, opts) => {
    const policy = approval.policy;
    const named = (policy?.approverRoleRefs?.length ?? 0) > 0 || (policy?.approverGroupRefs?.length ?? 0) > 0;
    if (!named) {
      if (!required) return refuseAudienceSelfApproval(tenantId, decider, approval, opts);
      throw new OpenwopError('forbidden_scope', 'This review names no approvers.', 403, { reason: 'autonomy_approver_required' });
    }
    if (!decider) {
      throw new OpenwopError('forbidden_scope', 'This spend needs a named approver from the campaign\'s autonomy policy.', 403, { reason: 'autonomy_approver_required' });
    }
    // GRANT direction (ADR 1355): the ids on the caller's own request, and a key's issuer.
    const mine = new Set([...decider.grantIds, (await canonicalDecider(tenantId, decider.ref)) ?? decider.ref]);
    const source = approval.autonomySourceRunId ? await storage.getRun(approval.autonomySourceRunId) : null;
    // A missing or cross-tenant origin cannot authorize spending. Legacy rows
    // without a run reference still compare BOTH sides through the canonical
    // helper rather than comparing raw/delegated subject spellings by hand.
    if (approval.autonomySourceRunId && (!source || source.tenantId !== tenantId)) {
      throw new OpenwopError('forbidden_scope', 'The requesting run could not be verified.', 403, { reason: 'autonomy_requester_unreadable' });
    }
    let requested = source ? await isAutonomyRequester(source, [decider]) : false;
    // Runs the escape must clear (their MCP / attended-fork floors). An unreadable
    // waiter can never be cleared, so it pins the refusal.
    const matchedRuns: Array<NonNullable<typeof source>> = source && requested ? [source] : [];
    let unreadableWaiter = false;
    const waiters: Array<NonNullable<typeof source>> = [];
    for (const runId of await approvalWaiterRunIds(tenantId, approval.approvalId)) {
      if (runId === approval.autonomySourceRunId) continue;
      const waiting = await storage.getRun(runId);
      if (!waiting || waiting.tenantId !== tenantId) { requested = true; unreadableWaiter = true; continue; }
      waiters.push(waiting);
      if (await isAutonomyRequester(waiting, [decider])) { requested = true; matchedRuns.push(waiting); }
    }
    const submitters = [...(approval.submitters ?? []), ...(approval.submitterCauses ?? [])];
    const bySubmitter = submitters.map((s) => ({ tenantId, metadata: { actingUserId: s } }));
    for (const row of bySubmitter) if (await isAutonomyRequester(row, [decider])) requested = true;
    // the sole-admin self-approval ADR (D1) — approving only; a reject by a requester keeps today's refusal.
    if (requested && !unreadableWaiter && opts?.outcome === 'approved') {
      const verdict = await soleAdminSelfApproval({
        tenantId, ...(approval.orgId ? { orgId: approval.orgId } : {}), gateId: approval.approvalId, voter: decider,
        // Threaded from the decide route's auth Subject (`decidedByHumanSession`).
        humanSession: opts.humanSession === true && opts.isOperator !== true,
        runs: matchedRuns, submitters, refs: policyApproverRefs(policy),
        quorum: (policy?.requiredApprovals ?? 1) > 1, surface: approval.kind ?? 'approval',
      });
      if (verdict.allowed) requested = false;
    }
    // ADR 1022 CP71WF-23 (corrected 2026-11-20) — the reallocation proposer may
    // withdraw their own plan. Not an approver decision, so the approver-role check
    // below does not apply: the proposer needs no approver role to take it back.
    if (requested && !unreadableWaiter && reallocationWithdraw(approval, decider.ref, opts)) return;
    if (requested) {
      throw new OpenwopError('forbidden_scope', 'You requested this spend, so someone else has to decide it.', 403, { reason: 'autonomy_self_approval_refused' });
    }
    const refs = policyApproverRefs(policy); // ADR 0942 D7 — carries allowDelegation
    const ctx = { tenantId, ...(approval.orgId ? { orgId: approval.orgId } : {}) };
    let coversRequester = false;
    for (const who of mine) {
      const res = await isEligibleApprover(who, refs, ctx);
      if (!res.eligible) continue;
      if (!res.viaPrincipals) return;
      // ADR 1355 — a delegate decides with the authority of the person they cover, so
      // covering only the requester is not a second opinion.
      for (const p of opts?.actedFor ? res.viaPrincipals.filter((v) => v === opts.actedFor) : res.viaPrincipals) {
        const principal = await recordedIdentity(tenantId, p);
        const asked = await Promise.all([...(source ? [source] : []), ...waiters, ...bySubmitter].map((r) => isAutonomyRequester(r, [principal])));
        if (!asked.includes(true)) return;
        coversRequester = true;
      }
    }
    if (coversRequester) {
      throw new OpenwopError('forbidden_scope', 'The person you are covering requested this spend, so someone else has to decide it.', 403, { reason: 'autonomy_self_approval_refused' });
    }
    throw new OpenwopError('forbidden_scope', 'You are not an approver for this spend under the campaign\'s autonomy policy.', 403, { reason: 'autonomy_not_eligible' });
  };
}
