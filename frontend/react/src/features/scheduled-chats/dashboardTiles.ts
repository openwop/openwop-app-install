/**
 * The dashboard tiles of the `scheduled-chats` feature, listed in `features/dashboardTiles.registry.ts`.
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
import { ClockIcon, SparklesIcon } from '../../ui/icons/index.js';
import type { FeatureDashboardTiles } from '../dashboard/tileTypes.js';

export const scheduledAgentChatsDashboardTiles: FeatureDashboardTiles = {
  featureId: 'scheduled-agent-chats',
  tiles: [
    {
      // Org-scoped → default OFF (opt-in via the picker; keeps first-paint reads low).
      id: 'scheduled-agents',
      label: 'Upcoming scheduled agents',
      labelKey: 'tileScheduledAgents',
      descriptionKey: 'tileScheduledAgentsDesc',
      icon: ClockIcon,
      category: 'Work',
      requiredTier: 'workspace',
      owningFeatureToggle: 'scheduled-agent-chats',
      defaultEnabled: false,
      defaultOrder: 30,
      defaultSize: 'half',
      resizable: true,
      component: lazy(() => import('./tiles/ScheduledAgentsTile.js')),
    },
    {
      // ADR 0577 — a read-only PROJECTION of a scheduled agent chat's latest
      // assistant turn (never a chat surface). Opt-in from the gallery.
      id: 'ai-briefing',
      label: 'AI briefing',
      labelKey: 'tileAiBriefing',
      descriptionKey: 'tileAiBriefingDesc',
      icon: SparklesIcon,
      category: 'AI',
      requiredTier: 'workspace',
      owningFeatureToggle: 'scheduled-agent-chats',
      defaultEnabled: false,
      defaultOrder: 31,
      defaultSize: 'half',
      resizable: true,
      component: lazy(() => import('./tiles/AiBriefingTile.js')),
    },
  ],
};
