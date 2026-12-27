/**
 * ADR 1246 D8 / P7 — a follow-up campaign: "start the next one from what worked
 * here. The brief, audience and winning message carry over."
 *
 * One function for the route (`POST …/campaigns/:id/follow-up`) and the workflow
 * surface's `startFollowUp`, and ONE access predicate (`mayStartFollowUp`) that
 * both reach through it, so the two can never disagree about who may start one
 * (the CLAUDE.md lane-1 rule).
 *
 * What it does, composing existing owners only:
 *   1. `followUpBrief` (campaign-brief) copies the parent's brief as a DRAFT at
 *      the given id, keeping its audience, messaging and approved core message;
 *   2. `ensureDraftCampaign` makes the brief's draft campaign (ADR 0941 D2, the
 *      same ignition the "New campaign" route uses);
 *   3. `setCampaignParent` links it under the parent (ADR 0941).
 * Nothing is generated, launched or spent: the follow-up waits on its Brief step,
 * and every later step keeps its own gates.
 *
 * Re-entry: the surface derives the brief id from (tenant, calling run), so a
 * re-entered node lands on the same brief. `resumed` is answered only when that
 * brief ALREADY EXISTED, i.e. the follow-up is real, never from a claim (the
 * #7106 lesson); steps 2 and 3 are idempotent and are finished either way.
 */
import { randomUUID } from 'node:crypto';
import { OpenwopError } from '../../types.js';
import { runOrgScopeFilter } from '../../host/accessControlService.js';
import { createLogger } from '../../observability/logger.js';
import { followUpBrief } from '../campaign-brief/briefService.js';
import { assertCampaignRoom, ensureDraftCampaign, getCampaignByBrief, setCampaignParent } from './campaignService.js';
import type { MarketingCampaign } from './types.js';

const log = createLogger('campaign-orchestration.follow-up');

export interface FollowUpResult { campaignId: string; briefId: string; parentCampaignId: string; resumed?: true }

const refuse = (message: string, status: number, reason: string, extra: Record<string, unknown> = {}): OpenwopError =>
  new OpenwopError(status === 409 ? 'conflict' : status === 403 ? 'forbidden_scope' : 'validation_error', message, status, { reason, ...extra });

/** The one access predicate: the acting person holds `workspace:write` on the parent's client. */
export async function mayStartFollowUp(tenantId: string, actingUserId: string, parent: MarketingCampaign): Promise<boolean> {
  return (await runOrgScopeFilter(tenantId, actingUserId, [parent.orgId], 'workspace:write')).has(parent.orgId);
}

export async function startFollowUp(input: {
  tenantId: string; parent: MarketingCampaign; actingUserId: string; briefId?: string; name?: string;
}): Promise<FollowUpResult> {
  const { tenantId, parent, actingUserId } = input;
  if (!(await mayStartFollowUp(tenantId, actingUserId, parent))) {
    throw refuse('You cannot start a campaign for this client.', 403, 'forbidden_scope', { requiredScope: 'workspace:write' });
  }
  if (!parent.briefId) throw refuse('This campaign has no brief to start a follow-up from.', 422, 'brief_missing');
  const briefId = input.briefId ?? randomUUID();
  // Before the brief is copied. A follow-up that already exists adds no campaign.
  if (!input.briefId || !(await getCampaignByBrief(tenantId, briefId))) await assertCampaignRoom(tenantId, actingUserId);
  const made = await followUpBrief(tenantId, parent.briefId, actingUserId, { id: briefId, ...(input.name ? { name: input.name } : {}) });
  if (!made) throw refuse('This campaign\'s brief no longer exists, so a follow-up cannot copy it.', 422, 'brief_missing');
  // A brief already at this id that is not in the parent's client is not this follow-up.
  if (made.brief.orgId !== parent.orgId) throw refuse('A different brief already holds this follow-up\'s id.', 409, 'follow_up_conflict');
  const { campaign } = await ensureDraftCampaign(tenantId, made.brief, actingUserId);
  if (campaign.id === parent.id) throw refuse('A campaign cannot follow up itself.', 409, 'follow_up_conflict');
  if (campaign.parentCampaignId && campaign.parentCampaignId !== parent.id) {
    throw refuse('This follow-up already belongs to another campaign.', 409, 'follow_up_conflict', { parentCampaignId: campaign.parentCampaignId });
  }
  if (!campaign.parentCampaignId) {
    const linked = await setCampaignParent(tenantId, campaign.id, parent.id, actingUserId);
    if (!linked) throw new OpenwopError('not_found', 'The follow-up campaign could not be found after it was made.', 404, { campaignId: campaign.id });
  }
  log.info('campaign_follow_up_started', { tenantId, parentCampaignId: parent.id, campaignId: campaign.id, briefId, resumed: !made.created });
  return { campaignId: campaign.id, briefId, parentCampaignId: parent.id, ...(made.created ? {} : { resumed: true as const }) };
}
