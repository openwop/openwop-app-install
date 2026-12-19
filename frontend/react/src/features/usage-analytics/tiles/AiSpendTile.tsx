/**
 * AI spend tile (ADR 0377 Wave 1) — recorded provider usage rollup (cost /
 * calls / top model) over the EXISTING usage-analytics client. Org-scoped via
 * `useOrgResource`; owns no data (ADR 0082).
 *
 * Core-shrink W2 (w2b1) moved it here from `dashboard/tiles/` with the feature's
 * client, so a distribution without usage-analytics drops both. Its body copy moved
 * to the feature's catalog; the label stays in the `dashboard` catalog.
 */
import { useTranslation } from 'react-i18next';
import { fetchUsageRollup, type UsageRollupRow } from '../usageAnalyticsClient.js';
import { SkeletonRows } from '../../../ui/Skeleton.js';
import { formatNumber, formatCurrency } from '../../../i18n/format.js';
import { useOrgResource } from '../../dashboard/useOrgResource.js';
import { TileStats } from '../../dashboard/TileStats.js';
import { sharedRead } from '../../dashboard/sharedRead.js';
import type { DashboardTileProps } from '../../dashboard/tileTypes.js';

export default function AiSpendTile(_props: DashboardTileProps): JSX.Element {
  const { t } = useTranslation('usage-analytics');
  const { status, data } = useOrgResource<UsageRollupRow[]>((orgId) => sharedRead(`usage-rollup:${orgId}`, () => fetchUsageRollup(orgId)));

  if (status === 'loading') return <SkeletonRows rows={2} columns={['30%', '30%', '30%']} />;
  if (status === 'error') return <p className="dash-tile__state muted">{t('tileError')}</p>;
  const rows = data ?? [];
  if (status === 'no-org' || rows.length === 0) return <p className="dash-tile__state muted">{t('aiSpendEmpty')}</p>;

  const cost = rows.reduce((a, r) => a + (r.costUsd ?? 0), 0);
  const calls = rows.reduce((a, r) => a + r.calls, 0);
  const top = [...rows].sort((a, b) => b.calls - a.calls)[0];

  return (
    <TileStats
      stats={[
        { label: t('aiSpendCost'), value: formatCurrency(cost, 'USD') },
        { label: t('aiSpendCalls'), value: formatNumber(calls) },
        { label: t('aiSpendTopModel'), value: top?.model ?? '—' },
      ]}
    />
  );
}
