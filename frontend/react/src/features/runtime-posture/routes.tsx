/**
 * Runtime posture frontend feature (ADR 0742) — the superadmin view of the Cloud Run
 * posture (warm / cold), read live; change requests are audited and applied by an
 * operator. Core-shrink W1b (ADR 1241): moved out of the core `chrome/features.tsx`
 * manifest into the non-sellable `operator-console` grouping, so a distribution that
 * leaves the grouping out ships none of it. The nav entry is superadmin-only AND
 * gated on the `runtime-posture` toggle (`nav.featureId`).
 */
import { lazy } from 'react';
import { ActivityIcon } from '../../ui/icons/index.js';
import type { FeatureRoute } from '../../chrome/featureTypes.js';
import type { FrontendFeature } from '../registry.js';

const RuntimePosturePage = lazy(() => import('./RuntimePosturePage.js').then((m) => ({ default: m.RuntimePosturePage })));

const routes: FeatureRoute[] = [
  {
    path: '/runtime-posture', element: <RuntimePosturePage />, tier: 'admin', archetype: 'admin', chrome: 'narrow',
    nav: { group: 'Deployment & customization', labelKey: 'runtimePostureLabel', icon: ActivityIcon, hintKey: 'runtimePostureHint', order: 61, superadminOnly: true, featureId: 'runtime-posture' },
  },
];

export const runtimePostureFeature: FrontendFeature = { id: 'runtime-posture', routes };
