/**
 * Discovery (ADR 0275 / MERCH-C) — faceted product search + collections + pin/boost/
 * bury merchandising rules, COMPOSING commerce `listProductsPage` + the shared bucketing
 * primitive (holdout). Toggle OFF ⇒ zero behavior change. Depends on commerce (no
 * catalog ⇒ nothing to search/curate). Host-extension — no RFC.
 *
 * @see docs/adr/0275-merch-c-discovery-search-collections-merch-rules.md
 */
import type { BackendFeature } from '../types.js';
import { registerDiscoveryRoutes } from './routes.js';
import { buildDiscoverySurface } from './surface.js';
import { registerDiscoveryAgentTools } from './agentTools.js';
import { onProductDeleted } from '../commerce/productLifecycleSeam.js';
import { pruneProductRefs, exportDiscoveryConfig } from './discoveryService.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { startEmbeddingRefreshSweep, registerProductEmbeddingCleanup } from './productEmbeddingIndex.js';

export const discoveryFeature: BackendFeature = {
  id: 'discovery',
  registerRoutes: (deps) => {
    registerFeatureDataExporter('discovery', exportDiscoveryConfig); // ADR 1227 P5
    registerDiscoveryRoutes(deps);
    // CFP-1 — the Discovery Curator's conversational tools (chat-first port).
    registerDiscoveryAgentTools();
    // RI-4 (grade-data) — drop pins + manual-collection refs when a product is
    // deleted (keyed + idempotent registration; safe regardless of toggle state:
    // only ever touches this feature's own soft-reference rows).
    onProductDeleted('discovery', async ({ tenantId, orgId, productId }) => {
      await pruneProductRefs(tenantId, orgId, productId);
    });
    // GEN-W3-5 (grade-data, ADR 1184) — and the product's vector, in its own slot.
    registerProductEmbeddingCleanup();
    // ADR 1110 P3 — re-embed catalogs too large to rebuild inside a search request.
    startEmbeddingRefreshSweep();
  },
  // ADR 1025 D3 — writes need workspace:write (the ADR 0832 floor is membership only).
  surface: { id: 'discovery', build: buildDiscoverySurface, orgPolicy: { methodScopes: { createCollection: 'workspace:write', createMerchRule: 'workspace:write' } } },
  toggleDefault: {
    id: 'discovery',
    label: 'Discovery',
    description: 'Faceted product search + collections + merchandising rules (MERCH-C).',
    category: 'Commerce',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'discovery',
  },
  requiredPacks: [
    'feature.discovery.nodes',
    'vendor.openwop-app.discovery.agents',
  ],
  dependsOn: ['commerce'],
};
