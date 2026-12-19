/**
 * Per-kind draft-edit rules for the host action queue — registered by the kind's
 * owner, the same way its executor and org resolver are (core-shrink S10, ADR 1241).
 *
 * Today one rule exists: a kind whose payload is fixed at draft time. The service
 * desk registers it for `servicedesk.reply` (ADR 0878 D6: a support reply's target
 * ticket cannot be re-pointed), so the edit route refuses a payload change with a
 * typed 422 instead of answering 200 for an edit that did not happen (grade-code
 * SD2CD-12). The store keeps its own backstop (`editPendingAction` never writes a
 * support reply's payload).
 */
import type { PendingActionKind } from './store.js';

export interface ActionEditRule {
  /** When set, a payload change is refused with this message (422). */
  payloadLocked?: string;
}

const rules = new Map<PendingActionKind, ActionEditRule>();

/** A kind's owner registers its edit rule at boot. Idempotent (last wins). */
export function registerActionEditRule(kind: PendingActionKind, rule: ActionEditRule): void {
  rules.set(kind, rule);
}

/** The edit rule for `kind`, or an empty rule (every field the store allows). */
export function actionEditRuleFor(kind: PendingActionKind): ActionEditRule {
  return rules.get(kind) ?? {};
}
