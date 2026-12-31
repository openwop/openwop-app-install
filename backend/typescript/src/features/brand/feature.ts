/**
 * Brand (ADR 0155 voice facet + ADR 0170 identity facet). **Always-on / core** —
 * graduated from its OFF toggle by ADR 0170 (the ADR 0010/0024/0134 recipe: drop
 * `toggleDefault`, keep RBAC), because the app's OWN white-label identity is a
 * brand (`brand:host-app`) and the app cannot have its identity behind a toggle.
 * Owns the `Brand` entity: the voice facet (tone, formality, approved/banned
 * phrases, positioning, per-channel rules + compliance scorer) AND the identity
 * facet (logo/colors/typography/theme), plus node/agent packs + a
 * `ctx.features.brand` surface.
 *
 * No parallel architecture: brand governance maps onto `accessControl` (RFC 0049),
 * not a second ACL; the Brand Steward agent drives it through the ONE chat (ADR
 * 0058), never a bespoke panel. Graduation removes ONLY the feature-toggle gate —
 * every route keeps its `workspace:*` RBAC + governance authority (see routes.ts).
 *
 * RFC gate: host-extension under /v1/host/openwop-app/brand/*, composing accepted
 * feature surfaces. NO new RFC.
 *
 * @see docs/adr/0155-campaign-studio-brand-guardrails.md
 * @see docs/adr/0170-brand-identity-app-and-marketing-consolidation.md
 */

import type { BackendFeature } from '../types.js';
import { registerBrandRoutes, requireGovernanceAuthority } from './routes.js';
import { registerReleaseBrands } from '../../host/siteLookRelease.js';
import { registerBrandAgentTools } from './agentTools.js';
import { setAdsComplianceChecker } from '../../host/adsAdapter.js';
import { buildAdsComplianceChecker } from './brandService.js';
import { buildBrandSurface } from './surface.js';
import { registerBrandErasure } from './erasure.js';
import { registerBrandPlaybookContent } from './playbookContent.js';
import { registerBrandClientSetupCheck } from './clientSetupCheck.js';
import { registerOrgBrandDirectory } from '../../host/orgBrandDirectory.js';
import { createBrand, getBrand, listBrands } from './brandService.js';
import { exportBrandData } from './exportData.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';

export const brandFeature: BackendFeature = {
  id: 'brand',
  registerRoutes: (deps) => {
    registerFeatureDataExporter('brand', exportBrandData); // ADR 1227 P5
    registerBrandPlaybookContent(); // ADR 0959 D5 — this feature owns its playbook content kind
    registerBrandRoutes(deps);
    registerReleaseBrands({ get: getBrand, create: createBrand, mayEdit: requireGovernanceAuthority }); // ADR 1366 — a release that restyles a site obeys the brand's lock
    // ADR 1278 (PLT-01) — this feature's area of the client guided setup.
    registerBrandClientSetupCheck();
    // ADR 1285 — the org's brands for the knowledge base's brand tags, without kb importing brand.
    registerOrgBrandDirectory(async (tenantId, orgId) => (await listBrands(tenantId, orgId)).map((b) => ({ brandId: b.id, name: b.name, archived: b.status === 'archived' })));
    // CFP-1 — the Brand Steward's three READ chat tools (list-brands,
    // resolve-voice, compliance-check), sharing the brand routes' org-scope
    // predicate. Before this the pack allowlisted raw node typeIds that project
    // into no conversational tool, so the Steward was toothless (ADR 0308 seam).
    registerBrandAgentTools();
    // ADR 0891 D8 — the person fields brand holds (creator, editors, audit actor,
    // font attestation) are erased in place; the brands themselves are org config.
    registerBrandErasure();
    // ADR 0354 P1 — brand-compliance enforcement at the ads-dispatch edge. The
    // brief→brand resolution composes campaign-brief lazily (no static cycle).
    setAdsComplianceChecker(buildAdsComplianceChecker(async (tenantId, briefId) => {
      const { getBrief } = await import('../campaign-brief/briefService.js');
      const brief = await getBrief(tenantId, briefId);
      return brief?.brandId;
    }));
  },
  surface: { id: 'brand', build: buildBrandSurface },
  requiredPacks: [
    'feature.brand.nodes',
    'vendor.openwop-app.brand.agents',
  ],
  // ADR 0170: NO `toggleDefault` — brand is always-on/core (like cms/connections
  // per ADR 0027 / ADR 0024 §Correction). RBAC stays enforced in routes.ts.
};
