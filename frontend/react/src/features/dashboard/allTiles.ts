/**
 * The dashboard tile registry (ADR 0375 Phase 2) — the ONE composition root for
 * tiles, sibling to the backend `BACKEND_FEATURES`. Each contributing feature's
 * tile module is imported here EAGERLY (metadata only; the component itself is a
 * `lazy(...)`), so every registered tile is known at first paint without loading
 * any feature page.
 *
 * This module is imported by `DashboardPage`, NEVER by `chrome/features.tsx`
 * (which imports `DashboardPage` as the route element) — keeping the two apart
 * is what avoids the chrome/features ⇄ DashboardPage cycle (architect-corrected).
 *
 * Phase 2 ships two work-hub tiles to prove the pipeline end-to-end; Phase 3
 * fills the catalog (business-metrics tiles + the rest), each co-located with
 * (or near) its owning feature and appended here.
 *
 * Core-shrink S8 (ADR 1241 Wave 0): the host list keeps only the shell and
 * work-hub tiles, plus tiles whose owner is core (media, kb, cms, connections,
 * ambient-work-graph) or has no FrontendFeature yet
 * (`recent-notebooks`). The 28 product tiles owned by a non-core feature (crm,
 * commerce, campaigns, bi, csm, …) moved onto their owning feature
 * (`features/<dir>/dashboardTiles.ts`, listed in `features/dashboardTiles.registry.ts`,
 * which gen-distribution filters per distribution), so a distribution that excludes
 * the feature drops its tiles and their clients. Only this (lazy) module imports that
 * registry, so the tiles cost the entry chunk nothing. The rendered order never
 * depended on this array's order: `resolveTiles` sorts by `defaultOrder`, then id.
 * Core-shrink W2 (w2b1) moved `ai-spend` and `cost-by-model` to usage-analytics the
 * same way, when that feature left core for the `governance` bundle.
 */
import { lazy } from 'react';
import {
  ActivityIcon, MessageSquareIcon, CheckSquareIcon, FileTextIcon,
  BarChartIcon, InboxIcon, BellIcon, FolderIcon, BotIcon, ZapIcon,
  UsersIcon, BookOpenIcon, BoxesIcon, SparklesIcon, ImageIcon, DatabaseIcon, PlugIcon,
  CalendarIcon,
} from '../../ui/icons/index.js';
import type { DashboardTileDef } from './tileTypes.js';
import { featureDashboardTiles } from '../featureExtensions.js';
import { FEATURE_DASHBOARD_TILES } from '../dashboardTiles.registry.js';

/** The host's own tiles. `ALL_DASHBOARD_TILES` below adds the features'. */
export const HOST_DASHBOARD_TILES: DashboardTileDef[] = [
  // ── ADR 0844: the home hierarchy — ask, what needs you, how it is running ──
  {
    id: 'ask',
    label: 'Ask',
    labelKey: 'tileAsk',
    descriptionKey: 'tileAskDesc',
    icon: SparklesIcon,
    category: 'Work',
    requiredTier: 'workspace',
    defaultEnabled: true,
    defaultOrder: -30,
    defaultSize: 'full',
    resizable: false,
    refreshable: false,
    component: lazy(() => import('./tiles/AskTile.js')),
  },
  {
    id: 'get-started',
    label: 'Get started',
    labelKey: 'tileGetStarted',
    descriptionKey: 'tileGetStartedDesc',
    icon: CheckSquareIcon,
    category: 'Work',
    requiredTier: 'workspace',
    defaultEnabled: true,
    defaultOrder: -25,
    defaultSize: 'full',
    resizable: true,
    component: lazy(() => import('./tiles/GetStartedTile.js')),
  },
  {
    id: 'needs-you',
    label: 'Needs you',
    labelKey: 'tileNeedsYou',
    descriptionKey: 'tileNeedsYouDesc',
    icon: InboxIcon,
    category: 'Work',
    requiredTier: 'workspace',
    defaultEnabled: true,
    defaultOrder: -20,
    defaultSize: 'full',
    resizable: true,
    component: lazy(() => import('./tiles/NeedsYouTile.js')),
  },
  {
    id: 'run-health',
    label: 'Run health',
    labelKey: 'tileRunHealth',
    descriptionKey: 'tileRunHealthDesc',
    icon: BarChartIcon,
    category: 'Operations',
    requiredTier: 'admin', // issue 4511: the workspace's runs — same tier as the /runs pages
    defaultEnabled: true,
    defaultOrder: -15,
    defaultSize: 'full',
    resizable: true,
    component: lazy(() => import('./tiles/RunHealthTile.js')),
  },
  {
    id: 'run-activity',
    label: 'Run activity',
    labelKey: 'tileRunActivity',
    descriptionKey: 'tileRunActivityDesc',
    icon: ActivityIcon,
    category: 'Operations',
    requiredTier: 'admin', // issue 4511: the workspace's runs — same tier as the /runs pages
    defaultEnabled: true,
    defaultOrder: -10,
    defaultSize: 'half',
    resizable: true,
    component: lazy(() => import('./tiles/RunActivityTile.js')),
  },
  {
    id: 'active-runs',
    label: 'Active runs',
    labelKey: 'tileActiveRuns',
    descriptionKey: 'tileActiveRunsDesc',
    icon: ActivityIcon,
    category: 'Work',
    requiredTier: 'workspace',
    defaultEnabled: false,
    defaultOrder: 0,
    defaultSize: 'half',
    resizable: true,
    component: lazy(() => import('./tiles/ActiveRunsTile.js')),
  },
  {
    id: 'recent-conversations',
    label: 'Recent conversations',
    labelKey: 'tileRecentConversations',
    descriptionKey: 'tileRecentConversationsDesc',
    icon: MessageSquareIcon,
    category: 'Work',
    requiredTier: 'workspace',
    defaultEnabled: true,
    defaultOrder: 10,
    defaultSize: 'half',
    resizable: true,
    component: lazy(() => import('./tiles/RecentConversationsTile.js')),
  },

  // ── Phase 3: work-hub tiles ────────────────────────────────────────────────
  {
    // Admin-tier: the rows link to /boards, a core admin-tier route. Default-on
    // for admins (a work-hub staple); caller-scoped (no org).
    id: 'todos',
    label: 'My to-dos',
    labelKey: 'tileTodos',
    descriptionKey: 'tileTodosDesc',
    icon: CheckSquareIcon,
    category: 'Work',
    requiredTier: 'admin',
    defaultEnabled: true,
    defaultOrder: 20,
    defaultSize: 'half',
    resizable: true,
    component: lazy(() => import('./tiles/TodosTile.js')),
  },

  // ── ADR 0377 Wave 1: work-hub + business catalog (all opt-in; tile tier =
  //    the tier of the page each deep-links to — architect pin) ──────────────
  {
    id: 'approvals-inbox',
    label: 'Approvals inbox',
    labelKey: 'tileApprovals',
    descriptionKey: 'tileApprovalsDesc',
    icon: InboxIcon,
    category: 'Work',
    requiredTier: 'workspace',
    defaultEnabled: false,
    defaultOrder: 12,
    defaultSize: 'half',
    resizable: true,
    component: lazy(() => import('./tiles/ApprovalsInboxTile.js')),
  },
  {
    id: 'notifications',
    label: 'Notifications',
    labelKey: 'tileNotifications',
    descriptionKey: 'tileNotificationsDesc',
    icon: BellIcon,
    category: 'Work',
    requiredTier: 'workspace',
    defaultEnabled: true,
    defaultOrder: 14,
    defaultSize: 'half',
    resizable: true,
    component: lazy(() => import('./tiles/NotificationsTile.js')),
  },
  {
    id: 'my-projects',
    label: 'My projects',
    labelKey: 'tileProjects',
    descriptionKey: 'tileProjectsDesc',
    icon: FolderIcon,
    category: 'Work',
    requiredTier: 'workspace',
    defaultEnabled: false,
    defaultOrder: 120,
    defaultSize: 'half',
    resizable: true,
    component: lazy(() => import('./tiles/MyProjectsTile.js')),
  },
  {
    id: 'agent-fleet',
    label: 'Agent fleet',
    labelKey: 'tileFleet',
    descriptionKey: 'tileFleetDesc',
    icon: BotIcon,
    category: 'AI',
    requiredTier: 'workspace',
    defaultEnabled: false,
    defaultOrder: 130,
    defaultSize: 'half',
    resizable: true,
    component: lazy(() => import('./tiles/AgentFleetTile.js')),
  },
  {
    id: 'recent-notebooks',
    label: 'Recent notebooks',
    labelKey: 'tileNotebooks',
    descriptionKey: 'tileNotebooksDesc',
    icon: BookOpenIcon,
    category: 'Content',
    requiredTier: 'workspace',
    owningFeatureToggle: 'notebooks',
    defaultEnabled: false,
    defaultOrder: 180,
    defaultSize: 'half',
    resizable: true,
    component: lazy(() => import('./tiles/RecentNotebooksTile.js')),
  },
  {
    id: 'workforce-ops',
    label: 'Workforces',
    labelKey: 'tileWorkforces',
    descriptionKey: 'tileWorkforcesDesc',
    icon: BoxesIcon,
    category: 'Operations',
    requiredTier: 'admin',
    defaultEnabled: false,
    defaultOrder: 190,
    defaultSize: 'half',
    resizable: true,
    component: lazy(() => import('./tiles/WorkforceOpsTile.js')),
  },
  {
    id: 'suggested-automations',
    label: 'Suggested automations',
    labelKey: 'tileSuggestions',
    descriptionKey: 'tileSuggestionsDesc',
    icon: SparklesIcon,
    category: 'AI',
    requiredTier: 'admin',
    owningFeatureToggle: 'ambient-work-graph',
    defaultEnabled: false,
    defaultOrder: 260,
    defaultSize: 'half',
    resizable: true,
    component: lazy(() => import('./tiles/SuggestedAutomationsTile.js')),
  },
  {
    id: 'recent-media',
    label: 'Recent media',
    labelKey: 'tileMedia',
    descriptionKey: 'tileMediaDesc',
    icon: ImageIcon,
    category: 'Content',
    requiredTier: 'admin',
    owningFeatureToggle: 'media',
    defaultEnabled: false,
    defaultOrder: 280,
    defaultSize: 'half',
    resizable: true,
    component: lazy(() => import('./tiles/RecentMediaTile.js')),
  },
  {
    id: 'kb-overview',
    label: 'Knowledge base',
    labelKey: 'tileKb',
    descriptionKey: 'tileKbDesc',
    icon: DatabaseIcon,
    category: 'Content',
    requiredTier: 'admin',
    owningFeatureToggle: 'kb',
    defaultEnabled: false,
    defaultOrder: 290,
    defaultSize: 'half',
    resizable: true,
    component: lazy(() => import('./tiles/KbOverviewTile.js')),
  },
  // ── ADR 0377 Wave 2: chart tiles (TileBars / Sparkline / delta — all opt-in) ──
  {
    id: 'content-status',
    label: 'Content status',
    labelKey: 'tileContentStatus',
    descriptionKey: 'tileContentStatusDesc',
    icon: FileTextIcon,
    category: 'Content',
    requiredTier: 'admin',
    owningFeatureToggle: 'cms',
    defaultEnabled: false,
    defaultOrder: 360,
    defaultSize: 'half',
    resizable: true,
    component: lazy(() => import('./tiles/ContentStatusTile.js')),
  },
  // ── ADR 0377 Wave 3: interaction types (shortcut / resume / agenda / workload) ──
  {
    id: 'quick-create',
    label: 'Shortcuts',
    labelKey: 'tileQuickCreate',
    descriptionKey: 'tileQuickCreateDesc',
    icon: ZapIcon,
    category: 'Work',
    requiredTier: 'workspace',
    defaultEnabled: false,
    defaultOrder: -5,
    defaultSize: 'full',
    resizable: true,
    component: lazy(() => import('./tiles/QuickCreateTile.js')),
  },
  {
    id: 'upcoming-agenda',
    label: 'Upcoming',
    labelKey: 'tileAgenda',
    descriptionKey: 'tileAgendaDesc',
    icon: CalendarIcon,
    category: 'Work',
    requiredTier: 'workspace',
    defaultEnabled: false,
    defaultOrder: 420,
    defaultSize: 'half',
    resizable: true,
    component: lazy(() => import('./tiles/UpcomingAgendaTile.js')),
  },
  {
    id: 'team-workload',
    label: 'Team workload',
    labelKey: 'tileWorkload',
    descriptionKey: 'tileWorkloadDesc',
    icon: UsersIcon,
    category: 'Operations',
    requiredTier: 'admin',
    defaultEnabled: false,
    defaultOrder: 430,
    defaultSize: 'half',
    resizable: true,
    component: lazy(() => import('./tiles/TeamWorkloadTile.js')),
  },
  // ── ADR 0377 Wave 4: admin-ops health (resolved: admin-tier tiles in the ONE
  //    catalog — tier-gating already achieves MyndHyve's separate-tier intent) ──
  {
    id: 'connection-health',
    label: 'Connection health',
    labelKey: 'tileConnections',
    descriptionKey: 'tileConnectionsDesc',
    icon: PlugIcon,
    category: 'Operations',
    requiredTier: 'admin',
    owningFeatureToggle: 'connections',
    defaultEnabled: false,
    defaultOrder: 440,
    defaultSize: 'half',
    resizable: true,
    component: lazy(() => import('./tiles/ConnectionHealthTile.js')),
  },
  {
    // The one tile with dashboard-owned content (its own subject-scoped note
    // row — see PersonalNoteTile). Closed the Wave-3 deferral 2026-07-16.
    id: 'personal-note',
    label: 'Personal note',
    labelKey: 'tileNote',
    descriptionKey: 'tileNoteDesc',
    icon: FileTextIcon,
    category: 'Work',
    requiredTier: 'workspace',
    defaultEnabled: false,
    defaultOrder: 460,
    defaultSize: 'half',
    resizable: true,
    component: lazy(() => import('./tiles/PersonalNoteTile.js')),
  },
];

/**
 * ADR 1031 — the registry: the host tiles, then every tile a composed feature
 * declares on `FrontendFeature.dashboardTiles` (an adopter's feature cannot edit
 * the list above). A feature tile reusing an id throws — the id is the persisted
 * layout key, so two tiles under one id would share (and corrupt) one saved slot.
 * KickTodo's two home tiles (`kicktodo-today`, `kicktodo-progress`) are declared
 * by the `kicktodo` feature (ADR 1031 P2).
 */
export const ALL_DASHBOARD_TILES: DashboardTileDef[] = composeDashboardTiles(HOST_DASHBOARD_TILES, [
  // Core-shrink S8 — the first-party product tiles, from the distribution-filtered tile registry.
  ...FEATURE_DASHBOARD_TILES.flatMap((f) => f.tiles),
  ...featureDashboardTiles(),
]);

export function composeDashboardTiles(host: readonly DashboardTileDef[], contributed: readonly DashboardTileDef[]): DashboardTileDef[] {
  const ids = new Set(host.map((t) => t.id));
  for (const t of contributed) {
    if (ids.has(t.id)) throw new Error(`duplicate dashboard tile id '${t.id}' contributed by a feature (ADR 1031) — tile ids are persisted layout keys`);
    ids.add(t.id);
  }
  return [...host, ...contributed];
}

/** The default layout derived from the registry — the zero-write first-paint
 *  layout when the user has none saved. */
export function defaultLayoutFrom(tiles: readonly DashboardTileDef[]): { id: string; order: number; size: 'half' | 'full'; enabled: boolean }[] {
  return tiles.map((t) => ({ id: t.id, order: t.defaultOrder, size: t.defaultSize, enabled: t.defaultEnabled }));
}
