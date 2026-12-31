/**
 * ADR 1296 (CRM-13) — won, lost and open deals beside the campaigns that brought
 * their contacts, with the attribution model named.
 *
 * Money is shown per currency and never added across currencies, nor to the
 * platform-reported or order figures on this page. A deal with no amount reads
 * "Not reported", never 0.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Notice } from '../../ui/Notice.js';
import { TableScroll } from '../../ui/DataTable.js';
import { formatCurrency, formatNumber } from '../../i18n/format.js';
import { minorToMajorString } from '../campaign-brief/budgetUnits.js';
import { FeatureDisabledError, getCampaignRevenue, type CampaignDealRow, type CampaignRevenueReport, type DealCredit } from './campaignIntelClient.js';

const num = (n: number): string => formatNumber(n, { maximumFractionDigits: 2 });

function Money({ credit }: { credit: DealCredit }): JSX.Element {
  const { t } = useTranslation('campaign-intel');
  if (credit.deals === 0) return <><span aria-hidden="true">—</span><span className="sr-only">{t('revenueNoDeals')}</span></>;
  if (credit.amounts.length === 0) return <span className="muted">{t('notReported')}</span>;
  return (
    <>
      {credit.amounts.map((a) => formatCurrency(Number(minorToMajorString(a.minor, a.currency)), a.currency)).join(' · ')}
      {credit.withoutAmount > 0 ? <span className="muted u-fs-13"> · {t('revenueWithoutAmount', { value: num(credit.withoutAmount) })}</span> : null}
    </>
  );
}

const hasDeals = (r: CampaignDealRow): boolean => r.won.deals + r.lost.deals + r.open.deals > 0;

export function CampaignRevenueSection({ orgId }: { orgId: string }): JSX.Element | null {
  const { t } = useTranslation('campaign-intel');
  const [report, setReport] = useState<CampaignRevenueReport | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setReport(null); setFailed(false);
    getCampaignRevenue(orgId)
      .then((r) => { if (live) setReport(r); })
      .catch((e: unknown) => { if (live && !(e instanceof FeatureDisabledError)) setFailed(true); });
    return () => { live = false; };
  }, [orgId]);

  if (failed) return <Notice variant="error" announce={t('revenueLoadFailed')}>{t('revenueLoadFailed')}</Notice>;
  if (!report) return null;
  const { deals } = report;
  if (deals.status !== 'ok') {
    return (
      <section className="surface-card u-mb-4" aria-labelledby="revenue-title">
        <h2 id="revenue-title" className="u-mt-0 u-fs-15">{t('revenueTitle')}</h2>
        <p className="muted u-fs-13 u-mb-0">{t(deals.reason === 'no_viewer' ? 'revenueNoViewer' : 'revenueCrmOff')}</p>
      </section>
    );
  }
  const rows = [...deals.rows, deals.unmapped].filter(hasDeals);
  const c = deals.coverage;
  return (
    <section className="surface-card u-mb-4" aria-labelledby="revenue-title">
      <h2 id="revenue-title" className="u-mt-0 u-fs-15">{t('revenueTitle')}</h2>
      <p className="muted u-fs-13 u-mt-0">{t('revenueHint', { model: t(`model_${report.model}`), days: formatNumber(report.lookbackDays) })}</p>
      {rows.length === 0 ? <p className="muted u-fs-13">{t('revenueEmpty')}</p> : (
        <TableScroll className="table--stack" label={t('revenueTitle')}>
          <table className="u-w-full">
            <caption className="sr-only">{t('revenueTitle')}</caption>
            <thead>
              <tr className="muted u-fs-13">
                <th scope="col" className="u-text-left u-py-2">{t('colCampaign')}</th>
                <th scope="col" className="u-text-right u-py-2">{t('revenueColWon')}</th>
                <th scope="col" className="u-text-right u-py-2">{t('revenueColWonValue')}</th>
                <th scope="col" className="u-text-right u-py-2">{t('revenueColLost')}</th>
                <th scope="col" className="u-text-left u-py-2">{t('revenueColReasons')}</th>
                <th scope="col" className="u-text-right u-py-2">{t('revenueColOpen')}</th>
                <th scope="col" className="u-text-right u-py-2">{t('revenueColOpenValue')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.campaignId ?? 'unmapped'}>
                  <td className="u-py-2"><span className="data-stack-label">{t('colCampaign')}</span>{r.campaignId === null ? <span className="muted">{t('modelUnmapped')}</span> : <span className="u-fw-600">{r.name ?? r.campaignId}</span>}</td>
                  <td className="u-text-right u-py-2"><span className="data-stack-label">{t('revenueColWon')}</span>{num(r.won.deals)}</td>
                  <td className="u-text-right u-py-2"><span className="data-stack-label">{t('revenueColWonValue')}</span><Money credit={r.won} /></td>
                  <td className="u-text-right u-py-2"><span className="data-stack-label">{t('revenueColLost')}</span>{num(r.lost.deals)}</td>
                  <td className="u-py-2"><span className="data-stack-label">{t('revenueColReasons')}</span>{r.lost.reasons.length === 0
                    ? <><span aria-hidden="true">—</span><span className="sr-only">{t('revenueNoDeals')}</span></>
                    : r.lost.reasons.map((x) => `${t(`lossReason_${x.reason ?? 'none'}`)} ${num(x.deals)}`).join(' · ')}</td>
                  <td className="u-text-right u-py-2"><span className="data-stack-label">{t('revenueColOpen')}</span>{num(r.open.deals)}</td>
                  <td className="u-text-right u-py-2"><span className="data-stack-label">{t('revenueColOpenValue')}</span><Money credit={r.open} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
      <p className="muted u-fs-13 u-mb-0">
        {t('revenueCoverage', { credited: formatNumber(c.credited), total: formatNumber(c.deals), noContact: formatNumber(c.noContact), noTouch: formatNumber(c.noTouch) })}
        {c.fromOrders > 0 ? ` ${t('revenueFromOrders', { value: formatNumber(c.fromOrders) })}` : null}
      </p>
    </section>
  );
}
