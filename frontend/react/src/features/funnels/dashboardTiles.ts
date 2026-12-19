/**
 * The dashboard tiles of the `funnels` feature, listed in `features/dashboardTiles.registry.ts`.
 *
 * Core-shrink S8 (ADR 1241 Wave 0) moved these tiles here from the dashboard's host
 * list (`dashboard/allTiles.ts` `HOST_DASHBOARD_TILES`), so a distribution that
 * excludes this feature drops the tiles and the client they read: gen-distribution
 * filters the tile registry by feature id, exactly as it filters `registry.ts`, and
 * only the (lazy) dashboard imports it, so the tiles cost the entry chunk nothing.
 * The definitions are unchanged: same id (the persisted layout key), toggle, tier,
 * order and size.
 * Their labels and descriptions stay in the `dashboard` catalog (no `i18nNamespace`): the
 * dashboard renders those itself. Each tile BODY reads this feature's own namespace, never
 * `dashboard`, because that catalog is lazy and a borrowed lazy namespace is the ADR 0490
 * hazard (`i18n/__tests__/namespaceSplit.test.ts`).
 */
import { lazy } from 'react';
import { FilterIcon } from '../../ui/icons/index.js';
import type { FeatureDashboardTiles } from '../dashboard/tileTypes.js';

export const funnelsDashboardTiles: FeatureDashboardTiles = {
  featureId: 'funnels',
  tiles: [
    {
      id: 'funnel-conversion',
      label: 'Funnel conversion',
      labelKey: 'tileFunnel',
      descriptionKey: 'tileFunnelDesc',
      icon: FilterIcon,
      category: 'Business',
      requiredTier: 'admin',
      owningFeatureToggle: 'funnels',
      defaultEnabled: false,
      defaultOrder: 80,
      defaultSize: 'half',
      resizable: true,
      component: lazy(() => import('./tiles/FunnelConversionTile.js')),
    },
    {
      id: 'funnel-daily',
      label: 'Funnel daily',
      labelKey: 'tileFunnelDaily',
      descriptionKey: 'tileFunnelDailyDesc',
      icon: FilterIcon,
      category: 'Business',
      requiredTier: 'admin',
      owningFeatureToggle: 'funnels',
      defaultEnabled: false,
      defaultOrder: 320,
      defaultSize: 'half',
      resizable: true,
      component: lazy(() => import('./tiles/FunnelDailyTile.js')),
    },
  ],
};
