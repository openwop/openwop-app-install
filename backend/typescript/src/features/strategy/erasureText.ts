/**
 * ADR 1169/1170 CAT-9 — the free-text half of strategy subject erasure.
 *
 * A strategy is a business record, so `eraseSubjectStrategy` severs only the
 * person-links (`createdBy`, owners). Three free-text fields can still name the
 * person: `summary` and `rationale` (declared PII under STRAT-6) and
 * `accountableExecutive` (a human name by definition). Each is redacted ONLY
 * when it mentions the subject (one of their key forms, e.g. an email), never
 * because the row was the subject's: blanking a team's rationale because its
 * author left would destroy other people's work. A name that matches no key form
 * is not found here, which is the stated limit of text redaction.
 *
 * The same rule applies to every copy: the strategy row, each revision snapshot,
 * and (via re-indexing) the strategy's knowledge-base document.
 */
import { ERASED, mentionsSubject } from '../../host/subjectErasureRedaction.js';
import type { Strategy } from './types.js';

export const STRATEGY_TEXT_FIELDS = ['summary', 'rationale', 'accountableExecutive'] as const;

/** Does any free-text field of `s` mention the subject? */
export function strategyTextMentions(s: Strategy, mention: readonly string[]): boolean {
  return STRATEGY_TEXT_FIELDS.some((f) => s[f] !== undefined && s[f] !== ERASED && mentionsSubject(s[f], mention));
}

/** `s` with each free-text field that mentions the subject set to `[erased]`
 *  (pure; returns `s` itself when nothing mentions them). */
export function redactStrategyText(s: Strategy, mention: readonly string[]): Strategy {
  if (!strategyTextMentions(s, mention)) return s;
  const next: Strategy = { ...s };
  for (const f of STRATEGY_TEXT_FIELDS) {
    if (next[f] !== undefined && mentionsSubject(next[f], mention)) next[f] = ERASED;
  }
  return next;
}
