/**
 * Cost by model tile (ADR 0377 Wave 2) — recorded AI cost per model
 * (usage rollup) as distribution bars. Org-scoped; owns no data (ADR 0082).
 *
 * Core-shrink W2 (w2b1) moved it here from `dashboard/tiles/` with the feature's
 * client, so a distribution without usage-analytics drops both. Its body copy moved
 * to the feature's catalog; the label stays in the `dashboard` catalog.
 */
import { useTranslation } from 'react-i18next';
import { fetchUsageRollup, type UsageRollupRow } from '../usageAnalyticsClient.js';
import { SkeletonRows } from '../../../ui/Skeleton.js';
import { formatCurrency } from '../../../i18n/format.js';
import { useOrgResource } from '../../dashboard/useOrgResource.js';
import { TileBars } from '../../dashboard/TileBars.js';
import { sharedRead } from '../../dashboard/sharedRead.js';
import type { DashboardTileProps } from '../../dashboard/tileTypes.js';

export default function CostByModelTile({ compact }: DashboardTileProps): JSX.Element {
  const { t } = useTranslation('usage-analytics');
  const { status, data } = useOrgResource<UsageRollupRow[]>((orgId) => sharedRead(`usage-rollup:${orgId}`, () => fetchUsageRollup(orgId)));

  if (status === 'loading') return <SkeletonRows rows={compact ? 3 : 5} columns={['30%', '55%']} />;
  if (status === 'error') return <p className="dash-tile__state muted">{t('tileError')}</p>;
  const rows = (data ?? []).filter((r) => (r.costUsd ?? 0) > 0);
  if (status === 'no-org' || rows.length === 0) return <p className="dash-tile__state muted">{t('costByModelEmpty')}</p>;

  const bars = [...rows]
    .sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0))
    .slice(0, compact ? 4 : 8)
    .map((r) => ({
      key: `${r.provider}:${r.model}`,
      label: r.model,
      value: r.costUsd ?? 0,
      display: formatCurrency(r.costUsd ?? 0, 'USD'),
    }));

  return <TileBars bars={bars} />;
}
