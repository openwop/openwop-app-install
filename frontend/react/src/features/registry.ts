import type { ReactNode } from 'react';
/**
 * Frontend feature registry (ADR 0001 §2.2).
 *
 * The single list of separately-distributed feature packages' frontend halves.
 * chrome/features.tsx composes the app's FEATURES from the core routes PLUS the
 * routes collected here — so a new feature is wired by appending its
 * FrontendFeature, never by editing the core manifest.
 *
 * Each FrontendFeature contributes route+nav entries (FeatureRoute[]); a feature
 * gates its own nav/pages on its toggle via useFeatureAccess at render time
 * (Phase 4). Empty until the first product feature (CRM) ships.
 */
import type { FeatureRoute } from '../chrome/featureTypes.js';
import type { WorkflowRunState } from '../chat/types.js';
import type { FeatureOffline } from '../sw/offlineTypes.js';
import type { PublicChrome } from '../chrome/publicChrome.js';
import { crmFeature } from './crm/routes.js';
import { cdpFeature } from './cdp/routes.js';
import { destinationSyncFeature } from './destination-sync/routes.js';
import { csmFeature } from './csm/routes.js';
import { entitiesFeature } from './entities/routes.js';
import { environmentsFeature } from './environments/routes.js';
import { recommendationsFeature } from './recommendations/routes.js';
import { promotionsFeature } from './promotions/routes.js';
import { funnelsFeature } from './funnels/routes.js';
import { experimentsFeature } from './experiments/routes.js';
import { tutorialsFeature } from './tutorials/routes.js';
import { walkthroughsFeature } from './walkthroughs/routes.js';
import { customDomainsFeature } from './custom-domains/routes.js';
import { discoveryFeature } from './product-discovery/routes.js';
import { usersFeature } from './users/routes.js';
import { profilesFeature } from './profiles/routes.js';
import { mediaFeature } from './media/routes.js';
import { cmsFeature } from './cms/routes.js';
import { notificationsFeature } from './notifications/routes.js';
import { kbFeature } from './kb/routes.js';
import { publishingFeature } from './publishing/routes.js';
import { sharingFeature } from './sharing/routes.js';
import { formsFeature } from './forms/routes.js';
import { consentFeature } from './consent/routes.js';
import { uiPluginsFeature } from './ui-plugins/routes.js';
import { analyticsFeature } from './analytics/routes.js';
import { usageAnalyticsFeature } from './usage-analytics/routes.js';
import { evalsFeature } from './evals/routes.js';
import { agentDeploymentsFeature } from './agent-deployments/routes.js';
import { biFeature } from './bi/routes.js';
import { serviceDeskFeature } from './service-desk/routes.js';
import { scheduledAgentChatsFeature } from './scheduled-chats/routes.js';
import { channelsFeature } from './channels/routes.js';
import { chatWidgetFeature } from './chat-widget/routes.js';
import { capabilityFirewallFeature } from './capability-firewall/routes.js';
import { modelRouterFeature } from './model-router/routes.js';
import { ambientWorkGraphFeature } from './ambient-work-graph/routes.js';
import { navigationSettingsFeature } from './navigation-settings/routes.js';
import { connectionsFeature } from './connections/routes.js';
import { emailFeature } from './email/routes.js';
import { commentsFeature } from './comments/routes.js';
import { marketplaceFeature } from './marketplace/routes.js';
import { agentKnowledgeFeature } from './agent-knowledge/routes.js';
import { advisoryBoardFeature } from './advisory-board/routes.js';
import { projectsFeature } from './projects/routes.js';
import { documentsFeature } from './documents/routes.js';
import { priorityMatrixFeature } from './priority-matrix/routes.js';
import { strategyFeature } from './strategy/routes.js';
import { dashboardFeature } from './dashboard/routes.js';
import { brandFeature } from './brand/routes.js';
import { campaignBriefFeature } from './campaign-brief/routes.js';
import { creativeBriefsFeature } from './creative-briefs/routes.js';
import { campaignOrchestrationFeature } from './campaign-orchestration/routes.js';
import { campaignOpsFeature } from './campaign-ops/routes.js';
import { campaignPlaybooksFeature } from './campaign-playbooks/routes.js';
import { collabFeature } from './collab/routes.js';
import { campaignsFeature } from './campaigns/routes.js';
import { campaignConnectorsFeature } from './campaign-connectors/routes.js';
import { webinarsFeature } from './webinars/routes.js';
import { creativeVideoFeature } from './creative-video/routes.js';
import { campaignIntelFeature } from './campaign-intel/routes.js';
import { accessHubFeature } from './access-hub/routes.js';
import { chatDeploymentFeature } from './chat-deployment/routes.js';
import { channelIngressFeature } from './channel-ingress/routes.js';
import { appBuilderFeature } from './app-builder/routes.js';
import { filmsFeature } from './films/routes.js';
import { slidesFeature } from './slides/routes.js';
import { drawingsFeature } from './drawings/routes.js';
import { cadFeature } from './cad/routes.js';
import { documentEditorFeature } from './document-editor/routes.js';
import { campaignStudioFeature } from './campaign-studio/routes.js';
import { canvasPacksFeature } from './canvas-packs/routes.js';
import { productionFeature } from './production/routes.js';
import { billingFeature } from './billing/routes.js';
import { showcaseFeature } from './showcase/routes.js';
import { commerceConnectFeature } from './commerce-connect/routes.js';
import { commerceUcpFeature } from './commerce-ucp/routes.js';
import { commerceUcpBuyerFeature } from './commerce-ucp-buyer/routes.js';
import { commerceFeature } from './commerce/routes.js';
import { manualTestsFeature } from './manual-tests/routes.js';
import { designSystemGalleryFeature } from './design-system-gallery/routes.js';
import { territoriesFeature } from './territories/routes.js';
import { jobSearchFeature } from './job-search/routes.js';
import { claudeCodeFeature } from './claude-code/routes.js';
import { computerUseFeature } from './computer-use/routes.js';
import { salesCommissionsFeature } from './sales-commissions/routes.js';
import { dealersFeature } from './dealers/routes.js';
import { salesMapsFeature } from './sales-maps/routes.js';
import { docsFeature } from './docs/routes.js';
import { podcastsFeature } from './podcasts/routes.js';
import { assistantFeature } from './assistant/routes.js';
import { toolOutputCompactionFeature } from './tool-output-compaction/routes.js';
import { heartbeatAdminFeature } from './heartbeat-admin/routes.js';
import { managedTierAdminFeature } from './managed-tier-admin/routes.js';
import { runtimePostureFeature } from './runtime-posture/routes.js';
import { orgsFeature } from './orgs/routes.js';
import { taskDeckFeature } from './task-deck/routes.js';
import { intentLedgerFeature } from './intent-ledger/routes.js';
import { teamIntentLedgerFeature } from './team-intent-ledger/routes.js';
import { promptsFeature } from './prompts/routes.js';
import { profileMemoryFeature } from './profile-memory/routes.js';
import { operationsFeature } from './operations/routes.js';
import { dataHealthFeature } from './data-health/routes.js';
import { i18n } from '../i18n/index.js';
// ADR 1031 — the adopter seam: features an adopter repo ships under
// `src/adopter/features/<id>/routes.tsx` (none in openwop-app), and the two
// shared surfaces a feature contributes to without the host naming it.
import { ADOPTER_FRONTEND_FEATURES, composeFrontendFeatures } from './adopterFeatures.js';
import type { FilmSceneModuleDeclaration, FilmTransitionModuleDeclaration } from '../filmScenes/types.js';
// ADR 1208 D3 — keep film modules adopter-only, checked at boot. The closed film
// registry itself (filmScenes/registry.ts) is composed, and throws on a bad or
// unpaired descriptor, when a films surface loads: importing it here would put the
// film contracts in the entry chunk (check-bundle-budget).
import { assertAdopterOnlyFilmModules } from '../filmScenes/adopterOnly.js';
import type { DashboardTileDef } from './dashboard/tileTypes.js';
import type { Project } from './projects/projectsClient.js';
import type { ReviewArtifactRendererProps } from '../chat/reviews/reviewArtifactRenderers.js';
import type { ReviewRequest } from '../chat/reviews/reviewClient.js';
import type { ArtifactProjection } from '../chat/artifacts/artifactClient.js';
import type { ComponentType } from 'react';
// ADR 0084 correction — notebooks (Sources) + podcasts are surfaced as PROJECT tabs
// (ProjectDetailPage), not standalone top-level nav destinations. Their feature
// modules + i18n still ship (the panels are imported by the projects feature); only
// the standalone routes/nav are withdrawn here.

export interface FrontendFeature {
  /** Feature id — matches the backend toggle id. */
  id: string;
  /** Route + nav entries appended to the app's FEATURES manifest. */
  routes: FeatureRoute[];
  /**
   * ADR 0630 — PUBLIC pages a feature owns above the auth gate (rendered in the bare
   * PublicShell by App.tsx). Declared here so App.tsx never imports a feature module
   * directly: a distribution that excludes the feature excludes its public page too.
   * `match` is a pure pathname test; `render` returns the (lazy) element for the
   * matched location (core-shrink S8: it receives the location so a page can read
   * its own params, or redirect to a canonical spelling, without App.tsx knowing it).
   * Keep matcher modules zero-dependency and pages `lazy(...)`: this ships in the
   * entry chunk. Two features' matchers must never accept the same path
   * (`chrome/__tests__/featurePublicRoutes.test.tsx`).
   */
  publicRoutes?: FeaturePublicRoute[];
  /**
   * #6288 (ADR 0630 note of 2026-11-27) — public pages whose header contents and
   * footer this feature replaces, e.g. capability-token pages a white-label serves
   * under its customer's name. The first matching declaration across all features
   * wins, and two declarations may not claim the same path
   * (`chrome/__tests__/publicChrome.test.tsx`). `PublicShell` keeps its skip link,
   * `<main>`, error boundary, page-action slots and the legal row. Keep `Header` /
   * `Footer` `lazy(...)`: this metadata ships in the entry chunk.
   */
  publicChrome?: PublicChrome[];
  /**
   * Core-shrink S8 (SYNTHESIS D-iii) — app-wide overlays this feature mounts in the
   * signed-in shell (a tutorial hint, a walkthrough host), rendered by App.tsx after
   * the shell's own roots, in registry order, each under its own
   * `<Suspense fallback={null}>`. Declared here so the shell never imports a feature
   * module for them. Keep `render`'s content `lazy(...)`: this ships in the entry chunk.
   */
  globalOverlays?: readonly GlobalOverlay[];
  /**
   * ADR 0873 D1 — offline declaration. Set it to the `offline` export of the
   * feature's data-only `offline.ts` sibling (the build reads that file);
   * `src/sw/__tests__/offlineDeclarations.test.ts` pins the two together.
   */
  offline?: FeatureOffline;
  /**
   * ADR 0889 D8 — tabs a feature adds to the agent workspace (`agents/AgentWorkspacePage`).
   * Declared here for the same reason as `publicRoutes`: the page never imports a
   * feature module, so a distribution that excludes the feature drops its tab too.
   */
  agentWorkspaceTabs?: AgentWorkspaceTab[];
  /**
   * ADR 1090 — tabs this feature adds to the project detail page, after the host's
   * own, shown only while the feature is visible to the caller. Keep `render`'s
   * content `lazy(...)` inside a `<Suspense>`: this metadata ships in the entry chunk.
   */
  projectTabs?: ProjectTab[];
  /**
   * ADR 1109 D5 — notification types this feature emits that mean "a person must
   * act before the work advances", so they appear under the inbox's "Action
   * needed". The host's two are always included.
   */
  actionNeededTypes?: readonly string[];
  /**
   * ADR 0916 (Book AI P16) — the feature's nav label/hint translations, per
   * locale, merged into the `nav` namespace when the registry loads, so a
   * route's `labelKey`/`hintKey` resolves on first render without the feature's
   * page code (whose catalog arrives with its lazy chunk, after the sidebar
   * paints). Keep it to the two or three nav strings: this ships in the entry
   * chunk. Every key must start with `<feature id>.`, so a feature cannot
   * overwrite a host nav string; `applyFeatureNavMessages` refuses anything else.
   */
  navMessages?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /**
   * ADR 1031 — dashboard tiles this feature contributes. Composed after the
   * host's own in `dashboard/allTiles.ts` (`ALL_DASHBOARD_TILES`), so a feature
   * — first-party or adopter — adds a tile without editing that file, and a
   * distribution that excludes the feature drops its tiles. Set
   * `owningFeatureToggle` so the tile follows the feature's toggle, and
   * `i18nNamespace` when the label keys live in the feature's own catalog.
   * Keep the component `lazy(...)`: this metadata ships in the entry chunk.
   */
  dashboardTiles?: readonly DashboardTileDef[];
  /**
   * ADR 1031 — typed renderers for review assets this feature's workflows put up
   * for approval, keyed by `artifactTypeId` (the ADR 0459 review renderer
   * registry, which registers them on its first lookup). Wrap a `lazy(...)`
   * component in its own `<Suspense>`: this ships in the entry chunk, and the
   * review card has no boundary of its own.
   */
  reviewArtifactRenderers?: readonly FeatureReviewArtifactRenderer[];
  /**
   * ADR 1031 P2 — nav GROUPS this feature introduces (a `nav.group` label no host
   * group declares), each placed directly after an existing group in the
   * category order (`chrome/features.tsx` `GROUP_ORDER`). Without it a new group
   * sorts after every known one. An unknown anchor or a label already in the
   * order fails a test over the shipped features (chrome/__tests__/features.test.ts),
   * not code here: the splice runs in the entry chunk.
   *
   * ADR 1236 N1 — `labelKey` translates the group header. It resolves in the
   * feature's own slice of the `nav` namespace, the same rule as its nav entries,
   * so it MUST start with `<feature id>.` and its translations ride `navMessages`.
   * The literal `label` stays the group's id and the English fallback. A key
   * outside the feature's prefix is ignored (it could rename a host group).
   */
  navGroups?: readonly { label: string; labelKey?: string; after: string }[];
  /**
   * ADR 1031 P2 — declarations that only LAZY surfaces read (the review card, the
   * chat run header, the Keys page, the dashboard), loaded with them instead of
   * shipping in the entry chunk: `() => import('./extensions.js').then((m) => m.extensions)`. See
   * `features/featureExtensions.ts`, which every such surface reads through.
   */
  lazyExtensions?: () => Promise<FeatureLazyExtensions>;
  /**
   * ADR 1208 D3 — ADOPTER features only: the scene renderer and transition modules
   * this feature supplies, each paired with a descriptor under
   * `contracts/adopter/film-scenes/<feature-id>/`. Composed by the shell
   * (`filmScenes/registry.ts`), which refuses an unpaired id at boot. Keep `load` a
   * dynamic `import()`: this ships in the entry chunk.
   */
  filmScenes?: readonly FilmSceneModuleDeclaration[];
  filmTransitions?: readonly FilmTransitionModuleDeclaration[];
  /**
   * Core-shrink S8 (SYNTHESIS D-iii) — the upsell a LOCKED page and locked nav items
   * show (ADR 0419 §8 / ADR 0820 §7). `featureToggles/LockedState` reads the first
   * composed feature that declares it, so the shell never imports the feature that
   * sells bundles. With none composed, a locked page keeps the generic copy and a
   * locked nav item keeps its `?feature=` link. Keep both members dynamic `import()`s:
   * this ships in the entry chunk, and `LockedState` is lazy so it never adds entry bytes.
   */
  lockedUpsell?: FeatureLockedUpsell;
}

/** Core-shrink S8 — what a locked page renders once a feature names the bundle that sells it. */
export interface LockedUpsellView {
  bundleId: string;
  /** A checkout would be accepted (server `purchasable`). */
  purchasable: boolean;
  /** The prompt, plus anything that rides it (e.g. the "Export your data" button). */
  render: (p: { featureId: string; onUpsellClick: (target: 'bundle' | 'compare') => void }) => ReactNode;
  /** The same answer as one short action for a locked part of a page: a store link
   *  for someone who may buy, "ask a workspace admin" for someone who may not. */
  renderAction: (p: { onUpsellClick: () => void }) => ReactNode;
}

/** Core-shrink S8 — where a locked nav item links, and what its lock says (ADR 0419 R3). */
export interface LockedNavTargets {
  href(featureId?: string): string | undefined;
  label(featureId?: string): string | undefined;
}

/** Core-shrink S8 — a feature's locked-state upsell (`FrontendFeature.lockedUpsell`). */
export interface FeatureLockedUpsell {
  /** The upsell for `featureId`, or null when no bundle sells it. A rejection reads as null. */
  resolve: (featureId: string) => Promise<LockedUpsellView | null>;
  /** The nav's lock targets (a rejection keeps the `?feature=` fallback). */
  targets: () => Promise<LockedNavTargets>;
}

/** The location a public route renders for (ADR 0630 `publicRoutes`). */
export interface PublicRouteLocation {
  pathname: string;
  search: string;
  hash: string;
}

/** ADR 0630 — one feature-declared public page, rendered in the bare PublicShell. */
export interface FeaturePublicRoute {
  match: (pathname: string) => boolean;
  render: (location: PublicRouteLocation) => ReactNode;
}

/** Core-shrink S8 — one feature-declared overlay in the signed-in shell. */
export interface GlobalOverlay {
  /** Stable React key, unique across features. */
  id: string;
  render: () => ReactNode;
}

/** ADR 1031 P2 — what a feature's `lazyExtensions` module may declare. */
export interface FeatureLazyExtensions {
  /** As `FrontendFeature.navMessages` (same `<feature id>.` prefix rule and cap), for
   *  nav copy ONLY a lazy surface shows (the admin rail: chrome/AdminLayout loads
   *  these before it renders). Sidebar / site-nav copy stays on the eager
   *  `navMessages` (ADR 0916 D3, first paint). */
  navMessages?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** As `FrontendFeature.dashboardTiles`, appended after them. */
  dashboardTiles?: readonly DashboardTileDef[];
  /** As `FrontendFeature.reviewArtifactRenderers`, appended after them. */
  reviewArtifactRenderers?: readonly FeatureReviewArtifactRenderer[];
  /** Issue 7222 — editors for drafts held at an approval gate, by artifact type. A gate that
   *  lists `edit-accept` and has one approver then offers "Edit and approve" on the chat
   *  card and in the inbox. The first editor registered for a type wins. */
  approvalArtifactEditors?: readonly FeatureApprovalArtifactEditor[];
  /** ADR 1380 — how a canvas type this feature owns looks to someone holding a public share
   *  link. Pairs with the server's `registerCanvasShare`, which decides what `state` holds. */
  sharedCanvasViewers?: readonly FeatureSharedCanvasViewer[];
  /** A section this feature adds to every review card (ADR 0068 ReviewCard), after
   *  the host's own. The component decides whether it applies (null otherwise). */
  reviewCardSections?: readonly FeatureReviewCardSection[];
  /** Display names for this feature's workflows in the chat run header, per locale
   *  (`{ en: { '<workflowId>': 'Name' } }`). Consulted after the `chat` catalog's
   *  `workflowNames` and before the backend's English default. */
  chatWorkflowNames?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** BYOK ref prefixes a card of this feature owns: the Keys page neither lists nor
   *  counts them (they would read as unscoped keys). Like the two fields below, this
   *  applies only while the feature is visible and not plan-locked: with the feature
   *  off its card is gone, so its keys are listed again and can still be deleted. */
  cardOwnedCredentialRefPrefixes?: readonly string[];
  /** Cards this feature adds to the Keys page (`byok/KeysPage`), after the host's own,
   *  each in an element with the id `keys-card-<id>` that a `#keys-card-<id>` link
   *  scrolls to. The natural home for the refs claimed above. Keep it `lazy(...)`. */
  keysPageCards?: readonly FeatureKeysPageCard[];
  /** Providers the chat does not use that this feature needs keys for. The Keys page
   *  gives each one its own section (add, list, delete) for refs `<id>:<label>`, and
   *  never offers "Use for chat". An id the host already lists is ignored. */
  keysPageProviders?: readonly FeatureKeysPageProvider[];
  /** ADR 1099 D10 — sections this feature adds to a collaborator's portal page
   *  (`collab/CollabGrantPage`), each the display half of a server section the
   *  feature registers with `registerGrantViewSection`. The SERVER decides which
   *  sections a grant gets, their order and what each one holds; a component here
   *  only renders its own section's data. */
  portalSections?: readonly FeaturePortalSection[];
  /** Core-shrink Wave 1 (ADR 1241) — panels this feature adds to the agent workspace's
   *  Instructions tab, after the host's own (instructions, voice). The page shows each
   *  only while the feature is visible and not plan-locked for the caller, and never
   *  imports the panel, so a distribution that excludes the feature ships none of it. */
  agentInstructionsPanels?: readonly AgentInstructionsPanel[];
  /** Core-shrink Wave 2 (ADR 1241) — panels this feature adds to the agent workspace's
   *  Overview tab, after the host's own. Same rules as `agentInstructionsPanels`: the
   *  page shows each only while the feature is visible and not plan-locked, and never
   *  imports the panel. Keep the component `lazy(...)`. */
  agentOverviewPanels?: readonly AgentOverviewPanel[];
  /** Core-shrink Wave 1 (ADR 1241) — sections this feature adds to an org's members
   *  panel (`orgs/MembersPanel`), above the host's own add-member controls. The org
   *  admin UI is core; a feature's section (org invitations) leaves the build with
   *  the feature instead of being imported by the panel. */
  orgMemberSections?: readonly FeatureOrgMemberSection[];
  /** Core-shrink Wave 1 (ADR 1241) — actions this feature adds to the chat header,
   *  after the host's own. `chat/ChatHeaderFeatureActions` renders each only while
   *  the feature is visible and not plan-locked for the caller, and never imports the
   *  action, so a distribution that excludes the feature ships none of it. Keep the
   *  component `lazy(...)`: the header renders each action in its own `<Suspense>`. */
  chatHeaderActions?: readonly FeatureChatHeaderAction[];
  /** Core-shrink W2c (ADR 1241) — tabs this feature adds to the project page, read
   *  by `ProjectDetailPage` with the eager `projectTabs` (same rules). Declared here,
   *  not eagerly, so the entry chunk carries none of it. */
  projectTabs?: readonly ProjectTab[];
  /** Core-shrink W2c (ADR 1241) — "Record as decision" on a chat message. The chat
   *  offers the action through `chat/decisions/useRecordDecision` (the first recorder
   *  whose feature is visible and not plan-locked) and never imports the recorder. */
  chatDecisionRecorders?: readonly FeatureChatDecisionRecorder[];
  /** Core-shrink W2c (ADR 1241) — panels this feature adds to a channel's members
   *  pane (`chat/conversations/MembersPane`), above the roster, while it is visible
   *  and not plan-locked. Keep the component `lazy(...)`. */
  channelMemberPanels?: readonly FeatureChannelMemberPanel[];
  /** Core-shrink Wave 2 (ADR 1241, S8 `profileTabs`) — tabs this feature adds to My
   *  Profile (`features/profiles/ProfilePage`), after the host's own and before the
   *  twin tab. The page lists each only while the feature is on and not plan-locked
   *  (a still-resolving or failed toggle read keeps it listed, so `?tab=` never
   *  bounces), and never imports the tab, so a distribution that excludes the
   *  feature ships none of it. Keep `render`'s component `lazy(...)`. */
  profileTabs?: readonly FeatureProfileTab[];
  /** Core-shrink Wave 2 (ADR 1241) — components this feature mounts with the chat
   *  surface once chat is ready, for work that belongs to the chat session but has no
   *  UI of its own (registering slash commands). `chat/ChatFeatureMounts` renders each
   *  only while the feature is visible and not plan-locked, and unmounts it when that
   *  stops being true, so a mount cleans up in its effect's return. The chat never
   *  imports a mount, so a distribution that excludes the feature ships none of it. */
  chatMounts?: readonly FeatureChatMount[];
  /** Issue 5793 — next steps this feature offers on a completed run's card in the chat
   *  (`chat/RunResultActions`), after the host's own links, while the feature is visible
   *  and not plan-locked. Presentation only: what the button calls keeps its own access
   *  check and approval. Keep the component `lazy(...)`. */
  runResultActions?: readonly FeatureRunResultAction[];
}

/** Core-shrink W2c — the conversation a "Record as decision" action is offered in. */
export interface ChatDecisionContext {
  sessionId: string;
  /** The conversation's project when the chat already knows it (a project chat). */
  projectIdHint: string | null;
  isChannel: boolean;
}

/** Core-shrink W2c — what the record dialog receives from the chat. */
export interface ChatDecisionDialogProps {
  /** What `resolveTarget` returned for this conversation (the recorder's own shape). */
  target: unknown;
  /** The message being recorded, as plain text. */
  message: { id: string; text: string };
  sessionId: string;
  onClose: () => void;
}

/** Core-shrink W2c — one feature-contributed "Record as decision" recorder. */
export interface FeatureChatDecisionRecorder {
  id: string;
  /** Where a message from this conversation would be recorded, or null when nothing
   *  is (the action is then not offered). A rejection offers nothing too. */
  resolveTarget: (ctx: ChatDecisionContext) => Promise<unknown>;
  /** The record dialog. Keep it `lazy(...)`: the chat renders it in `<Suspense>`. */
  Dialog: ComponentType<ChatDecisionDialogProps>;
}

/** Core-shrink W2c — one feature-contributed channel members-pane panel. */
export interface FeatureChannelMemberPanel {
  id: string;
  component: ComponentType<{ channelId: string }>;
}

/** Core-shrink Wave 2 — one feature-contributed chat mount. */
export interface FeatureChatMount {
  /** Stable React key, unique within the feature. */
  id: string;
  render: () => ReactNode;
}

/** Issue 5793 — one next step a feature offers on a finished run's card. */
export interface FeatureRunResultAction {
  /** Stable React key, unique within the feature. */
  id: string;
  /** Which completed runs offer it, by what the viewer's own run state holds (the
   *  workflow id, a node's output). A workflow made from a chain has its own id. */
  match: (run: WorkflowRunState) => boolean;
  /** Renders the button (and any dialog it opens). */
  component: ComponentType<{ run: WorkflowRunState }>;
}

/** Core-shrink Wave 2 — one feature-contributed My Profile tab. */
export interface FeatureProfileTab {
  /** The `?tab=` value. Unique across features, and never one of the host's own keys. */
  key: string;
  /** English fallback; `labelKey` resolves in `labelNamespace` (default: the feature's own namespace). */
  label: string;
  labelKey?: string;
  labelNamespace?: string;
  render: () => ReactNode;
}

/** Core-shrink Wave 4 — what the chat tells a header action about its conversation. */
export interface ChatHeaderActionContext {
  /** The chat session id (= the conversation id). */
  sessionId: string;
  /** The conversation exists server-side: it has at least one turn. */
  hasTurns: boolean;
  /** The most recent user message, when there is one. */
  lastUserMessage?: string;
}

/** Core-shrink Wave 1 — one feature-contributed chat-header action. */
export interface FeatureChatHeaderAction {
  /** Stable React key, unique within the feature. */
  id: string;
  /** Core-shrink Wave 4 — receives the conversation context (an action may ignore it). */
  render: (ctx: ChatHeaderActionContext) => ReactNode;
  /** Core-shrink Wave 4 — the same action in the multi-tab deck, which has no header:
   *  an entry in each tab's ⋯ menu (`useChatHeaderMenuActions`). `label` may read the
   *  feature's own catalog; `when` filters per conversation (absent = always); `Dialog`
   *  opens on select, so keep it `lazy(...)`. Absent = no deck form. */
  menu?: {
    label: ReactNode;
    when?: (ctx: ChatHeaderActionContext) => boolean;
    Dialog: ComponentType<ChatHeaderActionContext & { onClose: () => void }>;
  };
}

/** What a feature's Keys page card receives. */
export interface KeysPageCardProps {
  /** Every stored ref the page read (names only, never values). */
  refs: readonly string[];
  /** The caller may add and delete keys. */
  canManage: boolean;
  /** Re-read the page after the card stored or deleted a key. */
  onChanged: () => Promise<void>;
}

/** One feature-contributed Keys page card. */
export interface FeatureKeysPageCard {
  /** Unique across features: it is also the anchor (`#keys-card-<id>`). */
  id: string;
  component: ComponentType<KeysPageCardProps>;
}

/** One feature-declared provider with its own Keys page section. */
export interface FeatureKeysPageProvider {
  /** The ref prefix: keys are stored as `<id>:<label>`. */
  id: string;
  /** The vendor's name, shown as is in every language. */
  label: string;
  apiKeyPrefix?: string;
  apiKeyPlaceholder?: string;
  apiKeyConsoleUrl?: string;
}

/** What an org-members section receives from `orgs/MembersPanel`. */
export interface OrgMemberSectionProps {
  orgId: string;
  /** The caller holds `host:members:manage` on this org. */
  canManage: boolean;
  assignableRoleIds: string[];
  roleLabel: (id: string) => string;
}

/** Core-shrink Wave 1 — one feature-contributed org-members section. */
export interface FeatureOrgMemberSection {
  id: string;
  component: ComponentType<OrgMemberSectionProps>;
}

/** ADR 1099 D10 — what a portal section component receives: its own section's
 *  data only (never another section's), and a way to re-read it. */
export interface PortalSectionProps {
  grantId: string;
  data: Readonly<Record<string, unknown>>;
  refresh: () => void;
  /** ADR 1099 D12 — the buttons this person may press here, by action id. Show a
   *  button only when its id is listed. */
  actions?: readonly string[];
  /** Press one: the firm reviews what is sent, so say "sent for review", never "saved".
   *  Rejects with a `CollabError` whose message, when it has one, is for the person. */
  onAction?: (actionId: string, input: Record<string, unknown>) => Promise<PortalActionResult>;
  /** ADR 1099 D11 — the address of a file this section names, by library id. */
  assetUrl?: (assetId: string) => string;
  /** Put a question in the page's chat composer, below anything already typed, and
   *  move focus there. It never sends: the person reads it and presses send. Absent
   *  when this page has no chat to ask in, so show the button only when it is set.
   *  `about` links the message to an item; the person sees the link and can remove it. */
  ask?: (text: string, opts?: { about?: PortalAbout }) => void;
}

/** ADR 1099 D13 — the item a question is about. `kind` is one the feature registered on
 *  the server (`registerMessageAboutKind`), which checks the id and names the item for the
 *  firm. `label` is only what this page shows; it is never sent. */
export interface PortalAbout { kind: string; id: string; label: string }

/** What a button sent: items held for review, and items the firm already has. */
export interface PortalActionResult { held: number; alreadySent: number }

/** ADR 1099 D10 — one feature-contributed portal section. */
export interface FeaturePortalSection {
  /** The grant resource kind, e.g. `project`. */
  kind: string;
  /** The server section's id, `<featureId>.<name>` (e.g. `casavoga.due`). A
   *  component whose id the server does not list for the grant is never mounted. */
  id: string;
  /** The heading, as an i18n key in `i18nNamespace`. */
  titleKey: string;
  i18nNamespace: string;
  component: ComponentType<PortalSectionProps>;
}

/** ADR 1031 P2 — one feature-contributed review-card section. */
export interface FeatureReviewCardSection {
  id: string;
  component: ComponentType<{ review: ReviewRequest; resolved: boolean }>;
}

/** ADR 1031 — one feature-contributed review renderer. */
export interface FeatureReviewArtifactRenderer {
  artifactTypeId: string;
  component: ComponentType<ReviewArtifactRendererProps>;
  /** Shape check that lets UNTYPED content render in this type's layout. */
  matches?: (content: string) => boolean;
}

/** ADR 1380 — see `sharedCanvasViewers`. Keep `component` `lazy(...)`. It renders for an
 *  anonymous visitor: no session, no app shell, and only the state it is given. */
export interface FeatureSharedCanvasViewer {
  canvasTypeId: `canvas.${string}`;
  component: ComponentType<{ title: string; state: Record<string, unknown> }>;
}

/** Issue 7222 — see `approvalArtifactEditors`. Keep `component` `lazy(...)`. */
export interface FeatureApprovalArtifactEditor {
  artifactTypeId: string;
  component: ComponentType<ApprovalArtifactEditorProps>;
}
export interface ApprovalArtifactEditorProps {
  artifact: ArtifactProjection;
  /** The held draft (parsed when it is JSON), then whatever `onChange` was last given. */
  value: unknown;
  /** The whole edited draft. It is sent as `editedArtifactData`. The server
   *  checks its shape only when the gate declares a `resumeSchema`. */
  onChange: (value: unknown) => void;
  /** The decision is being sent, or was made elsewhere. */
  disabled: boolean;
}

/** ADR 1090 — a feature-contributed project tab. `key` is the `?tab=` value. */
export interface ProjectTab {
  key: string;
  /** English fallback; `labelKey` resolves in `labelNamespace` (default: the feature's own namespace). */
  label: string;
  labelKey?: string;
  labelNamespace?: string;
  /** Ascending among contributed tabs; ties by key. */
  order?: number;
  /** Core-shrink W2c — show the tab right after this HOST tab (e.g. `'overview'`)
   *  instead of after all of them. Unknown or hidden host key ⇒ after all of them. */
  afterHostTab?: string;
  /** ADR 1095 — show only to callers whose project role is listed (a caller with
   *  write access always sees it). PRESENTATION ONLY: a role is a label, never a
   *  scope (ADR 0054 D2); the tab's own reads keep their backend checks. */
  forRoles?: readonly ('lead' | 'contributor' | 'observer')[];
  /** ADR 1090 P2 — open a project it recognises on this tab when the address names no
   *  tab. The first visible tab that says yes wins; else Overview. */
  isHome?: (project: Project) => boolean;
  render: (p: { project: Project; canWrite: boolean }) => ReactNode;
}

/** A feature-contributed agent-workspace tab. `labelKey` is in the `agents` i18n namespace. */
export interface AgentWorkspaceTab {
  key: string;
  labelKey: string;
  /** `onDirtyChange` — the tab reports unsaved edits; the host then asks before switching tabs (ADR 0889 EVUX-5). */
  render: (p: { agentId: string; persona: string; canWrite: boolean; onDirtyChange?: (dirty: boolean) => void }) => ReactNode;
}

/** A feature-contributed panel in the agent workspace's Instructions tab. `rosterId`
 *  is the workspace's roster entry (the agent-profile key), not the registry agent id. */
export interface AgentInstructionsPanel {
  key: string;
  render: (p: { rosterId: string }) => ReactNode;
}

/** A feature-contributed panel on the agent workspace's Overview tab. `rosterId` is
 *  the roster entry; `roleKey` and `persona` are the entry's, for panels that gate
 *  or label on them. */
export interface AgentOverviewPanel {
  key: string;
  render: (p: { rosterId: string; roleKey: string | undefined; persona: string }) => ReactNode;
}

/** Every frontend feature the app composes. Append a new feature here.
 *  ADR 1031 — an adopter's features (`src/adopter/features/<id>/routes.tsx`) are
 *  appended after these by `composeFrontendFeatures`, which throws on a duplicate id. */
export const FRONTEND_FEATURES: FrontendFeature[] = composeFrontendFeatures([crmFeature, cdpFeature, destinationSyncFeature, csmFeature, usersFeature, profilesFeature, mediaFeature, cmsFeature, notificationsFeature, kbFeature, publishingFeature, sharingFeature, formsFeature, consentFeature, analyticsFeature, connectionsFeature, emailFeature, commentsFeature, marketplaceFeature, agentKnowledgeFeature, advisoryBoardFeature, projectsFeature, documentsFeature, priorityMatrixFeature, strategyFeature, brandFeature, campaignBriefFeature, creativeBriefsFeature, campaignOrchestrationFeature, campaignOpsFeature, collabFeature, campaignPlaybooksFeature, campaignConnectorsFeature, webinarsFeature, creativeVideoFeature, campaignIntelFeature, campaignsFeature, usageAnalyticsFeature, evalsFeature, agentDeploymentsFeature, scheduledAgentChatsFeature, channelsFeature, chatWidgetFeature, capabilityFirewallFeature, modelRouterFeature, ambientWorkGraphFeature, navigationSettingsFeature, accessHubFeature, channelIngressFeature, chatDeploymentFeature, appBuilderFeature, slidesFeature, filmsFeature, drawingsFeature, cadFeature, documentEditorFeature, campaignStudioFeature, canvasPacksFeature, productionFeature, billingFeature, commerceConnectFeature, commerceFeature, commerceUcpFeature, commerceUcpBuyerFeature, recommendationsFeature, promotionsFeature, funnelsFeature, experimentsFeature, tutorialsFeature, customDomainsFeature, discoveryFeature, manualTestsFeature, designSystemGalleryFeature, territoriesFeature, jobSearchFeature, salesCommissionsFeature, dealersFeature, salesMapsFeature, uiPluginsFeature, dashboardFeature, entitiesFeature, environmentsFeature, biFeature, serviceDeskFeature, showcaseFeature, claudeCodeFeature, computerUseFeature, docsFeature, podcastsFeature, toolOutputCompactionFeature, assistantFeature, orgsFeature, taskDeckFeature, heartbeatAdminFeature, managedTierAdminFeature, runtimePostureFeature, teamIntentLedgerFeature, promptsFeature, profileMemoryFeature, operationsFeature, dataHealthFeature, intentLedgerFeature, walkthroughsFeature,
], ADOPTER_FRONTEND_FEATURES);
assertAdopterOnlyFilmModules(FRONTEND_FEATURES.filter(f => !ADOPTER_FRONTEND_FEATURES.includes(f)));

/** ADR 0916 — merge each feature's `navMessages` into the `nav` namespace,
 *  keeping only keys under the feature's own `<id>.` prefix (so a feature can
 *  never overwrite a host nav string). This runs in the ENTRY chunk, so it is
 *  deliberately minimal: the size limits (8 keys / 160 chars per locale) are a
 *  test over the shipped features (`featureNavMessages.test.ts`), not code here. */
export function applyFeatureNavMessages(
  features: readonly Pick<FrontendFeature, 'id' | 'navMessages'>[],
  add: (locale: string, messages: Record<string, string>) => void,
): void {
  for (const f of features) {
    for (const [locale, messages] of Object.entries(f.navMessages ?? {})) {
      add(locale, Object.fromEntries(Object.entries(messages).filter(([k]) => k.startsWith(`${f.id}.`))));
    }
  }
}

applyFeatureNavMessages(FRONTEND_FEATURES, (locale, messages) => i18n.addResourceBundle(locale, 'nav', messages, true, false));

// ADR 1031 P2 — fetch the composed features' lazy-extension chunks off the critical
// path, so the lazy surface that reads them (featureExtensions.ts) finds them loaded.
setTimeout(() => { for (const f of FRONTEND_FEATURES) void f.lazyExtensions?.().catch(() => undefined); }, 0);

/** ADR 1031 P2 — the nav groups the composed features introduce, in registry order. */
export function featureNavGroups(): Array<{ label: string; labelKey?: string; after: string }> {
  return FRONTEND_FEATURES.flatMap((f) => [...(f.navGroups ?? [])]);
}

/**
 * ADR 1236 N1 — group label → `nav` key for the groups features introduce. A key
 * is kept only inside its feature's own `<id>.` prefix (the `applyFeatureNavMessages`
 * rule), so a feature can never retarget a host group's header.
 */
export function featureNavGroupLabelKeys(
  features: readonly Pick<FrontendFeature, 'id' | 'navGroups'>[] = FRONTEND_FEATURES,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of features) {
    for (const g of f.navGroups ?? []) {
      if (g.labelKey?.startsWith(`${f.id}.`)) out[g.label] = g.labelKey;
    }
  }
  return out;
}

/** Flatten every feature's routes for the manifest. */
export function featureRoutes(): FeatureRoute[] {
  // Stamp each route with its OWNING feature id (ADR 0419). Without this the
  // flatten discards the owner and the only handle left is `nav.featureId`, which
  // exists solely on index routes — leaving every detail/deep-link route
  // unguarded by `EntitlementGuard`. Doing it here means it cannot be forgotten
  // by a new feature or a new route within an existing one.
  // ADR 0873 D12 — the offline entitlement mode rides along for the same reason.
  return FRONTEND_FEATURES.flatMap((f) => f.routes.map((r) => ({
    ...r,
    ownerFeatureId: f.id,
    ...(f.offline?.entitlement ? { ownerOfflineEntitlement: f.offline.entitlement } : {}),
  })));
}

/** ADR 0630 — the first feature-declared public page whose matcher accepts
 *  `pathname`, in registry order, with its owner; undefined when none does. */
export function findFeaturePublicRoute(
  pathname: string,
  features: readonly Pick<FrontendFeature, 'id' | 'publicRoutes'>[] = FRONTEND_FEATURES,
): (FeaturePublicRoute & { featureId: string }) | undefined {
  for (const f of features) {
    const r = (f.publicRoutes ?? []).find((x) => x.match(pathname));
    if (r) return { ...r, featureId: f.id };
  }
  return undefined;
}

/** Core-shrink S8 — every composed feature's global overlays, in registry order. */
export function featureGlobalOverlays(): Array<GlobalOverlay & { featureId: string }> {
  return FRONTEND_FEATURES.flatMap((f) => (f.globalOverlays ?? []).map((o) => ({ ...o, featureId: f.id })));
}

/** ADR 0889 — the agent-workspace tabs contributed by the composed features, with their owner. */
/** ADR 1090 — every feature's project tabs, stamped with the feature, in display order. */
export function featureProjectTabs(): Array<ProjectTab & { featureId: string }> {
  return FRONTEND_FEATURES.flatMap((f) => (f.projectTabs ?? []).map((t) => ({ ...t, featureId: f.id })))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.key.localeCompare(b.key));
}

/** ADR 1109 D5 — every composed feature's action-needed notification types. */
export function featureActionNeededTypes(): ReadonlySet<string> {
  return new Set(FRONTEND_FEATURES.flatMap((f) => f.actionNeededTypes ?? []));
}

export function featureAgentWorkspaceTabs(): Array<AgentWorkspaceTab & { featureId: string }> {
  return FRONTEND_FEATURES.flatMap((f) => (f.agentWorkspaceTabs ?? []).map((t) => ({ ...t, featureId: f.id })));
}

/** ADR 0873 D14 — whether any feature may queue writes offline. */
export function anyWriteQueue(): boolean {
  return FRONTEND_FEATURES.some((f) => f.offline?.queue !== undefined);
}

/** ADR 0873 D12 — the features whose online answers `FeatureAccessProvider`
 *  records as last-known offline grants. */
export function lastKnownEntitlementFeatureIds(): string[] {
  return FRONTEND_FEATURES.filter((f) => f.offline?.entitlement === 'last-known').map((f) => f.id);
}
