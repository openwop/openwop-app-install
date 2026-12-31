/**
 * ADR 1031 P2 — the reader for feature declarations that only LAZY surfaces use:
 * dashboard tiles (`dashboard/allTiles.ts`), review renderers
 * (`chat/reviews/reviewArtifactRenderers.tsx`), review-card sections
 * (`chat/reviews/ReviewCard.tsx`), portal sections (`features/collab/CollabPages.tsx`),
 * org-members sections (`orgs/MembersPanel.tsx`),
 * chat run-header workflow names
 * (`chat/hooks/chatSession/useTurnTransport.ts`), Keys page cards, providers and
 * card-owned ref prefixes (`byok/KeysPage.tsx`), agent Instructions- and Overview-tab panels (`agents/AgentWorkspacePage.tsx`),
 * chat-header actions (`chat/ChatHeaderFeatureActions.tsx`), (core-shrink W2c)
 * project tabs (`features/projects/ProjectDetailPage.tsx`), "Record as decision"
 * recorders (`chat/decisions/useRecordDecision.tsx`) and channel members-pane panels
 * (`chat/conversations/MembersPane.tsx`), and (core-shrink W2) chat mounts
 * (`chat/ChatFeatureMounts.tsx`) and My Profile tabs (`features/profiles/ProfilePage.tsx`),
 * and next steps on a finished run (`chat/RunResultActions.tsx`).
 *
 * A feature declares them on `FrontendFeature.lazyExtensions`
 * (`() => import('./extensions.js').then((m) => m.extensions)`), so its entry-chunk cost is that one line;
 * the declarations, their lazy wrappers and their matchers load with the surfaces
 * that read them. This module is imported only by those (lazy) surfaces, and its
 * top-level await resolves every composed feature's extension chunk once, before
 * any of them evaluates, so the accessors below stay synchronous. The registry
 * starts those fetches right after the first paint, so the await normally finds
 * them loaded. A chunk that fails to load contributes nothing: no renderer, no
 * section, no name (the host default), no prefix (the ref stays listed).
 *
 * The sync `FrontendFeature.dashboardTiles` / `reviewArtifactRenderers` fields
 * (ADR 1031 P1) still work and come first, in registry order.
 */
import { i18n } from '../i18n/index.js';
import {
  applyFeatureNavMessages,
  FRONTEND_FEATURES,
  type AgentInstructionsPanel,
  type FeatureChannelMemberPanel,
  type FeatureChatDecisionRecorder,
  type AgentOverviewPanel,
  type FeatureChatHeaderAction,
  type FeatureChatMount,
  type FeatureKeysPageCard,
  type FeatureKeysPageProvider,
  type FeatureLazyExtensions,
  type FeatureOrgMemberSection,
  type FeaturePortalSection,
  type FeatureProfileTab,
  type FeatureApprovalArtifactEditor,
  type FeatureReviewArtifactRenderer,
  type FeatureSharedCanvasViewer,
  type FeatureReviewCardSection,
  type FeatureRunResultAction,
  type FrontendFeature,
  type ProjectTab,
} from './registry.js';
import type { DashboardTileDef } from './dashboard/tileTypes.js';

/** Each feature with its loaded lazy declarations, in registry order. */
export async function loadFeatureExtensions(
  features: readonly FrontendFeature[] = FRONTEND_FEATURES,
): Promise<Array<{ feature: FrontendFeature; ext: FeatureLazyExtensions }>> {
  return Promise.all(features.map(async (feature) => ({
    feature,
    ext: feature.lazyExtensions ? await feature.lazyExtensions().catch((): FeatureLazyExtensions => ({})) : {},
  })));
}

const LOADED = await loadFeatureExtensions();

// Lazy nav copy (ADR 1031 P2): merged into `nav` exactly as the eager `navMessages`
// are (same prefix rule, no overwrite), before any surface that imports this module
// renders — the admin rail imports it for that reason.
applyFeatureNavMessages(
  LOADED.map(({ feature, ext }) => ({ id: feature.id, ...(ext.navMessages ? { navMessages: ext.navMessages } : {}) })),
  (locale, messages) => i18n.addResourceBundle(locale, 'nav', messages, true, false),
);

/** ADR 1031 — dashboard tiles, appended to the host's by `dashboard/allTiles.ts`. */
export function featureDashboardTiles(): DashboardTileDef[] {
  return LOADED.flatMap(({ feature, ext }) => [...(feature.dashboardTiles ?? []), ...(ext.dashboardTiles ?? [])]);
}

/** ADR 1031 — review renderers; the ADR 0459 registry registers them on first lookup. */
export function featureReviewArtifactRenderers(): FeatureReviewArtifactRenderer[] {
  return LOADED.flatMap(({ feature, ext }) => [...(feature.reviewArtifactRenderers ?? []), ...(ext.reviewArtifactRenderers ?? [])]);
}

/** Issue 7222 — the editors a gate's draft can be changed with, in registry order. */
export function featureApprovalArtifactEditors(): FeatureApprovalArtifactEditor[] {
  return LOADED.flatMap(({ ext }) => [...(ext.approvalArtifactEditors ?? [])]);
}

/** ADR 1380 — the public viewers of shareable canvas types, for `sharing/SharedCanvasView`. */
export function featureSharedCanvasViewers(): FeatureSharedCanvasViewer[] {
  return LOADED.flatMap(({ ext }) => [...(ext.sharedCanvasViewers ?? [])]);
}

/** ADR 1031 P2 — review-card sections, rendered after the host's own. */
export function featureReviewCardSections(): FeatureReviewCardSection[] {
  return LOADED.flatMap(({ ext }) => [...(ext.reviewCardSections ?? [])]);
}

/** ADR 1099 D10 — portal sections, for `collab/CollabGrantPage`. A duplicate
 *  (kind, id) keeps the first registration, in registry order. */
export function featurePortalSections(): FeaturePortalSection[] {
  const seen = new Set<string>();
  return LOADED.flatMap(({ ext }) => [...(ext.portalSections ?? [])]).filter((s) => {
    const key = `${s.kind}\u0000${s.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Core-shrink Wave 1 (ADR 1241) — org-members sections, for `orgs/MembersPanel`,
 *  in registry order. A feature left out of the build contributes none. */
export function featureOrgMemberSections(): FeatureOrgMemberSection[] {
  return LOADED.flatMap(({ ext }) => [...(ext.orgMemberSections ?? [])]);
}

/** ADR 1031 P2 — a feature's display name for `workflowId` in `lng`, falling back
 *  to its `en` name (as the catalog lookup falls back to `en`); '' when none. */
export function featureWorkflowName(workflowId: string, lng: string): string {
  for (const { ext } of LOADED) {
    const n = ext.chatWorkflowNames?.[lng]?.[workflowId] ?? ext.chatWorkflowNames?.en?.[workflowId];
    if (n) return n;
  }
  return '';
}

/** ADR 1031 — what each feature adds to the Keys page: the ref prefixes its card owns,
 *  its cards and its providers, with their owner. `loaded` is a test seam. */
export function featureKeysPageParts(
  loaded: ReadonlyArray<{ feature: Pick<FrontendFeature, 'id'>; ext: FeatureLazyExtensions }> = LOADED,
): FeatureKeysPageParts[] {
  return loaded.map(({ feature, ext }) => ({
    featureId: feature.id,
    ownedPrefixes: ext.cardOwnedCredentialRefPrefixes ?? [],
    cards: ext.keysPageCards ?? [],
    providers: ext.keysPageProviders ?? [],
  })).filter((p) => p.ownedPrefixes.length + p.cards.length + p.providers.length > 0);
}
export interface FeatureKeysPageParts {
  featureId: string;
  ownedPrefixes: readonly string[];
  cards: readonly FeatureKeysPageCard[];
  providers: readonly FeatureKeysPageProvider[];
}

/** Core-shrink Wave 1 (ADR 1241) — the agent Instructions-tab panels, with their owner,
 *  in registry order. `loaded` is a test seam (`loadFeatureExtensions(features)`). */
export function featureAgentInstructionsPanels(
  loaded: ReadonlyArray<{ feature: Pick<FrontendFeature, 'id'>; ext: FeatureLazyExtensions }> = LOADED,
): Array<AgentInstructionsPanel & { featureId: string }> {
  return loaded.flatMap(({ feature, ext }) => (ext.agentInstructionsPanels ?? []).map((p) => ({ ...p, featureId: feature.id })));
}

/** Core-shrink Wave 2 (ADR 1241) — the agent Overview-tab panels, with their owner,
 *  in registry order. `loaded` is a test seam (`loadFeatureExtensions(features)`). */
export function featureAgentOverviewPanels(
  loaded: ReadonlyArray<{ feature: Pick<FrontendFeature, 'id'>; ext: FeatureLazyExtensions }> = LOADED,
): Array<AgentOverviewPanel & { featureId: string }> {
  return loaded.flatMap(({ feature, ext }) => (ext.agentOverviewPanels ?? []).map((p) => ({ ...p, featureId: feature.id })));
}

/** Core-shrink Wave 1 (ADR 1241) — the chat-header actions, with their owner, in
 *  registry order. `loaded` is a test seam (`loadFeatureExtensions(features)`). */
export function featureChatHeaderActions(
  loaded: ReadonlyArray<{ feature: Pick<FrontendFeature, 'id'>; ext: FeatureLazyExtensions }> = LOADED,
): Array<FeatureChatHeaderAction & { featureId: string }> {
  return loaded.flatMap(({ feature, ext }) => (ext.chatHeaderActions ?? []).map((a) => ({ ...a, featureId: feature.id })));
}

/** Core-shrink W2c (ADR 1241) — the lazily declared project tabs, with their owner, in
 *  registry order. `ProjectDetailPage` merges them with the eager `projectTabs`. */
export function featureLazyProjectTabs(
  loaded: ReadonlyArray<{ feature: Pick<FrontendFeature, 'id'>; ext: FeatureLazyExtensions }> = LOADED,
): Array<ProjectTab & { featureId: string }> {
  return loaded.flatMap(({ feature, ext }) => (ext.projectTabs ?? []).map((t) => ({ ...t, featureId: feature.id })));
}

/** Core-shrink W2c (ADR 1241) — the "Record as decision" recorders, with their owner,
 *  in registry order. `loaded` is a test seam (`loadFeatureExtensions(features)`). */
export function featureChatDecisionRecorders(
  loaded: ReadonlyArray<{ feature: Pick<FrontendFeature, 'id'>; ext: FeatureLazyExtensions }> = LOADED,
): Array<FeatureChatDecisionRecorder & { featureId: string }> {
  return loaded.flatMap(({ feature, ext }) => (ext.chatDecisionRecorders ?? []).map((r) => ({ ...r, featureId: feature.id })));
}

/** Core-shrink W2c (ADR 1241) — the channel members-pane panels, with their owner, in
 *  registry order. `loaded` is a test seam (`loadFeatureExtensions(features)`). */
export function featureChannelMemberPanels(
  loaded: ReadonlyArray<{ feature: Pick<FrontendFeature, 'id'>; ext: FeatureLazyExtensions }> = LOADED,
): Array<FeatureChannelMemberPanel & { featureId: string }> {
  return loaded.flatMap(({ feature, ext }) => (ext.channelMemberPanels ?? []).map((p) => ({ ...p, featureId: feature.id })));
}

/** Core-shrink Wave 2 (ADR 1241, S8) — the My Profile tabs, with their owner, in
 *  registry order. `loaded` is a test seam (`loadFeatureExtensions(features)`). */
export function featureProfileTabs(
  loaded: ReadonlyArray<{ feature: Pick<FrontendFeature, 'id'>; ext: FeatureLazyExtensions }> = LOADED,
): Array<FeatureProfileTab & { featureId: string }> {
  return loaded.flatMap(({ feature, ext }) => (ext.profileTabs ?? []).map((t) => ({ ...t, featureId: feature.id })));
}

/** Core-shrink Wave 2 (ADR 1241) — the chat mounts, with their owner, in registry
 *  order. `loaded` is a test seam (`loadFeatureExtensions(features)`). */
export function featureChatMounts(
  loaded: ReadonlyArray<{ feature: Pick<FrontendFeature, 'id'>; ext: FeatureLazyExtensions }> = LOADED,
): Array<FeatureChatMount & { featureId: string }> {
  return loaded.flatMap(({ feature, ext }) => (ext.chatMounts ?? []).map((m) => ({ ...m, featureId: feature.id })));
}

/** Issue 5793 — next steps on a finished run's card, with their owner, in registry
 *  order. `loaded` is a test seam (`loadFeatureExtensions(features)`). */
export function featureRunResultActions(
  loaded: ReadonlyArray<{ feature: Pick<FrontendFeature, 'id'>; ext: FeatureLazyExtensions }> = LOADED,
): Array<FeatureRunResultAction & { featureId: string }> {
  return loaded.flatMap(({ feature, ext }) => (ext.runResultActions ?? []).map((a) => ({ ...a, featureId: feature.id })));
}
