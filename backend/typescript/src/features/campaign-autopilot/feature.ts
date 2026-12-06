/**
 * Campaign autopilot (ADR 0961) — a brief becomes a running campaign as one
 * visible workflow of stage sub-chains. P0: the package, the toggle, the launch
 * and preflight routes, the preflight surface, and the chain-backed spine
 * `campaign-studio.autopilot` (preflight → start the drafting stage: the existing
 * campaign spine as its own campaign run, drafts only, no external effect).
 * Host extension, no RFC, nothing advertised.
 *
 * @see docs/adr/0961-brief-to-launch-autopilot.md
 */
import type { BackendFeature } from '../types.js';
import { registerChainBackedWorkflow } from '../../host/chainBackedWorkflows.js';
import { AUTOPILOT_CHAIN_ID, AUTOPILOT_TOGGLE, LAUNCH_CHAIN_ID } from './ids.js';
import { setStageRunDeps } from './stageRun.js';
import { registerCampaignAutopilotRoutes } from './routes.js';
import { buildCampaignAutopilotSurface } from './surface.js';

export const campaignAutopilotFeature: BackendFeature = {
  id: AUTOPILOT_TOGGLE,
  // `projects` (the campaign board, ADR 0961 D6) joins when P3's card stage imports it.
  // ADR 1154 D6 — the preflight (the only code here that read a brief) moved to
  // the campaign's owner, so this package no longer imports `campaign-brief`.
  // ADR 0439: a lock follows a real import, so the brief is advisory, as it is
  // for `campaign-orchestration` itself. A campaign with no brief is still
  // refused (`brief_missing`).
  dependsOn: ['campaign-orchestration'],
  recommends: ['campaign-brief'],
  registerRoutes: (deps) => {
    registerChainBackedWorkflow(AUTOPILOT_CHAIN_ID, { featureId: AUTOPILOT_TOGGLE });
    // ADR 1154 D8 — the launch run (check → turn on ads → mark active).
    registerChainBackedWorkflow(LAUNCH_CHAIN_ID, { featureId: AUTOPILOT_TOGGLE });
    setStageRunDeps({ storage: deps.storage, hostSuite: deps.hostSuite });
    registerCampaignAutopilotRoutes(deps);
  },
  surface: { id: AUTOPILOT_TOGGLE, build: buildCampaignAutopilotSurface },
  requiredPacks: ['feature.campaign-autopilot.nodes'],
  toggleDefault: {
    id: AUTOPILOT_TOGGLE,
    label: 'Campaign autopilot',
    description:
      'Turn a brief into a running campaign as one visible workflow. A preflight checks what the campaign still needs, then the campaign is drafted stage by stage, with as much human review as you choose.',
    category: 'Marketing',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'campaign-autopilot',
  },
};
