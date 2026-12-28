/**
 * ADR 1154 D8 — launch is a run.
 *
 * "Launch campaign" starts the chain-backed `campaign-studio.campaign-launch`
 * workflow as its own campaign run (role `stage`). The run checks the launch
 * plan, asks to turn on each paused ad through the existing spend gate
 * (`ctx.ads.setDeliveryStatus` → `ads.launch`, approval by default), then marks
 * the campaign active. No route activates an ad or changes a status itself.
 *
 * What it does NOT do, on purpose (the D8 correction note says why): it sends
 * no email and publishes no page. The channels' post-approval steps create
 * drafts (a CMS draft page, draft email campaigns, a social calendar document),
 * and there is no host op that takes them live. They are listed as handoffs.
 *
 * Why not an `AUTOPILOT_STAGES` entry: a stage is started by the autopilot
 * spine, and the spine completes as soon as the drafting stage has started,
 * days before any draft is approved. A launch is a person's decision at the
 * Launch step, so it starts the way the spine does: from a route, tagged with
 * the campaign by the one tag writer.
 */
import { isTerminalRunStatus } from '@openwop/openwop';
import { claimIgnition, ignitionKey, recordIgnitionRun, releaseIgnition } from '../../host/ignitionGuard.js';
import { startWorkflowRun, type StartRunDeps } from '../../host/runStarter.js';
import { listCampaignDispatchRecords, type AdPlatform } from '../../host/adsAdapter.js';
import { createLogger } from '../../observability/logger.js';
import { OpenwopError } from '../../types.js';
import { CAMPAIGN_RUN_TAG_KEY, listCampaignRuns, stampCampaignRun } from '../campaign-orchestration/campaignRunTag.js';
import { withRejectedChannels } from '../campaign-orchestration/channelRejection.js';
import { stopOf, type ChannelOutcomeState, type MarketingCampaign } from '../campaign-orchestration/types.js';
import { LAUNCH_CHAIN_ID } from './ids.js';
import { runPreflight, type PreflightItemId } from '../campaign-orchestration/preflight.js';
import { cancelScheduledLaunch } from './scheduledLaunch.js';

/** Whether a feature is on for the caller's own subject (the preflight's channel check). */
export type LaunchFeatureEnabled = (featureId: string) => Promise<boolean>;

/** The campaign's channel ids, read off its own row (no import of campaign-brief, ADR 1154 D6). */
type CampaignChannel = MarketingCampaign['channels'][number];

const log = createLogger('campaign-autopilot.go-live');

export type LaunchBlocker =
  | { reason: 'campaign-closed'; status: MarketingCampaign['status'] }
  | { reason: 'channel-not-approved'; channel: CampaignChannel; state: ChannelOutcomeState }
  // ADR 1154 D2 — the Launch step reads preflight (D6): the brief items block a
  // launch too (`LAUNCH_PREFLIGHT_ITEMS`). Before this, a campaign whose brief
  // had no channels, persona or value proposition went live with nothing.
  | { reason: 'preflight'; item: PreflightItemId; missing?: string[] };

export interface LaunchPlan {
  ready: boolean;
  blockers: LaunchBlocker[];
  /** The campaign's paused platform campaigns the launch will ask to turn on. */
  ads: Array<{ platform: AdPlatform; adAccountId: string; platformCampaignId: string }>;
  /** Ledger rows with no ad account left on them (a tombstoned row): not launchable here. */
  adsWithoutAccount: number;
  /** Channels whose approved output stays a draft for the person to send or publish. */
  handoffs: Array<{ channel: CampaignChannel; state: ChannelOutcomeState | 'unknown' }>;
}

/**
 * The preflight items that block a launch: the brief's. The ad-account and
 * channel-feature items gate drafting, not launching. At launch, ads with no
 * account are a handoff (above), and a channel whose surface is off is skipped
 * by its launch step and named.
 */
const LAUNCH_PREFLIGHT_ITEMS: ReadonlySet<PreflightItemId> = new Set(['brief', 'brief-complete']);

/** States that block a launch: the channel's newest run has not been approved. */
const NOT_APPROVED: ReadonlySet<ChannelOutcomeState> = new Set(['drafting', 'awaiting-review', 'rejected']);

/**
 * The launch plan for one campaign. Read-only. A channel with no recorded state
 * (it ran before ADR 1154 D4, or never ran) does not block: the plan cannot tell
 * it from an approved one, so it is listed as a handoff in state `unknown` and
 * the Launch step says so.
 */
export async function launchPlan(tenantId: string, campaign: MarketingCampaign, isEnabled: LaunchFeatureEnabled): Promise<LaunchPlan> {
  const blockers: LaunchBlocker[] = [];
  // A paused campaign is resumed first: launching would turn its ads back on.
  const closed = stopOf(campaign) ?? campaign.status;
  if (closed === 'completed' || closed === 'archived' || closed === 'paused') blockers.push({ reason: 'campaign-closed', status: closed });
  for (const item of (await runPreflight(tenantId, campaign, isEnabled)).items) {
    if (LAUNCH_PREFLIGHT_ITEMS.has(item.id) && item.status !== 'ok') blockers.push({ reason: 'preflight', item: item.id, ...(item.missing?.length ? { missing: item.missing } : {}) });
  }
  const handoffs: LaunchPlan['handoffs'] = [];
  // A draft rejected before rejections were recorded still reads as rejected here.
  const { channelState } = await withRejectedChannels(campaign, 0);
  for (const channel of campaign.channels ?? []) {
    const state = channelState?.[channel]?.state;
    if (state && NOT_APPROVED.has(state)) blockers.push({ reason: 'channel-not-approved', channel, state });
    else if (channel !== 'ad_variants') handoffs.push({ channel, state: state ?? 'unknown' });
  }
  const seen = new Set<string>();
  const ads: LaunchPlan['ads'] = [];
  let adsWithoutAccount = 0;
  for (const r of await listCampaignDispatchRecords(tenantId, campaign.orgId, campaign.id, campaign.briefId)) {
    const key = `${r.platform}\u0000${r.platformCampaignId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!r.adAccountId) { adsWithoutAccount += 1; continue; }
    ads.push({ platform: r.platform, adAccountId: r.adAccountId, platformCampaignId: r.platformCampaignId });
  }
  // With no platform campaign, the ad copy went to a document (no ad account): a handoff too.
  const adState = channelState?.ad_variants?.state;
  if ((campaign.channels ?? []).includes('ad_variants') && ads.length === 0 && !(adState && NOT_APPROVED.has(adState))) {
    handoffs.push({ channel: 'ad_variants', state: adState ?? 'unknown' });
  }
  return { ready: blockers.length === 0, blockers, ads, adsWithoutAccount, handoffs };
}

/** The campaign's live launch run, if one is still running or waiting (on a spend approval). */
export async function liveLaunchRun(deps: StartRunDeps, tenantId: string, campaignId: string): Promise<string | null> {
  for (const row of await listCampaignRuns(tenantId, campaignId)) {
    if (row.parentRunId || row.forkOf || row.workflowId !== LAUNCH_CHAIN_ID) continue;
    const run = await deps.storage.getRun(row.runId);
    if (run && run.tenantId === tenantId && !isTerminalRunStatus(run.status)) return row.runId;
  }
  return null;
}

export interface GoLiveResult { runId: string; campaignId: string; reused: boolean }

/**
 * Start (or join) the launch run for one campaign. Refuses a plan that is not
 * ready, typed with its blockers, before anything starts; the run's first node
 * re-checks, because a draft can be reopened between the click and the run.
 */
export async function goLive(
  deps: StartRunDeps,
  input: { tenantId: string; campaign: MarketingCampaign; actingUserId: string; isEnabled: LaunchFeatureEnabled; personalTenant?: string; planExempt?: true },
): Promise<GoLiveResult> {
  const { tenantId, campaign, actingUserId } = input;
  if (!campaign.briefId) {
    throw new OpenwopError('validation_error', 'This campaign has no brief.', 422, { reason: 'brief_missing' });
  }
  const key = ignitionKey('campaign-autopilot.go-live', campaign.id);
  const claim = await claimIgnition(tenantId, key);
  if (!claim.claimed) {
    if (claim.existingRunId) return { runId: claim.existingRunId, campaignId: campaign.id, reused: true };
    throw new OpenwopError('conflict', 'This campaign is being launched already.', 409, { reason: 'launch_in_progress' });
  }
  const live = await liveLaunchRun(deps, tenantId, campaign.id);
  if (live) {
    await recordIgnitionRun(tenantId, key, live);
    return { runId: live, campaignId: campaign.id, reused: true };
  }
  const plan = await launchPlan(tenantId, campaign, input.isEnabled);
  if (!plan.ready) {
    await releaseIgnition(tenantId, key);
    throw new OpenwopError('validation_error', 'This campaign is not ready to launch.', 422, { reason: 'launch_not_ready', blockers: plan.blockers });
  }
  const runId = await startWorkflowRun(deps, {
    tenantId,
    workflowId: LAUNCH_CHAIN_ID,
    // No inputs: every launch node reads the campaign from the run's tag.
    inputs: {},
    metadata: {
      actingUserId,
      [CAMPAIGN_RUN_TAG_KEY]: stampCampaignRun(campaign, { role: 'stage' }),
    },
    ...(input.personalTenant ? { personalTenant: input.personalTenant } : {}),
    ...(input.planExempt === true ? { planExempt: true as const } : {}),
  }).catch((err: unknown) => {
    log.warn('campaign_go_live_dispatch_threw', { tenantId, campaignId: campaign.id, error: err instanceof Error ? err.message : String(err) });
    return null;
  });
  if (!runId) {
    await releaseIgnition(tenantId, key);
    throw new OpenwopError('internal_error', 'The launch workflow could not start.', 502, { reason: 'dispatch_failed' });
  }
  await recordIgnitionRun(tenantId, key, runId);
  // ADR 1246 D5 — launching now replaces a scheduled launch. Best effort: if the
  // delete fails, the due job's gate still refuses (a launch run is going, or the
  // campaign is live).
  await cancelScheduledLaunch(tenantId, campaign.id).catch((err: unknown) => {
    log.warn('campaign_go_live_schedule_cancel_failed', { tenantId, campaignId: campaign.id, error: err instanceof Error ? err.message : String(err) });
  });
  log.info('campaign_go_live_started', { tenantId, campaignId: campaign.id, runId });
  return { runId, campaignId: campaign.id, reused: false };
}
