/**
 * Campaign Studio KNO-10 — the review and expiry dates of a knowledge document on the page:
 * the two fields in the edit dialog, the chips on a document, and the warning list above
 * the documents. The rule is `documentDateRules.ts` (and, behind it, the server).
 */
import { useTranslation } from 'react-i18next';
import { TextField } from '../../ui/Field.js';
import { Notice } from '../../ui/Notice.js';
import { useFormat } from '../../i18n/useFormat.js';
import {
  ATTENTION_KINDS, attentionLists, dateIsValid, datesStatus,
  type AttentionKind, type DatesDraft, type DocumentDates,
} from './documentDateRules.js';

/** The most titles one warning names before it says how many more there are. */
const TITLES_SHOWN = 5;

export function DateFields({ draft, onChange, disabled = false }: {
  draft: DatesDraft; onChange: (next: DatesDraft) => void; disabled?: boolean;
}): JSX.Element {
  const { t } = useTranslation('kb');
  return (
    <fieldset className="u-grid u-gap-2 u-m-0 u-p-0 u-border-0">
      <legend className="u-label-sm u-p-0">{t('datesLegend')}</legend>
      <TextField
        type="date" label={t('reviewByLabel')} help={t('reviewByHelp')} disabled={disabled}
        error={dateIsValid(draft.reviewBy) ? undefined : t('dateInvalid')}
        value={draft.reviewBy} onChange={(e) => onChange({ ...draft, reviewBy: e.target.value })}
      />
      <TextField
        type="date" label={t('expiresAtLabel')} help={t('expiresAtHelp')} disabled={disabled}
        error={dateIsValid(draft.expiresAt) ? undefined : t('dateInvalid')}
        value={draft.expiresAt} onChange={(e) => onChange({ ...draft, expiresAt: e.target.value })}
      />
    </fieldset>
  );
}

/** A calendar day shown as that day everywhere (`formatDate` does not move a
 *  date-only value by the reader's time zone). */
function useDay(): (date: string) => string {
  const fmt = useFormat();
  return (date) => fmt.date(date);
}

export function DateChips({ dates, nowMs }: { dates: DocumentDates; nowMs: number }): JSX.Element | null {
  const { t } = useTranslation('kb');
  const day = useDay();
  const s = datesStatus(dates, nowMs);
  if (!s.expiry && !s.review) return null;
  return (
    <>
      {s.expiry === 'expired' && dates.expiresAt ? <span className="chip chip--danger" title={t('expiredTooltip')}>{t('chipExpired', { date: day(dates.expiresAt) })}</span> : null}
      {s.expiry === 'soon' && dates.expiresAt ? <span className="chip chip--warning">{t('chipExpires', { date: day(dates.expiresAt) })}</span> : null}
      {s.expiry !== 'expired' && s.review === 'overdue' && dates.reviewBy ? <span className="chip chip--warning">{t('chipReviewOverdue', { date: day(dates.reviewBy) })}</span> : null}
      {s.expiry !== 'expired' && s.review === 'soon' && dates.reviewBy ? <span className="chip chip--muted">{t('chipReviewSoon', { date: day(dates.reviewBy) })}</span> : null}
    </>
  );
}

const LINE_KEY: Record<AttentionKind, string> = {
  expired: 'attentionExpired', expiring: 'attentionExpiring', reviewOverdue: 'attentionReviewOverdue', reviewSoon: 'attentionReviewSoon',
};

/** The warning list. Renders nothing when no document needs attention. */
export function DatesAttention({ documents, nowMs }: { documents: ReadonlyArray<DocumentDates & { documentId: string; title: string }>; nowMs: number }): JSX.Element | null {
  const { t } = useTranslation('kb');
  const lists = attentionLists(documents, nowMs);
  const kinds = ATTENTION_KINDS.filter((k) => lists[k].length > 0);
  if (kinds.length === 0) return null;
  return (
    <Notice variant={lists.expired.length > 0 || lists.reviewOverdue.length > 0 ? 'warning' : 'info'}>
      <ul className="u-m-0 u-pl-3 u-grid u-gap-1" data-testid="kb-dates-attention">
        {kinds.map((k) => {
          const docs = lists[k];
          const titles = docs.slice(0, TITLES_SHOWN).map((d) => d.title).join(', ');
          const more = docs.length - TITLES_SHOWN;
          return (
            <li key={k} data-kind={k}>
              {t(LINE_KEY[k], { count: docs.length })} {titles}{more > 0 ? t('attentionMore', { count: more }) : ''}
            </li>
          );
        })}
      </ul>
    </Notice>
  );
}
