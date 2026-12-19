/**
 * Heartbeat settings frontend feature (ADR 0318) — the superadmin control over the
 * autonomous work loop. Core-shrink W1b (ADR 1241): moved out of the core
 * `chrome/features.tsx` manifest into the non-sellable `operator-console` grouping,
 * so a distribution that leaves the grouping out ships none of it. The nav entry is
 * superadmin-only AND gated on the `heartbeat-admin` toggle (`nav.featureId`).
 */
import { lazy } from 'react';
import { ActivityIcon } from '../../ui/icons/index.js';
import type { FeatureRoute } from '../../chrome/featureTypes.js';
import type { FrontendFeature } from '../registry.js';

const HeartbeatSettingsPage = lazy(() => import('./HeartbeatSettingsPage.js').then((m) => ({ default: m.HeartbeatSettingsPage })));

const routes: FeatureRoute[] = [
  {
    path: '/heartbeat-settings', element: <HeartbeatSettingsPage />, tier: 'admin', archetype: 'admin', chrome: 'narrow',
    nav: { group: 'AI & automation', labelKey: 'heartbeatLabel', icon: ActivityIcon, hintKey: 'heartbeatHint', order: 95, superadminOnly: true, featureId: 'heartbeat-admin' },
  },
];

export const heartbeatAdminFeature: FrontendFeature = { id: 'heartbeat-admin', routes };
