/**
 * Campaign Studio GOV-05 — a due time on one review.
 *
 * `ReviewDueField` sits beside "Send for review" on a proposed change;
 * `ReviewDueLine` shows the due time on a change in review. The server owns the
 * rule (`campaign-ops/approval.ts` `reviewDueLadder`: at least an hour away, at
 * most 13 days); `reviewDueProblem` repeats it here only so the refusal is in
 * the reader's language before a request is made.
 */
import { useTranslation } from 'react-i18next';
import { TextField } from '../../ui/Field.js';
import { useFormat } from '../../i18n/useFormat.js';

export const REVIEW_DUE_MIN_MS = 60 * 60 * 1000;
export const REVIEW_DUE_MAX_MS = 13 * 24 * 60 * 60 * 1000;

export type ReviewDueProblem = 'invalid' | 'tooSoon' | 'tooLate';

/** The `datetime-local` value as an instant, or null when it is empty or not a date. */
export function reviewDueIso(local: string): string | null {
  if (!local.trim()) return null;
  const at = new Date(local).getTime();
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/** Why this value cannot be sent, or null (an empty value is fine: no due time). */
export function reviewDueProblem(local: string, nowMs: number): ReviewDueProblem | null {
  if (!local.trim()) return null;
  const iso = reviewDueIso(local);
  if (!iso) return 'invalid';
  const window = Date.parse(iso) - nowMs;
  if (window < REVIEW_DUE_MIN_MS) return 'tooSoon';
  if (window > REVIEW_DUE_MAX_MS) return 'tooLate';
  return null;
}

export function ReviewDueField({ value, onChange, problem, disabled }: {
  value: string; onChange: (v: string) => void; problem: ReviewDueProblem | null; disabled?: boolean;
}): JSX.Element {
  const { t } = useTranslation('campaign-ops');
  const error = problem === 'invalid' ? t('reviewDueInvalid') : problem === 'tooSoon' ? t('reviewDueTooSoon') : problem === 'tooLate' ? t('reviewDueTooLate') : undefined;
  return (
    <TextField
      type="datetime-local"
      label={t('reviewDueLabel')}
      help={t('reviewDueHelp')}
      error={error}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

export function ReviewDueLine({ dueAt, nowMs }: { dueAt: string; nowMs: number }): JSX.Element {
  const { t } = useTranslation('campaign-ops');
  const fmt = useFormat();
  const overdue = Date.parse(dueAt) <= nowMs;
  return (
    <p className="u-m-0 u-fs-13 u-flex u-flex-wrap u-items-center u-gap-2" data-testid="review-due">
      <span className="u-text-muted">{t('reviewDueOn', { when: fmt.dateTime(dueAt) })}</span>
      {overdue ? <span className="chip chip--warning">{t('reviewOverdue')}</span> : null}
    </p>
  );
}
