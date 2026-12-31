/**
 * Unified review projection (ADR 0068) — ONE user-facing review model over the
 * two distinct human-review owners, without collapsing their runtime semantics.
 *
 *   - runtime interrupts  (owner: OpenWOP runtime — pause/resume a running run)
 *   - pending approvals   (owner: host/approvalService — pre-execution proposals)
 *
 * This module is READ-FIRST + a thin mapper. It NEVER becomes a third state
 * owner: status, finality, and decision history are read from the source record
 * (the interrupt store / the approval store). Actions are DERIVED from the source
 * after authorization and dispatched to the source's existing resolve path
 * (`resolveAndResume` / `handleConversationResolve` / `claimApproval` /
 * `rejectApproval`) — see `routes/reviews.ts`.
 *
 * Non-normative; `/v1/host/openwop-app/reviews/*`. No new wire (a STANDARD
 * cross-host review list would need an OpenWOP RFC — this is host-local).
 *
 * @see docs/adr/0068-unified-review-projection.md
 */

import { isWordingFailure, readApprovalGateWording, type ApprovalGateWording } from './approvalGateWording.js';
import type { Storage } from '../storage/storage.js';
import type { InterruptRecord, RunRecord } from '../types.js';
import { timeoutApprovalGateIfDue } from '../executor/approvalGateTimeout.js';
import { mayViewApproval } from './approvalAudience.js';
import { featureApprovalKind } from './approvalKindRegistry.js';
import { clientProjectTool } from './clientProjectTools.js';
import { aboutChoosable, aboutResolver, type ResolvedAbout } from './messageAbout.js';
import { levelSatisfies, resolveSubjectAccess } from './subjectAccess.js';
import type { Subject } from './subject.js';
import { decideStanding, interruptTitleOnly, mayReadInterruptData, type InterruptDecider, type InterruptReadCtx } from './interruptAuthority.js';
import { gateAclOf, gateApproverRefs, isEligibleApprover, policyApproverRefs, type ApproverRefs } from './approverResolution.js';
import { resolveEffectiveAccess, type EffectiveAccess } from './accessControlService.js';
import { personRunReviewAccess, type RunReviewAccess } from './runClientAccess.js';
import { isTerminalRunStatus } from '@openwop/openwop';
import { getApproval, listApprovals, getAssistantActionProjector, type PendingApproval, type ApprovalStatus } from './approvalService.js';
import { getArtifact, getArtifactRevision } from './artifactProjection.js';
import { tallyDecisions, type DecisionTally } from './reviewDecisionLedger.js';
import { getRegisteredWorkflowAsync } from './workflowsRegistry.js';
import { definitionHashOf } from './definitionHash.js';
import { staticCostFloor } from './workflowCostEstimate.js';
import { nodeRoleMap } from './nodeCatalogBuilder.js';
import { createLogger } from '../observability/logger.js';
import { CAMPAIGN_RUN_TAG_KEY, campaignOfBriefRecord, readCampaignRunTag } from './campaignRefs.js';

const log = createLogger('host.reviewProjection');

/** Bound on the global open-interrupt scan for the inbox (no tenant index on
 *  interrupts — tenant lives on the run). A cold read path; truncation is logged
 *  so a half-shown inbox is never mistaken for "all clear".
 *
 *  Tenant-scoped (#4215) and restricted to NON-terminal runs (ADR 0778 D3) on
 *  both real adapters; an adapter without `listOpenInterruptsForTenant` falls
 *  back to the global scan, filtered per row below. CORRECTED (ADR 0778): this
 *  comment used to call the scan "GLOBAL then tenant-filtered", which had been
 *  false since #4215. */
const INTERRUPT_SCAN_LIMIT = 500;

export type ReviewSource = 'interrupt' | 'approval';
export type ReviewStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled' | 'resolved';

export interface ReviewAction {
  /** Canonical action verb — `approve`/`reject` (approvals) or `resolve` (interrupts). */
  action: string;
  label?: string;
  /** When true, the POST body MUST carry `value` (the typed interrupt resume). */
  requiresValue?: boolean;
  /** The interrupt's resume schema, when the UI should render a typed form. */
  valueSchema?: unknown;
}

export interface ReviewProvenanceRef {
  kind: 'run' | 'node' | 'board' | 'card' | 'page' | 'roster' | 'artifact';
  ref: string;
  label?: string;
}

/** A concrete asset under review — the thing the human is approving. Either
 *  inline `content` (the drafted text the gate bundled) or a durable artifact
 *  binding (`artifactId`/`revisionId`). The frontend renders it by detected
 *  type (markdown / email / text), never as raw output. */
export interface ReviewAsset {
  label?: string;
  content?: string;
  artifactId?: string;
  revisionId?: string;
  /** MIME type of a media-backed asset (ADR 0458 §2.4) — set only when the bound
   *  artifact's source is `media`, so the FE renders an image/video inline. Never
   *  guessed: absent when unknown. Lockstep with `chat/reviews/reviewClient.ts`. */
  mimeType?: string;
  /** The media serve URL for a media-backed asset (the bound artifact's single
   *  revision content). Model-influenced — re-sanitized by the FE `mediaSrc`
   *  allowlist before it reaches a raw `<img>`/`<video>`. */
  url?: string;
}

/**
 * ADR 1031 P3 — review-card fields a FEATURE-owned approval kind adds to its
 * projection (`FeatureApprovalKindDef.reviewFields`). Empty here: the owning
 * feature declares its fields by module augmentation of this module, so the host
 * names none of them (KickTodo's `planProposal` ids moved downstream this way).
 */
export interface FeatureReviewFields {}

/** ADR 1099 P3b — what a `collab-proposal` card shows beyond its summary. Ids and
 *  the firm's own labels only. */
export interface CollabProposalReview {
  /** The adopter's grouping key (a submission or session id), for grouping cards. */
  groupKey: string;
  resourceKind: string;
  resourceId: string;
  toolId: string;
  /** Who may decide, when the tool names one ("the project's lead designer"). */
  deciderLabel?: string;
  /** ADR 1099 D13 — the item it is about, as THIS member sees it. Never stored. */
  about?: ResolvedAbout;
  /** A member may change that item while approving (`GET …/about-options`). */
  aboutChoosable?: true;
  /** It has an item that this member can't be shown, and may remove or replace. */
  aboutHidden?: true;
}

export interface ReviewRequest extends FeatureReviewFields {
  reviewId: `interrupt:${string}` | `approval:${string}`;
  source: ReviewSource;
  kind: string;
  /** The initiating workflow's engine id + its human name (run.metadata.workflowName
   *  ?? workflowId). Lets a card say "from <Workflow>" instead of a raw run/wf id. */
  workflowId?: string;
  workflowName?: string;
  status: ReviewStatus;
  tenantId: string;
  orgId?: string;
  runId?: string;
  nodeId?: string;
  interruptId?: string;
  approvalId?: string;
  /** ADR 0905 — the same pinned send review the approval inbox displays. */
  emailSend?: PendingApproval['emailSend'];
  /** ADR 0311 P2 — the chat conversation an approval traces back to (a filed
   *  todo's origin); the chat review strip filters on it. */
  conversationId?: string;
  /** ADR 1154 D5 — the campaign this review belongs to. On an interrupt it is
   *  read from the run's host-written tag, else (ADR-1307 D7) from the brief the
   *  Channel Generator stamped on it, never from gate data or run inputs; on an
   *  approval it is the id its writer stored. Absent when the review names no campaign. */
  campaignId?: string;
  artifactId?: string;
  revisionId?: string;
  requestedBy?: { kind: 'user' | 'agent' | 'system'; id: string; label?: string };
  /** ADR 1099 P3b — present on a `collab-proposal` card. */
  collabProposal?: CollabProposalReview;
  requestedAt: string;
  dueAt?: string;
  risk?: { level: 'low' | 'medium' | 'high' | 'critical'; reasons: string[] };
  /** ADR 0778 D8 — may THIS caller decide it? Present only when the route
   *  supplied the caller (`ReviewAuthCtx.decider`). `false` means the server
   *  would refuse; the SPA hides the decide buttons then. Advisory — the decide
   *  route re-checks. Absent on approval-source reviews without a declared
   *  approver list: that lane's authority has personal-owner and superadmin
   *  arms this projection does not re-derive, so it does not guess. */
  canDecide?: boolean;
  /** Multi-approver / quorum progress (ADR 0070), present only for a quorum gate. */
  policy?: {
    requiredApprovals: number; approvals: number; rejections: number; rejectionPolicy?: string;
    /** ADR 0924 P2b (review L2) — a per-party gate's progress by party, so "2 of 2"
     *  is never shown for two agency votes: each party's approvals against its own
     *  minimum, from the party recorded on each vote. */
    parties?: Array<{ party: 'agency' | 'client'; min: number; approvals: number }>;
  };
  /** A human-readable one-liner for the card (the approval proposal / interrupt prompt). */
  summary?: string;
  /** ADR 0478 §3 — the proposing AGENT'S stated reasoning (attributed claim). */
  reasoning?: string;
  /** Reviewer note recorded at decision time — surfaced on resolved cards (the
   *  ADR 0473 OQ1 posture: the note IS the feedback record; automatic agent
   *  re-engagement is deliberately not wired). */
  decisionNote?: string;
  /** ADR 0473 — composed-workflow proposal payload: the approve-what-you-see
   *  pin + provenance the review card needs. The definition itself is read
   *  live from the owned-workflow route (the draft is tenant-owned and
   *  builder-editable); this block lets the card detect edits (live hash ≠
   *  pinned hash) and send the hash it displayed back with the approve. */
  /** ADR 0862 D1/D3 — an assistant action's card as the approver must see it: every
   *  field the executor consumes (the projector's per-kind `CARD_FIELDS`, redacted) and
   *  the `contentHash` the approve MUST echo as `expectedContentHash`. Pending rows only. */
  /** The fields an open interrupt's answer form needs, so a reviewer can answer
   *  a typed (`requiresValue`) review on the card itself (ADR 0778 D10
   *  correction). A CLOSED allowlist per kind — never the raw `data`, which can
   *  carry anything a node put there. Absent for a kind the card cannot answer
   *  inline (credential, external-event, low-confidence, unknown). */
  answerForm?: ReviewAnswerForm;
  /** ADR 1040 D7 F1 — an approval gate's own wording (i18n keys + the decline
   *  flag), re-validated here so every card shows the same words for one gate.
   *  A CLOSED shape: only these three fields, never the raw `data`. */
  gateWording?: ApprovalGateWording;
  assistantAction?: {
    actionId: string;
    kind: string;
    contentHash: string;
    payload: Record<string, unknown>;
  };
  composedWorkflow?: {
    definitionHash: string;
    agentProfileId?: string;
    nodeCount: number;
    edgeCount: number;
    expiresAt?: string;
    /** Computed at projection time: past `expiresAt` ⇒ the decide refuses
     *  (409 `proposal_expired`); the review projects as `expired`, actionless. */
    expired?: boolean;
    /** The frozen run inputs the approved dispatch will carry — part of what
     *  the reviewer approves, so the card MUST be able to show them (review
     *  F8; bounded at propose time). */
    runInputs?: Record<string, unknown>;
    /** ADR 0476 §3 — the static composition cost floor computed at PROPOSE
     *  time (approve-what-you-see includes what it roughly costs). */
    estimatedFloorUsd?: number;
    estimatedAiNodes?: number;
    /** The hash of the definition AS THE CARD DISPLAYS IT — the value the
     *  approve MUST send back as `expectedDefinitionHash` (approve-what-you-
     *  see). Absent when the draft no longer resolves on this instance. */
    liveDefinitionHash?: string;
    /** live ≠ propose-time pin — the card shows the edited-since-proposed
     *  notice (informational; the live hash is still approvable, F1 rule). */
    editedSinceProposed?: boolean;
    /** The LIVE definition's step list with the pack `role` taxonomy for the
     *  per-node risk badges (`unclassified` when a node declares none —
     *  policy-equivalent to side-effect, fail-closed). Capped; `nodeCount`
     *  carries the true total. */
    steps?: { nodeId: string; typeId: string; role: string }[];
  };
  /** The concrete asset(s) under review, for an inline rendered preview. */
  assets?: ReviewAsset[];
  actions: ReviewAction[];
  provenanceRefs: ReviewProvenanceRef[];
}

/** Authorization context the projection needs (the deciding subject). */
export interface ReviewAuthCtx extends InterruptReadCtx {
  /** The caller's subject ref (req.userId ?? principal.principalId), for org RBAC. */
  subjectRef?: string;
  // ADR 0778 D8 — `decider` (from `InterruptReadCtx`) is what the decide route would
  // check, computed ONCE per request by the route: `holdsRespond` = the D2 floor
  // (`approvals:respond`), `reviewerRef` = the D6 reviewer identity, `answersRun` =
  // who may answer a refinement or a cancellation on a run (absent ⇒ not stated for
  // those two). Absent ⇒ no `canDecide`.
  /** ADR 0862 — the two REQUEST-level exits the assistant card's read gate honours
   *  (wildcard operator; own personal workspace). Absent ⇒ neither applies. */
  viewerExits?: { isOperator: boolean; isPersonalOwner: boolean };
  /** ADR 1121 / 1133 — the request's access to the runs behind the reviews
   *  (`requestRunReviewAccess`). Absent (a caller with no request) ⇒ `subjectRef`'s
   *  own, so leaving it out never shows more. */
  runAccess?: RunReviewAccess;
  /** ADR 1099 D13 — the durable user id behind the request (a key's issuer), looked up
   *  only when a card has a link to name. Absent, or no person ⇒ no link is shown. */
  memberUserId?: () => Promise<string | undefined>;
}

/** ADR 0778 D2 correction (2026-12-23) — the two kinds whose answer steers the run
 *  itself: change the draft, or stop the work. */
export function isRunControlKind(kind: string): boolean {
  return kind === 'refinement' || kind === 'cancellation';
}

/** The scope an answer of this kind takes: stopping the run asks `runs:cancel`,
 *  changing its work asks `runs:create`. */
export function runControlScope(kind: string): 'runs:cancel' | 'runs:create' {
  return kind === 'cancellation' ? 'runs:cancel' : 'runs:create';
}

/** Per-request memo for the per-row authority reads (ADR 0778 C14): one
 *  eligibility resolution per distinct (reviewer, ACL, org), one effective-access
 *  resolution per (subject, org). Unmemoized, 500 rows would re-run the group
 *  expansion and the member scans 500 times. */
interface ReadMemo {
  eligible: Map<string, Promise<boolean>>;
  access: Map<string, Promise<EffectiveAccess>>;
  /** ADR 1121 / 1133 — the caller's access to the runs behind the rows. */
  runs?: RunReviewAccess;
}

function newReadMemo(): ReadMemo {
  return { eligible: new Map(), access: new Map() };
}

function memoEligible(memo: ReadMemo, reviewerRef: string, refs: ApproverRefs, ctx: { tenantId: string; orgId?: string }): Promise<boolean> {
  const key = JSON.stringify([reviewerRef, refs, ctx.tenantId, ctx.orgId ?? null]);
  let hit = memo.eligible.get(key);
  if (!hit) {
    hit = isEligibleApprover(reviewerRef, refs, ctx).then((r) => r.eligible).catch(() => false);
    memo.eligible.set(key, hit);
  }
  return hit;
}

/** The caller's run access, built once per read. */
function runAccessOf(ctx: ReviewAuthCtx, memo: ReadMemo): RunReviewAccess {
  return (memo.runs ??= ctx.runAccess ?? personRunReviewAccess(ctx.tenantId, ctx.subjectRef));
}

/** Is `reviewerRef` named by the gate's declared approver list (or covering someone
 *  who is)? */
function isNamedApprover(it: InterruptRecord, run: RunRecord, reviewerRef: string, memo: ReadMemo): Promise<boolean> {
  const orgId = (run.metadata as Record<string, unknown> | undefined)?.approverOrgId;
  return memoEligible(memo, reviewerRef, gateApproverRefs(it.data), { tenantId: run.tenantId, ...(typeof orgId === 'string' ? { orgId } : {}) });
}

/**
 * ADR 1121 / 1133 — may the caller see the review of this interrupt? The step waiting
 * on a run is as private as the run: its review shows only to people who may open that
 * run (its client, its private project), plus the approvers the gate itself names (they
 * were asked, whatever else they may read). The tenant check comes first, in the caller.
 */
async function interruptVisible(it: InterruptRecord, run: RunRecord, ctx: ReviewAuthCtx, memo: ReadMemo): Promise<boolean> {
  if (await runAccessOf(ctx, memo).mayRead(run)) return true;
  if (!gateAclOf(it.data).declared) return false;
  const me = ctx.decider ? ctx.decider.reviewerRef : ctx.subjectRef;
  return me !== undefined && isNamedApprover(it, run, me, memo);
}

/** {@link interruptVisible} by id, for the live `review.updated` hint. An interrupt
 *  or run that is gone, or another tenant's, is not visible. */
export async function mayViewInterruptReview(storage: Storage, ctx: ReviewAuthCtx, interruptId: string): Promise<boolean> {
  const it = await storage.getInterrupt(interruptId);
  const run = it ? await storage.getRun(it.runId) : null;
  return !!it && !!run && run.tenantId === ctx.tenantId && interruptVisible(it, run, ctx, newReadMemo());
}

/** The caller's decider for `run`'s gates: the route's floor reads the client half
 *  of `approvals:respond` through the request's run access (ADR 1121), as before. */
function deciderOf(ctx: ReviewAuthCtx, memo: ReadMemo): InterruptDecider | undefined {
  if (!ctx.decider) return undefined;
  return { ...ctx.decider, respondsOnRun: ctx.decider.respondsOnRun ?? runAccessOf(ctx, memo).mayRespond };
}

/** ADR 0778 D8 — may this caller decide it, by the routes' own rule. An override is not
 *  offered by any card, so a caller who holds only that is not told they can decide.
 *  A refinement or a cancellation without `answersRun` is not stated. */
async function interruptCanDecide(it: InterruptRecord, run: RunRecord, ctx: ReviewAuthCtx, memo: ReadMemo): Promise<boolean | undefined> {
  const decider = deciderOf(ctx, memo);
  if (!decider) return undefined;
  if (isRunControlKind(it.kind) && !gateAclOf(it.data).declared && !decider.answersRun) return undefined;
  return (await decideStanding(it, run, decider, eligibleBy(memo))) === 'decides';
}

const eligibleBy = (memo: ReadMemo) => (ref: string, refs: ApproverRefs, ctx: { tenantId: string; orgId?: string }): Promise<boolean> => memoEligible(memo, ref, refs, ctx);

/** The record a caller outside {@link mayReadInterruptData} is projected from: the
 *  title, the verb list (which verbs a gate takes is not what it asks), and the
 *  conversation it belongs to. A field added to `data` later is withheld by default. */
function withoutInterruptData(it: InterruptRecord): InterruptRecord {
  const { actions, conversationId } = (it.data ?? {}) as { actions?: unknown; conversationId?: unknown };
  const { title } = interruptTitleOnly(it.data);
  return {
    ...it,
    resumeSchema: undefined,
    data: { ...(title ? { summary: title } : {}), ...(actions !== undefined ? { actions } : {}), ...(conversationId !== undefined ? { conversationId } : {}) },
  };
}

/** One interrupt as `ctx` may see it, with the quorum count, media and campaign both reads add. */
async function interruptReviewFor(it: InterruptRecord, run: RunRecord, ctx: ReviewAuthCtx, memo: ReadMemo): Promise<ReviewRequest> {
  const decider = deciderOf(ctx, memo);
  const readCtx = decider ? { ...ctx, decider } : ctx;
  const shown = (await mayReadInterruptData(it, run, readCtx, eligibleBy(memo))) ? it : withoutInterruptData(it);
  return withBriefCampaign(await withMediaAssets(await withQuorumPolicy(interruptToReview(shown, run), it), ctx), run, ctx, memo);
}

/** Approval-source `canDecide`, only where it can be stated honestly: a QUORUM
 *  approval with a declared approver list, which is the only case the approvals
 *  lane decides on eligibility (`approvalDecision.ts` finalizes a single-approver
 *  approval before reading the list, then applies per-kind rules with operator
 *  and personal-owner arms this does not re-derive — grade-code `APCD-7`).
 *  Otherwise absent (see the field's doc). */
async function approvalCanDecide(a: PendingApproval, ctx: ReviewAuthCtx, memo: ReadMemo): Promise<boolean | undefined> {
  const decider = ctx.decider;
  if (!decider) return undefined;
  const required = (a.policy as { requiredApprovals?: unknown } | undefined)?.requiredApprovals;
  if (!(typeof required === 'number' && required > 1)) return undefined;
  const refs: ApproverRefs = policyApproverRefs(a.policy);
  if (!gateAclOf(refs).declared) return undefined;
  const subject = ctx.subjectRef;
  if (!subject) return false;
  return memoEligible(memo, subject, refs, { tenantId: ctx.tenantId, ...(a.orgId ? { orgId: a.orgId } : {}) });
}

/** The runs behind an interrupt page, in ONE read where the store supports it
 *  (ADR 0778 D8), else one `getRun` per distinct id. */
async function loadRuns(storage: Storage, runIds: readonly string[]): Promise<Map<string, RunRecord>> {
  const ids = [...new Set(runIds)];
  const out = new Map<string, RunRecord>();
  if (ids.length === 0) return out;
  if (storage.getRunsByIds) {
    for (const r of await storage.getRunsByIds(ids)) out.set(r.runId, r);
    return out;
  }
  for (const id of ids) {
    const r = await storage.getRun(id);
    if (r) out.set(id, r);
  }
  return out;
}

// ── mappers ──────────────────────────────────────────────────────────────

export interface ReviewAnswerForm {
  /** clarification: the question asked. */
  question?: string;
  /** clarification: `'openwop-connection'` for a connect-to-continue prompt. */
  profile?: string;
  /** clarification connection prompt: which connection is missing. No secrets —
   *  `ConnectionPromptMeta` (host/connectionInterrupt.ts) carries none. */
  connection?: { ref: string; providerId?: string; category?: string; label?: string };
  /** refinement: the draft to refine. */
  current?: unknown;
  /** cancellation: why cancelling was requested. */
  reason?: string;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** The answer-form fields for an open interrupt, by kind. Each field is named
 *  explicitly; nothing else in `data` reaches the projection. */
function firstQuestion(qs: unknown): string | undefined {
  if (!Array.isArray(qs)) return undefined;
  const q = (qs[0] ?? {}) as { question?: unknown };
  return typeof q.question === 'string' && q.question ? q.question : undefined;
}

export function interruptAnswerForm(it: InterruptRecord): ReviewAnswerForm | undefined {
  if (it.resolvedAt) return undefined;
  const data = (it.data ?? {}) as Record<string, unknown>;
  if (it.kind === 'clarification') {
    const conn = data.connection && typeof data.connection === 'object' ? data.connection as Record<string, unknown> : undefined;
    const ref = str(conn?.ref);
    return {
      // An agent's ask (ADR 1001) carries `questions[]`; the row shows the first.
      ...((str(data.question) ?? firstQuestion(data.questions)) ? { question: str(data.question) ?? firstQuestion(data.questions) } : {}),
      ...(str(data.profile) ? { profile: str(data.profile) } : {}),
      ...(conn && ref ? {
        connection: {
          ref,
          ...(str(conn.providerId) ? { providerId: str(conn.providerId) } : {}),
          ...(str(conn.category) ? { category: str(conn.category) } : {}),
          ...(str(conn.label) ? { label: str(conn.label) } : {}),
        },
      } : {}),
    };
  }
  if (it.kind === 'refinement') return 'current' in data ? { current: data.current } : {};
  if (it.kind === 'cancellation') return str(data.reason) ? { reason: str(data.reason) } : {};
  return undefined;
}

/** Derive the action list for an OPEN interrupt from its kind + data. An
 *  `approval`-kind gate with a declared `data.actions` allowlist surfaces those
 *  verbs; every other open interrupt is resolved with a typed value. */
function interruptActions(it: InterruptRecord): ReviewAction[] {
  if (it.kind === 'approval') {
    const data = (it.data ?? {}) as { actions?: unknown };
    const allowed = Array.isArray(data.actions) ? data.actions.filter((a): a is string => typeof a === 'string') : [];
    if (allowed.length > 0) {
      return allowed.map((a) => ({ action: a, requiresValue: false }));
    }
  }
  return [{ action: 'resolve', requiresValue: true, valueSchema: it.resumeSchema }];
}

/** ADR 1040 D7 F1 — the gate's wording, through the SAME validator the writer
 *  used (a record from before the validator, or any other writer, that fails
 *  it projects nothing rather than something unchecked). */
function gateWordingOf(data: Record<string, unknown>): ApprovalGateWording | undefined {
  if (data.actionLabels === undefined && data.promptKey === undefined && data.declineExpected === undefined) return undefined;
  const actions = Array.isArray(data.actions) ? data.actions : ['approve', 'reject', 'request-changes', 'defer', 'escalate'];
  const w = readApprovalGateWording('review', data, actions);
  return isWordingFailure(w) || Object.keys(w).length === 0 ? undefined : w;
}

function interruptRisk(it: InterruptRecord): ReviewRequest['risk'] {
  const data = (it.data ?? {}) as { risk?: { level?: unknown; reasons?: unknown } };
  const risk = data.risk;
  const level = risk?.level;
  if (risk && (level === 'low' || level === 'medium' || level === 'high' || level === 'critical')) {
    const reasons = Array.isArray(risk.reasons) ? risk.reasons.filter((r): r is string => typeof r === 'string') : [];
    return { level, reasons };
  }
  return undefined;
}

/** Read an artifact binding (ADR 0069) from a source record's data, if present.
 *  A review that approves generated work pins an IMMUTABLE `(artifactId,
 *  revisionId)` so the decision can never drift to a mutated "latest". */
function artifactBinding(data: { artifactId?: unknown; revisionId?: unknown }): { artifactId?: string; revisionId?: string } {
  return {
    ...(typeof data.artifactId === 'string' ? { artifactId: data.artifactId } : {}),
    ...(typeof data.revisionId === 'string' ? { revisionId: data.revisionId } : {}),
  };
}

/** Project an OPEN interrupt (+ its run) into a ReviewRequest. The caller has
 *  already verified `run.tenantId === ctx.tenantId`. */
function conversationIdOf(run: RunRecord, data: { conversationId?: unknown }): { conversationId?: string } {
  const fromRun = (run.metadata as { chatSessionId?: unknown } | undefined)?.chatSessionId;
  const id = typeof fromRun === 'string' && fromRun ? fromRun
    : typeof data.conversationId === 'string' && data.conversationId ? data.conversationId
      : undefined;
  return id ? { conversationId: id } : {};
}

/** ADR 1154 D5 — the run's campaign, from its tag only. A tag naming two
 *  clients (it throws) names no campaign here; the readers that act on it refuse. */
function campaignIdOfRun(run: RunRecord): { campaignId?: string } {
  try {
    const tag = readCampaignRunTag(run.metadata as Record<string, unknown> | undefined);
    return tag ? { campaignId: tag.campaignId } : {};
  } catch {
    return {};
  }
}

/**
 * ADR-1307 D7 — a channel run started from chat before its brief had a campaign
 * carries no campaign tag, only the brief the Channel Generator stamped on it
 * (`metadata.campaignChannel`, host-written: `CAMPAIGN_ATTRIBUTION_KEYS`). Its open
 * gate joins the brief's campaign at read time, so nothing is rewritten when the
 * campaign is made later. The run's `inputs.briefId` is not read: a caller chooses
 * it, and could then put any gate in front of another client's reviewers.
 *
 * `campaignOfBriefRecord` rather than the brief's current campaign: a draft of a
 * campaign that was deleted and started again does not belong to the new one.
 *
 * The campaign is named only to a reader of its client. A failed lookup THROWS, as
 * every other read of this list does: "nothing waiting" must not be a guess.
 */
async function withBriefCampaign(review: ReviewRequest, run: RunRecord, ctx: ReviewAuthCtx, memo: ReadMemo): Promise<ReviewRequest> {
  const metadata = run.metadata as Record<string, unknown> | undefined;
  // A run with a tag, readable or not, is answered by its tag alone.
  if (review.campaignId || metadata?.[CAMPAIGN_RUN_TAG_KEY] !== undefined) return review;
  const briefId = (metadata?.campaignChannel as { briefId?: unknown } | null | undefined)?.briefId;
  if (typeof briefId !== 'string' || !briefId) return review;
  const owner = await campaignOfBriefRecord(run.tenantId, briefId, run.createdAt);
  if (!owner?.orgId || owner.deleted) return review;
  if (!(await mayReadClient(owner.orgId, ctx, memo))) return review;
  return { ...review, campaignId: owner.campaignId };
}

/** `workspace:read` on a client org, with the two request-level exits the campaign
 *  routes honour. No subject and no exit reads nothing (`resolveEffectiveAccess`
 *  would answer OWNER for a missing subject). */
async function mayReadClient(orgId: string, ctx: ReviewAuthCtx, memo: ReadMemo): Promise<boolean> {
  if (ctx.viewerExits?.isOperator || ctx.viewerExits?.isPersonalOwner) return true;
  const subject = ctx.subjectRef;
  if (!subject) return false;
  const key = JSON.stringify([ctx.tenantId, subject, orgId]); // the key `mayViewApproval` uses
  let access = memo.access.get(key);
  if (!access) {
    access = resolveEffectiveAccess(ctx.tenantId, { subject, orgId });
    memo.access.set(key, access);
  }
  return (await access).scopes.includes('workspace:read');
}

export function interruptToReview(it: InterruptRecord, run: RunRecord): ReviewRequest {
  const data = (it.data ?? {}) as {
    prompt?: unknown; summary?: unknown; conversationId?: unknown;
    artifactId?: unknown; revisionId?: unknown;
    options?: unknown;
  };
  const summary = typeof data.prompt === 'string' ? data.prompt : typeof data.summary === 'string' ? data.summary : undefined;
  const meta = (run.metadata ?? {}) as { workflowName?: unknown; actingUserId?: unknown };
  // The workflow's human name — what initiated this approval. `workflowName` is
  // set by some dispatchers; otherwise the engine workflowId is still far more
  // meaningful than the opaque run id (the frontend humanizes it further via its
  // SavedWorkflow registry).
  const workflowName = (typeof meta.workflowName === 'string' && meta.workflowName) || run.workflowId;
  const actingUserId = typeof meta.actingUserId === 'string' ? meta.actingUserId : undefined;
  // The concrete content under review: the gate bundles upstream string outputs
  // as `options[]` (key/label/content); also surface a pinned artifact binding.
  const optionAssets: ReviewAsset[] = Array.isArray(data.options)
    ? data.options
        .filter((o): o is { label?: string; content?: string } => !!o && typeof o === 'object')
        .map((o) => ({
          ...(typeof o.label === 'string' ? { label: o.label } : {}),
          ...(typeof o.content === 'string' ? { content: o.content } : {}),
        }))
        .filter((a) => a.content || a.label)
    : [];
  const answerForm = interruptAnswerForm(it);
  const wording = it.kind === 'approval' ? gateWordingOf(data) : undefined;
  const binding = artifactBinding(data);
  const assets: ReviewAsset[] = [
    ...optionAssets,
    ...(binding.artifactId ? [{ ...binding }] : []),
  ];
  return {
    reviewId: `interrupt:${it.interruptId}`,
    source: 'interrupt',
    kind: it.kind,
    workflowId: run.workflowId,
    workflowName,
    status: it.resolvedAt ? 'resolved' : 'pending',
    tenantId: run.tenantId,
    runId: it.runId,
    nodeId: it.nodeId,
    interruptId: it.interruptId,
    // ADR 0776 — the conversation this approval belongs to. It was DECLARED on the
    // interrupt's data type and never mapped, so `?conversationId=` silently
    // dropped every interrupt review (approvals only). The run's own
    // `metadata.chatSessionId` is the stamp every chat-dispatched run carries;
    // `data.conversationId` is the fallback a node may set explicitly.
    ...conversationIdOf(run, data),
    ...campaignIdOfRun(run),
    ...binding,
    // Attribute to the initiating human when known; otherwise the named workflow
    // (never the bare literal "workflow" — that told the reviewer nothing).
    requestedBy: actingUserId
      ? { kind: 'user', id: actingUserId }
      : { kind: 'system', id: it.runId, label: workflowName },
    requestedAt: it.createdAt,
    ...(it.expiresAt ? { dueAt: it.expiresAt } : {}),
    ...(interruptRisk(it) ? { risk: interruptRisk(it) } : {}),
    ...(summary ? { summary } : {}),
    ...(assets.length > 0 ? { assets } : {}),
    actions: interruptActions(it),
    ...(answerForm ? { answerForm } : {}),
    ...(wording ? { gateWording: wording } : {}),
    provenanceRefs: [
      { kind: 'run', ref: it.runId },
      { kind: 'node', ref: it.nodeId },
      ...(typeof data.artifactId === 'string' ? [{ kind: 'artifact' as const, ref: data.artifactId }] : []),
    ],
  };
}

/** Enrich an interrupt review with live quorum progress (ADR 0070) from the
 *  durable decision ledger, when the gate declares `requiredApprovals > 1`. */
async function withQuorumPolicy(review: ReviewRequest, it: InterruptRecord): Promise<ReviewRequest> {
  const data = (it.data ?? {}) as { requiredApprovals?: unknown; rejectionPolicy?: unknown };
  const required = typeof data.requiredApprovals === 'number' && data.requiredApprovals > 1 ? data.requiredApprovals : 0;
  if (required === 0) return review;
  const tally = await tallyDecisions(it.interruptId);
  return {
    ...review,
    policy: {
      requiredApprovals: required,
      approvals: tally.accepts.length,
      rejections: tally.rejects.length,
      ...(typeof data.rejectionPolicy === 'string' ? { rejectionPolicy: data.rejectionPolicy } : {}),
    },
  };
}

/** ADR 0924 P2b (review L2) — each listed party's approvals, or nothing for a gate without parties. */
export function partyProgress(
  perParty: ReadonlyArray<{ party: 'agency' | 'client'; min: number }> | undefined,
  tally: Pick<DecisionTally, 'acceptsByParty'>,
): { parties?: Array<{ party: 'agency' | 'client'; min: number; approvals: number }> } {
  if (!perParty?.length) return {};
  return { parties: perParty.map((p) => ({ party: p.party, min: p.min, approvals: tally.acceptsByParty?.[p.party]?.length ?? 0 })) };
}

/** Enrich an approval review with live quorum progress (ADR 0070) from the
 *  durable decision ledger, when the approval carries a multi-approver policy. */
async function withApprovalQuorumPolicy(review: ReviewRequest, a: PendingApproval): Promise<ReviewRequest> {
  const required = a.policy && a.policy.requiredApprovals > 1 ? a.policy.requiredApprovals : 0;
  if (required === 0) return review;
  const tally = await tallyDecisions(a.approvalId);
  return { ...review, policy: { requiredApprovals: required, approvals: tally.accepts.length, rejections: tally.rejects.length, ...partyProgress(a.policy?.perParty, tally) } };
}

/** Enrich a review's artifact-bound assets so a media asset (a generated
 *  image/video) can render INLINE where the reviewer decides (ADR 0458 §2.4) —
 *  the reviews inbox `ReviewCard` renders `review.assets` directly, with no
 *  per-artifact fetch of its own. For an asset that binds an artifact whose
 *  source is `media`, the artifact's `format` IS the MIME type and the single
 *  revision's `content` IS the serve URL; both are populated. A document /
 *  run-event / inline-content asset is left untouched (its text preview loads on
 *  demand) — a MIME is never guessed, and no `content` is reinterpreted as a URL. */
export async function withMediaAssets(review: ReviewRequest, ctx: ReviewAuthCtx): Promise<ReviewRequest> {
  if (!review.assets || review.assets.length === 0) return review;
  const enriched = await Promise.all(review.assets.map((a) => enrichAssetMedia(a, ctx)));
  return { ...review, assets: enriched };
}

async function enrichAssetMedia(asset: ReviewAsset, ctx: ReviewAuthCtx): Promise<ReviewAsset> {
  // Only an artifact-bound asset can be a media asset; an inline-content option is text.
  // Already-populated `url` (defensive) is left as-is.
  if (!asset.artifactId || asset.url) return asset;
  const artifact = await getArtifact(ctx.tenantId, ctx.subjectRef, asset.artifactId, async () => ctx);
  if (!artifact || artifact.source !== 'media') return asset;
  const revisionId = asset.revisionId ?? artifact.latestRevisionId;
  const rev = revisionId
    ? await getArtifactRevision(ctx.tenantId, ctx.subjectRef, asset.artifactId, revisionId, async () => ctx)
    : null;
  return {
    ...asset,
    // A media artifact's `format` is its MIME type; the single revision's content is the serve URL.
    ...(artifact.format ? { mimeType: artifact.format } : {}),
    ...(rev?.content ? { url: rev.content } : {}),
  };
}

function takesAbout(toolId: string): boolean {
  const tool = clientProjectTool(toolId);
  return tool?.effect === 'propose' && tool.takesAbout === true;
}

/** One request's answers, so two messages about one item ask once. */
const aboutMemo = new WeakMap<ReviewAuthCtx, { startedAt: number; resolvers: Map<string, Promise<ReturnType<typeof aboutResolver> | null>> }>();
/** The most one inbox read spends naming items before it shows the rest without links. */
const ABOUT_BUDGET_MS = 5_000;

/** ADR 1099 D13 — name the item a held client message is about, for this member.
 *  Asked on every read. A card is shown to everyone who may write in the org, which is
 *  wider than a private project (ADR 1118), so the host checks the project first and
 *  does not leave that to the item's owner. A fault leaves the link out. */
export async function withCollabAbout(review: ReviewRequest, a: PendingApproval, ctx: ReviewAuthCtx): Promise<ReviewRequest> {
  const p = a.kind === 'collab-proposal' ? a.collabProposal : undefined;
  const { subjectRef, memberUserId } = ctx;
  // What the approving member chose, once decided; else the client's own.
  const link = p?.aboutChosen !== undefined ? p.aboutChosen : p?.about;
  if (!p || !link || !a.orgId || !review.collabProposal || !subjectRef || !memberUserId) return review;
  const hidden: ReviewRequest = review.collabProposal.aboutChoosable ? { ...review, collabProposal: { ...review.collabProposal, aboutHidden: true } } : review;
  const { tenantId, orgId } = a;
  const memo = aboutMemo.get(ctx) ?? { startedAt: Date.now(), resolvers: new Map() };
  aboutMemo.set(ctx, memo);
  // The inbox reads its rows one by one, so slow answers add up: stop asking.
  if (Date.now() - memo.startedAt > ABOUT_BUDGET_MS) return hidden;
  const key = JSON.stringify([tenantId, orgId, p.resource.kind, p.resource.id]);
  const resolver = memo.resolvers.get(key) ?? (async () => {
    // `null` (a kind nobody answers for) is a no here: unchecked is not allowed.
    const level = await resolveSubjectAccess(tenantId, { kind: p.resource.kind, id: p.resource.id } as Subject, subjectRef);
    if (level === null || !levelSatisfies(level, 'read')) return null;
    const userId = await memberUserId();
    return userId ? aboutResolver({ as: 'member', userId, tenantId, orgId, resourceKind: p.resource.kind, resourceId: p.resource.id }) : null;
  })().catch(() => null);
  memo.resolvers.set(key, resolver);
  const about = (await (await resolver)?.(link)) ?? null;
  return about ? { ...review, collabProposal: { ...review.collabProposal, about } } : hidden;
}

function approvalStatusToReview(s: ApprovalStatus): ReviewStatus {
  return s; // 'pending' | 'approved' | 'rejected' map 1:1
}

/** ADR 0473 Phase 2 — the LIVE view of a composed-workflow draft for the
 *  review card: the hash the card is displaying (the approve echoes it back),
 *  the edited-since-proposed flag, and the step list with pack-role risk
 *  badges. ASYNC by necessity (review F3): the sync registry read misses
 *  drafts registered on another instance or before a restart — the async read
 *  also re-hydrates the write-through cache, so the preview survives the real
 *  deployment topology. Enriches ONLY pending rows (review F5: reject archives
 *  the draft, which moves the hash by construction — a resolved card must not
 *  warn about approving). Cost: composed rows only, bounded by the tenant
 *  transient cap. */
const COMPOSED_STEPS_CAP = 60;
export async function withComposedLiveView(review: ReviewRequest, a: PendingApproval): Promise<ReviewRequest> {
  if (a.kind !== 'composed-workflow' || a.status !== 'pending' || !review.composedWorkflow) return review;
  const def = await getRegisteredWorkflowAsync(a.workflowId);
  if (!def) return review;
  const liveHash = definitionHashOf(def);
  const roles = nodeRoleMap();
  const draftName = typeof def.metadata?.name === 'string' && def.metadata.name.length > 0 ? def.metadata.name : undefined;
  return {
    ...review,
    // grade-ux U3 — the draft's human name beats the uuid the base mapper
    // falls back to ("from wf-<uuid>" was the flagship card's header).
    ...(draftName ? { workflowName: draftName } : {}),
    composedWorkflow: {
      ...review.composedWorkflow,
      liveDefinitionHash: liveHash,
      ...(liveHash !== review.composedWorkflow.definitionHash ? { editedSinceProposed: true } : {}),
      steps: def.nodes.slice(0, COMPOSED_STEPS_CAP).map((n) => ({
        nodeId: n.nodeId,
        typeId: n.typeId,
        role: roles.get(n.typeId) ?? 'unclassified',
      })),
      // ADR 0476 (review M3) — the cost line must describe what APPROVING
      // executes: recompute the floor from the LIVE definition (the same one
      // approve-what-you-see pins), replacing the propose-time value.
      ...((): Record<string, unknown> => {
        const floor = staticCostFloor(def);
        return floor
          ? { estimatedFloorUsd: floor.floorUsd, estimatedAiNodes: floor.aiNodes }
          : { estimatedFloorUsd: undefined, estimatedAiNodes: undefined };
      })(),
    },
  };
}

/**
 * COS-14 — surface the ADR 0027 safety signals for an `assistant-action` review.
 *
 * `/reviews` had branches for kicktodo-plan-proposal, strategy-checkin,
 * commerce-listing-publish, anon-surface-write and composed-workflow — but NONE
 * for `assistant-action`, so an approval that can send a REAL outbound message
 * projected with no taint banner, no risk chip, no recipient diff, and a `summary`
 * frozen at the 77-char snapshot taken at enqueue (which `editPendingAction` never
 * refreshes — making the docblock promise that "an edited draft always faces the
 * approver again" untrue on this lane). The approvals LIST route already enriches
 * these rows via the feature-registered projector (`getAssistantActionProjector`);
 * `/reviews` simply never called it. This does — the SAME projector, so core stays
 * feature-agnostic (feature → core only).
 *
 * The signals ride EXISTING `ReviewRequest` fields (`risk` + `summary`, the
 * data-driven `ReviewCard` shape the sibling branches use — no new UI): the
 * per-kind `riskLevel` becomes the chip level, and taint / recipient-diff / the
 * agent's reason / the edited flag become the risk REASONS. The `summary` is
 * refreshed from the LIVE draft + recipients so an edited draft is re-described,
 * and the current draft body is surfaced as an inline asset so the reviewer
 * approves what will actually be sent. Enriches only PENDING rows: a resolved
 * assistant-action is an audit row, and its live draft may already be redacted.
 */
export async function withAssistantActionView(review: ReviewRequest, a: PendingApproval, ctx: ReviewAuthCtx): Promise<ReviewRequest> {
  if (a.kind !== 'assistant-action' || a.status !== 'pending') return review;
  // ADR 0862 — no decision without the card the decision must bind to. This
  // also covers old/missing action rows and an unavailable feature projector.
  const unavailable = { ...review, canDecide: false };
  if (!a.actionId) return unavailable;
  const projector = getAssistantActionProjector();
  if (!projector) return unavailable;
  // ADR 0862 — the card (draft, recipients, event body) is withheld from a reader without
  // the action's write authority; the review itself stays visible, un-enriched.
  const action = await projector(a.tenantId, a.actionId, {
    ...(ctx.subjectRef ? { subject: ctx.subjectRef } : {}),
    isOperator: ctx.viewerExits?.isOperator === true,
    isPersonalOwner: ctx.viewerExits?.isPersonalOwner === true,
  });
  if (!action || action.withheld === true) return unavailable;

  const kind = typeof action.kind === 'string' ? action.kind : undefined;
  const draft = typeof action.draft === 'string' ? action.draft : undefined;
  const riskLevel = action.riskLevel === 'low' || action.riskLevel === 'medium' || action.riskLevel === 'high'
    ? action.riskLevel
    : undefined;
  const tainted = action.derivedFromUntrusted === true;
  const reason = typeof action.reason === 'string' && action.reason.length > 0 ? action.reason : undefined;
  const editedAt = typeof action.editedAt === 'string' ? action.editedAt : undefined;
  const rawTo = (action.payload as { to?: unknown } | undefined)?.to;
  const to = Array.isArray(rawTo)
    ? (rawTo as unknown[]).filter((x): x is string => typeof x === 'string').join(', ')
    : typeof rawTo === 'string' ? rawTo : undefined;
  const diff = action.recipientDiff as { before?: unknown; after?: unknown } | undefined;
  const recipientDiff = diff && Array.isArray(diff.before) && Array.isArray(diff.after)
    ? {
        before: (diff.before as unknown[]).filter((x): x is string => typeof x === 'string'),
        after: (diff.after as unknown[]).filter((x): x is string => typeof x === 'string'),
      }
    : undefined;

  // ADR 0027 safety signals → risk reasons (ordered most-important first).
  const reasons: string[] = [];
  if (tainted) reasons.push('Derived from untrusted connected content');
  if (recipientDiff) reasons.push(`Recipients changed: ${recipientDiff.before.join(', ') || '(none)'} → ${recipientDiff.after.join(', ') || '(none)'}`);
  if (editedAt) reasons.push('Draft edited since it was proposed');
  if (reason) reasons.push(reason);
  // A tainted action is elevated even absent an explicit riskLevel (the taint IS
  // the risk); otherwise fall back to `medium` only when there is something to say.
  const level = riskLevel ?? (tainted || recipientDiff ? 'medium' : reasons.length > 0 ? 'low' : undefined);

  // Refresh the summary from the LIVE draft so an edited draft is re-described
  // (the frozen enqueue snapshot is what COS-14 flags as stale).
  const draftHead = draft ? (draft.length > 80 ? `${draft.slice(0, 77)}…` : draft) : undefined;
  const summary = kind && draftHead ? `${kind}: "${draftHead}"${to ? ` → ${to}` : ''}` : review.summary;

  return {
    ...review,
    ...(summary ? { summary } : {}),
    ...(level ? { risk: { level, reasons } } : {}),
    // The concrete thing being approved — an inline preview of the current draft
    // (the frozen 77-char summary was all the reviewer could see before).
    ...(draft ? { assets: [...(review.assets ?? []), { label: 'Draft', content: draft }] } : {}),
    // ADR 0862 — the fields + the hash, from the SAME projector output the inbox renders:
    // without them this lane could only approve blind, and under D1 not at all.
    ...(kind && typeof action.contentHash === 'string' && typeof action.actionId === 'string'
      ? {
          assistantAction: {
            actionId: action.actionId,
            kind,
            contentHash: action.contentHash,
            payload: action.payload && typeof action.payload === 'object' ? (action.payload as Record<string, unknown>) : {},
          },
        }
      : {}),
  };
}

/** Project a PendingApproval into a ReviewRequest. Actions are only offered
 *  while pending (a resolved approval is an audit row, not actionable). */
export function approvalToReview(a: PendingApproval): ReviewRequest {
  const kind = a.kind ?? 'run-proposal';
  const provenance: ReviewProvenanceRef[] = [];
  if (a.boardId) provenance.push({ kind: 'board', ref: a.boardId });
  if (a.cardId) provenance.push({ kind: 'card', ref: a.cardId, ...(a.cardTitle ? { label: a.cardTitle } : {}) });
  if (a.pageId) provenance.push({ kind: 'page', ref: a.pageId, ...(a.pageTitle ? { label: a.pageTitle } : {}) });
  if (a.rosterId) provenance.push({ kind: 'roster', ref: a.rosterId, ...(a.persona ? { label: a.persona } : {}) });
  // ADR 0473 — an EXPIRED composed-workflow proposal is terminal for the UI:
  // approve is a guaranteed 409, so offer no actions and project `expired`
  // (the retention sweep resolves the row; the card just stops inviting).
  const composedExpired = a.kind === 'composed-workflow' && a.status === 'pending'
    && !!a.composedWorkflow?.expiresAt && Date.parse(a.composedWorkflow.expiresAt) < Date.now();
  const actions: ReviewAction[] = a.status === 'pending' && !composedExpired
    ? [{ action: 'approve', label: kind === 'run-proposal' || kind === 'composed-workflow' ? 'Approve & run' : 'Approve' }, { action: 'reject', label: 'Reject' }]
    : [];
  // ADR 0469 Phase C — an anon-surface-write is a bounded write REQUESTED BY AN
  // ANONYMOUS INTERNET VISITOR, held for a human decision. Surface that plainly: an
  // opaque-principal requester (RFC 0048 — never PII) labelled "Anonymous visitor" +
  // a risk chip so an operator triages it as elevated-trust before approving. Data-
  // driven — `ReviewCard` already renders `risk` + `requestedBy.label`, no new UI.
  const anonWrite = a.kind === 'anon-surface-write' ? a.anonSurfaceWrite : undefined;
  // ADR 0473 — a composed-workflow proposal is an AGENT-authored, not-yet-run
  // workflow: attribute it to the composing agent and chip it as elevated
  // review (the definition is not from the catalog; approval executes it).
  const composed = a.kind === 'composed-workflow' ? a.composedWorkflow : undefined;
  // ADR 1099 P3b — a collaborator's proposal: someone OUTSIDE the workspace (a
  // firm's client or builder) asked for it. Attribute it to them by the firm's own
  // name for them, chip it as outside input, and name who may decide.
  const collab = a.kind === 'collab-proposal' ? a.collabProposal : undefined;
  const collabDecider = collab ? clientProjectTool(collab.toolId) : undefined;
  const deciderLabel = collabDecider?.effect === 'propose' ? collabDecider.deciderLabel : undefined;
  const requestedBy: ReviewRequest['requestedBy'] = anonWrite
    ? { kind: 'system', id: anonWrite.principal, label: 'Anonymous visitor' }
    : collab
      ? { kind: 'user', id: `collab:${collab.collaboratorId}`, label: collab.collaboratorLabel ?? 'Outside collaborator' }
    : composed?.agentProfileId
      ? { kind: 'agent', id: composed.agentProfileId }
      : a.rosterId
        ? { kind: 'agent', id: a.rosterId, ...(a.persona ? { label: a.persona } : {}) }
        : { kind: 'system', id: a.approvalId };
  const risk: ReviewRequest['risk'] | undefined = anonWrite
    ? { level: 'medium', reasons: ['Anonymous website visitor', `Held write: ${anonWrite.tool.name}`] }
    : composed
      ? { level: 'medium', reasons: ['Agent-composed workflow (not from the catalog)', 'Approval starts the run'] }
      : collab
        ? { level: 'medium', reasons: ['Proposed by someone outside your workspace', 'Approving records it in the project', ...(deciderLabel ? [`Only ${deciderLabel} can decide`] : [])] }
        : undefined;
  // ADR 0470 — when the held write captured a LEAD (email/name/note on the flat
  // `captured*` fields), surface it as the card summary so the operator can decide
  // WITHOUT opening the payload. These are OD4-redactor-covered, so an erased row
  // shows the sentinel here (correct). Falls back to the generic `proposal`.
  const leadSummary = anonWrite?.capturedEmail
    ? `New lead: ${[anonWrite.capturedName, anonWrite.capturedEmail].filter(Boolean).join(' ')}${anonWrite.capturedNote ? ` — ${anonWrite.capturedNote}` : ''}`
    : undefined;
  return {
    reviewId: `approval:${a.approvalId}`,
    source: 'approval',
    kind,
    ...(a.workflowId ? { workflowId: a.workflowId, workflowName: a.workflowId } : {}),
    status: composedExpired ? 'expired' : approvalStatusToReview(a.status),
    tenantId: a.tenantId,
    ...(a.orgId ? { orgId: a.orgId } : {}),
    approvalId: a.approvalId,
    ...(kind === 'email-campaign-send' && a.emailSend ? { emailSend: {
      campaignId: a.emailSend.campaignId, templateId: a.emailSend.templateId, templateVersion: a.emailSend.templateVersion,
      contentHash: a.emailSend.contentHash, reviewHash: a.emailSend.reviewHash, senderAddress: a.emailSend.senderAddress,
      audienceHash: a.emailSend.audienceHash, audienceLabel: a.emailSend.audienceLabel, templateName: a.emailSend.templateName,
      subject: a.emailSend.subject, body: a.emailSend.body, format: a.emailSend.format, estimatedRecipients: a.emailSend.estimatedRecipients,
    } } : {}),
    ...(a.conversationId ? { conversationId: a.conversationId } : {}),
    ...(a.campaignId ? { campaignId: a.campaignId } : {}),
    ...(a.runId ? { runId: a.runId } : {}),
    requestedBy,
    requestedAt: a.createdAt,
    ...(risk ? { risk } : {}),
    ...(leadSummary ? { summary: leadSummary } : a.proposal ? { summary: a.proposal } : {}),
    // ADR 0478 §3 — the agent's stated reasoning (a claim, labeled as such).
    ...(a.reasoning ? { reasoning: a.reasoning } : {}),
    ...(a.status !== 'pending' && a.note ? { decisionNote: a.note } : {}),
    // ADR 1031 P3 — fields the owning feature projects for its own kind (ids only,
    // by the same rule as everything above: no free text on a second exposure path).
    ...(featureApprovalKind(kind)?.reviewFields?.(a) ?? {}),
    ...(collab
      ? {
          collabProposal: {
            ...(a.status === 'pending' && aboutChoosable(collab.resource.kind) && takesAbout(collab.toolId) ? { aboutChoosable: true as const } : {}),
            groupKey: collab.groupKey,
            resourceKind: collab.resource.kind,
            resourceId: collab.resource.id,
            toolId: collab.toolId,
            ...(deciderLabel ? { deciderLabel } : {}),
          },
        }
      : {}),
    ...(composed
      ? {
          composedWorkflow: {
            definitionHash: composed.definitionHash,
            ...(composed.agentProfileId ? { agentProfileId: composed.agentProfileId } : {}),
            nodeCount: composed.nodeCount,
            edgeCount: composed.edgeCount,
            ...(composed.expiresAt ? { expiresAt: composed.expiresAt } : {}),
            ...(composedExpired ? { expired: true } : {}),
            ...(composed.runInputs ? { runInputs: composed.runInputs } : {}),
            ...(typeof composed.estimatedFloorUsd === 'number' ? { estimatedFloorUsd: composed.estimatedFloorUsd } : {}),
            ...(typeof composed.estimatedAiNodes === 'number' ? { estimatedAiNodes: composed.estimatedAiNodes } : {}),
          },
        }
      : {}),
    actions,
    provenanceRefs: provenance,
  };
}

// ── visibility ─────────────────────────────────────────────────────────────

/**
 * Is this approval row visible to the caller?
 *
 * CORRECTED (ADR 0672 D1) — this docstring used to say the check "mirrors
 * routes/approvals.ts list gating — the SAME check, reused". **It did not.** That route
 * implemented four of the nine branches below and returned every other kind unfiltered, and
 * this sentence is why nobody looked. The nine branches now live in ONE owner
 * (`host/approvalAudience.ts`) that this function, the approvals list route and the SLA
 * notification lane all consume — so the claim is true by construction rather than by
 * assertion.
 */
async function approvalVisible(a: PendingApproval, ctx: ReviewAuthCtx, memo?: ReadMemo): Promise<boolean> {
  return mayViewApproval(ctx.tenantId, ctx.subjectRef, a, memo?.access);
}

// ── list / get ───────────────────────────────────────────────────────────

/** Open interrupts the pending inbox never lists. `conversation` is a chat gate.
 *  `external-event` and `timer` resume on their own: a parent waiting on its child
 *  runs, a webhook, a delay (the SPA's CC-ORCH-3 rule, `chat/interruptKinds.ts`).
 *  CC-CHAT-7, measured on prod 2026-11-17: a live campaign orchestration waiting
 *  on its channel runs was listed as a decidable review with a `resolve` action.
 *  The chat rail filed it under "Needs you", and the conversation showed a
 *  "Needs your approval" card that invited a person to answer the wait with a
 *  value. An assistant approval behind an `external-event` wait still lists, as
 *  its own approval row. */
export const NOT_A_REVIEW_KINDS: ReadonlySet<InterruptRecord['kind']> = new Set<InterruptRecord['kind']>(['conversation', 'external-event', 'timer']);

export interface ListReviewsOpts {
  /** Filter. Omitted ⇒ the pending inbox (open interrupts + pending approvals). */
  status?: ReviewStatus;
  /** ADR 0311 P2 — only reviews traced to this chat conversation (approvals
   *  carrying `conversationId`). Applied AFTER authorization — a filter, never
   *  an authz bypass. */
  conversationId?: string;
  /** ADR 0311 P3 — only reviews whose provenance names this kanban board (the
   *  board page's "Needs review" lane). Post-authz narrowing, like above. */
  boardId?: string;
  /** ADR 1154 D5 — only reviews of this campaign. Post-authz narrowing, like
   *  above: it never widens what the caller may see. */
  campaignId?: string;
}

/**
 * List reviews for a tenant. The pending inbox composes open runtime interrupts
 * (bounded global scan, joined to their run for tenant isolation) and pending
 * host approvals (tenant-indexed). A non-pending status filter returns only
 * approval-source history (resolved interrupts are not retained as open rows).
 */
export async function listReviews(storage: Storage, ctx: ReviewAuthCtx, opts: ListReviewsOpts = {}): Promise<ReviewRequest[]> {
  const wantPending = opts.status === undefined || opts.status === 'pending';
  const out: ReviewRequest[] = [];
  const memo = newReadMemo();

  // Interrupts — only meaningful for the pending inbox (the store holds OPEN ones).
  if (wantPending) {
    // Tenant-scoped in ONE query where the store supports it. The global scan
    // read every tenant's open interrupts and one run per interrupt,
    // sequentially, only to discard the other tenants': MEASURED 2026-09-28 in
    // prod at 100-120 s per inbox read, which held the 4-connection pool and
    // timed out every other read on the page.
    const open = storage.listOpenInterruptsForTenant
      ? await storage.listOpenInterruptsForTenant(ctx.tenantId, INTERRUPT_SCAN_LIMIT)
      : await storage.listOpenInterruptsAll(INTERRUPT_SCAN_LIMIT);
    if (open.length === INTERRUPT_SCAN_LIMIT) {
      log.warn('review_interrupt_scan_truncated', { limit: INTERRUPT_SCAN_LIMIT, tenantId: ctx.tenantId });
    }
    // ADR 0778 D8 — the runs of the page in ONE read, not one `getRun` per row.
    // Not review requests: a chat gate, and a wait that resumes on its own (CC-CHAT-7).
    const candidates = open.filter((it) => !NOT_A_REVIEW_KINDS.has(it.kind));
    const runs = await loadRuns(storage, candidates.map((it) => it.runId));
    for (const it of candidates) {
      const run = runs.get(it.runId);
      // Tenant isolation FIRST (no existence leak). The lazy timeout below
      // WRITES; on the global fallback it used to run before this check and so
      // could time out another tenant's gate from this tenant's inbox read.
      if (!run || run.tenantId !== ctx.tenantId) continue;
      // ADR 0778 D3/C11 — a terminal run's gate is waiting on no one. The SQL
      // already excludes these; this also covers the global-scan fallback.
      if (isTerminalRunStatus(run.status)) continue;
      if (!(await interruptVisible(it, run, ctx, memo))) continue; // ADR 1121 / 1133 — as private as its run
      // RFC 0093 §D lazy enforcement: an overdue approval gate auto-rejects here
      // and drops out of the inbox.
      if (await timeoutApprovalGateIfDue(storage, it)) continue;
      const review = await interruptReviewFor(it, run, ctx, memo);
      const canDecide = await interruptCanDecide(it, run, ctx, memo);
      out.push(canDecide === undefined ? review : { ...review, canDecide });
    }
  }

  // Approvals — tenant-indexed; map the review status filter to the approval status.
  const approvalStatus: ApprovalStatus | undefined =
    opts.status === 'pending' || opts.status === 'approved' || opts.status === 'rejected' ? opts.status : undefined;
  if (opts.status === undefined || approvalStatus !== undefined) {
    const approvals = await listApprovals(ctx.tenantId, approvalStatus);
    for (const a of approvals) {
      if (await approvalVisible(a, ctx, memo)) {
        // COS-14 — assistant-action rows carry the ADR 0027 safety signals via
        // `withAssistantActionView` (mutually exclusive kind with composed).
        const review = await withCollabAbout(await withAssistantActionView(await withComposedLiveView(await withApprovalQuorumPolicy(approvalToReview(a), a), a), a, ctx), a, ctx);
        const canDecide = a.status === 'pending' ? await approvalCanDecide(a, ctx, memo) : undefined;
        out.push(review.canDecide === false || canDecide === undefined ? review : { ...review, canDecide });
      }
    }
  }

  // ADR 0311 P2/P3 — conversation/board scoping (post-authz narrowing only).
  let narrowed = out;
  if (opts.conversationId) narrowed = narrowed.filter((r) => r.conversationId === opts.conversationId);
  if (opts.boardId) narrowed = narrowed.filter((r) => r.provenanceRefs.some((ref) => ref.kind === 'board' && ref.ref === opts.boardId));
  if (opts.campaignId) narrowed = narrowed.filter((r) => r.campaignId === opts.campaignId);
  return narrowed;
}

/** A resolved single review, or null when it is absent OR not visible to the
 *  caller (the route maps null → 404, never 403, to avoid an existence leak). */
export async function getReview(storage: Storage, ctx: ReviewAuthCtx, reviewId: string): Promise<ReviewRequest | null> {
  const sep = reviewId.indexOf(':');
  if (sep <= 0) return null;
  const source = reviewId.slice(0, sep);
  const sourceId = reviewId.slice(sep + 1);

  if (source === 'interrupt') {
    const it = await storage.getInterrupt(sourceId);
    if (!it || it.kind === 'conversation') return null; // a chat gate is not a review
    const run = await storage.getRun(it.runId);
    if (!run || run.tenantId !== ctx.tenantId) return null;
    // ADR 0778 D3 — an OPEN gate on a terminal run is no longer a review (404).
    // A resolved one still reads (a deep link to a decided gate is not "not
    // found" — grade-code `APCD-10`).
    if (!it.resolvedAt && isTerminalRunStatus(run.status)) return null;
    const memo = newReadMemo();
    if (!(await interruptVisible(it, run, ctx, memo))) return null; // ADR 1121 / 1133 — as private as its run
    const review = await interruptReviewFor(it, run, ctx, memo);
    const canDecide = it.resolvedAt ? undefined : await interruptCanDecide(it, run, ctx, memo);
    return canDecide === undefined ? review : { ...review, canDecide };
  }
  if (source === 'approval') {
    const a = await getApproval(sourceId);
    if (!a || a.tenantId !== ctx.tenantId) return null;
    const memo = newReadMemo();
    if (!(await approvalVisible(a, ctx, memo))) return null;
    const review = await withCollabAbout(await withAssistantActionView(await withComposedLiveView(await withApprovalQuorumPolicy(approvalToReview(a), a), a), a, ctx), a, ctx);
    const canDecide = a.status === 'pending' ? await approvalCanDecide(a, ctx, memo) : undefined;
    return review.canDecide === false || canDecide === undefined ? review : { ...review, canDecide };
  }
  return null;
}
