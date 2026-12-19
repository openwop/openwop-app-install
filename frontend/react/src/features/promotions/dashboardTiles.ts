/**
 * The dashboard tiles of the `promotions` feature, listed in `features/dashboardTiles.registry.ts`.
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
import { ZapIcon } from '../../ui/icons/index.js';
import type { FeatureDashboardTiles } from '../dashboard/tileTypes.js';

export const promotionsDashboardTiles: FeatureDashboardTiles = {
  featureId: 'promotions',
  tiles: [
    {
      id: 'live-promotions',
      label: 'Live promotions',
      labelKey: 'tilePromotions',
      descriptionKey: 'tilePromotionsDesc',
      icon: ZapIcon,
      category: 'Business',
      requiredTier: 'workspace',
      owningFeatureToggle: 'promotions',
      defaultEnabled: false,
      defaultOrder: 250,
      defaultSize: 'half',
      resizable: true,
      component: lazy(() => import('./tiles/LivePromotionsTile.js')),
    },
  ],
};
