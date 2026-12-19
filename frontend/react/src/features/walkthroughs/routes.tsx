/**
 * Guided walkthroughs frontend feature (ADR 0368 / ADR 0374) — the `/walkthroughs`
 * page (author, manage and play walkthroughs) and its nav entry.
 *
 * Core-shrink Wave 4, U14 (ADR 1241 P5; user decision 2026-12-19): the page and its
 * route moved out of the core `chrome/features.tsx` manifest into this registry
 * entry, so a distribution that leaves `walkthroughs` out ships neither. The
 * walkthrough ENGINE (player, overlay, recorder, action registry and bus in
 * `src/walkthroughs/`) stays host: tutorials and the manual-test runner drive it too.
 * Route, tier, nav group, label, icon, hint and `featureId` are unchanged; the nav
 * entry still hides while the `walkthroughs` toggle (default OFF) resolves off.
 */
import { lazy } from 'react';
import { FlagIcon } from '../../ui/icons/index.js';
import type { FeatureRoute } from '../../chrome/featureTypes.js';
import type { FrontendFeature } from '../registry.js';

const WalkthroughsPage = lazy(() => import('./WalkthroughsPage.js').then((m) => ({ default: m.WalkthroughsPage })));

const routes: FeatureRoute[] = [
  {
    path: '/walkthroughs', element: <WalkthroughsPage />, tier: 'admin', archetype: 'admin',
    nav: { group: 'Learning & support', labelKey: 'walkthroughsLabel', icon: FlagIcon, hintKey: 'walkthroughsHint', featureId: 'walkthroughs' },
  },
];

export const walkthroughsFeature: FrontendFeature = { id: 'walkthroughs', routes };
