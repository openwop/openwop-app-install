/**
 * Custom-domains frontend feature (ADR 0295 / FNL-UX-3) — route + nav fragment.
 * Nav gated by `featureId: 'custom-domains'`.
 */
import { lazy } from 'react';
import { GlobeIcon } from '../../ui/icons/index.js';
import type { FeatureRoute } from '../../chrome/featureTypes.js';
import type { FrontendFeature } from '../registry.js';

const DomainsPage = lazy(() => import('./DomainsPage.js').then((m) => ({ default: m.DomainsPage })));

const SiteStylesPage = lazy(() => import('./SiteStylesPage.js').then((m) => ({ default: m.SiteStylesPage })));

const routes: FeatureRoute[] = [
  // ADR 1377 item 8 — reached from the CMS page's header. Its read route asks `workspace:read`.
  { path: '/cms/styles', element: <SiteStylesPage />, tier: 'admin', archetype: 'admin', opensFor: 'workspace:read' },
  {
    path: '/domains',
    element: <DomainsPage />,
    // Admin tier (product ruling 2026-07-06): domain wiring is operator
    // infrastructure, not a day-to-day workspace surface.
    tier: 'admin', archetype: 'admin',
    nav: { group: 'Deployment & customization', labelKey: 'customDomainsLabel', icon: GlobeIcon, hintKey: 'customDomainsHint', order: 64, featureId: 'custom-domains' },
  },
];

export const customDomainsFeature: FrontendFeature = { id: 'custom-domains', routes };
