/**
 * ADR 1246 D5 — campaign-intel's advisory launch checks. Advice, never a gate (the
 * registry's contract): a breached or stale cap already refuses a launch in the ads
 * adapter (`setAdsCapChecker`, ADR 0952 D2); this only says, before launch, that no
 * cap is set at all.
 *
 * - `spend-cap`: a campaign running ads has a hard spend cap, its own or the client's.
 * - `tracking-tag`: the client org has its own UTM policy, not the default one.
 */
import { registerCampaignPreflightCheck } from '../../host/campaignPreflight.js';
import { listCaps } from './spendCaps.js';
import { getUtmPolicy } from './utmGovernance.js';

export function registerCampaignIntelPreflightChecks(): void {
  registerCampaignPreflightCheck('spend-cap', {
    featureId: 'campaign-intel',
    source: 'launch',
    fixPath: '/campaign-intelligence',
    run: async ({ tenantId, orgId, campaignId, channels }) => {
      if (!channels.includes('ad_variants')) return null;
      const caps = await listCaps(tenantId, orgId);
      const covered = caps.some((c) => c.scope.kind === 'client' || (c.scope.kind === 'campaign' && c.scope.campaignId === campaignId));
      return covered ? { status: 'ok' } : { status: 'warn', missing: ['no_spend_cap'] };
    },
  });
  registerCampaignPreflightCheck('tracking-tag', {
    featureId: 'campaign-intel',
    source: 'launch',
    fixPath: '/campaign-intelligence',
    run: async ({ tenantId, orgId }) => {
      const { isDefault } = await getUtmPolicy(tenantId, orgId);
      return isDefault ? { status: 'warn', missing: ['default_utm_policy'] } : { status: 'ok' };
    },
  });
}
