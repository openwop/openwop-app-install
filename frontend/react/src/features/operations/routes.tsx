/**
 * Operations frontend feature (ADR 0395) — the superadmin Operations hub (health,
 * DLQ, outbox and the admin consoles) and its webhook-delivery panel. Core-shrink
 * Wave 4 (ADR 1241 U8): the two routes moved out of the core `chrome/features.tsx`
 * manifest into this entry, so a distribution that leaves the non-sellable
 * `operator-console` grouping out ships neither page. The nav entry stays
 * superadmin-only and gated on the `operations` toggle (`nav.featureId`); every
 * cross-tenant read and write is superadmin-gated server-side regardless (D3).
 */
import { lazy } from 'react';
import { ActivityIcon } from '../../ui/icons/index.js';
import type { FeatureRoute } from '../../chrome/featureTypes.js';
import type { FrontendFeature } from '../registry.js';

const OperationsHubPage = lazy(() => import('./OperationsHubPage.js').then((m) => ({ default: m.OperationsHubPage })));
const OperationsWebhooksPage = lazy(() => import('./OperationsWebhooksPage.js').then((m) => ({ default: m.OperationsWebhooksPage })));

const routes: FeatureRoute[] = [
  {
    path: '/operations', element: <OperationsHubPage />, tier: 'admin', archetype: 'admin',
    nav: { group: 'System operations', labelKey: 'opsHubLabel', icon: ActivityIcon, hintKey: 'opsHubHint', featureId: 'operations', superadminOnly: true },
  },
  {
    // ADR 0395 Phase A — the webhook-delivery health panel (linked from the hub).
    path: '/operations/webhooks', parentPath: '/operations', element: <OperationsWebhooksPage />, tier: 'admin', archetype: 'admin',
  },
];

export const operationsFeature: FrontendFeature = { id: 'operations', routes };
