/**
 * `ctx.features['campaign-autopilot']` (ADR 0961 D7, D4).
 *
 * Binding rules: the campaign comes only from the calling run's stored tag
 * (ADR 0941 D2b), never from an argument, so a node cannot read or act on
 * another campaign by naming it. The run must have a person behind it (acting
 * user, or the member who caused it, ADR 0832 D3) holding `workspace:read`
 * (preflight) or `workspace:write` (starting a stage) on the campaign's client
 * org. An untagged or actorless run is refused.
 */
import type { BundleScope } from '../../host/inMemorySurfaces.js';
import { surfaceStr as str, surfaceOptStr as optStr, type FeatureSurface } from '../../host/featureSurfaces.js';
import { OpenwopError } from '../../types.js';
import { runPreflight } from './preflight.js';
import { resolveFeatureToggle } from '../../host/agentToolKit.js';
import { isAutopilotStage, startStageRun, taggedCampaignOf } from './stageRun.js';
import { launchPlan } from './golive.js';
import { LAUNCH_CHAIN_ID } from './ids.js';
import { updateCampaignStatus } from '../campaign-orchestration/campaignService.js';
import { stopOf } from '../campaign-orchestration/types.js';
import { listCampaignRuns } from '../campaign-orchestration/campaignRunTag.js';
import { scheduleLaunch } from './scheduledLaunch.js';

export function buildCampaignAutopilotSurface(scope: BundleScope): FeatureSurface {
  return {
    /** The preflight checklist (ADR 0961 D7). Read-only. */
    // ISS-060 — each channel's feature, for the run's own subject (ADR 1108).
    preflight: async () => ({ ...(await runPreflight(scope.tenantId, (await taggedCampaignOf(scope, 'workspace:read')).campaign, (featureId) => resolveFeatureToggle(featureId, scope))) }),
    /** Start (or resolve) a stage as its own campaign run (ADR 0961 D4). */
    startStage: async (args) => {
      const stage = str(args.stage);
      if (!isAutopilotStage(stage)) throw new OpenwopError('validation_error', `Unknown autopilot stage: ${stage}`, 400, { field: 'stage' });
      const provider = optStr(args.provider);
      const model = optStr(args.model);
      return { ...(await startStageRun(scope, { stage, ...(provider ? { provider } : {}), ...(model ? { model } : {}) })) };
    },
    /**
     * ADR 1154 D8 — the run ids of the run's campaign (both the stored and the
     * bare form), so the launch run can find what its channel runs drafted.
     */
    campaignRunIds: async () => {
      const { campaign } = await taggedCampaignOf(scope, 'workspace:read');
      const ids = new Set<string>();
      for (const row of await listCampaignRuns(scope.tenantId, campaign.id)) {
        ids.add(row.runId);
        const slash = row.runId.lastIndexOf('/');
        if (slash >= 0) ids.add(row.runId.slice(slash + 1));
      }
      return { orgId: campaign.orgId, runIds: [...ids] };
    },
    /**
     * ADR 1246 D5/D8 — set (or move) the launch time of the run's campaign, the
     * route's own `scheduleLaunch`. The campaign comes only from the run's tag,
     * and its person must hold `workspace:write` there. The scheduled launch run
     * acts for the person who set it, so only an acting user may set it: a
     * causing member is a narrowing floor, never someone a run may act for
     * (ADR 0832 D3). Go Live's checks run when it is due, not now.
     */
    scheduleLaunch: async (args) => {
      const launchAt = str(args.launchAt);
      if (!scope.actingUserId) throw new OpenwopError('forbidden_scope', 'Scheduling a launch needs a person behind the run.', 403, { reason: 'no_acting_user' });
      const { campaign } = await taggedCampaignOf(scope, 'workspace:write');
      const scheduled = await scheduleLaunch({
        tenantId: scope.tenantId, campaign, actingUserId: scope.actingUserId, launchAt,
        ...(scope.personalTenant ? { personalTenant: scope.personalTenant } : {}),
      });
      return { scheduled: { ...scheduled } };
    },
    /** ADR 1154 D8 — the launch plan of the run's campaign. Read-only. */
    launchPlan: async () => ({ ...(await launchPlan(scope.tenantId, (await taggedCampaignOf(scope, 'workspace:read')).campaign, (featureId) => resolveFeatureToggle(featureId, scope))) }),
    /**
     * ADR 1154 D8 — mark the run's campaign active. Only the launch run may
     * (a drafting stage or another chain cannot flip the lifecycle). Idempotent:
     * an active campaign is unchanged; a completed or archived one is refused, and so
     * is a paused one (someone paused it while this run was going: a launch never
     * undoes that). The refusal is decided inside the write.
     */
    markLaunched: async () => {
      const { campaign, person, sourceRun } = await taggedCampaignOf(scope, 'workspace:write');
      if (sourceRun.workflowId !== LAUNCH_CHAIN_ID) {
        throw new OpenwopError('forbidden_scope', 'Only the launch run can mark a campaign active.', 403, { reason: 'not_launch_run' });
      }
      if (campaign.status === 'active') return { status: 'active', changed: false };
      if (campaign.status === 'completed' || campaign.status === 'archived') {
        throw new OpenwopError('conflict', 'This campaign is closed.', 409, { reason: 'campaign_closed', status: campaign.status });
      }
      const next = await updateCampaignStatus(scope.tenantId, campaign.id, 'active', person, { unlessFrom: ['paused', 'completed', 'archived'] });
      if (!next) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId: campaign.id });
      if (next.status !== 'active') {
        const paused = stopOf(next) === 'paused';
        throw new OpenwopError('conflict', paused ? 'This campaign was paused. Resume it, then launch again.' : 'This campaign is closed.', 409, { reason: paused ? 'campaign_paused' : 'campaign_closed', status: next.status });
      }
      return { status: next.status, changed: true };
    },
  };
}
