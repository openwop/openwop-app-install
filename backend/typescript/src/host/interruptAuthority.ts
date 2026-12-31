/**
 * Who may decide a waiting step, and who may read what it asks (#4543, ADR 0778).
 *
 * `decideStanding` is the ONE answer to "may this caller decide this gate". The resolve
 * routes refuse by it (`requireInterruptDecider`, `assertEligibleApprover` in
 * `routes/interrupts.ts`), the inbox shows it as `canDecide`, and `mayReadInterruptData`
 * reads it, so a person who can decide a gate always sees what it asks. What a gate asks
 * is also saved as an artifact (its preview); `mayReadGatePreview` applies the same rule.
 */
import type { InterruptRecord, RunRecord } from '../types.js';
import type { Storage } from '../storage/storage.js';
import { resolveEffectiveAccess } from './accessControlService.js';
import { gateAclOf, gateApproverRefs, isEligibleApprover, type ApproverRefs } from './approverResolution.js';
import { mayActingUserReadRunPayload } from './runPayloadAccess.js';
import { personRunReviewAccess } from './runClientAccess.js';
import { isRunControlKind } from './reviewProjection.js';

/** The caller, as the resolve routes see them. Computed once per request. */
export interface InterruptDecider {
  /** The ADR 0778 D2 floor: `approvals:respond` in the run's tenant. */
  holdsRespond: boolean;
  /** ADR 1121 — the floor's client half: `approvals:respond` in the client the run is
   *  for. Absent ⇒ the workspace scope alone. */
  respondsOnRun?: (run: RunRecord) => Promise<boolean>;
  /** ADR 0778 D2 correction — who may answer a refinement or a cancellation on a run.
   *  Absent ⇒ nobody, on this ask. */
  answersRun?: (run: RunRecord, kind: string) => Promise<boolean>;
  /** The ADR 0778 D6 reviewer identity. Absent for a caller with none. */
  reviewerRef?: string;
  /** Every id the reviewer may be matched under to GIVE them something (their
   *  `DeciderIdentity.grantIds`). Absent ⇒ `reviewerRef` alone. */
  grantIds?: readonly string[];
  /** An env key (`bearer:`): it has no identity of its own and names its `voter`. */
  capabilityToken?: boolean;
  /** ADR 0975 D1 — a feature's run-scoped grant, which stands in for the floor. */
  holdsRunGrant?: (run: RunRecord) => Promise<boolean>;
}

/** What the read half needs. A `ReviewAuthCtx` is one. */
export interface InterruptReadCtx {
  tenantId: string;
  decider?: InterruptDecider;
  /** The run-payload rule: the run's owner and the workspace's admins. */
  mayReadPayload?: (run: Pick<RunRecord, 'tenantId' | 'metadata'>) => boolean;
  /** The `approvals:respond` scope the resolve routes require before anything else. */
  mayAnswer?: boolean;
  /** ADR 0778 C3 — may the caller answer, without `approvals:respond`, a kind the
   *  routes take without it? Not past a key that narrows it away (`grantAllowedFor`). */
  mayAnswerWithoutRespond?: boolean;
}

/**
 * - `decides`: the routes accept a decision from this caller;
 * - `override-only`: not an approver, but may cast the gate's override (RFC 0093 §D.2);
 * - `no-scope` | `no-identity` | `not-approver`: why they are refused.
 */
export type DecideStanding = 'decides' | 'override-only' | 'no-scope' | 'no-identity' | 'not-approver';

type EligibilityReader = (reviewerRef: string, refs: ApproverRefs, ctx: { tenantId: string; orgId?: string }) => Promise<boolean>;
const eligibleNow: EligibilityReader = async (ref, refs, ctx) => (await isEligibleApprover(ref, refs, ctx)).eligible;

/** Does this gate count votes (`requiredApprovals` above one)? */
function countsVotes(data: unknown): boolean {
  const required = (data as { requiredApprovals?: unknown } | null | undefined)?.requiredApprovals;
  return typeof required === 'number' && required > 1;
}

/** The scopes that may override this gate. Quorum gates only (ADR 0677 D1 part 4): a
 *  single-approver gate would record no `approval.overridden`. */
export function gateOverrideScopes(data: unknown): string[] {
  const scopes = (data as { overrideScopes?: unknown } | null | undefined)?.overrideScopes;
  return countsVotes(data) && Array.isArray(scopes) ? scopes.filter((s): s is string => typeof s === 'string') : [];
}

/** May a holder of `scopes` cast this gate's override? */
export function mayOverrideGate(data: unknown, scopes: readonly string[]): boolean {
  return gateOverrideScopes(data).some((s) => scopes.includes(s));
}

/** The scopes an override is judged by: the person's, under every id they may be
 *  matched by. A member row keyed by their `oidc:` id is theirs when they present
 *  their canonical `user:` id. One answer for the resolve route and the read rule. */
export async function overrideScopesOf(tenantId: string, ids: readonly string[]): Promise<string[]> {
  const out = new Set<string>();
  for (const subject of new Set(ids)) for (const s of (await resolveEffectiveAccess(tenantId, { subject })).scopes) out.add(s);
  return [...out];
}

/** THE decide rule. A gate that declares approvers is governed by them, on every kind;
 *  an open refinement or cancellation by `answersRun`; an open approval needs the floor
 *  (in the workspace and the run's client) or a run grant; an open quorum also needs a voter. */
export async function decideStanding(
  it: Pick<InterruptRecord, 'kind' | 'data'>,
  run: RunRecord,
  who: InterruptDecider,
  eligible: EligibilityReader = eligibleNow,
): Promise<DecideStanding> {
  if (gateAclOf(it.data).declared) {
    if (!who.reviewerRef) return 'no-identity';
    const orgId = (run.metadata as Record<string, unknown> | undefined)?.approverOrgId;
    if (await eligible(who.reviewerRef, gateApproverRefs(it.data), { tenantId: run.tenantId, ...(typeof orgId === 'string' ? { orgId } : {}) })) return 'decides';
    if (gateOverrideScopes(it.data).length === 0) return 'not-approver';
    const scopes = await overrideScopesOf(run.tenantId, [who.reviewerRef, ...(who.grantIds ?? [])]);
    return mayOverrideGate(it.data, scopes) ? 'override-only' : 'not-approver';
  }
  if (isRunControlKind(it.kind)) return (await who.answersRun?.(run, it.kind)) ? 'decides' : 'no-scope';
  if (it.kind === 'approval') {
    const floor = who.holdsRespond && (who.respondsOnRun ? await who.respondsOnRun(run) : true);
    if (!floor && !(await who.holdsRunGrant?.(run))) return 'no-scope';
  }
  if (countsVotes(it.data) && !who.reviewerRef && who.capabilityToken !== true) return 'no-identity';
  return 'decides';
}

/**
 * #4543 — may this caller read `it.data`? The run's owner and admins, and whoever may act
 * on it. The ONE decision behind the interrupt list, the run snapshot, the inbox and the
 * gate's saved preview. Asked of a resolved gate too, so its approver can reopen it.
 */
export async function mayReadInterruptData(
  it: Pick<InterruptRecord, 'kind' | 'data'>,
  run: RunRecord,
  ctx: InterruptReadCtx,
  eligible: EligibilityReader = eligibleNow,
): Promise<boolean> {
  if (ctx.mayReadPayload?.(run)) return true;
  if (!ctx.decider) return false;
  const mayAnswer = ctx.mayAnswer === true || (ctx.mayAnswerWithoutRespond === true && answerableWithoutRespond(it));
  if (!mayAnswer && !(await ctx.decider.holdsRunGrant?.(run))) return false;
  const standing = await decideStanding(it, run, ctx.decider, eligible);
  return standing === 'decides' || standing === 'override-only';
}

/** ADR 0778 C3 — the kinds the resolve routes take without `approvals:respond`
 *  (`answerableWithoutRespond` in `routes/interrupts.ts`). Whoever may answer one
 *  reads it: `mayAnswerWithoutRespond` stands in for `mayAnswer`; `decideStanding`
 *  is still asked. */
function answerableWithoutRespond(it: Pick<InterruptRecord, 'kind' | 'data'>): boolean {
  if (it.kind === 'conversation' || it.kind === 'clarification') return true;
  return isRunControlKind(it.kind) && !gateAclOf(it.data).declared;
}

/** What everyone else sees of `data`: its title. */
export function interruptTitleOnly(data: unknown): { title?: string } {
  const title = (data as { title?: unknown } | null | undefined)?.title;
  return typeof title === 'string' && title.trim() ? { title } : {};
}

/** The same context for a PERSON on a lane with no request: a notification's recipient,
 *  an agent tool's acting user. Nobody named reads nothing. */
export async function personInterruptReadCtx(run: Pick<RunRecord, 'tenantId' | 'metadata'>, userId: string | undefined): Promise<InterruptReadCtx> {
  if (!userId) return { tenantId: run.tenantId };
  const [payload, access] = await Promise.all([
    mayActingUserReadRunPayload({ actingUserId: userId }, run),
    resolveEffectiveAccess(run.tenantId, { subject: userId }),
  ]);
  const clientFloor = personRunReviewAccess(run.tenantId, userId).mayRespond;
  return {
    tenantId: run.tenantId,
    mayReadPayload: () => payload,
    mayAnswer: true, // the named approver's own floor is the gate's list; an open gate asks `holdsRespond`
    decider: { holdsRespond: access.scopes.includes('approvals:respond'), respondsOnRun: clientFloor, reviewerRef: userId },
  };
}

/** The request's context, built on first use: most artifact reads never meet a gate. */
export type GateReadCtx = () => Promise<InterruptReadCtx>;

/**
 * May the caller read the preview saved for a gate? It is what the gate asks, so it
 * follows the gate. With the gate gone, the run-payload rule alone decides.
 */
export async function mayReadGatePreview(
  storage: Pick<Storage, 'getRun' | 'getInterruptByNode'>,
  row: { tenantId: string; runId: string; nodeId: string },
  who: { subject: string | undefined } | GateReadCtx,
): Promise<boolean> {
  const run = await storage.getRun(row.runId);
  if (!run || run.tenantId !== row.tenantId) return false;
  const ctx = typeof who === 'function' ? await who() : await personInterruptReadCtx(run, who.subject);
  if (ctx.mayReadPayload?.(run)) return true;
  const it = await storage.getInterruptByNode(row.runId, row.nodeId, { includeResolved: true });
  return it !== null && mayReadInterruptData(it, run, ctx);
}
