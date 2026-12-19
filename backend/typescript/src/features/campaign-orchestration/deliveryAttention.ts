/**
 * ADR 0571 D6 — the campaign owner's half of "a rejected ad needs a person": the
 * attention flag the campaign-connectors delivery sync raises. Kept apart from
 * `campaignLinks.ts` so the connectors feature imports only this and the
 * campaign row's one writer, not the links projection's dependencies.
 *
 * @see docs/adr/0571-ads-readonly-delivery-sync.md
 */
import { mutateCampaign } from './campaignService.js';
import type { CampaignAttention } from './types.js';

/** The flags a campaign keeps (the same bound as `campaignLinks.ts`). */
const MAX_ATTENTION = 20;

/**
 * ADR 0571 D6 — flag a campaign whose ad the platform rejected or limited. Called
 * by the campaign-connectors sync on a TRANSITION into that state. Idempotent:
 * the same (platform, campaign, ad, state) flag already present writes nothing,
 * so a re-sync never duplicates it. The campaign must be in `orgId`. True when a
 * flag was added.
 */
export async function flagAdDeliveryIssue(
  tenantId: string, orgId: string, campaignId: string,
  issue: { platform: string; platformCampaignId: string; platformAdId?: string; state: 'rejected' | 'limited' },
): Promise<boolean> {
  const at = new Date().toISOString();
  const same = (a: CampaignAttention): boolean => a.reason === 'ad_delivery_issue' && a.platform === issue.platform
    && a.platformCampaignId === issue.platformCampaignId && a.platformAdId === issue.platformAdId;
  const written = await mutateCampaign(tenantId, campaignId, (c) => {
    if (c.orgId !== orgId) return null;
    if ((c.attention ?? []).some((a) => same(a) && a.reason === 'ad_delivery_issue' && a.state === issue.state)) return null;
    const flag: CampaignAttention = { reason: 'ad_delivery_issue', ...issue, at };
    return { ...c, attention: [...(c.attention ?? []).filter((a) => !same(a)), flag].slice(-MAX_ATTENTION), updatedAt: at };
  });
  return !!written && written.after !== written.before;
}
