/**
 * Recommendations (ADR 0273 / MERCH-A) — a feature-package that COMPOSES the
 * commerce catalog + the priority-matrix scoring engine + CRM segments + the
 * shared bucketing primitive to produce full-funnel product recommendations
 * (upsell/cross-sell/FBT). Toggle OFF ⇒ zero behavior change. Depends on commerce
 * (no catalog ⇒ no recs — a genuine hard dep, disable-lock); recommends CRM (only
 * needed for segment targeting, which degrades gracefully). Host-extension — no RFC.
 *
 * @see docs/adr/0273-merch-a-recommendations-upsell-crosssell.md
 */
import type { BackendFeature } from '../types.js';
import { registerRecommendationsRoutes } from './routes.js';
import { buildRecommendationsSurface } from './surface.js';
import { registerRecommendationsAgentTools } from './agentTools.js';
import { startRecoAffinitySweep } from './affinityRebuild.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportRecommendationsData } from './recommendationsService.js';

export const recommendationsFeature: BackendFeature = {
  id: 'recommendations',
  registerRoutes: (deps) => {
    registerFeatureDataExporter('recommendations', exportRecommendationsData); // ADR 1227 P5 — read-only workspace export
    registerRecommendationsRoutes(deps);
    // CFP-1 — the Merchandiser's conversational tools (chat-first port).
    registerRecommendationsAgentTools();
    startRecoAffinitySweep();
  },
  // ADR 1025 D3 — the write needs workspace:write (the ADR 0832 floor is membership only).
  surface: { id: 'recommendations', build: buildRecommendationsSurface, orgPolicy: { methodScopes: { upsertPlacement: 'workspace:write' } } },
  toggleDefault: {
    id: 'recommendations',
    label: 'Recommendations',
    description: 'Product recommendations + upsell/cross-sell + frequently-bought-together (MERCH-A).',
    category: 'Commerce',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'recommendations',
  },
  requiredPacks: [
    'feature.recommendations.nodes',
    'vendor.openwop-app.recommendations.agents',
  ],
  dependsOn: ['commerce'],
  // Frequently-bought-together reranking pulls the Priority Matrix weights (imports
  // `../priority-matrix`); CRM enriches the audience — both advisory.
  recommends: ['crm', 'priority-matrix'],
};
