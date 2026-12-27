/**
 * Campaign Studio console (ADR 0200 Phase 2) — route + nav fragment.
 *
 * One workspace destination (`/campaign-studio`) for the Campaign Studio chain: the
 * guided home (ADR 1154; its tabs were retired in P6 step 3). The page PROJECTS its
 * Library from the FEATURES manifest, so this module stays tiny: a lazy page + a
 * single nav entry, gated on the `campaigns` toggle (bucket `tenant`). The toggle
 * is the MENU LAYOUT only (ADR 1154 D9 correction, 2026-12-22): OFF ⇒ each
 * campaign page keeps its own Marketing entry; ON ⇒ they collapse into this one,
 * which shows only while at least one of them is on. The campaign page itself is
 * always the guided flow either way.
 *
 * IMPORTANT: do NOT import `FEATURES` here — `routes.tsx` is evaluated while the
 * manifest is still being composed, so a static import would cycle. The page reads
 * the manifest at render time via its lazy import (the ModelsHubPage precedent).
 */
import { lazy } from 'react';
import { MegaphoneIcon } from '../../ui/icons/index.js';
import type { FeatureRoute } from '../../chrome/featureTypes.js';
import type { FrontendFeature } from '../registry.js';

const CampaignStudioHubPage = lazy(() =>
  import('./CampaignStudioHubPage.js').then((m) => ({ default: m.CampaignStudioHubPage })),
);

const routes: FeatureRoute[] = [
  {
    path: '/campaign-studio',
    element: <CampaignStudioHubPage />,
    tier: 'workspace', archetype: 'standard-index',
    nav: {
      group: 'Marketing',
      labelKey: 'campaignStudioLabel',
      icon: MegaphoneIcon,
      hintKey: 'campaignStudioHint',
      order: 25,
      featureId: 'campaigns',
      // ADR 1154 D9 (correction 2026-12-22): only while some campaign page is
      // on, so a workspace with none on gets no entry onto an empty home.
      requiresHubMember: 'campaigns',
    },
  },
];

export const campaignsFeature: FrontendFeature = { id: 'campaigns', routes };
