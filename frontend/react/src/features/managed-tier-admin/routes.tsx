/**
 * Free-tier settings frontend feature (ADR 0990) — the superadmin choice of the
 * free tier's provider and model. Core-shrink W1b (ADR 1241): moved out of the core
 * `chrome/features.tsx` manifest into the non-sellable `operator-console` grouping,
 * so a distribution that leaves the grouping out ships none of it. The nav entry is
 * superadmin-only AND gated on the `managed-tier-admin` toggle (`nav.featureId`).
 */
import { lazy } from 'react';
import { SparklesIcon } from '../../ui/icons/index.js';
import type { FeatureRoute } from '../../chrome/featureTypes.js';
import type { FrontendFeature } from '../registry.js';

const FreeTierSettingsPage = lazy(() => import('./FreeTierSettingsPage.js').then((m) => ({ default: m.FreeTierSettingsPage })));

const routes: FeatureRoute[] = [
  {
    path: '/free-tier-settings', element: <FreeTierSettingsPage />, tier: 'admin', archetype: 'admin', chrome: 'narrow',
    nav: { group: 'AI & automation', labelKey: 'freeTierLabel', icon: SparklesIcon, hintKey: 'freeTierHint', order: 96, superadminOnly: true, featureId: 'managed-tier-admin' },
  },
];

export const managedTierAdminFeature: FrontendFeature = { id: 'managed-tier-admin', routes };
