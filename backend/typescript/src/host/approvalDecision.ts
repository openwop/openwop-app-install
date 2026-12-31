/**
 * Approval decision core (ADR 0068 §Phase 3) — the single owner of "what a
 * claim/reject DOES".
 *
 * The claim/reject decision (handler dispatch for content-publish + assistant
 * actions, run-start + kanban for run-proposals, CAS finality, audit) used to
 * live inline in `routes/approvals.ts`. ADR 0068 adds a SECOND caller — the
 * unified `/reviews/:reviewId/actions/:action` surface — so the logic is
 * extracted here and BOTH routes call it. There is exactly one decision path;
 * the projection route never re-implements it (single-source-of-truth).
 *
 * Behavior is byte-for-byte the existing route behavior; the approvals route
 * tests are the regression guard.
 *
 * @see routes/approvals.ts — the original inbox routes (now thin callers)
 * @see host/reviewProjection.ts — the unified review surface (the new caller)
 */

import { OpenwopError } from '../types.js';
import type { HostAdapterSuite } from './index.js';
import type { Storage } from '../storage/storage.js';
import type { PlanExemptScope } from './operatorPlanExemption.js';
import { getRosterEntry } from './rosterService.js';
import { applyBoardCommand, getBoard, moveCard, setCardLastRun, notifyBoardChanged, todoColumnOf, workingColumnOf } from './kanbanService.js';
import { startWorkflowRun } from './runStarter.js';
import { fireJob } from './scheduleDaemon.js';
import { getJob } from './schedulingService.js';
import { resolveTenantWorkflow } from './resolveLaunchDefinition.js';
import { resolveEffectiveAccess } from './accessControlService.js';
import { isEligibleApprover, consumeVoteIdentity, policyApproverRefs } from './approverResolution.js';
import { recordPersonDecision, votePersonOf, tallyDecisions, evaluateQuorumTally, readRejectionPolicy, listGateDecisions, dropDecision, type ReviewDecision } from './reviewDecisionLedger.js';
import { voteOwner, type DeciderIdentity } from './approvalIdentity.js';
import { emitReviewUpdatedSignal } from '../notifications/notify.js';
import { resumeRunsAwaitingApproval } from './autonomyPolicy/waiters.js';
import { createLogger } from '../observability/logger.js';
import {
  getApproval,
  resolveApproval,
  assertApprovalEligibility,
  attachRunId,
  getAssistantActionApprovalHandler,
  getContentApprovalHandler,
  getEmailSendApprovalHandler, getFunnelPublishApprovalHandler,
  getAnonSurfaceWriteApprovalHandler, getCollabProposalApprovalHandler, type CollabAboutChoice,
  getStrategyActivationApprovalHandler,
  getCampaignChangeSetApprovalHandler,
  getPlaybookRolloutApprovalHandler,
  getStrategyCheckInApprovalHandler,
  getScenarioSelectApprovalHandler,
  getContactMergeApprovalHandler,
  getEnvironmentPromotionApprovalHandler,
  getDealerRegistrationApprovalHandler,
  getTerritoryTransitionApprovalHandler,
  getCommissionStatementApprovalHandler,
  getCommerceListingApprovalHandler,
  getComposedWorkflowApprovalHandler,
  type HostApprovalKind, type PendingApproval, reopenApproval } from './approvalService.js';
import { featureApprovalKind } from './approvalKindRegistry.js';
import { assertDeciderScope } from './approvalDecideScope.js';

const log = createLogger('host.approvalDecision');

export interface ApprovalDecisionDeps {
  storage: Storage;
  hostSuite: HostAdapterSuite;
}

export interface ApprovalDecisionCtx {
  tenantId: string;
  /** ADR 1355 — who is deciding, built from the authenticated request
   *  (`deciderIdentityOf`). REQUIRED, so a caller that forgets it does not compile;
   *  `undefined` says out loud that nobody is identified. Its `ref` is the id
   *  recorded and audited. */
  decider: DeciderIdentity | undefined;
  /** Optional reviewer note captured at decision time. */
  note?: string;
  /** ADR 1099 D13 — the item a member linked a client's message to while approving. */
  aboutChoice?: CollabAboutChoice;
  /** ADR 0198 — when the decider votes as a DELEGATE covering several
   *  principals, whose approval this vote consumes. Optional when they cover
   *  exactly one; rejected when they hold no active delegation from it. */
  actedFor?: string;
  /** ADR 0385 (chat-first-port F3) — whether the deciding caller is a host
   *  SUPERADMIN, computed at the HTTP boundary (where the principal/req is known)
   *  and threaded through for host-global kinds whose authority cannot be derived
   *  from `(tenantId, decider)` alone (commerce-listing-publish). Ignored by
   *  every tenant-scoped kind. */
  decidedBySuperadmin?: boolean;
  /** CC-GATE-3 (#7180 review) — the decider's ADR 1108 plan exemption, built at the
   *  HTTP boundary (`planExemptScopeOfRequest`) only for the listed operator, so a
   *  kind whose gate is an access read (the cms approval gate) reads the same answer
   *  the decider's own publish did. Re-checked downstream (`operatorPlanExempt`). */
  decidedByPlanExemption?: PlanExemptScope;
  /** ADR 0787 D5 — the spellings the scheduler's "Run now" knows this person by
   *  (`callerSpellingsIn`: in their own workspace also the older one that a schedule made
   *  before their session was bound keeps). Read ONLY to tell whether
   *  the approver is the person a held schedule acts as; it decides no authority. */
  startedBySpellings?: string[];
  /** The sole-admin self-approval ADR (D1) — set by the decide routes from the request's
   *  auth Subject only (`isHumanSignInSubject(requestSubjectV2(req))`). */
  decidedByHumanSession?: boolean;
  /** UX_UPGRADE-assistant R2 — the two REQUEST-level facts a kind's eligibility
   *  check cannot derive from `(tenantId, decider)`, threaded from the HTTP
   *  boundary the same way `decidedBySuperadmin` is:
   *
   *  - `decidedByWildcardOperator` — `principal.tenants:['*']`, and ONLY that.
   *    Deliberately NOT `isSuperadmin`, which is strictly wider (it also returns
   *    true for any tenant listed in `OPENWOP_SUPERADMIN_TENANTS`, and for every
   *    authenticated caller under `OPENWOP_FEATURE_TOGGLES_DEV_OPEN`). Using the
   *    wider one would let a `viewer` in a superadmin-listed workspace bypass a
   *    kind's gate — re-opening the hole the gate exists to close.
   *  - `decidedByPersonalOwner` — `isOwnPersonalWorkspace(req)`, i.e. the caller
   *    acting in their OWN personal/anon sandbox. This is a comparison between
   *    the request's tenant and its `personalTenant`; it is NOT `tenantId ===
   *    decidedBy`, which is a comparison across two different id namespaces and
   *    is never true for a real session. */
  decidedByWildcardOperator?: boolean;
  decidedByPersonalOwner?: boolean;
  /** ADR 0473 — the definition hash the reviewer's card DISPLAYED when they
   *  clicked approve (approve-what-you-see). Read from the HTTP body by both
   *  thin decide routes and threaded to the composed-workflow handler, which
   *  refuses (409 `proposal_stale`) when it no longer matches the live
   *  definition. Ignored by every other kind. */
  expectedDefinitionHash?: string;
  /** ADR 0862 D1 — the assistant-action card's `contentHash` the reviewer displayed when
   *  they approved. A SIBLING of `expectedDefinitionHash`, not a reuse of it: the two hash
   *  different objects, and one field meaning two things is how a check gets skipped. Read
   *  from the HTTP body by both thin decide routes; REQUIRED for an assistant-action
   *  approve (the handler refuses without it). ADR 0905 email approvals use the same
   *  request field for their separate full send-review digest, never the template hash. */
  expectedContentHash?: string;
  /** ADR 0924 D2 — the change-set hash the decider DISPLAYED. A third sibling of
   *  the two above, for the same reason: it hashes a different object. Required
   *  for a `campaign-change-set` approve. Ignored by every other kind. */
  expectedChangeSetHash?: string;
}

/**
 * ADR 0924 P2a (review C1/H2) — the lane a vote arrived on, which is what fixes
 * its party. The member decide routes (`claimApproval` / `rejectApproval`, and
 * through them `/reviews`) are always `agency`; only the campaign-ops client
 * portal passes `client`, after its own per-use link checks. No request body
 * reaches this value.
 */
export type VoteLane =
  | { party: 'agency' }
  | { party: 'client'; approverId: string; sentBy: string };

const AGENCY_LANE: VoteLane = { party: 'agency' };

/** The decision context the dispatch table sees: the caller's ctx plus the lane. */
export type DispatchCtx = ApprovalDecisionCtx & { lane?: VoteLane };

/**
 * ADR 0924 P2a — per-kind vote hooks, registered by the kind's owner at boot
 * (the handler-hook discipline: core never imports a feature).
 */
export interface ApprovalVoteHooks {
  /** Review C2 — runs on EVERY vote, before the vote is recorded or counted,
   *  including a vote that does not complete a quorum. Throws to refuse. */
  voteCheck?: (approval: PendingApproval, ctx: ApprovalDecisionCtx, outcome: 'approved' | 'rejected', lane: VoteLane) => Promise<void>;
  /** Review H3 — at completion, which EARLIER counted votes no longer hold.
   *  Each one returned is dropped from the ledger and audited; the row stays
   *  pending if the quorum is then no longer met. */
  staleVotes?: (approval: PendingApproval, votes: ReviewDecision[]) => Promise<Array<{ vote: ReviewDecision; reason: string }>>;
  /** Review H4 — the per-row SLA expiry, through the kind's own reject.
   *  Returns true when this call closed the row. */
  expire?: (approval: PendingApproval) => Promise<boolean>;
  /** The kind accepts votes on the `client` lane at all. */
  acceptsClientVotes?: true;
}

const voteHooks = new Map<string, ApprovalVoteHooks>();

export function registerApprovalVoteHooks(kind: string, hooks: ApprovalVoteHooks): void {
  voteHooks.set(kind, hooks);
}

const hooksOf = (a: PendingApproval): ApprovalVoteHooks | undefined => voteHooks.get(a.kind ?? 'run-proposal');

/**
 * ADR 0924 P2a (review H4) — expire a pending row through its kind when the
 * kind registered an expiry. `no_kind_expiry` leaves the caller's own expiry
 * path in charge, unchanged.
 */
export async function expireApprovalThroughKind(approval: PendingApproval): Promise<'closed' | 'unchanged' | 'no_kind_expiry'> {
  const expire = hooksOf(approval)?.expire;
  if (!expire) return 'no_kind_expiry';
  return (await expire(approval)) ? 'closed' : 'unchanged';
}

export interface ApprovalDecisionResult {
  approvalId: string;
  /** `pending` (ADR 0070) ⇒ a quorum vote was recorded but the gate is not yet
   *  resolved; `policy` carries the progress. */
  status: 'approved' | 'rejected' | 'pending';
  runId?: string;
  pageId?: string;
  actionId?: string;
  /** ADR 0924 — set for `campaign-change-set` decisions. */
  changeSetId?: string;
  /** ADR 0230 §B3 — set for `strategy-activation` decisions. */
  strategyId?: string;
  /** ADR 0458 §2.2 (correction) — set for `challenge-publish` decisions: the
   *  candidate + the challenge version the act published (or declined). */
  candidateId?: string;
  challengeId?: string;
  challengeVersion?: number;
  approval?: PendingApproval;
  /** Quorum progress, present when the approval carries a multi-approver policy. */
  policy?: QuorumProgress;
}

/** Quorum progress after a vote. `parties` (ADR 0924 P2b, review L2): a per-party
 *  gate's approvals by party, against each party's minimum. */
export interface QuorumProgress {
  requiredApprovals: number;
  approvals: number;
  rejections: number;
  parties?: Array<{ party: 'agency' | 'client'; min: number; approvals: number }>;
}

/**
 * Multi-approver gate (ADR 0070) — for an approval whose `policy.requiredApprovals
 * > 1`, each claim/reject is an eligibility-checked VOTE recorded in the durable
 * `review:decision` ledger (keyed by approvalId). Returns `finalize` only when
 * THIS outcome's threshold is met — so the caller's existing single-decision
 * finalize (run start / reject) runs exactly once, gated by the same CAS. Absent
 * policy ⇒ `finalize` immediately (the legacy path is byte-unchanged). That
 * includes a client-lane vote on a non-quorum change set (the ADR 0924 P1
 * portal, gated by the kind's `voteCheck` in `castApprovalVote`); the party
 * checks below apply to quorum rows only.
 */
async function evaluateQuorum(
  deps: ApprovalDecisionDeps,
  ctx: ApprovalDecisionCtx,
  approval: PendingApproval,
  outcome: 'approved' | 'rejected',
  lane: VoteLane,
): Promise<{ decision: 'finalize' } | { decision: 'pending'; progress: QuorumProgress }> {
  const required = approval.policy && approval.policy.requiredApprovals > 1 ? approval.policy.requiredApprovals : 0;
  if (required === 0) return { decision: 'finalize' }; // not a quorum approval — unchanged

  // Identity is the authenticated caller — never anonymous for a quorum vote.
  const reviewerRef = ctx.decider?.ref;
  if (!reviewerRef) throw new OpenwopError('forbidden', 'A quorum approval requires an authenticated approver.', 403, { approvalId: approval.approvalId });

  // ADR 0924 P2a (H1/H2) — on a QUORUM row, a per-party row admits only the
  // parties it lists, and a client vote counts only on a per-party row that
  // names the client. This check sits below the `required === 0` return above
  // ON PURPOSE: a non-quorum row (no policy, or requiredApprovals ≤ 1) keeps the
  // ADR 0924 P1 portal path, where one client vote finalizes alone. It reaches
  // here only through `castApprovalVote`, which first requires the kind's
  // `acceptsClientVotes` and runs its `voteCheck` (link, hash, currency).
  const perParty = approval.policy?.perParty;
  if ((perParty && !perParty.some((p) => p.party === lane.party)) || (!perParty && lane.party === 'client')) {
    throw new OpenwopError('forbidden', 'This approval does not take a vote from this party.', 403, { approvalId: approval.approvalId, reason: 'not_a_party' });
  }
  if (lane.party === 'client') {
    // The client lane's authority is the link, checked by the portal and by the
    // kind's `voteCheck` before this point; the member eligibility below does not
    // apply to someone who is not a member.
    return recordAndTally(deps, ctx, approval, outcome, lane, { countAs: reviewerRef }, required);
  }

  // Eligibility: an explicit approver list, else the approvals:respond scope.
  // INTENTIONAL DIVERGENCE from the runtime-interrupt path
  // (`routes/interrupts.ts` `assertEligibleApprover`): there an EMPTY approver
  // list is an OPEN gate (the `openwop-interrupt-quorum` conformance contract
  // requires it). HERE, an empty list still requires the `approvals:respond`
  // scope — pre-execution approvals start runs / publish pages (higher stakes),
  // are NOT on the RFC 0093 token wire, and have no conformance obligation, so
  // they stay default-secure. Do NOT "unify" these two without re-checking the
  // quorum conformance scenario.
  // ADR 0075 §D1/§D2 — resolve the gate's approver refs (explicit subjects ∪
  // group members ∪ role holders) through the single resolver, live + org-scoped.
  // A non-open gate admits ONLY the resolved subjects; an open gate (no refs of
  // any kind) keeps this surface's default-secure `approvals:respond` requirement
  // (the INTENTIONAL divergence from the interrupt path documented above).
  const gateRefs = policyApproverRefs(approval.policy); // ADR 0942 D7 — carries allowDelegation
  const gateCtx = { tenantId: ctx.tenantId, ...(approval.orgId ? { orgId: approval.orgId } : {}) };
  const { eligible, openGate } = await isEligibleApprover(reviewerRef, gateRefs, gateCtx);
  if (!openGate) {
    if (!eligible) throw new OpenwopError('forbidden', 'You are not an eligible approver for this gate.', 403, { approvalId: approval.approvalId });
  } else {
    const access = await resolveEffectiveAccess(ctx.tenantId, { subject: reviewerRef, ...(approval.orgId ? { orgId: approval.orgId } : {}) });
    if (!(access.scopes as readonly string[]).includes('approvals:respond')) {
      throw new OpenwopError('forbidden', 'Approving this gate requires the approvals:respond scope.', 403, { approvalId: approval.approvalId });
    }
  }

  // ADR 0198 §identity — the vote consumes exactly ONE identity: the reviewer
  // themselves when directly eligible (or on an open gate), else the single
  // principal their active delegation covers (explicit `actedFor` when they
  // cover several). The ledger dedups on the CONSUMED identity, so a
  // principal + delegate pair can never count twice.
  const identity = openGate
    ? { countAs: reviewerRef }
    : await consumeVoteIdentity(reviewerRef, gateRefs, gateCtx, ctx.actedFor);
  return recordAndTally(deps, ctx, approval, outcome, lane, identity, required);
}

type QuorumStep = { decision: 'finalize' } | { decision: 'pending'; progress: QuorumProgress };

/** Record one vote (dedup per consumed identity), tally, and decide. Shared by
 *  both lanes so the client vote lands in the SAME ledger and the SAME threshold
 *  function as a member vote (review C1). */
async function recordAndTally(
  deps: ApprovalDecisionDeps,
  ctx: ApprovalDecisionCtx,
  approval: PendingApproval,
  outcome: 'approved' | 'rejected',
  lane: VoteLane,
  identity: { countAs: string; actedBy?: string },
  required: number,
): Promise<QuorumStep> {
  const perParty = approval.policy?.perParty;
  // ADR 1355 D4 — the vote counts for a PERSON: the decider, or the principal they
  // act for. An earlier vote of theirs under another id is replaced.
  const who = await voteOwner(ctx.decider, identity.countAs);
  await recordPersonDecision({
    gateId: approval.approvalId,
    reviewerRef: identity.countAs,
    ...(identity.actedBy ? { actedBy: identity.actedBy } : {}),
    tenantId: approval.tenantId, // ADR 0464 — tenant-scope the row for subject erasure.
    outcome,
    // ADR 0924 P2a (H2) — the party comes from the lane, never from the body or the ref.
    ...(perParty ? { party: lane.party } : {}),
    ...(ctx.note ? { reason: ctx.note } : {}),
    decidedAt: new Date().toISOString(),
  }, who);
  // Single source of truth for the threshold + rejection math (ADR 0070), shared
  // with the runtime-interrupt path. Finalize only when THIS vote's outcome is the
  // one the tally now resolves to (a claim never starts the run on a reject-won
  // gate, and vice-versa).
  const policy = {
    requiredApprovals: required,
    // ADR 0600 §6 — the shared READER (coerce, never refuse; see its docblock).
    rejectionPolicy: readRejectionPolicy(approval.policy?.rejectionPolicy),
    ...(perParty ? { perParty } : {}),
  };
  let tally = await tallyDecisions(approval.approvalId);
  let verdict = evaluateQuorumTally(tally, policy);

  // ADR 0924 P2a (review H3) — completing a quorum re-checks every EARLIER vote
  // live. A vote whose voter has since lost the right to cast it is dropped and
  // audited; if the quorum is then no longer met the row stays pending.
  const staleVotes = hooksOf(approval)?.staleVotes;
  if (outcome === 'approved' && verdict === 'accept' && staleVotes) {
    const earlier: ReviewDecision[] = [];
    for (const d of await listGateDecisions(approval.approvalId)) {
      if (d.outcome !== 'rejected' && (await votePersonOf(d)) !== who.person) earlier.push(d);
    }
    const stale = await staleVotes(approval, earlier);
    for (const s of stale) {
      await dropDecision(s.vote);
      auditDecision(deps, ctx, 'approval.vote-dropped', `approval:${approval.approvalId}`, {
        ...baseAuditPayload(approval), voter: s.vote.reviewerRef, ...(s.vote.party ? { party: s.vote.party } : {}), reason: s.reason,
      });
    }
    if (stale.length > 0) {
      tally = await tallyDecisions(approval.approvalId);
      verdict = evaluateQuorumTally(tally, policy);
    }
  }
  const progress: QuorumProgress = {
    requiredApprovals: required, approvals: tally.accepts.length, rejections: tally.rejects.length,
    ...(perParty ? { parties: perParty.map((p) => ({ party: p.party, min: p.min, approvals: tally.acceptsByParty?.[p.party]?.length ?? 0 })) } : {}),
  };
  if ((outcome === 'approved' && verdict === 'accept') || (outcome === 'rejected' && verdict === 'reject')) {
    return { decision: 'finalize' };
  }
  return { decision: 'pending', progress };
}

/** Fetch + tenant-guard a pending approval, or throw the canonical error. Shared
 *  by both decision verbs so the not-found / already-resolved mapping is uniform. */
async function loadPending(tenantId: string, approvalId: string): Promise<PendingApproval> {
  const approval = await getApproval(approvalId);
  if (!approval || approval.tenantId !== tenantId) {
    throw new OpenwopError('not_found', 'Approval not found.', 404, { approvalId });
  }
  // ADR 0959: the owner may need to reconcile the rollout after its approval
  // committed. Eligibility still runs below; the owner cannot reverse that
  // decision, and the dispatch reports the existing outcome as a conflict.
  if (approval.status !== 'pending' && approval.kind !== 'playbook-rollout') {
    throw new OpenwopError('conflict', `Approval already ${approval.status}.`, 409, { status: approval.status });
  }
  return approval;
}

/** ADR 0878 D6 — the decider as an org-scoped action check needs them. */
function deciderOf(ctx: ApprovalDecisionCtx): { spellings: string[]; isOperator?: boolean; isPersonalOwner?: boolean } {
  return {
    spellings: [...(ctx.decider?.grantIds ?? [])],
    ...(ctx.decidedByWildcardOperator ? { isOperator: true } : {}),
    ...(ctx.decidedByPersonalOwner ? { isPersonalOwner: true } : {}),
  };
}

function auditDecision(deps: ApprovalDecisionDeps, ctx: ApprovalDecisionCtx, action: string, resource: string, payload: Record<string, unknown>): void {
  void deps.storage
    .appendAudit({
      timestamp: new Date().toISOString(),
      principalId: ctx.decider?.ref ?? 'unknown',
      action,
      resource,
      outcome: 'success',
      payload,
    })
    .catch(() => {});
}

/** ADR 0074 — broadcast a `review.updated` cache hint after an approval decision
 *  (or quorum vote) so every live review surface (chat card, Reviews tab, inbox)
 *  reconciles regardless of which surface/client decided it. The reviewId mirrors
 *  the ADR 0068 projection (`approval:${approvalId}`). Best-effort + non-persisted. */
function announceReview(tenantId: string, result: ApprovalDecisionResult): ApprovalDecisionResult {
  emitReviewUpdatedSignal({
    tenantId,
    reviewId: `approval:${result.approvalId}`,
    status: result.status,
    approvalId: result.approvalId,
    ...(result.runId ? { runId: result.runId } : {}),
    ...(result.policy ? { policy: result.policy } : {}),
  });
  return result;
}

// ── kind → decision dispatch (APPR-1 / APPR-2) ───────────────────────────────
// The claim/reject verbs used to inline the same fetch-handler → run → map-errors
// → audit → announce sequence per feature kind (24 branches, no exhaustiveness
// guard). That shape is now ONE table keyed by `PendingApproval['kind']`: each
// feature kind names its handler-getter, its "not composed" label, and functions
// yielding its audit (action + resource + payload) and result echo. The
// `satisfies Record<DecidableKind, …>` below makes a NEW host approval kind that
// lacks an entry a COMPILE error — the guard the if-chain never had. A FEATURE kind
// brings its recipe through `registerFeatureApprovalKind` (ADR 1031 P2).

/** The common shape every feature-registered decision handler satisfies: apply
 *  the governed effect (enforcing its own scope + IDOR) and report whether THIS
 *  call performed the pending→resolved transition. The superset `opts` carries
 *  `isSuperadmin` for the one host-global kind (commerce-listing-publish);
 *  tenant-scoped handlers ignore it (they are assignable to this wider type). */
export type FeatureApprovalHandler = (
  tenantId: string,
  approvalId: string,
  outcome: 'approved' | 'rejected',
  opts: { decider: DeciderIdentity | undefined; decidedByUserId?: string; note?: string; isSuperadmin?: boolean; expectedDefinitionHash?: string; expectedChangeSetHash?: string; expectedContentHash?: string; clientVoter?: { approverId: string; sentBy: string }; aboutChoice?: CollabAboutChoice; exemption?: PlanExemptScope },
) => Promise<{ approval: PendingApproval; changed: boolean } | null>;

/** One feature kind's decision recipe — everything the shared dispatcher needs to
 *  run the claim OR reject of that kind identically. */
export interface FeatureKindDispatch {
  /** The core hook the owning feature registered its handler on. */
  getHandler: () => FeatureApprovalHandler | null;
  /** Label for the "…​ feature is not composed on this host." 409. */
  notComposedLabel: string;
  /** Audit action + resource + payload for this (kind, outcome). */
  audit: (a: PendingApproval, outcome: 'approved' | 'rejected') => { action: string; resource: string; payload: Record<string, unknown> };
  /** Extra handler opts derived from the decision context —
   *  commerce-listing-publish threads `isSuperadmin`; composed-workflow
   *  threads `expectedDefinitionHash` (ADR 0473). */
  handlerOpts?: (ctx: DispatchCtx) => { isSuperadmin?: boolean; expectedDefinitionHash?: string; expectedChangeSetHash?: string; expectedContentHash?: string; clientVoter?: { approverId: string; sentBy: string }; aboutChoice?: CollabAboutChoice; exemption?: PlanExemptScope };
  /** Extra result fields echoed to the caller (pageId / strategyId / the
   *  composed-workflow runId). Receives the DECIDED row (post-handler), so
   *  fields the handler attaches (`runId`) are visible. */
  result?: (a: PendingApproval) => Partial<ApprovalDecisionResult>;
}

/** Every decidable HOST approval kind (absent ⇒ `run-proposal`). Feature kinds
 *  are looked up in `approvalKindRegistry` (`dispositionOf`). */
type DecidableKind = HostApprovalKind;
/** A kind either dispatches through a feature recipe, or keeps one of the three
 *  bespoke finalizers (run-proposal / campaign-spend / assistant-action). */
type KindDisposition =
  | FeatureKindDispatch
  | 'run-proposal'
  | 'campaign-spend'
  | 'assistant-action'
  | 'compensation-action'
  | 'claude-code-permission'
  | 'warehouse-load';

/** The shared `{ approvalId, tenantId }` head every audit payload carries. */
const baseAuditPayload = (a: PendingApproval): Record<string, unknown> => ({ approvalId: a.approvalId, tenantId: a.tenantId });

const KIND_DISPATCH = {
  // ADR 0066 — content-publish: the CMS handler publishes/rejects the page.
  'content-publish': {
    getHandler: getContentApprovalHandler,
    notComposedLabel: 'CMS',
    audit: (a, o) => (a.contentSubject === 'release' // ADR 1366 — one review of a whole release
      ? { action: o === 'approved' ? 'cms.release.review-approved' : 'cms.release.review-rejected', resource: `cms-release:${a.releaseId}`, payload: { ...baseAuditPayload(a), orgId: a.orgId, contentHash: a.contentHash } }
      : { action: o === 'approved' ? 'cms.page.published' : 'cms.page.rejected', resource: `cms-page:${a.pageId}`, payload: { ...baseAuditPayload(a), orgId: a.orgId } }),
    result: (a) => ({ pageId: a.pageId }),
    // MyndHyve B2 — the handler lets a superadmin decide on the reserved system
    // site only (ADR 0027 authority); every real org still needs the org scope.
    // CC-GATE-3 — the decider's exemption, for the self-approval gate read.
    handlerOpts: (ctx) => ({ ...(ctx.decidedBySuperadmin ? { isSuperadmin: true } : {}), ...(ctx.decidedByPlanExemption ? { exemption: ctx.decidedByPlanExemption } : {}) }),
  },
  // ADR 0905 D3 — email-campaign-send: the email handler moves the campaign to
  // `approved` (approve) or back to a draft with the reviewer's note (reject).
  'email-campaign-send': {
    getHandler: getEmailSendApprovalHandler,
    notComposedLabel: 'Email',
    handlerOpts: (ctx) => ({ expectedContentHash: ctx.expectedContentHash }),
    audit: (a, o) => ({ action: o === 'approved' ? 'email.campaign.send-approved' : 'email.campaign.send-rejected', resource: `email-campaign:${a.emailSend?.campaignId ?? a.approvalId}`, payload: { ...baseAuditPayload(a), orgId: a.orgId, templateVersion: a.emailSend?.templateVersion, contentHash: a.emailSend?.contentHash } }),
  },
  // ADR 0948 P1b — funnel-publish: the funnels handler publishes the funnel exactly as
  // pinned (approve) or leaves it a draft (reject). The only node-reachable publish.
  'funnel-publish': {
    getHandler: getFunnelPublishApprovalHandler,
    notComposedLabel: 'Funnels',
    audit: (a, o) => ({ action: o === 'approved' ? 'funnels.funnel.publish-approved' : 'funnels.funnel.publish-rejected', resource: `funnel:${a.funnelPublish?.funnelId ?? a.approvalId}`, payload: { ...baseAuditPayload(a), orgId: a.orgId, digest: a.funnelPublish?.digest } }),
  },
  // ADR 0264 / CDP-B — contact-merge: the CRM handler merges (approve) / declines.
  'contact-merge': {
    getHandler: getContactMergeApprovalHandler,
    notComposedLabel: 'CRM',
    audit: (a, o) => o === 'approved'
      ? { action: 'crm.contact.merged', resource: `crm-contact:${a.survivorContactId}`, payload: { ...baseAuditPayload(a), sourceContactId: a.sourceContactId } }
      : { action: 'crm.contact.merge_rejected', resource: `crm-contact:${a.survivorContactId}`, payload: baseAuditPayload(a) },
  },
  // ADR 0387 / H2 — environment-promotion: the pointer move (approve) / rejected row.
  'environment-promotion': {
    getHandler: getEnvironmentPromotionApprovalHandler,
    notComposedLabel: 'Environments',
    audit: (a, o) => ({ action: o === 'approved' ? 'environments.promotion.approved' : 'environments.promotion.rejected', resource: `env:${a.envPromotion?.toEnv ?? a.approvalId}`, payload: baseAuditPayload(a) }),
  },
  // ADR 0385 (chat-first-port F3) — commerce-listing-publish: operator (SUPERADMIN)
  // flips the listing; `isSuperadmin` is threaded from the HTTP boundary.
  'commerce-listing-publish': {
    getHandler: getCommerceListingApprovalHandler,
    notComposedLabel: 'Commerce Connect',
    audit: (a, o) => ({ action: o === 'approved' ? 'commerce-connect.listing.approved' : 'commerce-connect.listing.rejected', resource: `commerce-listing:${a.commerceListing?.packName ?? a.approvalId}`, payload: baseAuditPayload(a) }),
    handlerOpts: (ctx) => (ctx.decidedBySuperadmin ? { isSuperadmin: true } : {}),
  },
  // CFP-1 (D9) — the field-sales trio (formerly via dispatchFieldSalesDecision).
  'dealer-registration': {
    getHandler: getDealerRegistrationApprovalHandler,
    notComposedLabel: 'Dealers',
    audit: (a, o) => ({ action: o === 'approved' ? 'dealers.registration.approved' : 'dealers.registration.rejected', resource: `dealer-registration:${a.dealerRegistration?.regId ?? a.approvalId}`, payload: { ...baseAuditPayload(a), orgId: a.orgId } }),
  },
  'territory-model-transition': {
    getHandler: getTerritoryTransitionApprovalHandler,
    notComposedLabel: 'Territories',
    audit: (a, o) => ({ action: `territories.model.${a.territoryTransition?.transition ?? 'transition'}-${o === 'approved' ? 'approved' : 'rejected'}`, resource: `territory-model:${a.territoryTransition?.modelId ?? a.approvalId}`, payload: { ...baseAuditPayload(a), orgId: a.orgId } }),
  },
  'commission-statement': {
    getHandler: getCommissionStatementApprovalHandler,
    notComposedLabel: 'Sales Commissions',
    audit: (a, o) => ({ action: o === 'approved' ? 'commissions.statement.approved' : 'commissions.statement.rejected', resource: `commission-statement:${a.commissionStatement?.statementId ?? a.approvalId}`, payload: { ...baseAuditPayload(a), orgId: a.orgId } }),
  },
  // ADR 0924 — campaign-change-set: the campaign-ops handler checks the hash the
  // decider saw and the request/asset versions, then starts the execution run.
  'campaign-change-set': {
    getHandler: getCampaignChangeSetApprovalHandler,
    notComposedLabel: 'Campaign operations',
    audit: (a, o) => ({ action: o === 'approved' ? 'campaign-ops.change-set.approved' : 'campaign-ops.change-set.rejected', resource: `campaign-change-set:${a.changeSetId}`, payload: { ...baseAuditPayload(a), orgId: a.orgId, changeSetHash: a.changeSetHash } }),
    // ADR 0924 P2a — the finalizing vote's lane reaches the handler, so a client
    // finalize records who the change is written under (the link's sender).
    handlerOpts: (ctx) => ({
      ...(ctx.expectedChangeSetHash !== undefined ? { expectedChangeSetHash: ctx.expectedChangeSetHash } : {}),
      ...(ctx.lane?.party === 'client' ? { clientVoter: { approverId: ctx.lane.approverId, sentBy: ctx.lane.sentBy } } : {}),
    }),
    result: (a) => ({ changeSetId: a.changeSetId }),
  },
  // ADR 0959 D7 — playbook-rollout: the campaign-playbooks handler re-plans, checks the
  // plan hash the approver saw and separation of duties, then moves the rollout.
  'playbook-rollout': {
    getHandler: getPlaybookRolloutApprovalHandler,
    notComposedLabel: 'Campaign playbooks',
    audit: (a, o) => ({ action: o === 'approved' ? 'campaign-playbooks.rollout.approved' : 'campaign-playbooks.rollout.rejected', resource: `playbook-rollout:${a.playbookRolloutId}`, payload: { ...baseAuditPayload(a), playbookId: a.playbookId, planHash: a.playbookRolloutPlanHash } }),
  },
  // ADR 0230 §B3 — strategy-activation: the strategy transition; echoes strategyId.
  'strategy-activation': {
    getHandler: getStrategyActivationApprovalHandler,
    notComposedLabel: 'Strategy',
    audit: (a, o) => ({ action: o === 'approved' ? 'strategy.strategy.activation-approved' : 'strategy.strategy.activation-rejected', resource: `strategy:${a.strategyId}`, payload: { ...baseAuditPayload(a), orgId: a.orgId } }),
    result: (a) => ({ strategyId: a.strategyId }),
  },
  // CHAT-FIRST-PORT-AUDIT D3 — strategy-checkin: confirm (approve) / dismiss (reject).
  'strategy-checkin': {
    getHandler: getStrategyCheckInApprovalHandler,
    notComposedLabel: 'Strategy',
    audit: (a, o) => ({ action: o === 'approved' ? 'strategy.checkin.confirmed' : 'strategy.checkin.dismissed', resource: `strategy:${a.strategyId}`, payload: { ...baseAuditPayload(a), orgId: a.orgId, checkInId: a.strategyCheckIn?.checkInId } }),
    result: (a) => ({ strategyId: a.strategyId }),
  },
  // CHAT-FIRST-PORT-AUDIT D3 — pm-scenario-select: select as plan of record / decline.
  'pm-scenario-select': {
    getHandler: getScenarioSelectApprovalHandler,
    notComposedLabel: 'Priority Matrix',
    audit: (a, o) => ({ action: o === 'approved' ? 'priority-matrix.scenario.selected' : 'priority-matrix.scenario.select-rejected', resource: `pm-scenario:${a.scenarioSelect?.scenarioId ?? a.approvalId}`, payload: { ...baseAuditPayload(a), orgId: a.orgId } }),
  },
  // ADR 0469 — anon-surface-write: the anonymousActor handler EXECUTES the held
  // tool + egress on approve (deferred execution), records nothing on reject. A
  // REGISTERED handler (not the run-proposal fallthrough — its `workflowId` is
  // empty, which the run-proposal finalizer would 422 on).
  'anon-surface-write': {
    getHandler: getAnonSurfaceWriteApprovalHandler,
    notComposedLabel: 'Anonymous surface',
    audit: (a, o) => ({ action: o === 'approved' ? 'anon.surface.write.approved' : 'anon.surface.write.rejected', resource: `widget:${a.anonSurfaceWrite?.widgetId ?? a.approvalId}`, payload: { ...baseAuditPayload(a), tool: a.anonSurfaceWrite?.tool.name } }),
  },
  // ADR 1099 D6 (P3) — collab-proposal: one item an outside collaborator proposed.
  // The handler (host/collabProposals.ts) applies it through the client tool on
  // approve (CAS first); reject writes nothing.
  'collab-proposal': {
    getHandler: getCollabProposalApprovalHandler,
    notComposedLabel: 'Project collaboration',
    audit: (a, o) => ({ action: o === 'approved' ? 'collab.proposal.approved' : 'collab.proposal.rejected', resource: `${a.collabProposal?.resource.kind ?? 'resource'}:${a.collabProposal?.resource.id ?? a.approvalId}`, payload: { ...baseAuditPayload(a), orgId: a.orgId, grantId: a.collabProposal?.grantId, tool: a.collabProposal?.toolId, ...(o === 'approved' && a.collabProposal?.aboutChosen !== undefined ? { aboutChosen: a.collabProposal.aboutChosen } : {}) } }),
    handlerOpts: (ctx) => (ctx.aboutChoice ? { aboutChoice: ctx.aboutChoice } : {}),
  },
  // ADR 0473 — composed-workflow: the propose→review→approve-to-run gate. The
  // registered handler (host/workflowComposeTool.ts) EXECUTES on approve — CAS
  // first, then the post-CAS definition-hash re-verify (approve-what-you-see),
  // then the ONE startWorkflowRun recipe; reject archives the transient draft.
  // `result` reads the DECIDED row so the approve response carries the runId.
  'composed-workflow': {
    getHandler: getComposedWorkflowApprovalHandler,
    notComposedLabel: 'Workflow proposals',
    audit: (a, o) => ({ action: o === 'approved' ? 'workflows.proposal.approved' : 'workflows.proposal.rejected', resource: `workflow:${a.workflowId}`, payload: { ...baseAuditPayload(a), definitionHash: a.composedWorkflow?.definitionHash, ...(a.composedWorkflow?.approvedDefinitionHash ? { approvedDefinitionHash: a.composedWorkflow.approvedDefinitionHash } : {}), agentProfileId: a.composedWorkflow?.agentProfileId } }),
    handlerOpts: (ctx) => (ctx.expectedDefinitionHash !== undefined ? { expectedDefinitionHash: ctx.expectedDefinitionHash } : {}),
    result: (a) => ({ ...(a.runId ? { runId: a.runId } : {}) }),
  },
  // Bespoke finalizers, kept inline in claim/reject below.
  'run-proposal': 'run-proposal',
  'campaign-spend': 'campaign-spend',
  // ADR 0945 × 0942 — the claim IS the decision; the publish gate re-checks it.
  'creative-publish-review': 'campaign-spend',
  'assistant-action': 'assistant-action',
  // R2 UCP-P2-B1 (review B-1) — commerce-spend is a SPEND SIGN-OFF, not a run: the
  // claim IS the approve. It used to fall through to the run-proposal finalizer, which
  // requires a roster entry and a resolvable `workflowId` — and
  // `createCommerceSpendApproval` writes both EMPTY, so every Approve threw
  // "Proposing agent no longer exists" and left the row pending. The comment here
  // claimed these were "decided on their own feature routes"; no such route exists,
  // and every test in the repo approved by calling `resolveApproval` directly, which
  // is exactly why the gap was invisible. (The same trap is documented 20 lines above
  // for `anon-surface-write`.) `campaign-spend` is the correct disposition: resolve +
  // audit, no dispatch — the feature re-checks the approval on its next attempt.
  'commerce-spend': 'campaign-spend',
  // ADR 1024 D3.3 (`CDP2WF-6`) — this said "decided on their own feature routes"
  // and mapped to `run-proposal`. No such route exists, and the run-proposal
  // finalizer looks up a roster entry the row never has (`rosterId:''`), so every
  // inbox approve answered 404 "Proposing agent no longer exists" — the third kind
  // to fall into this trap (commerce-spend and challenge-publish are the others).
  // Its OWN disposition, not `campaign-spend`: that finalizer audits an ad budget
  // and resumes waiters; a warehouse load has neither (the node returns
  // `requires_approval` and never suspends). Who may decide is the destination-sync
  // eligibility check (separation of duties).
  'warehouse-load': 'warehouse-load',
  // ADR 0554 P2 / RFC 0151 §E — compensation-action: the decision IS the whole
  // act here. There is no handler to dispatch, because the unwind that raised
  // this card has already stopped at the paused obligation; resuming it is P3
  // (Operations recovery), and the ledger row is what the resume reads.
  //
  // Its OWN disposition rather than reusing `campaign-spend`: that finalizer
  // audits as `campaign.ads.spend-approved`, and §E requires every override to
  // be audited — an audit line naming an ad budget for an authorization to
  // reverse a payment is worse than no line, because it is greppable and wrong.
  'compensation-action': 'compensation-action',
  // ADR 0785 P4 — the decision IS the act: the waiting MCP tool reads the decided
  // row. Its OWN disposition so the audit line names what was decided (the
  // compensation-action lesson: a reused finalizer audits the wrong act).
  'claude-code-permission': 'claude-code-permission',
} satisfies Record<DecidableKind, KindDisposition>;

/** ADR 1031 P2 — the host table first, then a feature-registered kind's recipe.
 *  A kind in neither has no disposition and reaches the run-proposal finalizer,
 *  exactly as an unlisted kind always did. */
function dispositionOf(kind: string | undefined): KindDisposition | undefined {
  const k = kind ?? 'run-proposal';
  if (Object.prototype.hasOwnProperty.call(KIND_DISPATCH, k)) return KIND_DISPATCH[k as DecidableKind];
  return featureApprovalKind(k)?.decision;
}

/**
 * Run one feature kind's claim OR reject: fetch its handler, dispatch (with any
 * extra opts), map the not-composed / vanished / already-resolved cases to the
 * canonical errors, audit, announce. The ONE shape all feature kinds share
 * (APPR-1/APPR-2) — including the former field-sales trio.
 */
/** ADR 0478 (review HIGH-3) — kinds whose REJECT runs feature side effects
 *  through the dispatch table (page transitions, merges, draft archival…).
 *  A system actor (the SLA expire rung) must never raw-reject these — the
 *  approval row would flip while the feature state stays wedged. */
export function kindHasRejectSideEffects(kind: string | undefined): boolean {
  const disposition = dispositionOf(kind);
  if (typeof disposition === 'object') return true;
  return disposition === 'campaign-spend' || disposition === 'assistant-action' || kind === 'composed-workflow';
}

async function dispatchFeatureDecision(
  deps: ApprovalDecisionDeps,
  ctx: DispatchCtx,
  approval: PendingApproval,
  outcome: 'approved' | 'rejected',
  dispatch: FeatureKindDispatch,
): Promise<ApprovalDecisionResult> {
  const handler = dispatch.getHandler();
  if (!handler) throw new OpenwopError('conflict', `${dispatch.notComposedLabel} feature is not composed on this host.`, 409, {});
  const decided = await handler(approval.tenantId, approval.approvalId, outcome, {
    decider: ctx.decider,
    ...(ctx.decider ? { decidedByUserId: ctx.decider.ref } : {}),
    ...(ctx.note !== undefined ? { note: ctx.note } : {}),
    ...(dispatch.handlerOpts ? dispatch.handlerOpts(ctx) : {}),
  });
  if (!decided) throw new OpenwopError('not_found', 'Approval not found.', 404, { approvalId: approval.approvalId });
  if (!decided.changed) throw new OpenwopError('conflict', `Approval already ${decided.approval.status}.`, 409, { status: decided.approval.status });
  // Grade-code C2 — audit the DECIDED row: composed-workflow's handler attaches
  // the verified live hash + runId there; the pre-decision row would record
  // only the propose-time pin (forensically wrong for an edited-approve).
  const { action, resource, payload } = dispatch.audit(decided.approval, outcome);
  auditDecision(deps, ctx, action, resource, payload);
  return announceReview(approval.tenantId, {
    approvalId: approval.approvalId,
    status: outcome,
    // The DECIDED row (post-handler) — composed-workflow's handler attaches the
    // started runId there (ADR 0473); the pre-decision fields all kinds echo
    // (pageId / strategyId) are identical on both rows.
    ...(dispatch.result ? dispatch.result(decided.approval) : {}),
  });
}

/**
 * Claim (affirmatively decide) a pending approval. Branches by kind exactly as
 * the original route did:
 *  - content-publish → CMS handler (publishes the page, enforces org RBAC + IDOR);
 *  - assistant-action → assistant handler (marks the typed PendingAction);
 *  - run-proposal     → resolve-before-dispatch CAS, then start the run + kanban.
 * Throws OpenwopError (404/409/422) on the same conditions as before.
 */
/** ADR 0942 — resume the campaign runs waiting on a decided spend row. Never fails the decision: it has already committed. */
async function resumeAwaitingRunsSafely(tenantId: string, approvalId: string, outcome: 'approved' | 'rejected'): Promise<void> {
  try {
    await resumeRunsAwaitingApproval(tenantId, approvalId, outcome);
  } catch (err) {
    log.warn('approval_waiters_resume_failed', { approvalId, error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * ADR 0924 P2a (review C1) — the ONE host entry point for a vote on a
 * PendingApproval, whatever lane it arrived on. The member decide routes reach it
 * through `claimApproval` / `rejectApproval` (always the `agency` lane); the
 * campaign-ops client portal calls it with the `client` lane. Every vote runs, in
 * order: the kind owner's eligibility and the role the kind needs
 * (`approvalDecideScope.ts`, both members only), the kind's per-vote check
 * (review C2 — on EVERY vote, including one that does not complete a quorum),
 * then the shared ledger and threshold; only the vote that completes the gate
 * dispatches the kind's finalize, exactly once, behind its CAS.
 */
export async function castApprovalVote(
  deps: ApprovalDecisionDeps,
  ctx: ApprovalDecisionCtx,
  approvalId: string,
  outcome: 'approved' | 'rejected',
  lane: VoteLane,
): Promise<ApprovalDecisionResult> {
  const approval = await loadPending(ctx.tenantId, approvalId);
  const hooks = hooksOf(approval);
  if (lane.party === 'client') {
    if (!hooks?.acceptsClientVotes) {
      throw new OpenwopError('forbidden', 'This approval does not take a client vote.', 403, { approvalId, reason: 'not_a_party' });
    }
  } else {
    // KTFULL-B2 — the kind's OWNER states who may decide; enforced BEFORE any
    // vote records or handler dispatches (403, never a silent resolve). (KTFULL-B2
    // on the reject lane too: an ineligible second identity must not be able to
    // BLOCK a publication either.)
    await assertApprovalEligibility(ctx.tenantId, ctx.decider, approval, {
      isOperator: ctx.decidedByWildcardOperator === true,
      isPersonalOwner: ctx.decidedByPersonalOwner === true,
      ...(ctx.actedFor !== undefined ? { actedFor: ctx.actedFor } : {}),
      ...(ctx.decidedByHumanSession ? { humanSession: true } : {}),
      outcome,
    });
    // ADR 0068 correction (2026-12-23) — then the role the kind needs, always on.
    // Second, so a kind's own reason (separation of duties) is the one people read.
    await assertDeciderScope(ctx, approval);
  }
  if (hooks?.voteCheck) await hooks.voteCheck(approval, ctx, outcome, lane);

  // ADR 0070 — multi-approver gate: a claim or reject is a VOTE. Until the policy
  // is met the approval stays pending (no handler dispatch / run start); only the
  // vote that meets it falls through to the single-decision finalize.
  const quorum = await evaluateQuorum(deps, ctx, approval, outcome, lane);
  if (quorum.decision === 'pending') {
    return announceReview(ctx.tenantId, { approvalId: approval.approvalId, status: 'pending', policy: quorum.progress });
  }
  const dispatchCtx: DispatchCtx = { ...ctx, lane };
  return outcome === 'approved' ? finalizeClaim(deps, dispatchCtx, approval) : finalizeReject(deps, dispatchCtx, approval);
}

export async function claimApproval(
  deps: ApprovalDecisionDeps,
  ctx: ApprovalDecisionCtx,
  approvalId: string,
): Promise<ApprovalDecisionResult> {
  return castApprovalVote(deps, ctx, approvalId, 'approved', AGENCY_LANE);
}

/** The claim's finalize, once the vote (if any) has met the gate. */
async function finalizeClaim(
  deps: ApprovalDecisionDeps,
  ctx: DispatchCtx,
  approval: PendingApproval,
): Promise<ApprovalDecisionResult> {
  const { tenantId, note } = ctx;
  const decidedBy = ctx.decider?.ref;

  // APPR-1 — every feature kind (content-publish, contact-merge, the strategy /
  // PM / environments / commerce-listing / field-sales gates) resolves through
  // the ONE dispatch table: the claim IS that kind's approve.
  const disposition = dispositionOf(approval.kind);
  if (typeof disposition === 'object') {
    return dispatchFeatureDecision(deps, ctx, approval, 'approved', disposition);
  }

  // Campaign gap plan §5B B3 — campaign-spend: the claim IS the approve; no
  // handler, no run. The ads adapter re-checks the record (by spendIdemKey) on
  // the next dispatch/budget attempt, so approve-then-rerun proceeds.
  if (disposition === 'campaign-spend') {
    const lock = await resolveApproval(approval.approvalId, { status: 'approved', ...(decidedBy ? { decidedBy } : {}), ...(note !== undefined ? { note } : {}) });
    if (!lock) throw new OpenwopError('not_found', 'Approval not found.', 404, { approvalId: approval.approvalId });
    if (!lock.changed) throw new OpenwopError('conflict', `Approval already ${lock.approval.status}.`, 409, { status: lock.approval.status });
    // A commerce purchase and an ad budget share this finalizer but not their audit
    // trail: a money event must be greppable by the lane that produced it.
    const isCommerce = approval.kind === 'commerce-spend';
    auditDecision(deps, ctx, isCommerce ? 'commerce.spend-approved' : 'campaign.ads.spend-approved', `${isCommerce ? 'commerce-spend' : 'campaign-spend'}:${approval.spendIdemKey ?? approval.approvalId}`, {
      approvalId: approval.approvalId, tenantId, platform: approval.platform, spendKind: approval.spendKind, dailyBudgetMinor: approval.dailyBudgetMinor,
      ...(isCommerce ? { amountMinor: approval.amountMinor, amountCurrency: approval.amountCurrency } : {}),
    });
    // ADR 0942 D5 — campaign runs waiting on this row resume after the CAS (and a
    // non-campaign row simply has no waiters).
    if (!isCommerce) await resumeAwaitingRunsSafely(tenantId, approval.approvalId, 'approved');
    return announceReview(tenantId, { approvalId: approval.approvalId, status: 'approved' });
  }

  // ADR 0554 P2 / RFC 0151 §E — compensation-action: authorize ONE inverse
  // effect. Resolve + audit, no dispatch. The eligibility check registered by
  // `compensationRuntime` has already run at the shared choke above, so the
  // separation-of-duties rule holds on every decide path, not just this one.
  if (disposition === 'compensation-action') {
    const lock = await resolveApproval(approval.approvalId, { status: 'approved', ...(decidedBy ? { decidedBy } : {}), ...(note !== undefined ? { note } : {}) });
    if (!lock) throw new OpenwopError('not_found', 'Approval not found.', 404, { approvalId: approval.approvalId });
    if (!lock.changed) throw new OpenwopError('conflict', `Approval already ${lock.approval.status}.`, 409, { status: lock.approval.status });
    auditDecision(deps, ctx, 'compensation.inverse-approved', `compensation:${approval.compensationAction?.compensationId ?? approval.approvalId}`, {
      approvalId: approval.approvalId, tenantId,
      runId: approval.compensationAction?.runId,
      nodeId: approval.compensationAction?.nodeId,
      compensationNodeTypeId: approval.compensationAction?.compensationNodeTypeId,
    });
    return announceReview(tenantId, { approvalId: approval.approvalId, status: 'approved' });
  }

  // ADR 1024 D3.3 — a warehouse load: resolve + audit; the load re-checks the row
  // (and its rows digest) on its next attempt.
  if (disposition === 'warehouse-load') {
    const lock = await resolveApproval(approval.approvalId, { status: 'approved', ...(decidedBy ? { decidedBy } : {}), ...(note !== undefined ? { note } : {}) });
    if (!lock) throw new OpenwopError('not_found', 'Approval not found.', 404, { approvalId: approval.approvalId });
    if (!lock.changed) throw new OpenwopError('conflict', `Approval already ${lock.approval.status}.`, 409, { status: lock.approval.status });
    auditDecision(deps, ctx, 'cdp.warehouse-load.approved', `warehouse-load:${approval.approvalId}`, {
      approvalId: approval.approvalId, tenantId, syncId: approval.syncId, dataset: approval.dataset, table: approval.table, rowCount: approval.rowCount,
    });
    return announceReview(tenantId, { approvalId: approval.approvalId, status: 'approved' });
  }

  if (disposition === 'claude-code-permission') {
    const lock = await resolveApproval(approval.approvalId, { status: 'approved', ...(decidedBy ? { decidedBy } : {}), ...(note !== undefined ? { note } : {}) });
    if (!lock) throw new OpenwopError('not_found', 'Approval not found.', 404, { approvalId: approval.approvalId });
    if (!lock.changed) throw new OpenwopError('conflict', `Approval already ${lock.approval.status}.`, 409, { status: lock.approval.status });
    auditDecision(deps, ctx, 'claude-code.permission-allowed', `claude-code-permission:${approval.approvalId}`, {
      approvalId: approval.approvalId, tenantId, deviceId: approval.claudeCodePermission?.deviceId, tool: approval.claudeCodePermission?.tool,
    });
    return announceReview(tenantId, { approvalId: approval.approvalId, status: 'approved' });
  }

  // ADR 0023 §12 T4 — assistant-action: the claim marks the typed PendingAction.
  if (disposition === 'assistant-action') {
    const handler = getAssistantActionApprovalHandler();
    if (!handler) throw new OpenwopError('conflict', 'Assistant feature is not composed on this host.', 409, {});
    const decided = await handler(tenantId, approval.approvalId, 'approved', {
      ...(decidedBy ? { decidedByUserId: decidedBy } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(ctx.expectedContentHash !== undefined ? { expectedContentHash: ctx.expectedContentHash } : {}),
      decider: deciderOf(ctx),
    });
    if (!decided) throw new OpenwopError('not_found', 'Approval not found.', 404, { approvalId: approval.approvalId });
    if (!decided.changed) throw new OpenwopError('conflict', `Approval already ${decided.approval.status}.`, 409, { status: decided.approval.status });
    auditDecision(deps, ctx, 'assistant.action.approved', `assistant-action:${approval.actionId}`, { approvalId: approval.approvalId, tenantId });
    return announceReview(tenantId, { approvalId: approval.approvalId, status: 'approved', actionId: approval.actionId });
  }

  // run-proposal: confirm the proposing member still exists before acting.
  const entry = await getRosterEntry(tenantId, approval.rosterId);
  if (!entry) {
    throw new OpenwopError('not_found', 'Proposing agent no longer exists.', 404, { rosterId: approval.rosterId });
  }
  // ADR 0775 P3 (`ARWF-7`) — a proposal made before its agent was paused does not
  // run once it is paused: turning an agent off stops what it does next, including
  // work it queued for approval. Checked before the lock, so the approval stays
  // pending and runs if the agent is resumed and it is approved again.
  if (!entry.enabled) {
    throw new OpenwopError('conflict', 'This agent is paused. Resume it to run what it proposed.', 409, {
      rosterId: approval.rosterId,
      reason: 'agent_paused',
    });
  }
  // Pre-resolve the proposed workflow BEFORE locking, so a vanished workflow
  // fails cleanly (422) instead of leaving an approved-but-unrun approval.
  // ADR 0823 — tenant-scoped, matching the `startWorkflowRun` below that refuses it anyway.
  const wf = await resolveTenantWorkflow(deps.hostSuite.workflowCatalog, tenantId, approval.workflowId);
  if (!wf) {
    throw new OpenwopError('workflow_not_found', 'Proposed workflow no longer resolves.', 422, { workflowId: approval.workflowId });
  }
  // Resolve-before-dispatch: flip pending→approved FIRST; `changed` is the lock.
  // Only the winning claim dispatches — a concurrent claim sees changed:false.
  const lock = await resolveApproval(approval.approvalId, { status: 'approved', ...(decidedBy ? { decidedBy } : {}), ...(note !== undefined ? { note } : {}) });
  if (!lock) throw new OpenwopError('not_found', 'Approval not found.', 404, { approvalId: approval.approvalId });
  if (!lock.changed) throw new OpenwopError('conflict', `Approval already ${lock.approval.status}.`, 409, { status: lock.approval.status });

  // ADR 0775 P3b — a proposal a SCHEDULE slot filed (its workflow is on the agent's
  // `hitl` list) runs by firing that job through the daemon's own recipe, so the run
  // carries the job's inputs, acting person and attribution exactly as an unheld fire
  // would. Every other gate in `fireJob` still applies; a skip puts the approval back
  // to pending and says why, rather than stranding it approved with no run.
  if (approval.scheduleJobId) {
    const job = await getJob(approval.scheduleJobId);
    if (!job || job.tenantId !== tenantId) {
      await reopenApproval(approval.approvalId).catch(() => null);
      throw new OpenwopError('not_found', 'The schedule that proposed this no longer exists.', 404, { jobId: approval.scheduleJobId });
    }
    const outcome = await fireJob(deps, job, {
      trigger: 'manual',
      ...(decidedBy ? { triggeredBy: decidedBy } : {}),
      // Approving starts the run by hand, so the "Run now" rule applies to the approver.
      // Being its owner gives something, so only the ids that may grant count (ADR 1355).
      startedBy: ctx.startedBySpellings ?? ctx.decider?.grantIds ?? [],
      applyBudget: false,
      approvedProposalId: approval.approvalId,
    });
    if ('skipped' in outcome) {
      await reopenApproval(approval.approvalId).catch(() => null);
      throw new OpenwopError('conflict', `The scheduled run did not start (${outcome.skipped}).`, 409, {
        jobId: job.jobId,
        reason: outcome.skipped === 'agent-paused' ? 'agent_paused' : 'schedule_skipped',
        skipped: outcome.skipped,
      });
    }
    await attachRunId(approval.approvalId, outcome.runId);
    return announceReview(tenantId, { approvalId: approval.approvalId, status: 'approved', runId: outcome.runId });
  }

  let runId: string | null;
  try {
    runId = await startWorkflowRun(deps, {
    tenantId,
    workflowId: approval.workflowId,
    // ADR 0313 P2 — the proposal's frozen run inputs (the bare-card fallback's
    // agent-turn task). Absent ⇒ exactly the prior dispatch.
    ...(approval.configurable ? { configurable: approval.configurable } : {}),
    // ADR 0879 D7 (grade-code CH2CD-2) — the approver CAUSED this run (the ADR 0832
    // D3 role: it narrows, never grants). Without a person a bare-card reply into
    // the filer's conversation has nobody to check, and the run-lane write gate
    // refuses it.
    ...(decidedBy ? { orgScopeSubject: decidedBy, orgScopeSubjectStartedRun: true as const } : {}), // ADR 1211 D5.1
    metadata: {
      approval: {
        rosterId: entry.rosterId,
        persona: entry.persona,
        agentId: entry.agentRef.agentId,
        boardId: approval.boardId,
        cardId: approval.cardId,
        approvalId: approval.approvalId,
        source: 'approval',
      },
    },
    });
  } catch (err) {
    // ADR 0482 review H1 — a budget refusal must not strand the approval in
    // `approved` with no run (re-decide would 409 forever). Compensate: put
    // the row back to pending so the decider can retry tomorrow, and rethrow
    // the HONEST typed error (never "workflow no longer resolves").
    if (err instanceof OpenwopError && (err.details as { reason?: string } | undefined)?.reason === 'workflow_budget_exhausted') {
      await reopenApproval(approval.approvalId).catch(() => null);
    }
    throw err;
  }
  if (!runId) {
    throw new OpenwopError('workflow_not_found', 'Proposed workflow no longer resolves.', 422, { workflowId: approval.workflowId });
  }
  await attachRunId(approval.approvalId, runId);

  // Best-effort: move the picked card to Working (the run has started).
  // ADR 0774 D1/D3 — the working lane is resolved by KIND (a default board's
  // `doing`), and the card is stamped `running`: this dispatch and the
  // heartbeat's pick claim are the only writers of that status, which is the
  // proof reconcile needs before it may restore the card if the run row is
  // later lost. Grade-code KSCD-5 — ONE CAS for the run id, the status and the
  // move, conditioned on the card still being in To Do: a second, separate move
  // left a window where an `auto` pass could claim the card and start it again,
  // and yanked a card a human had since moved (D2: "the card stays where they
  // put it"). If the human did move it, the run is still recorded, in place.
  if (approval.boardId && approval.cardId) {
    const board = await getBoard(approval.boardId);
    const todo = board ? todoColumnOf(board) : undefined;
    const working = board ? workingColumnOf(board) : undefined;
    let moved = false;
    if (board && todo && working) {
      try {
        await applyBoardCommand({
          type: 'card.patch',
          tenantId: board.tenantId,
          boardId: board.id,
          cardId: approval.cardId,
          columnId: working.id,
          patch: { lastRunId: runId, lastRunStatus: 'running' },
          precondition: (fresh) => fresh.columnId === todo.id,
        });
        moved = true;
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code !== 'kanban_card_precondition_failed') throw err;
      }
    }
    // A run that finishes before this lands has its terminal stamp refused
    // (the card did not point at it yet); reconcile then finds the row
    // `completed` while the card sits in Working and stamps it.
    if (!moved) await setCardLastRun(approval.cardId, runId, 'running');
    notifyBoardChanged(approval.boardId);
  }

  return announceReview(tenantId, { approvalId: approval.approvalId, status: 'approved', runId });
}

/**
 * Reject (dismiss) a pending approval. Mirrors `claimApproval`'s branching:
 * handler dispatch for content-publish / assistant-action; for a run-proposal,
 * park the board card terminally then CAS-resolve to rejected.
 */
export async function rejectApproval(
  deps: ApprovalDecisionDeps,
  ctx: ApprovalDecisionCtx,
  approvalId: string,
): Promise<ApprovalDecisionResult> {
  return castApprovalVote(deps, ctx, approvalId, 'rejected', AGENCY_LANE);
}

/** The reject's finalize, once the vote (if any) has met the rejection policy. */
async function finalizeReject(
  deps: ApprovalDecisionDeps,
  ctx: DispatchCtx,
  approval: PendingApproval,
): Promise<ApprovalDecisionResult> {
  const { tenantId, note } = ctx;
  const decidedBy = ctx.decider?.ref;

  // APPR-1 — every feature kind resolves through the ONE dispatch table: the
  // reject IS that kind's decline (page unpublish, merge decline, strategy /
  // check-in / scenario / promotion / listing / field-sales decline).
  const disposition = dispositionOf(approval.kind);
  if (typeof disposition === 'object') {
    return dispatchFeatureDecision(deps, ctx, approval, 'rejected', disposition);
  }

  if (disposition === 'campaign-spend') {
    const lock = await resolveApproval(approval.approvalId, { status: 'rejected', ...(decidedBy ? { decidedBy } : {}), ...(note !== undefined ? { note } : {}) });
    if (!lock) throw new OpenwopError('not_found', 'Approval not found.', 404, { approvalId: approval.approvalId });
    if (!lock.changed) throw new OpenwopError('conflict', `Approval already ${lock.approval.status}.`, 409, { status: lock.approval.status });
    auditDecision(deps, ctx, approval.kind === 'commerce-spend' ? 'commerce.spend-rejected' : 'campaign.ads.spend-rejected', `${approval.kind === 'commerce-spend' ? 'commerce-spend' : 'campaign-spend'}:${approval.spendIdemKey ?? approval.approvalId}`, {
      approvalId: approval.approvalId, tenantId, platform: approval.platform, spendKind: approval.spendKind, dailyBudgetMinor: approval.dailyBudgetMinor,
    });
    if (approval.kind === 'campaign-spend') await resumeAwaitingRunsSafely(tenantId, approval.approvalId, 'rejected');
    return announceReview(tenantId, { approvalId: approval.approvalId, status: 'rejected' });
  }

  if (disposition === 'compensation-action') {
    const lock = await resolveApproval(approval.approvalId, { status: 'rejected', ...(decidedBy ? { decidedBy } : {}), ...(note !== undefined ? { note } : {}) });
    if (!lock) throw new OpenwopError('not_found', 'Approval not found.', 404, { approvalId: approval.approvalId });
    if (!lock.changed) throw new OpenwopError('conflict', `Approval already ${lock.approval.status}.`, 409, { status: lock.approval.status });
    auditDecision(deps, ctx, 'compensation.inverse-rejected', `compensation:${approval.compensationAction?.compensationId ?? approval.approvalId}`, {
      approvalId: approval.approvalId, tenantId,
      runId: approval.compensationAction?.runId,
      nodeId: approval.compensationAction?.nodeId,
      compensationNodeTypeId: approval.compensationAction?.compensationNodeTypeId,
    });
    return announceReview(tenantId, { approvalId: approval.approvalId, status: 'rejected' });
  }

  if (disposition === 'warehouse-load') {
    const lock = await resolveApproval(approval.approvalId, { status: 'rejected', ...(decidedBy ? { decidedBy } : {}), ...(note !== undefined ? { note } : {}) });
    if (!lock) throw new OpenwopError('not_found', 'Approval not found.', 404, { approvalId: approval.approvalId });
    if (!lock.changed) throw new OpenwopError('conflict', `Approval already ${lock.approval.status}.`, 409, { status: lock.approval.status });
    auditDecision(deps, ctx, 'cdp.warehouse-load.rejected', `warehouse-load:${approval.approvalId}`, {
      approvalId: approval.approvalId, tenantId, syncId: approval.syncId, dataset: approval.dataset, table: approval.table, rowCount: approval.rowCount,
    });
    return announceReview(tenantId, { approvalId: approval.approvalId, status: 'rejected' });
  }

  if (disposition === 'claude-code-permission') {
    const lock = await resolveApproval(approval.approvalId, { status: 'rejected', ...(decidedBy ? { decidedBy } : {}), ...(note !== undefined ? { note } : {}) });
    if (!lock) throw new OpenwopError('not_found', 'Approval not found.', 404, { approvalId: approval.approvalId });
    if (!lock.changed) throw new OpenwopError('conflict', `Approval already ${lock.approval.status}.`, 409, { status: lock.approval.status });
    auditDecision(deps, ctx, 'claude-code.permission-denied', `claude-code-permission:${approval.approvalId}`, {
      approvalId: approval.approvalId, tenantId, deviceId: approval.claudeCodePermission?.deviceId, tool: approval.claudeCodePermission?.tool,
    });
    return announceReview(tenantId, { approvalId: approval.approvalId, status: 'rejected' });
  }

  if (disposition === 'assistant-action') {
    const handler = getAssistantActionApprovalHandler();
    if (!handler) throw new OpenwopError('conflict', 'Assistant feature is not composed on this host.', 409, {});
    const decided = await handler(tenantId, approval.approvalId, 'rejected', {
      ...(decidedBy ? { decidedByUserId: decidedBy } : {}),
      ...(note !== undefined ? { note } : {}),
      decider: deciderOf(ctx),
    });
    if (!decided) throw new OpenwopError('not_found', 'Approval not found.', 404, { approvalId: approval.approvalId });
    if (!decided.changed) throw new OpenwopError('conflict', `Approval already ${decided.approval.status}.`, 409, { status: decided.approval.status });
    auditDecision(deps, ctx, 'assistant.action.rejected', `assistant-action:${approval.actionId}`, { approvalId: approval.approvalId, tenantId });
    return announceReview(tenantId, { approvalId: approval.approvalId, status: 'rejected', actionId: approval.actionId });
  }

  // Park the card terminally (best-effort) so it leaves the To Do pick path.
  if (approval.boardId && approval.cardId) {
    const board = await getBoard(approval.boardId);
    const terminal = board?.columns[board.columns.length - 1];
    if (terminal) await moveCard(approval.cardId, terminal.id);
    notifyBoardChanged(approval.boardId);
  }

  const resolved = await resolveApproval(approval.approvalId, { status: 'rejected', ...(decidedBy ? { decidedBy } : {}), ...(note !== undefined ? { note } : {}) });
  if (!resolved?.changed) {
    throw new OpenwopError('conflict', 'Approval already resolved.', 409, { approvalId: approval.approvalId });
  }
  return announceReview(tenantId, { approvalId: approval.approvalId, status: 'rejected', approval: resolved.approval });
}
