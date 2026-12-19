/**
 * The dashboard tiles of the `usage-analytics` feature, listed in `features/dashboardTiles.registry.ts`.
 *
 * Core-shrink W2 (w2b1, ADR 1241 P5 Wave 2) moved these two tiles here from the
 * dashboard's host list (`dashboard/allTiles.ts`), with the client they read
 * (`usageAnalyticsClient.ts`), when usage-analytics left core for the `governance`
 * bundle: a distribution that excludes the feature drops the tiles and the client.
 * The definitions are unchanged (same ids, the persisted layout keys; tier, order,
 * size and `owningFeatureToggle`). Their labels and descriptions stay in the
 * `dashboard` catalog (no `i18nNamespace`); the tile BODIES read this feature's own
 * `usage-analytics` namespace.
 */
import { lazy } from 'react';
import { SparklesIcon } from '../../ui/icons/index.js';
import type { FeatureDashboardTiles } from '../dashboard/tileTypes.js';

export const usageAnalyticsDashboardTiles: FeatureDashboardTiles = {
  featureId: 'usage-analytics',
  tiles: [
    {
      id: 'ai-spend',
      label: 'AI spend',
      labelKey: 'tileAiSpend',
      descriptionKey: 'tileAiSpendDesc',
      icon: SparklesIcon,
      category: 'AI',
      requiredTier: 'admin',
      owningFeatureToggle: 'usage-analytics',
      defaultEnabled: false,
      defaultOrder: 210,
      defaultSize: 'half',
      resizable: true,
      component: lazy(() => import('./tiles/AiSpendTile.js')),
    },
    {
      id: 'cost-by-model',
      label: 'Cost by model',
      labelKey: 'tileCostByModel',
      descriptionKey: 'tileCostByModelDesc',
      icon: SparklesIcon,
      category: 'AI',
      requiredTier: 'admin',
      owningFeatureToggle: 'usage-analytics',
      defaultEnabled: false,
      defaultOrder: 350,
      defaultSize: 'half',
      resizable: true,
      component: lazy(() => import('./tiles/CostByModelTile.js')),
    },
  ],
};
