/**
 * Personas & Campaign Brief (ADR 0156). A toggle-gated feature-package — the
 * second layer of the Campaign Studio cluster (docs/campaign-studio-prd.md).
 * Owns the `Persona` (content-targeting archetype, distinct from a CRM contact)
 * and `CampaignBrief` entities, the brief context assembler, and the messaging
 * kernel generator (Phase 3 packs + `ctx.features['campaign-brief']` surface).
 *
 * RFC gate (ADR 0156): host-extension under /v1/host/openwop-app/campaign-brief/*,
 * composing accepted feature surfaces (brand · kb · crm). NO new RFC.
 *
 * @see docs/adr/0156-campaign-studio-personas-brief.md
 */

import { registerCampaignBriefErasure } from './erasure.js';
import type { BackendFeature } from '../types.js';
import { BRIEF_SEEDS_WORKFLOWS, COPY_BANK_WORKFLOWS, KERNEL_WORKFLOWS, MARKET_INTEL_WORKFLOWS } from './intelWorkflows.js';
import { registerWorkflowsFeature } from '../../host/workflowFeatureGate.js';
import { registerCampaignBriefRoutes } from './routes.js';
import { registerCampaignBriefAgentTools } from './agentTools.js';
import { buildCampaignBriefSurface } from './surface.js';
import { onKnowledgeDocumentChanged } from '../../host/knowledgeLifecycle.js';
import { markKernelsStaleForDoc } from './briefService.js';
import { getNotificationEmitter } from '../../notifications/emitter.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportCampaignBriefData } from './dataExport.js';

export const campaignBriefFeature: BackendFeature = {
  id: 'campaign-brief',
  // ADR 1270 — the copy-bank chain, registered by the feature that owns it (ADR 1031 P2).
  chainBackedWorkflows: [...COPY_BANK_WORKFLOWS, ...BRIEF_SEEDS_WORKFLOWS],
  registerRoutes: (deps) => {
    registerFeatureDataExporter('campaign-brief', exportCampaignBriefData); // ADR 0820 §7 — read-only export, served after a plan lapse
    registerCampaignBriefErasure(); // Data A+ / ADR 0464 census wave F — tombstone the author, keep the org's rows
    // ADR 0820 §7 / G6 — this feature OWNS its chain-backed workflows (registered
    // in `features/index.ts`): every launch resolves 'campaign-brief' (toggle + plan).
    registerWorkflowsFeature([...KERNEL_WORKFLOWS, ...MARKET_INTEL_WORKFLOWS, ...COPY_BANK_WORKFLOWS, ...BRIEF_SEEDS_WORKFLOWS].map((w) => w.workflowId), 'campaign-brief');
    registerCampaignBriefRoutes(deps);
    // CFP-1 — the Campaign Brief Strategist's chat tools: reads (get-brief,
    // validate) + the two pipeline igniters (research.run → market-intel,
    // generate-kernel → the messaging-kernel workflow), sharing the routes'
    // org-scope predicate. Before this the pack allowlisted raw node typeIds
    // that project into no conversational tool, so the Strategist was toothless
    // and the flagship kernel + market-intel pipeline had no igniter (ADR 0308
    // seam; the run-starter deps ride the closure — kicktodo-creator pattern).
    registerCampaignBriefAgentTools({ storage: deps.storage, hostSuite: deps.hostSuite });
    // ADR 0351 P3 — KB-source-change → kernel staleness. A changed knowledge
    // document flags every kernel that CITES it (sourceDocIds) and notifies the
    // brief's workspace with a deep link (never a bare tab — ADR 0336).
    onKnowledgeDocumentChanged('campaign-brief', async ({ tenantId, documentId, title }) => {
      const affected = await markKernelsStaleForDoc(tenantId, documentId);
      for (const brief of affected) {
        await getNotificationEmitter().emit({
          tenantId,
          type: 'campaign.kernel-stale',
          priority: 'normal',
          title: 'Campaign core message is out of date',
          message: `The knowledge document "${title}" changed. The core message for "${brief.name}" cites it — regenerate to stay grounded.`,
          actionUrl: `/campaign-brief?brief=${encodeURIComponent(brief.id)}`,
        });
      }
    });
  },
  // The writes a run makes on a brief need the bar their routes set; reads stay at
  // membership. Rows named by id are scoped inside the surface (`mayUseOrg`).
  surface: { id: 'campaign-brief', build: buildCampaignBriefSurface, orgPolicy: { methodScopes: { setKernel: 'workspace:write', markKernelReview: 'workspace:write', persistVoc: 'workspace:write', persistAngles: 'workspace:write', persistTargeting: 'workspace:write', persistCopyBank: 'workspace:write' } } },
  requiredPacks: [
    'feature.campaign-brief.nodes',
    'vendor.openwop-app.campaign-brief.agents',
  ],
  toggleDefault: {
    id: 'campaign-brief',
    label: 'Personas & Campaign Brief',
    description:
      'Define marketing personas (buyer stage, pain points, objections) and campaign briefs that gather product, persona, brand, and channels into one workspace — then generate the messaging kernel, the shared strategic foundation every channel echoes, grounded in your knowledge base with citations. The second layer of Campaign Studio.',
    category: 'Marketing',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'campaign-brief',
  },
};
