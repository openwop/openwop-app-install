/**
 * The dashboard TILE registry (core-shrink S8, ADR 1241 Wave 0): the product tiles
 * each first-party feature owns, one `features/<dir>/dashboardTiles.ts` per feature.
 *
 * Imported ONLY by `dashboard/allTiles.ts`, which only the lazy `DashboardPage`
 * imports, so the tiles cost the entry chunk nothing (a per-feature `lazyExtensions`
 * hop would put one chunk hash per feature in the entry). Distribution-filtered like
 * `registry.ts`: `scripts/gen-distribution.mjs` removes an excluded feature's import
 * line and list entry by the `<camelId>DashboardTiles` convention, and the frontend
 * build substitutes the filtered source (vite.config.ts), so an excluded feature's
 * tiles and the client they read do not ship.
 *
 * Append a feature here, named `<camelCase feature id>DashboardTiles`, one import per
 * line. `dashboard/__tests__/featureOwnedTiles.test.ts` pins the convention and that
 * every entry names a composed feature.
 */
import type { FeatureDashboardTiles } from './dashboard/tileTypes.js';
import { advisoryBoardDashboardTiles } from './advisory-board/dashboardTiles.js';
import { analyticsDashboardTiles } from './analytics/dashboardTiles.js';
import { biDashboardTiles } from './bi/dashboardTiles.js';
import { campaignConnectorsDashboardTiles } from './campaign-connectors/dashboardTiles.js';
import { campaignIntelDashboardTiles } from './campaign-intel/dashboardTiles.js';
import { campaignOrchestrationDashboardTiles } from './campaign-orchestration/dashboardTiles.js';
import { channelsDashboardTiles } from './channels/dashboardTiles.js';
import { commerceDashboardTiles } from './commerce/dashboardTiles.js';
import { crmDashboardTiles } from './crm/dashboardTiles.js';
import { csmDashboardTiles } from './csm/dashboardTiles.js';
import { dealersDashboardTiles } from './dealers/dashboardTiles.js';
import { documentsDashboardTiles } from './documents/dashboardTiles.js';
import { evalsDashboardTiles } from './evals/dashboardTiles.js';
import { funnelsDashboardTiles } from './funnels/dashboardTiles.js';
import { priorityMatrixDashboardTiles } from './priority-matrix/dashboardTiles.js';
import { productionDashboardTiles } from './production/dashboardTiles.js';
import { promotionsDashboardTiles } from './promotions/dashboardTiles.js';
import { salesCommissionsDashboardTiles } from './sales-commissions/dashboardTiles.js';
import { scheduledAgentChatsDashboardTiles } from './scheduled-chats/dashboardTiles.js';
import { strategyDashboardTiles } from './strategy/dashboardTiles.js';
import { taskDeckDashboardTiles } from './task-deck/dashboardTiles.js';
import { territoriesDashboardTiles } from './territories/dashboardTiles.js';
import { uiPluginsDashboardTiles } from './ui-plugins/dashboardTiles.js';
import { usageAnalyticsDashboardTiles } from './usage-analytics/dashboardTiles.js';

export const FEATURE_DASHBOARD_TILES: readonly FeatureDashboardTiles[] = [
  advisoryBoardDashboardTiles,
  analyticsDashboardTiles,
  biDashboardTiles,
  campaignConnectorsDashboardTiles,
  campaignIntelDashboardTiles,
  campaignOrchestrationDashboardTiles,
  channelsDashboardTiles,
  commerceDashboardTiles,
  crmDashboardTiles,
  csmDashboardTiles,
  dealersDashboardTiles,
  documentsDashboardTiles,
  evalsDashboardTiles,
  funnelsDashboardTiles,
  priorityMatrixDashboardTiles,
  productionDashboardTiles,
  promotionsDashboardTiles,
  salesCommissionsDashboardTiles,
  scheduledAgentChatsDashboardTiles,
  strategyDashboardTiles,
  taskDeckDashboardTiles,
  territoriesDashboardTiles,
  uiPluginsDashboardTiles,
  usageAnalyticsDashboardTiles,
];
