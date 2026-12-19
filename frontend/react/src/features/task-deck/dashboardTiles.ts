/**
 * The dashboard tiles of the `task-deck` feature, listed in `features/dashboardTiles.registry.ts`.
 *
 * Core-shrink W1c (ADR 1241 P5 Wave 1) moved this tile here from the dashboard's host
 * list (`dashboard/allTiles.ts`), when task-deck left core for the `agents` bundle: a
 * distribution that excludes the feature drops the tile and the client it reads. The
 * definition is unchanged (same id, the persisted layout key; tier, order and size), plus
 * `owningFeatureToggle`, so the tile follows the feature's new toggle.
 * Its label and description stay in the `dashboard` catalog (no `i18nNamespace`); the
 * tile BODY reads this feature's own `task-deck` namespace (ADR 0490).
 */
import { lazy } from 'react';
import { ListIcon } from '../../ui/icons/index.js';
import type { FeatureDashboardTiles } from '../dashboard/tileTypes.js';

export const taskDeckDashboardTiles: FeatureDashboardTiles = {
  featureId: 'task-deck',
  tiles: [
    {
      id: 'task-deck',
      label: 'Run deck',
      labelKey: 'tileTaskDeck',
      descriptionKey: 'tileTaskDeckDesc',
      icon: ListIcon,
      category: 'Work',
      requiredTier: 'workspace',
      owningFeatureToggle: 'task-deck',
      defaultEnabled: false,
      defaultOrder: 140,
      defaultSize: 'half',
      resizable: true,
      component: lazy(() => import('./tiles/TaskDeckTile.js')),
    },
  ],
};
