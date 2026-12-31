/**
 * Tutorials frontend feature (ADR 0490) — route + nav fragment. Lives on the
 * WORKSPACE tier, in the main menu's Workspace group just above Settings (user
 * direction 2026-12-26, with the per-page Campaign Studio tutorials): learners
 * are everyone, and the admin menu is shown only to admins. It was on the admin
 * tier ("Learning & support") from the 2026-07-06 ruling until then.
 *
 * Core-shrink Wave 1 (ADR 1241 P5, W1d): tutorials left core as a standalone
 * feature with a `tutorials` toggle, default ON (it was always-on, the
 * access-hub precedent). The nav entry carries `featureId`, the page renders a
 * "turned off" state, and the hint hides, when the toggle resolves OFF.
 *
 * ADR 1378 D4: these two routes stay admin tier. An adopter distribution that
 * wants every member to read mounts `<TutorialsPage />` on its own route and
 * names it in its tutorials config (`adopterTutorials.ts`); the page's links
 * follow that config instead of assuming `/tutorials`.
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
    tier: 'workspace', archetype: 'standard-index',
    nav: { group: 'Workspace', labelKey: 'tutorialsLabel', icon: BookOpenIcon, hintKey: 'tutorialsHint', order: 90, featureId: 'tutorials' },
  },
  {
    path: '/tutorials/:tutorialId',
    element: <TutorialsPage />,
    parentPath: '/tutorials',
    tier: 'workspace', archetype: 'detail',
  },
];

export const tutorialsFeature: FrontendFeature = {
  id: 'tutorials',
  routes,
  globalOverlays: [{ id: 'tutorial-hint', render: () => <TutorialHint /> }],
};
