/**
 * Funnels frontend feature (ADR 0294 / Funnel A) — route + nav fragment.
 * Appended to FRONTEND_FEATURES; nav gated by `featureId: 'funnels'`.
 */
import { lazy } from 'react';

// ADR 0378 P4 — the funnels walkthrough action pack, lazy chunk + boot-eager trigger.
void import('./walkthroughActions.js').then((m) => m.registerFunnelsWalkthroughActions());
import { ListOrderedIcon } from '../../ui/icons/index.js';
import type { FeatureRoute } from '../../chrome/featureTypes.js';
import type { FrontendFeature } from '../registry.js';
import { matchFunnelView } from './viewer/viewRoute.js';

const FunnelsPage = lazy(() => import('./FunnelsPage.js').then((m) => ({ default: m.FunnelsPage })));
const FunnelDetailPage = lazy(() => import('./FunnelDetailPage.js').then((m) => ({ default: m.FunnelDetailPage })));
// ADR 0339 — the visitor-facing funnel viewer at `/fn/:orgId/:slug`. Declared through the ADR 0630 `publicRoutes`
// seam (core-shrink S8) so App.tsx never imports it.
const FunnelViewerPage = lazy(() => import('./viewer/FunnelViewerPage.js').then((mm) => ({ default: mm.FunnelViewerPage })));

const routes: FeatureRoute[] = [
  {
    path: '/funnels',
    element: <FunnelsPage />,
    tier: 'workspace', archetype: 'standard-index',
    nav: { group: 'Marketing', labelKey: 'funnelsLabel', icon: ListOrderedIcon, hintKey: 'funnelsHint', order: 63, featureId: 'funnels' },
  },
  // ADR 0522 — the step editor / analytics / experiments live at the funnel's
  // OWN URL (§4.5 rule 12), not stacked under the table behind `?funnel=`.
  { path: '/funnels/:funnelId', element: <FunnelDetailPage />, tier: 'workspace', archetype: 'detail' },
];

export const funnelsFeature: FrontendFeature = {
  id: 'funnels',
  routes,
  publicRoutes: [{
    match: (p) => matchFunnelView(p) !== null,
    render: ({ pathname }) => {
      const v = matchFunnelView(pathname)!;
      return <FunnelViewerPage key={`${v.orgId}/${v.slug}`} orgId={v.orgId} slug={v.slug} />;
    },
  }],
};
