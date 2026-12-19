/**
 * Tutorials frontend feature (ADR 0490) — route + nav fragment. Lives on the
 * ADMIN tier (Platform group) per product ruling 2026-07-06 — walkthroughs sit
 * with the console/documentation surfaces, not the day-to-day workspace rail.
 *
 * Core-shrink Wave 1 (ADR 1241 P5, W1d): tutorials left core as a standalone
 * feature with a `tutorials` toggle, default ON (it was always-on, the
 * access-hub precedent). The nav entry carries `featureId`, the page renders a
 * "turned off" state, and the hint hides, when the toggle resolves OFF.
 */
import { lazy } from 'react';
import { BookOpenIcon } from '../../ui/icons/index.js';
import type { FeatureRoute } from '../../chrome/featureTypes.js';
import type { FrontendFeature } from '../registry.js';

const TutorialsPage = lazy(() => import('./TutorialsPage.js').then((m) => ({ default: m.TutorialsPage })));
// ADR 0488 D7 — the contextual "Teach me this" affordance, mounted app-wide through
// the core-shrink S8 `globalOverlays` slot (App.tsx used to import it directly).
const TutorialHint = lazy(() => import('./TutorialHint.js').then((m) => ({ default: m.TutorialHint })));

const routes: FeatureRoute[] = [
  {
    path: '/tutorials',
    element: <TutorialsPage />,
    tier: 'admin', archetype: 'admin',
    nav: { group: 'Learning & support', labelKey: 'tutorialsLabel', icon: BookOpenIcon, hintKey: 'tutorialsHint', order: 88, featureId: 'tutorials' },
  },
  {
    path: '/tutorials/:tutorialId',
    element: <TutorialsPage />,
    tier: 'admin', archetype: 'admin',
  },
];

export const tutorialsFeature: FrontendFeature = {
  id: 'tutorials',
  routes,
  globalOverlays: [{ id: 'tutorial-hint', render: () => <TutorialHint /> }],
};
