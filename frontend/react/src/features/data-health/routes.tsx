/**
 * Data Health frontend feature (ADR 1167) — the superadmin view of how this
 * install's data layer stands (the same report `scripts/doctor.mjs` prints), and
 * the data catalog (ADR 1169 P3: every store, its owner, keying, personal data,
 * erasure route and retention). Core-shrink Wave 4 (ADR 1241 U8): the two routes
 * moved out of the core `chrome/features.tsx` manifest into this entry, so a
 * distribution that leaves the non-sellable `operator-console` grouping out ships
 * neither page. The pages stay in `settings/`; only this entry reaches them.
 *
 * No `nav.featureId`: data-health has no toggle (always-on where it ships), so its
 * nav entries are gated by `superadminOnly` alone, exactly as before the move.
 */
import { lazy } from 'react';
import { ClockIcon, DatabaseIcon, ListIcon } from '../../ui/icons/index.js';
import type { FeatureRoute } from '../../chrome/featureTypes.js';
import type { FrontendFeature } from '../registry.js';

const DataHealthPage = lazy(() => import('../../settings/DataHealthPage.js').then((m) => ({ default: m.DataHealthPage })));
const DataCatalogPage = lazy(() => import('../../settings/DataCatalogPage.js').then((m) => ({ default: m.DataCatalogPage })));
const DataRetentionPage = lazy(() => import('../../settings/DataRetentionPage.js').then((m) => ({ default: m.DataRetentionPage })));

const routes: FeatureRoute[] = [
  {
    // Read-only except the audited pause switch on background data conversions.
    path: '/data-health', element: <DataHealthPage />, tier: 'admin', archetype: 'admin', chrome: 'narrow',
    nav: { group: 'Deployment & customization', labelKey: 'dataHealthLabel', icon: DatabaseIcon, hintKey: 'dataHealthHint', order: 62, superadminOnly: true },
  },
  {
    // Read-only.
    path: '/data-catalog', element: <DataCatalogPage />, tier: 'admin', archetype: 'admin', chrome: 'default',
    nav: { group: 'Deployment & customization', labelKey: 'dataCatalogLabel', icon: ListIcon, hintKey: 'dataCatalogHint', order: 63, superadminOnly: true },
  },
  {
    // ADR 1221 D6 / P5: confirm, revoke, pause and keep; each action is audited by the backend.
    path: '/data-retention', element: <DataRetentionPage />, tier: 'admin', archetype: 'admin', chrome: 'default',
    nav: { group: 'Deployment & customization', labelKey: 'dataRetentionLabel', icon: ClockIcon, hintKey: 'dataRetentionHint', order: 64, superadminOnly: true },
  },
];

export const dataHealthFeature: FrontendFeature = { id: 'data-health', routes };
