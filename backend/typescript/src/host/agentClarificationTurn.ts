/**
 * ADR 1001 D1/D3 — the agent node's side of a clarification: dispatch, and when
 * the turn stops on an accepted `openwop:ask-user` call, checkpoint it and
 * suspend through the REAL executor (`ctx.suspend`), then continue from the
 * checkpoint with the person's answer.
 *
 * The re-entry algorithm (`ctx.suspend` THROWS on its first call; a resume
 * re-runs the node from the top with one seeded resolution):
 *   1. read this node's latest checkpoint;
 *   2. present → suspend on ITS key (seeded, or served from the node's own
 *      resolved row via `durable`), seed the effect-ordinal cursor (D3.3), and
 *      continue from the checkpoint — no tool or model call before the ask is
 *      repeated;
 *   3. absent → a full dispatch.
 * Every ask writes its checkpoint BEFORE suspending, so a crash between the two
 * re-raises the same key on re-entry.
 *
 * Kept out of `agentRunnerNode.ts` so the node only chooses whether the run
 * opted in (the frozen stamp) and supplies its dispatch.
 */
import type { NodeContext, NodeOutcome } from '../executor/types.js';
import type { AgentDispatchRequest, AgentDispatchResult } from './agentDispatch.js';
import { hostExtStorage } from './hostExtPersistence.js';
import { stripSecretsFromPersisted } from '../byok/ephemeralRunSecrets.js';
import { peekNodeActivityOrdinal, seedNodeActivity } from './effectIdentity.js';
import {
  AGENT_CLARIFICATION_PROFILE,
  clarificationAnswerMessage,
  clarificationCorrelationId,
  clarificationDataOf,
  clarificationKey,
  clarificationResumeSchema,
  clarificationTimeoutMs,
  parseClarificationResume,
  type LiftedQuestion,
} from './clarificationLift.js';
import { latestClarificationCheckpoint, latestTrustHoldCheckpoint, saveClarificationCheckpoint, saveTrustHoldCheckpoint, type TrustHoldCheckpoint } from './clarificationCheckpoint.js';
import { runOwnerV2, API_KEY_SUBJECT_ISSUER } from './runOwner.js';
import { isHumanSignInSubject } from './autonomyPolicy/selfApproval.js';
import { GATE_DECIDE_KEY } from './approvalGateDecide.js';
import { scrubSecretShaped } from './redactSecrets.js';
import { APPROVED_HOLD_NOTE, RUN_KEY_ISSUER_METADATA_KEY, UNTRUSTED_HOLD_PROFILE, declinedHoldNote } from './untrustedWriteHold.js';

/** ADR 1001 D5 — the run-start stamp (`run.metadata[CLARIFICATION_STAMP_KEY]`),
 *  frozen once so a fork of a run born before the toggle flipped replays the
 *  prompt it was recorded with. */
export const CLARIFICATION_STAMP_KEY = 'openwop-app.agentClarification';
export interface ClarificationStamp { v: 1; cap: number }

export function readClarificationStamp(metadata: Record<string, unknown> | undefined): ClarificationStamp | null {
  const s = metadata?.[CLARIFICATION_STAMP_KEY] as { v?: unknown; cap?: unknown } | undefined;
  if (!s || s.v !== 1 || typeof s.cap !== 'number' || !Number.isInteger(s.cap) || s.cap < 1) return null;
  return { v: 1, cap: s.cap };
}

/** What the model is told when its paused turn is too large to checkpoint. */
export const CHECKPOINT_TOO_LARGE_NOTICE =
  'You cannot pause to ask a question at this point: this step holds too much context to save. '
  + 'Do not ask again. Finish with what you have and say clearly what is missing.';

type Dispatch = (extra: Pick<AgentDispatchRequest, 'clarification' | 'resumeFrom' | 'trustDecision'>) => Promise<AgentDispatchResult>;

export type ClarifyingDispatchOutcome =
  | { kind: 'result'; result: AgentDispatchResult }
  | { kind: 'failure'; outcome: NodeOutcome };

/**
 * ADR 1009 P2b — the person a run-lane hold may ask: the run's creator.
 *  - A person signed in (session, OIDC or SAML owner stamp) and the run still
 *    acts for them: that person.
 *  - A person's `owk_` API key created it: the person who minted the key
 *    (stamped at creation, `RUN_KEY_ISSUER_METADATA_KEY`). The key itself can
 *    never decide; that person must, in a session (`routes/interrupts.ts`).
 * Undefined for a run an env key, a schedule, a trigger, a collaborator or the
 * host created: no person is behind it, so its held calls are refused (rule 3).
 */
export function runCreatorApprover(
  run: { tenantId: string; metadata?: Record<string, unknown> | null } | null | undefined,
  actingUserId: string | undefined,
): string | undefined {
  if (!run) return undefined;
  const subject = runOwnerV2(run).subject;
  if (isHumanSignInSubject(subject)) {
    return typeof actingUserId === 'string' && actingUserId.trim() !== '' ? actingUserId : undefined;
  }
  const issuer = (run.metadata ?? {})[RUN_KEY_ISSUER_METADATA_KEY];
  if (subject.issuer === API_KEY_SUBJECT_ISSUER && typeof issuer === 'string' && issuer.trim() !== '') return issuer;
  return undefined;
}

/** The hold's interrupt key: one per pause and call, so a re-raise matches. */
export function trustHoldKey(pause: number, digest: string): string {
  return `trust-hold:${pause}:${digest}`;
}

const HOLD_PREVIEW_MAX = 4000;

function holdSuspendPayload(cp: Pick<TrustHoldCheckpoint, 'pause' | 'digest' | 'call' | 'approver' | 'askedBy'>): Record<string, unknown> {
  let preview: string;
  try { preview = JSON.stringify(cp.call.input); } catch { preview = '{}'; }
  if (preview.length > HOLD_PREVIEW_MAX) preview = `${preview.slice(0, HOLD_PREVIEW_MAX)}…`;
  return {
    kind: 'approval',
    key: trustHoldKey(cp.pause, cp.digest),
    // Served from its own resolved row on a later re-entry (ADR 1001 D3.2).
    durable: true,
    profile: UNTRUSTED_HOLD_PROFILE,
    actions: ['approve', 'reject'],
    prompt: `${cp.askedBy ?? 'The agent'} wants to run ${cp.call.name} after reading content from outside the workspace. Run it?`,
    tool: cp.call.name,
    input: scrubSecretShaped(preview),
    // Rule 4 — the creator only, in person: no delegate, no token door, and
    // `routes/interrupts.ts` refuses every lane but a signed-in session for this profile.
    approverRefs: [cp.approver],
    allowDelegation: false,
    [GATE_DECIDE_KEY]: 'signed-in',
    untrustedContext: true,
  };
}

function suspendPayload(a: {
  round: number; digest: string; questions: readonly LiftedQuestion[]; contextType?: string;
  askedBy?: string; approverRefs?: string[]; untrusted: boolean; causationId: string;
}): Record<string, unknown> {
  return {
    kind: 'clarification',
    // The events an ask causes carry its minted id as `causationId`; the
    // executor stamps it on `node.suspended` / `interrupt.requested` and strips
    // this host key.
    __causationId: a.causationId,
    key: clarificationKey(a.round, a.digest),
    durable: true,
    profile: AGENT_CLARIFICATION_PROFILE,
    ...clarificationDataOf(a.questions, a.contextType),
    ...(a.askedBy ? { askedBy: a.askedBy } : {}),
    round: a.round,
    timeoutMs: clarificationTimeoutMs(),
    resumeSchema: clarificationResumeSchema(a.questions),
    ...(a.approverRefs && a.approverRefs.length > 0 ? { approverRefs: a.approverRefs } : {}),
    // D4 — refuses capability-token lanes even with no acting person to name.
    ...(a.untrusted ? { untrustedContext: true } : {}),
  };
}

/** What the model is told when its paused turn is too large to checkpoint for a hold. */
export const HOLD_CHECKPOINT_TOO_LARGE = 'trust_hold_unavailable';

function continueFromHold(cp: TrustHoldCheckpoint, decision: unknown): Pick<AgentDispatchRequest, 'resumeFrom' | 'trustDecision'> {
  const action = (decision as { action?: unknown } | null)?.action;
  const approved = action === 'approve' || action === 'accept';
  return {
    resumeFrom: { transcriptTail: cp.transcriptTail, answerMessage: approved ? APPROVED_HOLD_NOTE : declinedHoldNote(cp.call.name), outsideSeen: true },
    trustDecision: { approved, call: cp.call },
  };
}

export async function runClarifyingDispatch(args: {
  ctx: NodeContext;
  stamp: ClarificationStamp | null;
  dispatch: Dispatch;
  /** Emit a dispatch's agent.* events onto the run (once per dispatch). */
  emitEvents: (r: AgentDispatchResult) => Promise<void>;
  /** Checked after every dispatch, BEFORE its result is acted on: a node
   *  failure here (a replay miss, ADR 1002 D4) wins over a clarification. */
  afterDispatch?: () => NodeOutcome | undefined;
  /** ADR 1009 P2b — the run creator a held call waits for (`runCreatorApprover`).
   *  Set only when the dispatch runs the hold in `suspend` mode; absent, no turn
   *  can stop on a hold (the loop refuses instead). */
  approver?: string;
}): Promise<ClarifyingDispatchOutcome> {
  const { ctx, stamp, dispatch, emitEvents } = args;
  const halted = (): ClarifyingDispatchOutcome | undefined => {
    const outcome = args.afterDispatch?.();
    return outcome ? { kind: 'failure', outcome } : undefined;
  };

  // Neither an ask nor a hold can pause this turn: one dispatch, as before.
  if (!stamp && !args.approver) {
    const r = await dispatch({});
    await emitEvents(r);
    const stop = halted();
    return stop ?? { kind: 'result', result: r };
  }

  const storage = hostExtStorage();
  const scope = { tenantId: ctx.tenantId, runId: ctx.runId, nodeId: ctx.nodeId };
  let roundsUsed = 0;
  let resumeFrom: AgentDispatchRequest['resumeFrom'];
  let trustDecision: AgentDispatchRequest['trustDecision'];
  let mayAsk = stamp !== null;
  // D4 — once a round was restricted to the acting person (its question was
  // written from untrusted context), every later round is too: that context is
  // still in the transcript the agent continues from.
  let restricted = false;
  // ADR 1009 P2b — this node's pauses so far, asks and holds together.
  let pauses = 0;
  const unavailable = (code: string): ClarifyingDispatchOutcome => ({ kind: 'failure', outcome: { status: 'failure', retryable: false, error: { code, message: 'This run cannot pause for an answer.' } } });

  // Re-entry: resume the NEWEST pause, of either kind.
  const cp = stamp ? await latestClarificationCheckpoint(storage, scope) : null;
  const hold = args.approver ? await latestTrustHoldCheckpoint(storage, scope) : null;
  const askPause = cp ? (cp.pause ?? cp.round) : 0;
  if (hold && hold.pause > askPause) {
    if (!ctx.suspend) return unavailable('approval_unavailable');
    const decision = await ctx.suspend(holdSuspendPayload(hold));
    ({ resumeFrom, trustDecision } = continueFromHold(hold, decision));
    roundsUsed = hold.asksUsed;
    restricted = hold.restricted;
    pauses = hold.pause;
    seedNodeActivity(ctx.runId, ctx.nodeId, hold.ordinalCursor);
  } else if (cp && stamp) {
    if (!ctx.suspend) return unavailable('clarification_unavailable');
    const answer = await ctx.suspend(suspendPayload({
      round: cp.round, digest: cp.questionsDigest, questions: cp.questions,
      ...(cp.contextType ? { contextType: cp.contextType } : {}),
      ...(cp.askedBy ? { askedBy: cp.askedBy } : {}),
      ...(cp.approverRefs ? { approverRefs: cp.approverRefs } : {}),
      untrusted: cp.untrusted === true,
      causationId: clarificationCorrelationId(ctx.runId, ctx.nodeId, cp.round),
    }));
    resumeFrom = { transcriptTail: cp.transcriptTail, answerMessage: clarificationAnswerMessage(parseClarificationResume(answer, cp.questions), cp.round, stamp.cap), ...(cp.untrusted === true ? { outsideSeen: true } : {}) };
    roundsUsed = cp.round;
    restricted = cp.untrusted === true || (cp.approverRefs?.length ?? 0) > 0;
    pauses = askPause;
    // D3.3 — continue at the ordinal the body paused at (after the executor's
    // `beginNodeActivity` rewind, before the continuation's first model round).
    seedNodeActivity(ctx.runId, ctx.nodeId, cp.ordinalCursor);
  }

  for (;;) {
    const r = await dispatch({
      ...(mayAsk && stamp ? { clarification: { roundsUsed, cap: stamp.cap, runId: ctx.runId, nodeId: ctx.nodeId, ...(restricted ? { untrustedContext: true } : {}) } } : {}),
      ...(resumeFrom ? { resumeFrom } : {}),
      ...(trustDecision ? { trustDecision } : {}),
    });
    trustDecision = undefined; // one decision, one dispatch
    await emitEvents(r);
    const stop = halted();
    if (stop) return stop;
    if (r.capBreach) {
      // capabilities.md §Engine-enforced limits — emit AND fail the node.
      await ctx.emit('cap.breached', { kind: r.capBreach.kind, limit: r.capBreach.limit, observed: r.capBreach.observed },
        { causationId: clarificationCorrelationId(ctx.runId, ctx.nodeId, r.capBreach.observed) });
      return { kind: 'failure', outcome: { status: 'failure', retryable: false, error: r.error ?? { code: 'cap_breached', message: 'clarificationRounds cap breached' } } };
    }

    // ADR 1009 P2b — a call held for the run's creator: checkpoint, then suspend on
    // an approval only that person can decide, in a signed-in session.
    const th = r.trustHold;
    if (th) {
      if (!ctx.suspend || !args.approver) return unavailable('approval_unavailable');
      const transcriptTail = stripSecretsFromPersisted(th.messages.slice(1));
      pauses += 1;
      const holdCp: TrustHoldCheckpoint = {
        v: 1, kind: 'trust-hold', ...scope, pause: pauses, asksUsed: roundsUsed, restricted,
        call: th.call, digest: th.digest, approver: args.approver, transcriptTail,
        ordinalCursor: peekNodeActivityOrdinal(ctx.runId, ctx.nodeId),
        ...(r.persona ? { askedBy: r.persona } : {}),
        createdAt: new Date().toISOString(),
      };
      const saved = await saveTrustHoldCheckpoint(storage, holdCp);
      // A turn too large to save cannot pause, and the call must not run unasked:
      // a typed failure, never a silent skip.
      if (!saved.ok) return { kind: 'failure', outcome: { status: 'failure', retryable: false, error: { code: HOLD_CHECKPOINT_TOO_LARGE, message: `${th.call.name} needs the approval of the person who started this run, and this step holds too much context to pause for it.` } } };
      const decision = await ctx.suspend(holdSuspendPayload(holdCp));
      ({ resumeFrom, trustDecision } = continueFromHold(holdCp, decision));
      continue;
    }

    const pc = r.clarification;
    if (!pc) return { kind: 'result', result: r };
    if (!ctx.suspend || !stamp) return unavailable('clarification_unavailable');

    // Scrubbed of resolved run secrets once, HERE, and that same tail is both
    // stored and continued from: tool output can echo a key, and the source and
    // a replay fork must build identical requests from it.
    const transcriptTail = stripSecretsFromPersisted(pc.messages.slice(1));
    // D4 — a turn that read borrowed or untrusted context wrote its question
    // from that context: only the run's acting person may answer it.
    restricted = restricted || pc.untrusted;
    const approverRefs = restricted && ctx.actingUserId ? [ctx.actingUserId] : undefined;
    pauses += 1;
    const saved = await saveClarificationCheckpoint(storage, {
      v: 1, ...scope, round: pc.round, transcriptTail, questions: pc.questions, questionsDigest: pc.digest,
      ordinalCursor: peekNodeActivityOrdinal(ctx.runId, ctx.nodeId),
      ...(pc.data.contextType ? { contextType: pc.data.contextType } : {}),
      ...(approverRefs ? { approverRefs } : {}),
      ...(restricted ? { untrusted: true } : {}),
      ...(r.persona ? { askedBy: r.persona } : {}),
      pause: pauses,
      createdAt: new Date().toISOString(),
    });
    if (!saved.ok) {
      pauses -= 1;
      resumeFrom = { transcriptTail, answerMessage: CHECKPOINT_TOO_LARGE_NOTICE, ...(restricted ? { outsideSeen: true } : {}) };
      mayAsk = false;
      continue;
    }
    const answer = await ctx.suspend(suspendPayload({
      round: pc.round, digest: pc.digest, questions: pc.questions,
      ...(pc.data.contextType ? { contextType: pc.data.contextType } : {}),
      ...(r.persona ? { askedBy: r.persona } : {}),
      ...(approverRefs ? { approverRefs } : {}),
      untrusted: restricted,
      causationId: pc.correlationId,
    }));
    resumeFrom = { transcriptTail, answerMessage: clarificationAnswerMessage(parseClarificationResume(answer, pc.questions), pc.round, stamp.cap), ...(restricted ? { outsideSeen: true } : {}) };
    roundsUsed = pc.round;
  }
}
