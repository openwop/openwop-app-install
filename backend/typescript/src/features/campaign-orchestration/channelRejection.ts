/**
 * ADR 1154 D4 (correction 2026-12-26) — a rejected channel draft is recorded.
 *
 * A channel chain notes `awaiting-review` and `approved`. It cannot note a
 * rejection: a rejected approval gate fails the run, and a chain has no step after
 * a failure. So the channel stayed `awaiting-review` for good: the next action was
 * never "redo the rejected drafts", and the launch plan said it waited for review.
 *
 * The host records it when the run ends. That notice is best effort
 * (`runLifecycle.ts`), and drafts were rejected before it existed, so every reader
 * of a channel's state goes through `withRejectedChannels`, which asks the run
 * itself. It reads; it writes nothing.
 */
import { hostExtStorage } from '../../host/hostExtPersistence.js';
import type { RunTerminalStatus } from '../../executor/runLifecycle.js';
import { createLogger } from '../../observability/logger.js';
import { readCampaignRunTag } from './campaignRunTag.js';
import { getCampaign, recordChannelOutcome } from './campaignService.js';
import type { CampaignChannel, MarketingCampaign } from './types.js';

const log = createLogger('campaign-orchestration.channel-rejection');

/** The failure an approval gate gives its run when the draft is rejected. */
export const isRejectionError = (error: { code?: string } | null | undefined): boolean => error?.code === 'approval_rejected';

const unsettled = (state: string | undefined): boolean => state === 'awaiting-review' || state === 'drafting';

/** Run-end subscriber (`feature.ts`): record the rejection on the channel whose
 *  newest run this is. A run a retry already replaced records nothing. Idempotent. */
export async function onChannelRunTerminal(runId: string, status: RunTerminalStatus): Promise<void> {
  if (status !== 'failed') return;
  const run = await hostExtStorage().getRun(runId);
  if (!run || !isRejectionError(run.error)) return;
  const tag = readCampaignRunTag(run.metadata as Record<string, unknown> | undefined);
  if (!tag) return;
  const campaign = await getCampaign(run.tenantId, tag.campaignId);
  if (!campaign || campaign.orgId !== tag.orgId) return;
  for (const [channel, o] of Object.entries(campaign.channelState ?? {})) {
    if (o?.runId !== runId || !unsettled(o.state)) continue;
    await recordChannelOutcome(run.tenantId, campaign.id, channel as CampaignChannel, { runId, state: 'rejected' });
    log.info('campaign_channel_rejected', { tenantId: run.tenantId, campaignId: campaign.id, channel, runId });
  }
}

/**
 * The campaign with each channel whose run ended in a rejection read as `rejected`.
 * `waiting` is the caller's count of reviews waiting on this campaign: while one is,
 * the step is the reviewer's either way, so no run is read and the home list and the
 * campaign's own page answer alike. A run that cannot be read leaves its channel as noted.
 */
export async function withRejectedChannels(campaign: MarketingCampaign, waiting: number | 'unknown'): Promise<MarketingCampaign> {
  if (waiting !== 0 || !campaign.channelState) return campaign;
  let next = campaign;
  for (const channel of campaign.channels) {
    const o = campaign.channelState[channel];
    if (!o || !unsettled(o.state)) continue;
    const run = await hostExtStorage().getRun(o.runId).catch(() => null);
    if (!run || run.tenantId !== campaign.tenantId || run.status !== 'failed' || !isRejectionError(run.error)) continue;
    next = { ...next, channelState: { ...next.channelState, [channel]: { ...o, state: 'rejected' } } };
  }
  return next;
}
