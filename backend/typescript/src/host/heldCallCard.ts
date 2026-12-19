/**
 * ADR 1156 D2/D5 — the chat's held-call card rides two host-extension run-log events,
 * written by the exchange next to the turns they belong to (the ADR 1001 D7
 * clarification-card precedent) and read by the client from the same events poll.
 * Neither carries the call's arguments or its description: those live on the ledger row
 * only while the ask is open (ADR 0834 D6), and the card reads them from there.
 */

/** A held call now waits on a card under the agent turn `askId`. */
export const TOOL_APPROVAL_REQUESTED_EVENT = 'openwop-app.conversation.tool-approval-requested';
/** What became of a card's approval: `ran`, `refused` (with the tool's words) or `superseded`. */
export const TOOL_APPROVAL_SETTLED_EVENT = 'openwop-app.conversation.tool-approval-settled';

/** ADR 0834 (2026-12-17) — the approval a call relied on was gone when it came to run. */
export const APPROVAL_GONE_MESSAGE = 'The approval for this request was already used or withdrawn.';

/** ADR 1156 (2026-12-17) — an approved call that ran in a turn whose reply then failed: no
 *  stored turn mentions it. Its settled event carries `replyFailed: true`. */
export interface UnreportedCall { askId: string; toolName: string }

/** What the next turn's model is told about those calls. Tool ids only: the arguments stay
 *  on the approval ledger (ADR 0834 D6). */
export function unreportedCallsNote(calls: readonly UnreportedCall[]): string {
  const names = [...new Set(calls.map((c) => c.toolName))].join(', ');
  return `[Already done: the person approved a request to use ${names}, and it ran. The reply that should have said so failed, so nothing above mentions it. `
    + 'Tell the person it ran. Do not make that request again unless they ask for another one.]';
}
