/**
 * ADR 0924 P0 — version-bound approval of a change set, on the ONE approvals
 * queue (kind `campaign-change-set`).
 *
 * An approval names one change-set hash and the source versions it was built
 * against, and authorizes only that. Checks run BEFORE the pending→resolved CAS
 * (nothing is consumed by a refusal):
 *   1. the hash the decider saw = the row's = the stored change set's (else 409
 *      `change_set_mismatch`, the row stays pending);
 *   2. the request is still at that version (else the row is closed, the change
 *      set goes stale, 409 `request_changed`);
 *   3. every asset still reads at its source version and hash (else closed,
 *      stale, 409 `asset_changed` naming the assets — a newer human edit);
 *   4. the client is active;
 *   5. separation of duties: the person who caused the proposal cannot approve it;
 *   6. the decider holds `approvals:respond` on the CLIENT org (the `agency`
 *      policy, D4).
 * After the CAS it starts the execution run with the approved hash pinned; if
 * that start fails the row is reopened.
 *
 * ADR 0924 P2a: every vote, from a member or from the client portal, enters
 * through the host's `castApprovalVote`. The checks above are this kind's
 * per-vote hook (run on every vote, review C2); the CAS and run start are its
 * finalize; earlier votes are re-checked when a quorum completes (H3); and the
 * per-row SLA expiry rejects through the kind (H4).
 *
 * ADR 0924 P2b: `client_and_agency`. The client's policy is compiled once, when
 * review opens, into the row (`changeSetRowPolicy`): one agency approve and one
 * client approve, in either order; any reject from either party rejects; a
 * 14-day expiry. The row policy is then frozen: a vote on a row whose shape no
 * longer matches the client's policy closes the review (`policy_changed`). The
 * approved change is written under the AGENCY voter (who must hold
 * `workspace:write`), never under the link's sender.
 */
import { createHash } from 'node:crypto';
import { OpenwopError } from '../../types.js';
import { getCustomRole, hasDistinctScopeHolder, resolveEffectiveAccess } from '../../host/accessControlService.js';
import { selfApprovalBlockedCore } from '../../host/approvalSelfCheck.js';
import { isAnyOfThem, recordedIdentity, type DeciderIdentity } from '../../host/approvalIdentity.js';
import { isEligibleApprover } from '../../host/approverResolution.js';
import { registerApprovalVoteHooks, type ApprovalDecisionCtx, type VoteLane } from '../../host/approvalDecision.js';
import { clearDecisions, eraseReviewDecisionsForSubject, listGateDecisions, type ReviewDecision } from '../../host/reviewDecisionLedger.js';
import { compileApproverSpec } from '../../host/autonomyPolicy/compile.js';
import type { ApproverSpec } from '../../host/autonomyPolicy/types.js';
import { trackApprovalSla } from '../../host/approvalSla.js';
import {
  applyApprovalRedactorsForSubject,
  ERASED_SUBJECT_SENTINEL,
  createChangeSetApprovalOnce,
  getApproval,
  listApprovals,
  registerCampaignChangeSetApprovalHandler,
  reopenApproval,
  resolveApproval,
  type ApprovalPolicy,
  type PendingApproval,
} from '../../host/approvalService.js';
import { appendAudit } from '../../host/auditChainService.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { tombstoneSubjectFields } from '../../host/subjectFieldTombstone.js';
import { createLogger } from '../../observability/logger.js';
import { adapterFor } from './adapters/registry.js';
import { getAsset } from './assetService.js';
import { getChangeSet, transitionChangeSet } from './changeSetService.js';
import { getClient } from './clientService.js';
import { getRequest } from './requestService.js';
import type { ApprovalPolicyMode, ChangeSet, ClientAccount } from './types.js';

const log = createLogger('features.campaign-ops.approval');

export const changeSetApprovalIdOf = (tenantId: string, changeSetId: string): string =>
  `appr:cops:${createHash('sha256').update(JSON.stringify([tenantId, changeSetId])).digest('hex').slice(0, 32)}`;

/** Starts the execution run for an approved change set; set by the feature at boot. */
type ExecutionStarter = (input: { tenantId: string; orgId: string; approvalId: string; changeSetId: string; changeSetHash: string; approvedBy: string }) => Promise<string>;
let startExecution: ExecutionStarter | null = null;
export function registerChangeSetExecutionStarter(fn: ExecutionStarter): void { startExecution = fn; }

/** Best-effort audit-chain entry; never fails the action it records. */
export function auditOps(tenantId: string, kind: string, payload: Record<string, unknown>): void {
  void appendAudit(tenantId, `campaign-ops.${kind}`, payload).catch((err) =>
    log.warn('campaign_ops_audit_failed', { kind, error: err instanceof Error ? err.message : String(err) }));
}

/** ADR 0924 P2b (user decision 2026-11-19, Q1) — a two-party review ends after 14 days. */
export const CHANGE_SET_REVIEW_EXPIRY_MS = 14 * 24 * 60 * 60 * 1000;
/** The agency party of a two-party review: the built-in roles that hold
 *  `approvals:respond`. The one compiler needs named roles (ADR 0942 D10.1); a
 *  custom role does not vote for the agency on a two-party row. */
export const AGENCY_APPROVER_ROLES: readonly string[] = ['owner', 'admin', 'editor'];

/**
 * ADR 0924 P2b / review § 3.1 (Q5) — `ClientAccount.approvalPolicy` is the one
 * source of who approves a change set, mapped to an ADR 0942 `ApproverSpec` and
 * compiled by the one compiler. `agency` and `client` keep their single-decision
 * rows (P0/P1: one decision resolves), so they map to no spec; a
 * client-approver-only spec is one the compiler refuses on purpose.
 */
export function changeSetApproverSpec(mode: ApprovalPolicyMode, namedRoles: readonly string[] = []): ApproverSpec | null {
  if (mode !== 'client_and_agency') return null;
  return {
    // GOV-01 — the built-in roles always; a custom role only when named on the client.
    roleRefs: [...new Set([...AGENCY_APPROVER_ROLES, ...namedRoles])],
    clientApprover: true,
    requiredApprovals: 2,
    rejectionPolicy: 'any',
    perParty: [{ party: 'agency', refs: 'roleRefs', min: 1 }, { party: 'client', refs: 'clientApprover', min: 1 }],
    // A vote is the voter's own: the agency vote names who the change is written under.
    delegation: 'none',
    sla: { expireAfterMs: CHANGE_SET_REVIEW_EXPIRY_MS },
  };
}

/** Campaign Studio GOV-05 — a review's due date must leave at least this long... */
export const REVIEW_DUE_MIN_MS = 60 * 60 * 1000;
/** ...and fall before the review expires (`CHANGE_SET_REVIEW_EXPIRY_MS`, 14 days). */
export const REVIEW_DUE_MAX_MS = 13 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Who an overdue review escalates to, on the client's org. */
export const REVIEW_DUE_ESCALATE_ROLES: readonly string[] = ['owner', 'admin'];

/**
 * Campaign Studio GOV-05 — the reminder and escalation a due date buys.
 *
 * The approver is reminded a day before the due time (halfway, when less than
 * two days are left), and at the due time the review escalates through the
 * existing ladder (`host/approvalSla.ts`: the row's escalation roles, else the
 * approvers' delegates, else the operator notice). A due date never rejects or
 * approves anything; only the 14-day expiry does, and it is unchanged.
 *
 * Throws a typed 400 for a date that is not a date, is under an hour away, or is
 * past the 13th day.
 */
export function reviewDueLadder(dueAt: unknown, nowMs: number): { dueAt: string; remindAfterMs: number; escalateAfterMs: number } {
  const refuse = (reason: string, message: string): never => { throw new OpenwopError('validation_error', message, 400, { field: 'dueAt', reason }); };
  const at = typeof dueAt === 'string' && dueAt.length <= 40 ? Date.parse(dueAt) : NaN;
  if (!Number.isFinite(at)) refuse('due_at_invalid', '`dueAt` must be a date and time (ISO 8601).');
  const window = at - nowMs;
  if (window < REVIEW_DUE_MIN_MS) refuse('due_at_too_soon', 'The review due time must be at least one hour from now.');
  if (window > REVIEW_DUE_MAX_MS) refuse('due_at_too_late', 'The review due time must be within 13 days: a review expires after 14.');
  return { dueAt: new Date(at).toISOString(), remindAfterMs: Math.floor(window - Math.min(DAY_MS, window / 2)), escalateAfterMs: Math.floor(window) };
}

/** The row policy a review opens with, or none (a single-decision row). With a
 *  due date, every review gets a row policy carrying its ladder: on a
 *  single-decision row that is `requiredApprovals: 1`, which decides exactly as
 *  a row with no policy does (`evaluateQuorum` treats ≤ 1 as not a quorum). */
export function changeSetRowPolicy(mode: ApprovalPolicyMode, namedRoles: readonly string[] = [], due?: { remindAfterMs: number; escalateAfterMs: number }): ApprovalPolicy | undefined {
  const spec = changeSetApproverSpec(mode, namedRoles);
  const base = spec ? compileApproverSpec(spec, { actionClass: 'campaign.change-set.apply', lane: 'approval' }).approvalPolicy : undefined;
  if (!due) return base;
  const ladder = { remindAfterMs: due.remindAfterMs, escalateAfterMs: due.escalateAfterMs };
  // At the due time the client's owners and admins are told (the ladder's own
  // fallbacks apply when the client has neither).
  const escalateTo = base?.escalateTo ?? { roleRefs: [...REVIEW_DUE_ESCALATE_ROLES] };
  return base ? { ...base, sla: { ...(base.sla ?? {}), ...ladder }, escalateTo } : { requiredApprovals: 1, sla: ladder, escalateTo };
}

/** GOV-01 — how many custom roles one client may name as agency approvers. */
export const MAX_AGENCY_APPROVER_ROLES = 10;
/** What a named role must carry: the right to answer approvals. ADR 1258 dropped
 *  `workspace:write` (user decision 2026-12-19): a voter who cannot edit the
 *  client's work may approve, and the change is then written as its author. */
export const AGENCY_APPROVER_ROLE_SCOPES: readonly string[] = ['approvals:respond'];

export type NamedRoleProblem = 'not_found' | 'built_in' | 'missing_scope';
/**
 * GOV-01 — is `roleId` a custom role of this client org that may vote for the
 * agency? `null` when it is; otherwise why not. A role of another org or tenant
 * is `not_found`: its existence is not this caller's to learn.
 */
export async function namedRoleProblem(tenantId: string, orgId: string, roleId: string): Promise<NamedRoleProblem | null> {
  if (AGENCY_APPROVER_ROLES.includes(roleId) || roleId === 'viewer') return 'built_in';
  const role = await getCustomRole(roleId);
  if (!role || role.tenantId !== tenantId || role.orgId !== orgId) return 'not_found';
  const scopes = role.scopes as readonly string[];
  return AGENCY_APPROVER_ROLE_SCOPES.every((s) => scopes.includes(s)) ? null : 'missing_scope';
}

/**
 * The named roles that still qualify, read as a review opens. A role deleted or
 * narrowed since it was named is left out (fail closed) and audited, so the
 * frozen row never names a role that should not vote.
 */
export async function usableNamedRoles(tenantId: string, orgId: string, named: readonly string[] | undefined): Promise<string[]> {
  const out: string[] = [];
  for (const roleId of named ?? []) {
    const problem = await namedRoleProblem(tenantId, orgId, roleId);
    if (problem === null) out.push(roleId);
    else auditOps(tenantId, 'approval.named_role_skipped', { orgId, roleId, reason: problem });
  }
  return out;
}

/** Is this row a two-party review? Read from the frozen row, never the client. */
export const isTwoPartyRow = (approval: Pick<PendingApproval, 'policy'>): boolean => Boolean(approval.policy?.perParty?.length);

const POLICY_CHANGE_ACTOR = 'system:policy-change';

/**
 * ADR 0924 P2b / review § 3.1 — close one open review because the client's
 * policy changed under it: the row is rejected (note `policy_changed`), the
 * change set goes `stale` with that reason (regenerate to review it again), its
 * links and grants go, and its votes are cleared. Idempotent: a row already
 * resolved is left alone.
 */
async function closeForPolicyChange(approval: PendingApproval, by: string): Promise<boolean> {
  const tenantId = approval.tenantId;
  const orgId = approval.orgId ?? '';
  const changeSetId = approval.changeSetId ?? '';
  const lock = await resolveApproval(approval.approvalId, { status: 'rejected', note: 'policy_changed', decidedBy: POLICY_CHANGE_ACTOR });
  if (!lock?.changed) return false;
  await transitionChangeSet(tenantId, orgId, changeSetId, ['in_review'], 'stale', { staleReason: 'policy_changed' });
  try {
    const { revokeLinksForChangeSet } = await import('./portal.js');
    await revokeLinksForChangeSet(tenantId, orgId, changeSetId);
  } catch (err) {
    log.warn('campaign_ops_policy_close_link_cleanup_failed', { changeSetId, error: err instanceof Error ? err.message : String(err) });
  }
  await clearDecisions(approval.approvalId);
  auditOps(tenantId, 'approval.closed', { orgId, changeSetId, changeSetHash: approval.changeSetHash, approvalId: approval.approvalId, reason: 'policy_changed', by });
  return true;
}

/** ADR 0924 P2b — every open review of a client, closed after its policy changed. */
export async function closeReviewsForPolicyChange(tenantId: string, orgId: string, by: string): Promise<number> {
  let n = 0;
  for (const a of await listApprovals(tenantId, 'pending')) {
    if (a.kind === 'campaign-change-set' && a.tenantId === tenantId && a.orgId === orgId && await closeForPolicyChange(a, by)) n += 1;
  }
  return n;
}

/**
 * The frozen row must match the client's policy: a two-party row exactly when the
 * client is `client_and_agency`. A mismatch (a policy changed by a path that did
 * not close the review, or a race with the switch) closes the review rather than
 * counting a vote under rules nobody chose. Throws 409 `policy_changed`.
 */
export async function assertRowMatchesPolicy(approval: PendingApproval, client: ClientAccount | null): Promise<void> {
  if (!client) return;
  if ((client.approvalPolicy === 'client_and_agency') === isTwoPartyRow(approval)) return;
  await closeForPolicyChange(approval, POLICY_CHANGE_ACTOR);
  throw new OpenwopError('conflict', 'This client’s approval rules changed while the change was in review, so the review was closed. Regenerate it to review again.', 409, { reason: 'policy_changed' });
}

/** ADR 0924 ctx op — a proposed change set enters review and opens its row. */
export async function requestChangeSetApproval(tenantId: string, orgId: string, changeSetId: string, by: string, opts: { dueAt?: unknown } = {}): Promise<{ changeSet: ChangeSet; approval: PendingApproval }> {
  // GOV-05 — judged first: a bad date must not move the change set into review.
  const nowMs = Date.now();
  const asked = opts.dueAt === undefined || opts.dueAt === null || opts.dueAt === '' ? null : reviewDueLadder(opts.dueAt, nowMs);
  const client = await getClient(tenantId, orgId);
  if (!client || client.status !== 'active') throw new OpenwopError('validation_error', 'This client is not active.', 409, { reason: 'client_inactive' });
  const cs = await getChangeSet(tenantId, orgId, changeSetId);
  if (!cs) throw new OpenwopError('not_found', 'Change set not found.', 404, { changeSetId });
  const req = await getRequest(tenantId, orgId, cs.requestId);
  if (!req || req.version !== cs.requestVersion) {
    await transitionChangeSet(tenantId, orgId, changeSetId, ['proposed'], 'stale', { staleReason: 'request_changed' });
    throw new OpenwopError('conflict', 'The request was edited after this change was prepared.', 409, { reason: 'request_changed' });
  }
  const approvalId = changeSetApprovalIdOf(tenantId, changeSetId);
  // The due date is fixed as review opens. A repeat of this call on a change
  // already in review (a double click, a retry) keeps the first one's date.
  let dueAt: string | undefined = cs.status === 'proposed' ? asked?.dueAt : cs.reviewDueAt;
  if (cs.status === 'proposed') {
    if (!(await transitionChangeSet(tenantId, orgId, changeSetId, ['proposed'], 'in_review', dueAt ? { reviewDueAt: dueAt } : {}))) {
      throw new OpenwopError('conflict', 'The change set changed; reload it.', 409, { reason: 'change_set_changed' });
    }
  } else if (cs.status !== 'in_review') {
    throw new OpenwopError('validation_error', `This change set cannot go to review (status: ${cs.status}).`, 409, { reason: 'not_reviewable', status: cs.status });
  }
  const labels = cs.entries.map((e) => e.label).join(', ');
  // ADR 0924 P2b — the client's policy, frozen into the row as review opens.
  // A stored due date that has since come too close (a retry long after the
  // first call) opens the row without a ladder rather than refusing the review.
  let due: { remindAfterMs: number; escalateAfterMs: number } | undefined;
  if (dueAt) { try { due = reviewDueLadder(dueAt, nowMs); } catch { due = undefined; dueAt = undefined; } }
  const policy = changeSetRowPolicy(client.approvalPolicy, await usableNamedRoles(tenantId, orgId, client.agencyApproverRoles), due);
  const { approval, created } = await createChangeSetApprovalOnce({
    tenantId, orgId, approvalId,
    changeSetId, changeSetHash: cs.hash,
    requestId: cs.requestId, requestVersion: cs.requestVersion,
    sourceVersions: Object.fromEntries(cs.entries.map((e) => [e.assetId, { version: e.sourceVersion, contentHash: e.sourceContentHash }])),
    proposedBy: by,
    proposal: `Approve the change for ${client.displayName}: ${req.text.slice(0, 200)} (${labels})`,
    ...(req.campaignId ? { campaignId: req.campaignId } : {}),
    ...(policy ? { policy } : {}),
  });
  if (created && policy) await trackApprovalSla(approval);
  auditOps(tenantId, 'approval.requested', { orgId, changeSetId, changeSetHash: cs.hash, approvalId, by, ...(policy ? { mode: client.approvalPolicy } : {}), ...(created && dueAt ? { dueAt } : {}) });
  return { changeSet: (await getChangeSet(tenantId, orgId, changeSetId)) ?? cs, approval };
}

async function closeStale(approvalId: string, tenantId: string, orgId: string, changeSetId: string, reason: 'request_changed' | 'asset_changed', note: string): Promise<void> {
  await resolveApproval(approvalId, { status: 'rejected', note });
  await transitionChangeSet(tenantId, orgId, changeSetId, ['in_review'], 'stale', { staleReason: reason });
}

/** The recorded decider of a client-approver decision. No email: the approval row
 *  names the approver record, which the agency can read and erase. */
export const clientApproverSubject = (approverId: string): string => `client-approver:${approverId}`;
const CLIENT_APPROVER_PREFIX = 'client-approver:';

/**
 * ADR 0924 D2.5 / P2a (review M1, closes Q3) — separation of duties through the
 * shared helper (`host/approvalSelfCheck.ts`, ADR 0905 D3) instead of two
 * hand-copied comparisons. The requesters are the person who sent the change for
 * review AND the person who wrote the request: an MCP-made request's issuer is a
 * requester too, because `canonicalDecider` resolves a delegated key to its issuer.
 * A sole approver is not locked out (the helper's rule).
 */
async function selfApprovalBlocked(tenantId: string, approval: PendingApproval, decider: DeciderIdentity): Promise<boolean> {
  const orgId = approval.orgId ?? '';
  const req = approval.changeSetRequestId ? await getRequest(tenantId, orgId, approval.changeSetRequestId) : null;
  const submitters = [approval.changeSetProposedBy, req?.createdBy, ...(req?.createdFor ?? []), ...(approval.submitterCauses ?? [])].filter((s): s is string => typeof s === 'string' && s !== '');
  return selfApprovalBlockedCore({
    tenantId,
    approvalId: approval.approvalId,
    decider,
    submitters,
    otherApproverExists: (d, exclude) => hasDistinctScopeHolder(tenantId, 'approvals:respond', d, { orgId, alsoExclude: exclude }),
    logTag: 'campaign_change_set',
  });
}

/** Is `decider` one of the change's requesters (whether or not someone else could approve)? */
async function isChangeRequester(tenantId: string, approval: PendingApproval, decider: DeciderIdentity): Promise<boolean> {
  const orgId = approval.orgId ?? '';
  const req = approval.changeSetRequestId ? await getRequest(tenantId, orgId, approval.changeSetRequestId) : null;
  const submitters = [approval.changeSetProposedBy, req?.createdBy, ...(req?.createdFor ?? []), ...(approval.submitterCauses ?? [])].filter((s): s is string => typeof s === 'string' && s !== '');
  return isAnyOfThem(tenantId, decider, submitters);
}

/**
 * ADR 0924 P2b (Q4, user decision 2026-11-19) — on a two-party row, a requester
 * who is the ONLY agency approver may cast the agency vote: the client is the
 * independent second person. Never for a change whose request came from an outside
 * agent (MCP), and only in their own session (the H5 rule in the vote check).
 * Returns the refusal, `'sole'` for an allowed sole-approver vote, or `null`.
 */
async function agencySelfVote(tenantId: string, approval: PendingApproval, decider: DeciderIdentity): Promise<'separation-of-duties' | 'sole' | null> {
  if (await selfApprovalBlocked(tenantId, approval, decider)) return 'separation-of-duties';
  if (!isTwoPartyRow(approval) || !(await isChangeRequester(tenantId, approval, decider))) return null;
  const req = approval.changeSetRequestId ? await getRequest(tenantId, approval.orgId ?? '', approval.changeSetRequestId) : null;
  return req?.via?.protocol === 'mcp' ? 'separation-of-duties' : 'sole';
}

/** ADR 1258 — the change's author: the member who sent it for review (the one
 *  route that opens a review needs `workspace:write`). `null` on a row from before
 *  the field (D5), which keeps the ADR 0924 rule with no fallback, and `null` when
 *  the author was erased (`[erased]` is no member, so nobody can be written as;
 *  the voter then needs edit rights up front, as on a D5 row — post-merge review
 *  of #7098). */
export function changeSetAuthorOf(approval: PendingApproval): string | null {
  const a = approval.changeSetProposedBy;
  return typeof a === 'string' && a !== '' && a !== ERASED_SUBJECT_SENTINEL ? a : null;
}

/**
 * ADR 0924 D5 (security review 2026-10-19) — the agency member a client decision
 * rests on. The member who sends the link holds it, so a client approval must
 * never be weaker than an agency one: the sender must be able to approve for the
 * agency (`approvals:respond` on the client org, and not a requester while
 * someone else could approve) and to write (`workspace:write`). Checked when the
 * link is sent AND again when the client decides. `null` = fine.
 */
export async function agencyStandInRefusal(
  tenantId: string, orgId: string, subject: string, approval: PendingApproval,
): Promise<'not_an_approver' | 'cannot_write' | 'separation-of-duties' | null> {
  const access = await resolveEffectiveAccess(tenantId, { subject, orgId });
  if (!access.scopes.includes('approvals:respond')) return 'not_an_approver';
  // ADR 1258 D3 — a sender who cannot edit no longer kills the link: the change
  // is then written as its author. A row with no recorded author keeps the rule.
  if (!changeSetAuthorOf(approval) && !access.scopes.includes('workspace:write')) return 'cannot_write';
  if (await selfApprovalBlocked(tenantId, approval, await recordedIdentity(tenantId, subject))) return 'separation-of-duties';
  return null;
}

/** Who a client-approved change is written under, fixed at decision time so a
 *  re-sent link, a revoked approver or a fork of the execute run cannot move it. */
interface ClientDecision { tenantId: string; orgId: string; approvalId: string; approverId: string; writesAs: string; at: string }
const clientDecisions = new DurableCollection<ClientDecision>(
  'campaign-ops:client-decision',
  (d) => `${d.tenantId}::${d.approvalId}`,
  undefined,
  (d) => d.tenantId,
);
declareCollection('campaign-ops:client-decision', { // ADR 1169 P2
  owner: 'campaign-ops', description: 'Who a client approved change is written under: approval, client approver id, the sending member and time', tenantKey: 'indexed', pii: ['approverId', 'writesAs'], erasure: 'eraser', eraser: 'eraseCampaignOpsSubject', retention: { kind: 'permanent', reason: 'never deleted' },
});
// Census wave E: `writesAs` is a member (`eraseClientDecisionWriters`), `approverId` a
// collaborator (`eraseClientDecisionApprover`). The decision itself is the agency's record.
declarePiiFields('campaign-ops:client-decision', ['writesAs', 'approverId'], { maskGloballyByFieldName: false });

/** Census wave E (ADR 0464 §9, user decision 2026-11-26) — an erased client approver's id
 *  on the decisions they made becomes the erased marker; the decision is kept. */
export async function eraseClientDecisionApprover(tenantId: string, collaboratorId: string): Promise<number> {
  if (!collaboratorId) return 0;
  const subject = clientApproverSubject(collaboratorId);
  // The host approval records the client decider as `client-approver:<id>` and keeps the
  // comment they typed as its `note`; the host's universal decider redaction blanks both
  // (review, 76). `writerOf` reads the recorded writer for an erased client decision.
  const approvalsTouched = await applyApprovalRedactorsForSubject(tenantId, subject, { onlyKind: 'campaign-change-set' });
  // Their quorum votes (`review:decision`, reviewerRef = the same subject).
  const votesTouched = await eraseReviewDecisionsForSubject(tenantId, subject);
  return approvalsTouched + votesTouched
    + await tombstoneSubjectFields(clientDecisions, (d) => `${d.tenantId}::${d.approvalId}`, tenantId, new Set([collaboratorId]), ['approverId']);
}

/** The member an approved change is written under: the agency approver, or for a
 *  client approval the member who sent the link (recorded at the decision). */
export async function writerOf(approval: PendingApproval): Promise<string | null> {
  // ADR 1258 — written as its author when the approver could not edit it (flag
  // set at the decision, on the change set; the person is the approval's own field).
  if (approval.changeSetId && approval.orgId) {
    const cs = await getChangeSet(approval.tenantId, approval.orgId, approval.changeSetId);
    // The raw field, not `changeSetAuthorOf`: an author erased AFTER the change
    // was written still reads `[erased]` here, like an erased decider below.
    if (cs?.writtenAs === 'author') return approval.changeSetProposedBy || null;
  }
  const by = approval.decidedBy ?? '';
  // Census wave E — an erased decider reads `[erased]`. A client decision still has its
  // recorded writer, so look it up; an erased MEMBER decider has none and stays `[erased]`.
  const erased = by === ERASED_SUBJECT_SENTINEL;
  if (!by.startsWith(CLIENT_APPROVER_PREFIX) && !erased) return by || null;
  const d = await clientDecisions.get(`${approval.tenantId}::${approval.approvalId}`);
  if (d && d.tenantId === approval.tenantId && d.approvalId === approval.approvalId) return d.writesAs;
  return erased ? by : null;
}

/** ADR 0464 — re-attribute an erased member recorded as a client decision's writer. */
export async function eraseClientDecisionWriters(tenantId: string, forms: ReadonlySet<string>, tombstone: string): Promise<number> {
  let n = 0;
  for (const d of await clientDecisions.listForTenantIndexed(tenantId)) {
    if (d.tenantId === tenantId && forms.has(d.writesAs) && await clientDecisions.compareAndSwap(d, { ...d, writesAs: tombstone })) n++;
  }
  return n;
}

/** ADR 1170 P2 — read half of `eraseClientDecisionWriters`: client decisions
 *  written under this member (the client approver masked as
 *  `other-participant`). Read only. */
export async function clientDecisionsWrittenAs(tenantId: string, forms: ReadonlySet<string>): Promise<Array<{ orgId: string; approvalId: string; approverId: string; at: string }>> {
  return (await clientDecisions.listForTenantIndexed(tenantId))
    .filter((d) => d.tenantId === tenantId && forms.has(d.writesAs))
    .map((d) => ({ orgId: d.orgId, approvalId: d.approvalId, approverId: forms.has(d.approverId) ? d.approverId : 'other-participant', at: d.at }));
}

/**
 * ADR 0924 D2 / P2a (review C2) — the per-vote checks, run by the host vote
 * entry (`castApprovalVote`) on EVERY vote before it is recorded or counted, so
 * on a quorum row a stale package or a self-approval is refused on the first
 * vote, not only on the one that completes it. Nothing here resolves the row
 * except the stale closures (2, 3), which close the review for every voter.
 *
 * Member lane (`agency`): a signed-in member (6: `approvals:respond` on the
 * CLIENT org); an approve needs their own session (review H5: an API key or a
 * delegated MCP key cannot cast the agency vote, the ADR 0942 D10.3 floor),
 * and under the `client` policy only the client approves (D4).
 * Client lane: the link's sender must still be able to stand in for the agency.
 * Approve, both lanes: 1 the hash, 2 the request, 3 the assets, 4 the client;
 * 5 separation of duties on the member lane.
 */
async function checkChangeSetVote(approval: PendingApproval, ctx: ApprovalDecisionCtx, outcome: 'approved' | 'rejected', lane: VoteLane): Promise<void> {
  const tenantId = approval.tenantId;
  const orgId = approval.orgId ?? '';
  const changeSetId = approval.changeSetId ?? '';
  // ADR 0924 P2b — the row's frozen policy must still be the client's.
  const liveClient = await getClient(tenantId, orgId);
  await assertRowMatchesPolicy(approval, liveClient);
  const twoParty = isTwoPartyRow(approval);
  let decidedBy: string;
  if (lane.party === 'agency') {
    if (!ctx.decider) throw new OpenwopError('forbidden_scope', 'A signed-in member is required to decide an approval.', 403, {});
    decidedBy = ctx.decider.ref;
    // Review H5 — the agency's approve is a person in their own session, never
    // an API key or a delegated (MCP) key: ADR 0942 D10.3 "no external effect
    // unattended from MCP", and the sole-admin rule's `not_a_person`. A reject
    // stays open to any eligible caller.
    if (outcome === 'approved' && ctx.decidedByHumanSession !== true) {
      throw new OpenwopError('forbidden', 'Approving a client change needs a person signed in to their own account, not an API key.', 403, { reason: 'not_a_person' });
    }
    // 6 — the client org's own approvers (never the tenant at large).
    const access = await resolveEffectiveAccess(tenantId, { subject: decidedBy, orgId });
    if (!access.scopes.includes('approvals:respond')) {
      throw new OpenwopError('forbidden_scope', 'Missing required scope: approvals:respond', 403, { requiredScope: 'approvals:respond' });
    }
    // ADR 1258 decision (user, 2026-12-20) — on an agency-only review the voter
    // must hold a role the client names as an agency approver, the GOV-01 rule a
    // two-party row already freezes into its policy. With no named roles, the
    // built-in voters (owner, admin, editor). Same resolver as the two-party gate
    // (role holders on the client org, no delegation). A single-decision row
    // records no policy, so the live client's names are read here, on every vote.
    if (!twoParty && liveClient?.approvalPolicy === 'agency') {
      const allowed = [...new Set([...AGENCY_APPROVER_ROLES, ...(await usableNamedRoles(tenantId, orgId, liveClient.agencyApproverRoles))])];
      const { eligible } = await isEligibleApprover(decidedBy, { approverRoleRefs: allowed, allowDelegation: false }, { tenantId, orgId });
      if (!eligible) {
        throw new OpenwopError('forbidden', 'Only a role this client names as an agency approver can vote on its changes.', 403, { reason: 'not_a_named_approver' });
      }
    }
    // D4 `client` policy: only the client approves. An agency member may still reject.
    if (outcome === 'approved' && liveClient?.approvalPolicy === 'client') {
      throw new OpenwopError('forbidden', 'This client approves its own changes. Send them the approval link.', 403, { reason: 'client_approval_required' });
    }
    // ADR 0924 P2b — on a two-party row the agency voter is who the change is
    // written under, so their approve needs `workspace:write` on the client org too.
    // ADR 1258 D2 — unless the row records its author: a voter who cannot edit may
    // approve, and the change is then written as the author.
    if (outcome === 'approved' && twoParty && !changeSetAuthorOf(approval) && !access.scopes.includes('workspace:write')) {
      throw new OpenwopError('forbidden_scope', 'Approving for the agency here also needs permission to edit this client’s work.', 403, { reason: 'cannot_write', requiredScope: 'workspace:write' });
    }
  } else {
    decidedBy = clientApproverSubject(lane.approverId);
    // The sender must still be able to stand in for the agency (see
    // `agencyStandInRefusal`). If not, the link is dead; the agency sends a new one.
    // ADR 0924 P2b — not on a two-party row: there the agency votes for itself and
    // the change is written under that voter, so the sender is only a courier, and
    // the link opens nothing without the approver's one-time code.
    const refusal = twoParty ? null : await agencyStandInRefusal(tenantId, orgId, lane.sentBy, approval);
    if (refusal) {
      throw new OpenwopError('conflict', 'The person who sent this link can no longer approve it. The agency will send a new link.', 409, { reason: 'sender_unavailable', detail: refusal });
    }
  }
  const cs = await getChangeSet(tenantId, orgId, changeSetId);
  if (!cs) throw new OpenwopError('not_found', 'Approval not found.', 404, { approvalId: approval.approvalId });
  if (outcome !== 'approved') return;

  // 1 — approve what you saw.
  if (!ctx.expectedChangeSetHash || ctx.expectedChangeSetHash !== approval.changeSetHash || cs.hash !== approval.changeSetHash) {
    throw new OpenwopError('conflict', 'This approval is for a different version of the change. Reload it and review what will be written.', 409, { reason: 'change_set_mismatch' });
  }
  // 2 — the request has not moved on.
  const req = await getRequest(tenantId, orgId, cs.requestId);
  if (!req || req.version !== approval.changeSetRequestVersion) {
    await closeStale(approval.approvalId, tenantId, orgId, changeSetId, 'request_changed', 'The request was edited after this change was prepared, so this review was closed.');
    auditOps(tenantId, 'approval.refused', { orgId, changeSetId, reason: 'request_changed' });
    throw new OpenwopError('conflict', 'The request was edited after this change was prepared. Regenerate it to review again.', 409, { reason: 'request_changed' });
  }
  // 3 — no newer human edit to any affected asset.
  const moved: string[] = [];
  for (const [assetId, src] of Object.entries(approval.changeSetSourceVersions ?? {})) {
    const asset = await getAsset(tenantId, orgId, assetId);
    const snap = asset ? await adapterFor(asset.destination)?.read(asset, { tenantId }) : null;
    if (!snap || snap.version !== src.version || snap.contentHash !== src.contentHash) moved.push(assetId);
  }
  if (moved.length > 0) {
    const labels = cs.entries.filter((e) => moved.includes(e.assetId)).map((e) => e.label);
    await closeStale(approval.approvalId, tenantId, orgId, changeSetId, 'asset_changed', `Someone edited ${labels.join(', ')} after this change was prepared, so this review was closed.`);
    auditOps(tenantId, 'approval.refused', { orgId, changeSetId, reason: 'asset_changed', assetIds: moved });
    throw new OpenwopError('conflict', `Someone edited ${labels.join(', ')} after this change was prepared. Regenerate it to review again.`, 409, { reason: 'asset_changed', assetIds: moved });
  }
  // 4 — the client is still active.
  const client = liveClient;
  if (!client || client.status !== 'active') throw new OpenwopError('validation_error', 'This client is not active.', 409, { reason: 'client_inactive' });
  // 5 — separation of duties (the CMS rule, ADR 0924 D2): a requester may not
  // approve while someone else on the client can. A client approver is never a
  // requester (they have no session), so this is the member lane only; the
  // client lane's stand-in check above holds the sender to the same rule.
  if (lane.party === 'agency' && ctx.decider) {
    const self = await agencySelfVote(tenantId, approval, ctx.decider);
    if (self === 'separation-of-duties') {
      throw new OpenwopError('forbidden', 'You asked for this change, so someone else has to approve it.', 403, { reason: 'separation-of-duties' });
    }
    // ADR 0924 P2b (Q4) — every sole-approver vote is audited, like the autonomy rule.
    if (self === 'sole') auditOps(tenantId, 'approval.sole-admin', { orgId, changeSetId, approvalId: approval.approvalId, by: decidedBy, reason: 'sole_admin' });
  }
}

/**
 * ADR 0924 P2a (review H3) — at completion, re-check every earlier counted vote
 * live. An agency vote still needs `approvals:respond` on the client org and must
 * not be a requester's; a client vote still needs an active link-only approver
 * whose current link grant is live. The vote's party is read from the vote, never
 * from the spelling of its ref. Only per-party rows reach this (single-decision
 * rows record no votes).
 */
async function staleChangeSetVotes(approval: PendingApproval, votes: ReviewDecision[]): Promise<Array<{ vote: ReviewDecision; reason: string }>> {
  const tenantId = approval.tenantId;
  const orgId = approval.orgId ?? '';
  const out: Array<{ vote: ReviewDecision; reason: string }> = [];
  for (const vote of votes) {
    if (vote.party === 'client') {
      const ref = vote.reviewerRef;
      const approverId = ref.startsWith(CLIENT_APPROVER_PREFIX) ? ref.slice(CLIENT_APPROVER_PREFIX.length) : '';
      const { clientVoteStillLive } = await import('./portal.js');
      if (!approverId || !(await clientVoteStillLive(tenantId, orgId, approval.changeSetId ?? '', approverId))) out.push({ vote, reason: 'client_approver_unavailable' });
      continue;
    }
    const access = await resolveEffectiveAccess(tenantId, { subject: vote.reviewerRef, orgId }).catch(() => null);
    if (!access || !access.scopes.includes('approvals:respond')) { out.push({ vote, reason: 'not_an_approver' }); continue; }
    // ADR 0924 P2b — the agency voter of a two-party row writes the change.
    // ADR 1258 D2 — with a recorded author, a voter who cannot edit still counts.
    if (isTwoPartyRow(approval) && !changeSetAuthorOf(approval) && !access.scopes.includes('workspace:write')) { out.push({ vote, reason: 'cannot_write' }); continue; }
    if ((await agencySelfVote(tenantId, approval, await recordedIdentity(tenantId, vote.reviewerRef))) === 'separation-of-duties') out.push({ vote, reason: 'separation-of-duties' });
  }
  return out;
}

/**
 * The kind's finalize (the registered handler), reached only through
 * `castApprovalVote` after `checkChangeSetVote` passed for the finalizing vote.
 * It makes the pending→resolved CAS and the change-set transition, and starts the
 * execution run. A client finalize records who the change is written under (the
 * link's sender); a member finalize writes as the member.
 */
async function finalizeChangeSet(
  tenantId: string,
  approvalId: string,
  outcome: 'approved' | 'rejected',
  opts: { decidedByUserId?: string; note?: string; expectedChangeSetHash?: string; clientVoter?: { approverId: string; sentBy: string } },
): Promise<{ approval: PendingApproval; changed: boolean } | null> {
  const approval = await getApproval(approvalId);
  if (!approval || approval.tenantId !== tenantId || approval.kind !== 'campaign-change-set') return null;
  const orgId = approval.orgId ?? '';
  const changeSetId = approval.changeSetId ?? '';
  const decidedBy = opts.clientVoter ? clientApproverSubject(opts.clientVoter.approverId) : opts.decidedByUserId;
  if (!decidedBy) throw new OpenwopError('forbidden_scope', 'A signed-in member is required to decide an approval.', 403, {});
  // The agency member the approved change is written under (ADR 0924 as-built 4).
  let writesAs = opts.clientVoter ? opts.clientVoter.sentBy : decidedBy;
  const cs = await getChangeSet(tenantId, orgId, changeSetId);
  if (!cs) return null;
  if (outcome === 'approved' && cs.hash !== approval.changeSetHash) {
    throw new OpenwopError('conflict', 'This approval is for a different version of the change. Reload it and review what will be written.', 409, { reason: 'change_set_mismatch' });
  }
  // ADR 0924 P2b (review § 3.1) — on a two-party row the change is written under
  // the AGENCY voter, whichever party voted last; the link's sender is never the
  // writer.
  if (outcome === 'approved' && isTwoPartyRow(approval) && opts.clientVoter) {
    const agencyVote = (await listGateDecisions(approvalId)).find((d) => d.party === 'agency' && d.outcome === 'approved');
    if (!agencyVote) throw new OpenwopError('conflict', 'The agency has not approved this change yet.', 409, { reason: 'agency_vote_missing' });
    writesAs = agencyVote.reviewerRef;
  }
  // ADR 1258 — the candidate writes it if they can still edit the client's work.
  // If not, and the row records its author, the change is written as the author,
  // who must still be able to edit it. Re-checked here, at apply.
  let writtenAs: 'voter' | 'author' = 'voter';
  if (outcome === 'approved') {
    const canWrite = async (subject: string): Promise<boolean> => {
      const access = await resolveEffectiveAccess(tenantId, { subject, orgId }).catch(() => null);
      return access !== null && access.scopes.includes('workspace:write');
    };
    // ADR 0924 D5 — a single-party member approve was never write-checked here;
    // the destination write checks its writer. ADR 1258 adds the fallback only.
    // Keyed on the author FIELD, not on `changeSetAuthorOf`: an erased author
    // (`[erased]`) is no one to write as, but the row still had an author, so the
    // check still runs and refuses `writer_unavailable` before anything is
    // recorded (#7179 review: keying on the resolved author skipped it).
    const recordedAuthor = typeof approval.changeSetProposedBy === 'string' && approval.changeSetProposedBy !== '';
    const mustCheck = isTwoPartyRow(approval) || opts.clientVoter !== undefined || recordedAuthor;
    if (mustCheck && !(await canWrite(writesAs))) {
      const author = changeSetAuthorOf(approval);
      if (author && await canWrite(author)) {
        writesAs = author;
        writtenAs = 'author';
      } else {
        throw new OpenwopError('conflict', author
          ? 'Neither the approver nor the person who sent this for review can edit this client’s work now. Someone who can will need to send it for review again.'
          : 'The agency approver can no longer edit this client’s work. Someone who can will need to approve it.', 409, { reason: 'writer_unavailable' });
      }
    }
  }
  // ADR 0924 Q2 (user decision 2026-11-19) — a client's reject is "request changes".
  const changesRequested = outcome === 'rejected' && opts.clientVoter !== undefined;

  if (opts.clientVoter && outcome === 'approved') {
    await clientDecisions.put({ tenantId, orgId, approvalId, approverId: opts.clientVoter.approverId, writesAs, at: new Date().toISOString() });
  }
  const lock = await resolveApproval(approvalId, {
    status: outcome,
    decidedBy,
    ...(opts.note !== undefined ? { note: opts.note } : {}),
  });
  if (!lock) return null;
  if (!lock.changed) return { approval: lock.approval, changed: false };

  if (outcome === 'rejected') {
    await transitionChangeSet(tenantId, orgId, changeSetId, ['in_review'], 'rejected', changesRequested ? { rejectedAs: 'changes_requested' } : {});
    auditOps(tenantId, 'approval.rejected', { orgId, changeSetId, changeSetHash: cs.hash, approvalId, by: decidedBy, ...(changesRequested ? { reason: 'changes_requested' } : {}) });
    return { approval: lock.approval, changed: true };
  }
  try {
    if (!(await transitionChangeSet(tenantId, orgId, changeSetId, ['in_review'], 'approved', { writtenAs }))) {
      throw new OpenwopError('conflict', 'The change set changed while it was being approved. Try again.', 409, { reason: 'change_set_changed' });
    }
    if (!startExecution) throw new OpenwopError('conflict', 'Campaign operations cannot start the change on this host.', 409, { reason: 'execution_unavailable' });
    const runId = await startExecution({ tenantId, orgId, approvalId, changeSetId, changeSetHash: cs.hash, approvedBy: writesAs });
    // ADR 1258 D4 — who approved, who it is written as, and by which rule.
    auditOps(tenantId, 'approval.approved', { orgId, changeSetId, changeSetHash: cs.hash, approvalId, by: decidedBy, writesAs, writtenAs, runId });
    return { approval: { ...lock.approval, runId }, changed: true };
  } catch (err) {
    await transitionChangeSet(tenantId, orgId, changeSetId, ['approved'], 'in_review');
    await reopenApproval(approvalId);
    throw err;
  }
}

/**
 * ADR 0924 P2a (review H4) — the per-row SLA expiry, through the kind. It used to
 * be a raw `resolveApproval(rejected)`, which left the change set `in_review`, its
 * links alive (answering the package and 404ing the decision) and its votes in
 * the ledger. Now the row is rejected by `system:sla-expiry` with the note
 * `sla_expired`, the change set moves to `rejected`, every link of it is dropped,
 * the ledger is cleared and the expiry is audited. No change-set row carries an
 * SLA until 0924 P2b attaches the 14-day expiry (user decision 2026-11-19, Q1).
 */
async function expireChangeSetReview(approval: PendingApproval): Promise<boolean> {
  if (approval.kind !== 'campaign-change-set') return false;
  const tenantId = approval.tenantId;
  const orgId = approval.orgId ?? '';
  const changeSetId = approval.changeSetId ?? '';
  const lock = await resolveApproval(approval.approvalId, { status: 'rejected', note: 'sla_expired', decidedBy: SLA_EXPIRY_ACTOR });
  if (!lock?.changed) return false;
  await transitionChangeSet(tenantId, orgId, changeSetId, ['in_review'], 'rejected');
  try {
    const { revokeLinksForChangeSet } = await import('./portal.js');
    await revokeLinksForChangeSet(tenantId, orgId, changeSetId);
  } catch (err) {
    log.warn('campaign_ops_expiry_link_cleanup_failed', { changeSetId, error: err instanceof Error ? err.message : String(err) });
  }
  await clearDecisions(approval.approvalId);
  auditOps(tenantId, 'approval.expired', { orgId, changeSetId, changeSetHash: approval.changeSetHash, approvalId: approval.approvalId, reason: 'sla_expired', by: SLA_EXPIRY_ACTOR });
  return true;
}
const SLA_EXPIRY_ACTOR = 'system:sla-expiry';

export function registerChangeSetApproval(): void {
  registerCampaignChangeSetApprovalHandler(finalizeChangeSet);
  registerApprovalVoteHooks('campaign-change-set', {
    voteCheck: checkChangeSetVote,
    staleVotes: staleChangeSetVotes,
    expire: expireChangeSetReview,
    acceptsClientVotes: true,
  });
}

/** ADR 1227 P5 (PRV-7) — the client approval decisions, through each store's tenant index with the tenant
 *  re-checked on every row. Read only. */
export async function exportClientDecisionRows(tenantId: string): Promise<{ clientDecisions: ClientDecision[] }> {
  if (!tenantId) return { clientDecisions: [] };
  return {
    clientDecisions: (await clientDecisions.listForTenantIndexed(tenantId)).filter((r) => r.tenantId === tenantId),
  };
}
