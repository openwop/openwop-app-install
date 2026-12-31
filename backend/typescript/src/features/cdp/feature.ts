/**
 * CDP (Customer Data Platform) — the umbrella feature package (ADR 0262/0263).
 *
 * CDP-A ships the identity-resolution surface: a read-only golden-record lookup
 * (`/cdp/identity/resolve`, `ctx.features.cdp.resolveIdentity`) that composes the
 * crm-owned identifier index. The package owns NO contact store (ADR 0262 ruling
 * #1 — crm owns the customer graph); it is a read/compose + console layer.
 *
 * Ships OFF, tenant-bucketed (a CDP is a shared B2B surface). Later sub-programs
 * (CDP-B…H) extend their own owners; the `cdp` toggle gates only this package's
 * surfaces (resolve + console).
 */

import type { BackendFeature } from '../types.js';
import { registerFeatureDataPagedExporter } from '../../host/featureDataExport.js';
import { exportCdpDataPage } from './exportData.js';
import { registerDiscoveryFacet } from '../../host/discoveryFacets.js';
import { dataResidencyFacet } from './dataResidency.js';
import { registerCdpRoutes } from './routes.js';
import { registerCdpAgentTools } from './agentTools.js';
import { buildCdpSurface } from './surface.js';
import { registerCdpErasure } from './erasure.js';
import { listEventSchemas } from './eventSchemaService.js';
import { registerCustomerDataEventTypes } from '../../host/customerDataEventTypes.js';
import { cdpDemo } from './demoSeeders.js';
import { startSegmentEntryDaemon } from './segmentEntryDaemon.js';

export const cdpFeature: BackendFeature = {
  id: 'cdp',
  demo: cdpDemo, // ADR 1241 S4 — this feature's example-data seeders
  requiredPacks: ['feature.cdp.nodes'], // NP-HOLE-CDP-1; 1.1.0 = CLNP-3 masked output
  registerRoutes: (deps) => {
    registerFeatureDataPagedExporter('cdp', exportCdpDataPage); // ADR 1227 P5
    // Core-shrink S6 (ADR 1241) — discovery advertises `dataResidency` only from this registration.
    registerDiscoveryFacet('dataResidency', 'cdp', dataResidencyFacet);
    registerCdpRoutes(deps);
    registerCdpAgentTools(); // XCH-HOLE-6 (round 3) — openwop:cdp.identity.resolve (ADR 0308 seam)
    // CONS-6 — the DSAR eraser for `cdp:collected-event`, the raw ingest store
    // that TAGS ITS OWN PII at ingest and had no eraser at all. Registered
    // unconditionally: `registerRoutes` runs regardless of the toggle, and an
    // erasure obligation is not a purchased feature. A MODULE-LEVEL named
    // reference (`erasure.ts` exports the function, this calls a registrar) —
    // an inline closure re-registers as a duplicate, because
    // `registerSubjectEraser` dedupes BY REFERENCE.
    registerCdpErasure();
    // ADR 1282 (ANL-01) — the analytics event list shows these types read-only.
    registerCustomerDataEventTypes(async (tenantId) => (await listEventSchemas(tenantId)).map((r) => ({ eventType: r.eventType, version: r.version })));
  },
  // ADR 0267 / CDP-E — segment-entered trigger: diff watched-segment membership
  // and emit `crm.segment.entered` per newly-entered contact (fires bound journeys
  // via the existing HostEventBinding path — no parallel trigger source).
  // Unconditional, as it was when `src/index.ts` started it (core-shrink S7, ADR 1241).
  onStart: (ctx) => startSegmentEntryDaemon({ storage: ctx.storage }),
  surface: { id: 'cdp', build: buildCdpSurface },
  toggleDefault: {
    id: 'cdp',
    label: 'Customer Data Platform',
    description: 'Unified customer identity resolution — resolve a customer by any identifier.',
    category: 'Customer Data Platform',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'cdp',
  },
  // Consent powers purpose-propagation + consented collection across the CDP surface.
  recommends: ['consent'],
  // Core-shrink Wave 2 (ADR 1241 P5, W2d1; user decision Q15) — consent left core.
  // Collection, identity, erasure and the segment daemon import the consent store,
  // so every build that ships this feature must ship consent: without it the store
  // would compile unregistered, and it reads an unregistered toggle as OFF
  // (permissive). Build scope only: no disable-lock, no bundle pull-in.
  buildRequires: ['consent'],
};
