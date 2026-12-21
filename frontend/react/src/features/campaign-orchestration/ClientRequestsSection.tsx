/**
 * ADR 1154 P6 (user decision 2026-12-19) — the client change requests of THIS
 * campaign that wait on the agency, on the Review step: a question the planner
 * asked, or a change ready to send for review. Each opens the request in
 * Operations, where it is answered or sent.
 *
 * A change already sent for review is not here: it is one of the review cards
 * above (its approval names the campaign). The list comes from the progress read
 * (`attention.clientRequests`); a source the server could not read says so and is
 * never drawn as "nothing waiting". With campaign-ops off nothing is drawn.
 */
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { InlineState } from '../../ui/InlineState.js';
import { clientRequestPath, type CampaignAttention } from './progressClient.js';

export function ClientRequestsSection({ attention }: { attention: CampaignAttention | undefined }): JSX.Element | null {
  const { t } = useTranslation('campaign-orchestration');
  const source = attention?.clientRequests;
  if (!source || source.status === 'unavailable') return null;
  if (source.status === 'failed') {
    return (
      <section className="surface-card u-mb-4" aria-labelledby="campaign-client-requests">
        <h2 id="campaign-client-requests" className="u-mt-0 u-fs-16">{t('clientRequestsTitle')}</h2>
        <InlineState kind="failed" message={t('clientRequestsFailed')} announce={t('clientRequestsFailed')} announcePolite />
      </section>
    );
  }
  if (source.items.length === 0) return null;
  return (
    <section className="surface-card u-mb-4" aria-labelledby="campaign-client-requests" data-testid="client-requests">
      <h2 id="campaign-client-requests" className="u-mt-0 u-fs-16">{t('clientRequestsTitle')}</h2>
      <p className="muted u-mt-0 u-fs-13">{t('clientRequestsLede')}</p>
      <ul className="list-view u-list-none u-m-0">
        {source.items.map((i) => (
          <li key={`${i.orgId}:${i.requestId}`} className="list-row">
            <span className="chip chip--muted">{t(`clientRequestReason_${i.reason}`)}</span>
            <span className="list-row-name-wrap">
              <span className="list-row-name">{i.text}</span>
              <span className="u-fs-13 muted">{i.clientName}</span>
            </span>
            <Link className="btn secondary btn-sm" to={clientRequestPath(i)} aria-label={`${t('clientRequestOpen')}: ${i.text}`}>
              {t('clientRequestOpen')}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
