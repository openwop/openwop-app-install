/**
 * Campaign Studio AGT-03 (user decision 2026-12-18) — retry ONE channel of a
 * campaign from the campaign page, through one server route.
 *
 * A channel whose run ended before its draft was approved (the reviewer
 * rejected it, or the run failed, was cancelled or is gone) gets a fresh run of
 * the SAME channel chain (`campaign-studio.channel.<channel>`), from the brief.
 * Nothing about the chain changes, so every gate in it asks again:
 *
 * - The run carries the campaign's run tag (`stampCampaignRun`, role `stage`),
 *   so the ADR 0942 contributor freezes the campaign's review policy into it as
 *   it does for any fresh campaign run. A retry never inherits an approval.
 * - It is a new run, not a fork: no draft, vote or output of the ended run is
 *   carried over, and the ended run stays in the campaign's history.
 * - One retry at a time, with no time window: the channel's recorded run is
 *   moved to the new run by compare-and-swap (`claimChannelRetry`). A second
 *   request finds a run that has not ended and is refused.
 * - The route has already checked the caller can edit the client's work and
 *   start runs there; this function checks the campaign and the channel.
 *
 * Refusals are typed and change nothing. A run that fails to start gives the
 * claim back, so the channel reads as ended again and can be retried.
 */
import { randomUUID } from 'node:crypto';
import type { Storage } from '../../storage/storage.js';
import type { HostAdapterSuite } from '../../host/index.js';
import { startWorkflowRun } from '../../host/runStarter.js';
import { assertWorkflowFeatureLaunchable, type LaunchSubject } from '../../host/workflowFeatureGate.js';
import { OpenwopError } from '../../types.js';
import { createLogger } from '../../observability/logger.js';
import { CAMPAIGN_RUN_TAG_KEY, stampCampaignRun } from './campaignRunTag.js';
import { claimChannelRetry, claimChannelStart, releaseChannelRetry, releaseChannelStart } from './campaignService.js';
import { channelOutcomesUnknown, channelRunEnd } from './progress.js';
import type { CampaignChannel, MarketingCampaign } from './types.js';
import { getBrief } from '../campaign-brief/briefService.js';
import { getPersona } from '../campaign-brief/personaService.js';

/** One persona a channel draft can be written for. */
export interface CampaignPersonaOption { id: string; name: string; role: string }

/**
 * GEN-04 — the personas a draft of this campaign can be written for: the brief's
 * own, in the brief's order, and only those its client (org) owns. The same rule
 * as the brief context the generator reads (`campaign-brief/surface.ts`
 * `assembleContext`), so what is offered is what the generator will accept.
 */
export async function campaignPersonas(tenantId: string, campaign: MarketingCampaign): Promise<CampaignPersonaOption[]> {
  if (!campaign.briefId) return [];
  const brief = await getBrief(tenantId, campaign.briefId);
  if (!brief || brief.orgId !== campaign.orgId) return [];
  const rows = await Promise.all(brief.personaIds.map((id) => getPersona(tenantId, id)));
  return rows.filter((p): p is NonNullable<typeof p> => p !== null && p.orgId === brief.orgId).map((p) => ({ id: p.id, name: p.name, role: p.role ?? '' }));
}

const log = createLogger('campaign-orchestration.channel-retry');

type ChannelRunDeps = { storage: Storage; hostSuite: HostAdapterSuite };
let surfaceDeps: ChannelRunDeps | null = null;
/** Boot wiring (`feature.ts`): the run starter's deps for the workflow surface,
 *  which carries none (the `campaign-autopilot/stageRun.ts` precedent). */
export function setChannelRunDeps(deps: ChannelRunDeps): void { surfaceDeps = deps; }
export function channelRunDeps(): ChannelRunDeps | null { return surfaceDeps; }

/** The channel chain a channel runs (`campaign-channels/channelWorkflows.ts` ids). */
export const channelWorkflowId = (channel: CampaignChannel): string => `campaign-studio.channel.${channel.replace(/_/g, '-')}`;

/**
 * GEN-06 — the ways a retried draft may be asked to differ. These are the
 * generate node's refine operations (`ITERATION_OPS` in
 * `packs/feature.campaign-channels.nodes/platformLimits.mjs`), test-pinned to
 * that table, less `more-like-this`: that one works from the existing draft, and
 * a retry starts from the brief with no draft carried over.
 */
export const CHANNEL_REFINE_OPS = ['simplify', 'shorten', 'more-technical', 'add-urgency', 'add-proof', 'change-angle'] as const;
export type ChannelRefineOp = (typeof CHANNEL_REFINE_OPS)[number];

export interface ChannelRetryResult { runId: string; campaignId: string; channel: CampaignChannel; replaced: { runId: string; how: 'rejected' | 'stopped' } }

const refuse = (message: string, status: number, reason: string, extra: Record<string, unknown> = {}): OpenwopError =>
  new OpenwopError(status === 409 ? 'conflict' : 'validation_error', message, status, { reason, ...extra });

export async function retryChannel(
  deps: { storage: Storage; hostSuite: HostAdapterSuite },
  input: { tenantId: string; campaign: MarketingCampaign; channel: CampaignChannel; actingUserId: string; refineOp?: ChannelRefineOp; personaId?: string; launchSubject?: LaunchSubject; personalTenant?: string; planExempt?: true },
): Promise<ChannelRetryResult> {
  const { tenantId, campaign, channel, actingUserId } = input;
  if (!campaign.channels.includes(channel)) throw refuse('This campaign does not use that channel.', 422, 'channel_not_in_campaign', { channel });
  if (campaign.status === 'archived' || campaign.status === 'completed') throw refuse('This campaign is closed, so its channels cannot be run again.', 422, 'campaign_closed', { status: campaign.status });
  if (!campaign.briefId) throw refuse('This campaign has no brief to generate the channel from.', 422, 'brief_missing');
  // GEN-04 — a draft for ONE persona: it must be one the brief lists and this
  // campaign's client owns, decided here before anything is claimed or started.
  if (input.personaId !== undefined) {
    const offered = await campaignPersonas(tenantId, campaign);
    if (!offered.some((p) => p.id === input.personaId)) throw refuse('That persona is not one of this campaign\'s brief.', 422, 'persona_not_in_brief');
  }
  const prior = campaign.channelState?.[channel];
  const ended = await channelRunEnd(campaign, channel);
  if (!ended || !prior) {
    throw refuse('This channel has no ended run to retry. It is still running, was approved, or has not been run.', 409, 'not_retryable', { channel, ...(prior ? { state: prior.state } : {}) });
  }
  const workflowId = channelWorkflowId(channel);
  // The channel chains are gated on their own feature; refuse before the claim.
  await assertWorkflowFeatureLaunchable(tenantId, workflowId, null, input.launchSubject ?? {});

  const runId = randomUUID();
  const claimed = await claimChannelRetry(tenantId, campaign.id, channel, { endedRunId: ended.runId, newRunId: runId });
  if (claimed === null) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId: campaign.id });
  if (!claimed) throw refuse('This channel is being retried already.', 409, 'retry_in_progress', { channel });

  const started = await dispatchChannelRun(deps, {
    tenantId, campaign, channel, runId, actingUserId,
    // The chain hands `refineOp` to its generate node; unset is a plain draft.
    inputs: { ...(input.refineOp ? { refineOp: input.refineOp } : {}), ...(input.personaId ? { personaId: input.personaId } : {}) },
    metadata: {
      retryOfRun: ended.runId,
      ...(input.refineOp ? { retryRefineOp: input.refineOp } : {}),
      ...(input.personaId ? { retryPersonaId: input.personaId } : {}),
    },
    ...(input.personalTenant ? { personalTenant: input.personalTenant } : {}),
    ...(input.planExempt === true ? { planExempt: true as const } : {}),
  });
  if (!started.ok) {
    await releaseChannelRetry(tenantId, campaign.id, channel, { newRunId: runId, prior });
    throw dispatchRefusal(started.error, { tenantId, campaignId: campaign.id, channel, event: 'campaign_channel_retry_dispatch_failed' });
  }
  log.info('campaign_channel_retry_started', { tenantId, campaignId: campaign.id, channel, runId, retryOfRun: ended.runId, how: ended.how });
  return { runId, campaignId: campaign.id, channel, replaced: ended };
}

/** Start one run of a channel's chain, exactly as finalize's fan-out would:
 *  from the brief, with the campaign's run tag (the ONE writer), so the ADR 0942
 *  contributor freezes the campaign's review policy into it. The one run-start
 *  site for both Generate and retry. */
async function dispatchChannelRun(
  deps: { storage: Storage; hostSuite: HostAdapterSuite },
  input: { tenantId: string; campaign: MarketingCampaign; channel: CampaignChannel; runId: string; actingUserId: string; inputs: Record<string, unknown>; metadata: Record<string, unknown>; personalTenant?: string; planExempt?: true },
): Promise<{ ok: true } | { ok: false; error: unknown }> {
  let startError: unknown;
  const started = await startWorkflowRun(deps, {
    tenantId: input.tenantId,
    workflowId: channelWorkflowId(input.channel),
    runId: input.runId,
    inputs: { briefId: input.campaign.briefId, ...input.inputs },
    metadata: {
      actingUserId: input.actingUserId,
      ...input.metadata,
      // ADR 0941 D2b — the run tag, composed by its one writer. The autonomy
      // contributor reads only this, and stamps the campaign's policy.
      [CAMPAIGN_RUN_TAG_KEY]: stampCampaignRun(input.campaign, { role: 'stage' }),
    },
    ...(input.personalTenant ? { personalTenant: input.personalTenant } : {}),
    ...(input.planExempt === true ? { planExempt: true as const } : {}),
  }).catch((err: unknown) => { startError = err; return null; });
  return started ? { ok: true } : { ok: false, error: startError };
}

/** A run that did not start: a plan, budget or run-limit refusal keeps its own
 *  code and status; anything else is a typed 502 that changed nothing. */
function dispatchRefusal(error: unknown, at: { tenantId: string; campaignId: string; channel: CampaignChannel; event: string }): OpenwopError {
  log.warn(at.event, { tenantId: at.tenantId, campaignId: at.campaignId, channel: at.channel, error: error instanceof Error ? error.message : String(error ?? 'workflow_not_found') });
  if (error instanceof OpenwopError) return error;
  return new OpenwopError('internal_error', 'The channel workflow could not start. Nothing was changed.', 502, { reason: 'dispatch_failed', channel: at.channel });
}

export interface ChannelStartResult { runId: string; campaignId: string; channel: CampaignChannel; resumed?: true }

/** `resumed` only for a run that exists. The claim is written BEFORE the run
 *  starts, so a same-id caller can find this run id in the claim while the
 *  first call is still dispatching, and that dispatch may yet fail and give
 *  the claim back. Saying `resumed` then would name a run that never started:
 *  refuse with a retryable 409 instead (review of #7017). */
async function resumedIfStarted(
  storage: Storage, tenantId: string, campaign: MarketingCampaign, channel: CampaignChannel, runId: string,
): Promise<ChannelStartResult> {
  const run = await storage.getRun(runId);
  if (run && run.tenantId === tenantId) return { runId, campaignId: campaign.id, channel, resumed: true };
  throw refuse('This channel is still being started. Try again in a moment.', 409, 'start_in_progress', { channel });
}

/**
 * ADR 1246 D3 — Generate: the FIRST run of a channel that has not started, on
 * the same chain, inputs and run tag as finalize's fan-out and as a retry. No
 * new orchestration: the draft still waits in Review, and ads still start
 * paused, because the chain is unchanged.
 *
 * - The channel's entry is claimed by compare-and-swap (`claimChannelStart`)
 *   before the run starts, so two clicks (or a click and a chat request) start
 *   one run; the loser is `already_started`.
 * - `runId` may be given by a caller that must be idempotent (the workflow
 *   surface derives it from the calling run): an entry already holding that run
 *   id is this same Generate, returned as `resumed` once its run exists (and
 *   `start_in_progress` while it does not yet), never a second run.
 * - A campaign whose channel runs this host cannot see (finalized before
 *   outcomes were recorded) is refused: its channel may have run already.
 * - A run that fails to start gives the claim back, so the channel reads as
 *   not started again.
 */
export async function startChannel(
  deps: { storage: Storage; hostSuite: HostAdapterSuite },
  input: { tenantId: string; campaign: MarketingCampaign; channel: CampaignChannel; actingUserId: string; runId?: string; launchSubject?: LaunchSubject; personalTenant?: string; planExempt?: true },
): Promise<ChannelStartResult> {
  const { tenantId, campaign, channel, actingUserId } = input;
  if (!campaign.channels.includes(channel)) throw refuse('This campaign does not use that channel.', 422, 'channel_not_in_campaign', { channel });
  if (campaign.status === 'archived' || campaign.status === 'completed') throw refuse('This campaign is closed, so its channels cannot be started.', 422, 'campaign_closed', { status: campaign.status });
  if (!campaign.briefId) throw refuse('This campaign has no brief to generate the channel from.', 422, 'brief_missing');
  const prior = campaign.channelState?.[channel];
  if (prior && input.runId && prior.runId === input.runId) return resumedIfStarted(deps.storage, tenantId, campaign, channel, prior.runId);
  if (prior) throw refuse('This channel has been started already.', 409, 'already_started', { channel, state: prior.state });
  if (Object.keys(campaign.channelState ?? {}).length === 0 && channelOutcomesUnknown(campaign)) {
    throw refuse('This campaign was made before channel runs were recorded, so a channel may have run already. Open its runs instead.', 409, 'outcomes_unknown', { channel });
  }
  // The channel chains are gated on their own feature; refuse before the claim.
  await assertWorkflowFeatureLaunchable(tenantId, channelWorkflowId(channel), null, input.launchSubject ?? {});

  const runId = input.runId ?? randomUUID();
  const claimed = await claimChannelStart(tenantId, campaign.id, channel, { newRunId: runId });
  if (claimed === null) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId: campaign.id });
  if (claimed !== true) {
    if (claimed.prior.runId === runId) return resumedIfStarted(deps.storage, tenantId, campaign, channel, runId);
    throw refuse('This channel has been started already.', 409, 'already_started', { channel, state: claimed.prior.state });
  }
  const started = await dispatchChannelRun(deps, {
    tenantId, campaign, channel, runId, actingUserId, inputs: {}, metadata: { channelStart: true },
    ...(input.personalTenant ? { personalTenant: input.personalTenant } : {}),
    ...(input.planExempt === true ? { planExempt: true as const } : {}),
  });
  if (!started.ok) {
    await releaseChannelStart(tenantId, campaign.id, channel, { newRunId: runId });
    throw dispatchRefusal(started.error, { tenantId, campaignId: campaign.id, channel, event: 'campaign_channel_start_dispatch_failed' });
  }
  log.info('campaign_channel_start_started', { tenantId, campaignId: campaign.id, channel, runId });
  return { runId, campaignId: campaign.id, channel };
}
