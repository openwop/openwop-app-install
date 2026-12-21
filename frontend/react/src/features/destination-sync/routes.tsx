/**
 * Destination Sync frontend feature (ADR 0266 / CDP-D follow-up, 2026-12-19) — the
 * admin surface for destination syncs. `nav.featureId` hides the entry when the
 * `destination-sync` toggle is off; the page re-checks the toggle in-page.
 */
import { lazy } from 'react';
import { SendIcon } from '../../ui/icons/index.js';
import type { FeatureRoute } from '../../chrome/featureTypes.js';
import type { FrontendFeature } from '../registry.js';

const DestinationSyncPage = lazy(() => import('./DestinationSyncPage.js').then((m) => ({ default: m.DestinationSyncPage })));

const routes: FeatureRoute[] = [
  {
    path: '/destination-sync',
    element: <DestinationSyncPage />,
    tier: 'workspace', archetype: 'standard-index',
    nav: {
      group: 'Customer Data Platform',
      labelKey: 'destinationSyncLabel',
      icon: SendIcon,
      hintKey: 'destinationSyncHint',
      featureId: 'destination-sync',
    },
  },
];

export const destinationSyncFeature: FrontendFeature = { id: 'destination-sync', routes };
