/**
 * Campaign Studio ADS-08 (part) — who changed this campaign's ads, and from what
 * to what. Read from the host's audit rows; a change made on the ad platform
 * itself is not recorded there, and the panel says so.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime, formatNumber } from '../../i18n/format.js';
import { Notice } from '../../ui/Notice.js';
import { TableScroll } from '../../ui/DataTable.js';
import { listAdChanges, type AdChange, type AdChangeHistory as History } from './campaignStudioClient.js';

type Read = { state: 'loading' } | { state: 'failed' } | { state: 'ok'; campaignId: string; value: History };

export function AdChangeHistory({ campaignId }: { campaignId: string }) {
  const { t } = useTranslation('campaign-orchestration');
  const [read, setRead] = useState<Read>({ state: 'loading' });
  useEffect(() => {
    let live = true;
    setRead({ state: 'loading' });
    void listAdChanges(campaignId)
      .then((value) => { if (live) setRead({ state: 'ok', campaignId, value }); })
      .catch(() => { if (live) setRead({ state: 'failed' }); });
    return () => { live = false; };
  }, [campaignId]);

  // A history read for another campaign is never shown under this one.
  const shown = read.state === 'ok' && read.campaignId !== campaignId ? { state: 'loading' as const } : read;
  return (
    <section className="u-grid u-gap-1 u-mt-2" aria-label={t('adChangesTitle')} data-testid="ad-changes">
      <h3 className="u-m-0 u-fs-13 u-fw-600">{t('adChangesTitle')}</h3>
      <p className="u-m-0 u-fs-13 muted">{t('adChangesScope')}</p>
      {shown.state === 'loading' ? <span className="muted u-fs-13">{t('adChangesLoading')}</span>
        : shown.state === 'failed' ? <Notice variant="error" announce={t('adChangesFailed')}>{t('adChangesFailed')}</Notice>
        : shown.value.changes.length === 0 ? <span className="muted u-fs-13" data-testid="ad-changes-empty">{t('adChangesEmpty')}</span>
        : (
          <>
            {shown.value.truncated ? <Notice variant="warning">{t('adChangesTruncated')}</Notice> : null}
            {shown.value.campaignsNotRead > 0 ? <Notice variant="warning">{t('adChangesNotRead', { count: shown.value.campaignsNotRead })}</Notice> : null}
            <TableScroll label={t('adChangesTitle')}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">{t('adChangesWhen')}</th>
                    <th scope="col">{t('adChangesWho')}</th>
                    <th scope="col">{t('adChangesAd')}</th>
                    <th scope="col">{t('adChangesWhat')}</th>
                    <th scope="col">{t('adChangesBefore')}</th>
                    <th scope="col">{t('adChangesAfter')}</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.value.changes.map((c, i) => <Row key={`${c.at}:${c.platform}:${c.platformCampaignId}:${c.kind}:${i}`} c={c} />)}
                </tbody>
              </table>
            </TableScroll>
          </>
        )}
    </section>
  );
}

function Row({ c }: { c: AdChange }) {
  const { t } = useTranslation('campaign-orchestration');
  const delivery = (d: 'paused' | 'active'): string => t(`adChangesDelivery_${d}`);
  const budget = (n: number): string => t('adChangesBudget', { amount: formatNumber(n) });
  // A row may carry both (a published ad has a budget and starts paused).
  const before = [c.budget?.from !== undefined ? budget(c.budget.from) : null, c.delivery?.from ? delivery(c.delivery.from) : null].filter((x): x is string => x !== null);
  const after = [c.budget ? budget(c.budget.to) : null, c.delivery ? delivery(c.delivery.to) : null].filter((x): x is string => x !== null);
  const changesAValue = c.kind === 'budget' || c.kind === 'paused' || c.kind === 'activated';
  return (
    <tr data-testid="ad-change-row">
      <td>{formatDateTime(c.at)}</td>
      <td>{c.actor === 'system' ? t('adChangesAutomatic') : c.actor}</td>
      <td>
        <span className="chip chip--muted">{t(`platform_${c.platform}`, { defaultValue: c.platform })}</span>{' '}
        {c.campaignName ?? c.platformCampaignId}
      </td>
      <td>
        {t(`adChangesKind_${c.kind}`)}
        {c.reason ? <span className="muted"> · {t(`adChangesReason_${c.reason}`, { defaultValue: c.reason })}</span> : null}
        {c.unconfirmed ? <> <span className="chip chip--warning" data-testid="ad-change-unconfirmed">{t('adChangesUnconfirmed')}</span></> : null}
      </td>
      <td>{before.length > 0 ? before.join(' · ') : changesAValue ? <span className="muted">{t('adChangesBeforeUnknown')}</span> : <span className="muted">{t('adChangesNone')}</span>}</td>
      <td>{after.length > 0 ? after.join(' · ') : <span className="muted">{t('adChangesNone')}</span>}</td>
    </tr>
  );
}
