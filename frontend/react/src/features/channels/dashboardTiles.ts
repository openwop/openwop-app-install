/**
 * The dashboard tiles of the `channels` feature, listed in `features/dashboardTiles.registry.ts`.
 *
 * Core-shrink W3 (ADR 1241 P5 Wave 3) moved this tile here from the dashboard's host
 * list (`dashboard/allTiles.ts`), when channels left core for the `team-collaboration`
 * bundle: a distribution that excludes the feature drops the tile and the channels
 * client it reads. The definition is unchanged (same id, the persisted layout key;
 * tier, order and size), plus `owningFeatureToggle`, so the tile follows the
 * feature's toggle. Its label and description stay in the `dashboard` catalog.
 */
import { lazy } from 'react';
import { BellIcon } from '../../ui/icons/index.js';
import type { FeatureDashboardTiles } from '../dashboard/tileTypes.js';

export const channelsDashboardTiles: FeatureDashboardTiles = {
  featureId: 'channels',
  tiles: [
    {
      // The Wave-3 deferral closed (2026-07-17): the channel list now carries the
      // caller's ADR 0192 D6 read-marker counts server-side — one existing call.
      id: 'mentions-inbox',
      label: 'Mentions',
      labelKey: 'tileMentions',
      descriptionKey: 'tileMentionsDesc',
      icon: BellIcon,
      category: 'Work',
      requiredTier: 'workspace',
      owningFeatureToggle: 'channels',
      defaultEnabled: false,
      defaultOrder: 470,
      defaultSize: 'half',
      resizable: true,
      component: lazy(() => import('./tiles/MentionsInboxTile.js')),
    },
  ],
};
