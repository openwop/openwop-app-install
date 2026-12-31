/** ADR-1307 D1 — a campaign, and each of its channels, take comments. `getCampaign` is
 *  tenant-scoped only, so the org is checked here. A brief needs no target: its comments
 *  belong to its campaign. */
import { onCampaignDeleted } from '../../host/campaignLifecycle.js';
import { hostExtStorage } from '../../host/hostExtPersistence.js';
import { anchorError, pruneThreadsForResourceAndComposites, registerCommentTarget } from '../comments/commentsService.js';
import { getCampaign } from './campaignService.js';
import { readChannelOutputs } from './channelChecks.js';
import type { CampaignChannel, MarketingCampaign } from './types.js';

async function campaignInOrg(tenantId: string, orgId: string, campaignId: string): Promise<MarketingCampaign | null> {
  const c = campaignId ? await getCampaign(tenantId, campaignId) : null;
  return c && c.orgId === orgId ? c : null;
}

export function registerCampaignCommentTargets(): void {
  registerCommentTarget('campaign-orchestration.campaign', {
    featureId: 'campaign-orchestration',
    async validate(tenantId, orgId, resourceId) {
      const c = await campaignInOrg(tenantId, orgId, resourceId);
      return c ? { title: c.name, ownerId: c.ownerUserId ?? c.createdBy, restricted: false } : null;
    },
  });
  // One channel of a campaign: `<campaignId>#<channel>`. A pin names a field of the
  // channel's draft, and its version is the RUN that wrote the draft: a redraft is a new
  // run, so an older pin stays on the earlier draft and never moves. The draft is read
  // only when a pin is posted (it walks the run's events).
  registerCommentTarget('campaign-orchestration.channel', {
    featureId: 'campaign-orchestration',
    async validate(tenantId, orgId, resourceId) {
      const parts = resourceId.split('#');
      if (parts.length !== 2) return null;
      const c = await campaignInOrg(tenantId, orgId, parts[0] ?? '');
      if (!c) return null;
      // A channel the campaign has, or had when it was drafted.
      const drafted = Object.keys(c.channelState ?? {}) as CampaignChannel[];
      const channel = [...c.channels, ...drafted].find((x) => x === parts[1]);
      if (!channel) return null;
      return {
        title: `${c.name} — ${channel.replace(/_/g, ' ')}`, ownerId: c.ownerUserId ?? c.createdBy, restricted: false,
        checkAnchor: async (anchor) => {
          if (anchor.target.kind !== 'element') throw anchorError('A campaign channel takes only `element` anchors.', 'kind_not_allowed');
          const read = await readChannelOutputs(hostExtStorage(), c, channel);
          if (read.status !== 'ok') throw anchorError('This channel has no draft to pin a comment to.', 'no_draft');
          if (anchor.subjectVersion !== read.runId) throw anchorError('`anchor.subjectVersion` is not this channel\'s current draft.', 'stale_subject_version');
          const draft = read.outputs.draft;
          if (!draft || typeof draft !== 'object' || Array.isArray(draft) || !Object.hasOwn(draft, anchor.target.sectionId)) {
            throw anchorError('`anchor.target.sectionId` is not a field of this draft.', 'unknown_section');
          }
        },
      };
    },
  });
  // A deleted campaign takes its own thread and every channel's (`<campaignId>#<channel>`).
  onCampaignDeleted('comments', async ({ tenantId, campaignId }) => {
    await pruneThreadsForResourceAndComposites(tenantId, 'campaign-orchestration.campaign', campaignId);
    await pruneThreadsForResourceAndComposites(tenantId, 'campaign-orchestration.channel', campaignId);
  });
}
