/**
 * A failed action's message. A plan limit (ADR-1346) is worded here, in the
 * reader's language, with a link to the plan page; anything else is the text
 * the caller chose. The link is this app's own path, never one from the server.
 */
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { PlanLimit, Refusal } from '../client/planLimit.js';
import { formatNumber } from '../i18n/format.js';
import { Notice } from './Notice.js';

/** The sentence alone, for a dialog's announcement (`Modal`'s `errorAnnounce`). */
export function useRefusalText(refusal: Refusal): string {
  const { t } = useTranslation('ui');
  if (typeof refusal === 'string') return refusal;
  const vars = { limit: formatNumber(refusal.limit), used: formatNumber(refusal.count) };
  if (refusal.limitKey === 'clients') return t('planLimitClients', vars);
  if (refusal.limitKey === 'activeCampaigns') return t('planLimitCampaigns', vars);
  if (refusal.limitKey === 'contacts') return t('planLimitContacts', vars);
  return t('planLimitOther', vars);
}

/** The words, for a place that draws its own notice (`Modal`'s `error`). */
export function RefusalText({ refusal }: { refusal: Refusal }): JSX.Element {
  const { t } = useTranslation('ui');
  const text = useRefusalText(refusal);
  return <><span>{text}</span>{typeof refusal === 'string' ? null : <>{' '}<Link to="/billing">{t('planLimitLink')}</Link></>}</>;
}

export function RefusalNotice({ refusal, children }: { refusal: Refusal; children?: ReactNode }): JSX.Element {
  return <Notice variant="error" announce={useRefusalText(refusal)}><RefusalText refusal={refusal} />{children}</Notice>;
}

/** ADR-1346 D1: visitors' contacts are kept past the plan's limit, so the page says it is over. */
export function OverContactPlanNotice({ over }: { over: PlanLimit }): JSX.Element {
  const { t } = useTranslation('ui');
  return <Notice variant="warning"><span>{t('planOverContacts', { limit: formatNumber(over.limit), used: formatNumber(over.count) })}</span>{' '}<Link to="/billing">{t('planLimitLink')}</Link></Notice>;
}
