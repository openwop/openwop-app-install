/**
 * Ad spend & ROAS tile (ADR 0377 Wave 1) — cross-platform ad KPIs over the
 * EXISTING campaign-connectors client. Org-scoped via `useOrgResource`.
 *
 * ANL-17 — a figure no record reported is "Not reported", never 0 (the totals
 * keep 0 as a compatible placeholder and say how many records reported each
 * figure, PERF-4). The line under the figures says what period they cover and,
 * when only some records report revenue, how many the ROAS rests on.
 */
import { useTranslation } from 'react-i18next';
import { getKpi, type KpiSummary } from '../campaignConnectorsClient.js';
import { SkeletonRows } from '../../../ui/Skeleton.js';
import { formatNumber, formatCurrency } from '../../../i18n/format.js';
import { useOrgResource } from '../../dashboard/useOrgResource.js';
import { TileStats } from '../../dashboard/TileStats.js';
import { sharedRead } from '../../dashboard/sharedRead.js';
import type { DashboardTileProps } from '../../dashboard/tileTypes.js';

export default function AdSpendRoasTile(_props: DashboardTileProps): JSX.Element {
  const { t } = useTranslation('campaign-connectors');
  const { status, data } = useOrgResource<KpiSummary>((orgId) => sharedRead(`ad-kpi:${orgId}`, () => getKpi(orgId)));

  if (status === 'loading') return <SkeletonRows rows={2} columns={['30%', '30%', '30%']} />;
  if (status === 'error') return <p className="dash-tile__state muted">{t('tileError')}</p>;
  if (status === 'no-org' || !data || data.recordCount === 0) return <p className="dash-tile__state muted">{t('adSpendEmpty')}</p>;

  // R2 CC-SP-3 — the SECOND consumer of the round-1 mixed-currency fix: this
  // tile kept labelling `$` while the page (same data) rendered the honest
  // unlabelled figure. Same rule, both consumers; unknown counts too.
  const unlabelled = data.currencyMixed === true || data.currencyKnown === false;
  const revenueRows = data.totals.reportedRevenueRecordCount;
  const conversionRows = data.totals.reportedConversionRecordCount;
  return (
    <>
      <TileStats
        stats={[
          { label: t('adSpend'), value: unlabelled ? formatNumber(Math.round(data.totals.spend)) : formatCurrency(data.totals.spend, data.currency) },
          { label: t('adRoas'), value: revenueRows === 0 ? t('notReported') : `${formatNumber(data.totals.roas, { maximumFractionDigits: 2 })}×` },
          { label: t('adConversions'), value: conversionRows === 0 ? t('notReported') : formatNumber(data.totals.conversions) },
        ]}
      />
      {data.dateRange ? (
        <p className="muted u-fs-13 u-mt-2 u-mb-0">
          {t('dateRange', { start: data.dateRange.start, end: data.dateRange.end, count: data.recordCount })}
          {revenueRows !== undefined && revenueRows > 0 && revenueRows < data.recordCount
            ? <> · {t('tileRoasCoverage', { reported: revenueRows, count: data.recordCount })}</>
            : null}
        </p>
      ) : null}
    </>
  );
}
