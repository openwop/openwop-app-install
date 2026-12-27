/**
 * ADR 1009 P2b / RFC 0256 §C: the untrusted-write hold.
 *
 * Once a turn has read content from outside the workspace, a call that can
 * change something waits for a person before it runs. The user decided the
 * rules on 2026-12-21:
 *  1. OUTSIDE content only marks a turn: a tool with `contentOrigin: 'outside'`
 *     (or with no label at all), a provider web search that returned sources
 *     (ADR 1012), imported documents in the first message, or a run started
 *     across the untrusted boundary. Reads of the app's own data do not.
 *  2. A tool with no `effect` label is held, like a write (fail-closed).
 *  3. With no person to ask (a scheduled, trigger or system run), the call is
 *     REFUSED: the model gets a refused result and the turn goes on.
 *  4. The approver is the run's creator, deciding in a signed-in session. API
 *     keys, the creator's own included, and emailed or token links are refused
 *     (`routes/interrupts.ts`), and anyone else gets a 403 (`approverRefs`).
 *
 * The loop half lives in `runChatToolLoop` (`agentDispatch.ts`); the pause half
 * in `runClarifyingDispatch` (`agentClarificationTurn.ts`), which already owns
 * the checkpoint, suspend and continue of a paused run-lane turn, and which
 * names the approver (`runCreatorApprover`). This module imports nothing from
 * either, so the loop can read it without a cycle.
 */
import { createHash } from 'node:crypto';
import { untrustedWriteHoldEnabled } from './toolAdmission.js';

/** How a lane answers a held call.
 *  - `suspend`: the run lane with a person to ask. The turn ends; the node
 *    checkpoints and suspends on an approval interrupt bound to that person.
 *  - `card`: the chat lane. The call joins the turn's held calls, and the
 *    conversation owner decides it on the ADR 1156 card (a signed-in session
 *    only, `requireToolAuthority`).
 *  - `refuse`: no one to ask. The call is refused and the turn goes on.
 *  - `off`: the operator kill switch (`OPENWOP_UNTRUSTED_WRITE_HOLD=off`). */
export type UntrustedHoldMode = 'suspend' | 'card' | 'refuse' | 'off';

/** The interrupt profile of a run-lane hold. `routes/interrupts.ts` refuses
 *  every lane but a signed-in person's session for it. */
export const UNTRUSTED_HOLD_PROFILE = 'openwop-app.untrusted-write-hold';

/** The reserved run-metadata key (`runDispatch.ts` RESERVED_RUN_METADATA_KEYS):
 *  the person who minted the `owk_` API key that created the run. */
export const RUN_KEY_ISSUER_METADATA_KEY = 'openwop-app.keyIssuer';

export const HOLD_APPROVAL_REQUIRED = 'untrusted_content_approval_required';
export const HOLD_NO_APPROVER = 'untrusted_content_no_approver';
export const HOLD_DECLINED = 'untrusted_content_declined';

/** The mode for a lane that can ask someone, after the kill switch. */
export function holdModeFor(canAsk: 'suspend' | 'card' | false): UntrustedHoldMode {
  if (!untrustedWriteHoldEnabled()) return 'off';
  return canAsk === false ? 'refuse' : canAsk;
}

/** The loop's default when a caller passed no mode: refuse (or off). */
export function defaultHoldMode(): UntrustedHoldMode {
  return untrustedWriteHoldEnabled() ? 'refuse' : 'off';
}

/** The arguments' digest, for matching a decision to the call it answered. */
export function holdCallDigest(name: string, input: Record<string, unknown> | undefined): string {
  return createHash('sha256').update(`${name}\u0000${stableJson(input ?? {})}`).digest('hex').slice(0, 32);
}

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** What the model is told. */
export function heldOutcome(toolName: string): string {
  return `Tool "${toolName}" did not run yet: this turn read content from outside the workspace, so the person who started this run must approve the call first. Your turn pauses here.`;
}
export function refusedOutcome(toolName: string): string {
  return `Tool "${toolName}" was refused: this turn read content from outside the workspace, and no person can approve a change from here. Do not retry it; finish without it and say what was not done.`;
}
export function cardOutcome(toolName: string): string {
  return `Tool "${toolName}" needs the person's approval: this turn read content from outside the workspace. The action was requested for review, not performed. Do not retry it; explain that it is awaiting approval.`;
}
export function declinedOutcome(toolName: string): string {
  return `Tool "${toolName}" was declined by the person who started this run. It did not run. Do not retry it with the same arguments; finish without it.`;
}
export const APPROVED_HOLD_NOTE = 'The person who started this run approved the held call. It ran just below; continue from its result.';
export function declinedHoldNote(toolName: string): string {
  return `The person who started this run declined the held call to "${toolName}". It did not run. Finish without it, and say what was not done.`;
}
