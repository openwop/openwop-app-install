/**
 * ADR 1241 S4 — the campaign-orchestration feature's demo contribution (Q17: seeders go through
 * the registry, so an excluded feature's seed leaves with it). Moved verbatim from
 * `host/exampleDataSeeders.ts`; each seed module loads on first use, so declaring
 * a seeder adds nothing to the boot import graph.
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import type { FeatureDemoContribution } from '../types.js';

const loadCampaignShowcaseSeed = () => import('./campaignShowcaseSeed.js');

const campaignShowcaseSeeder: ExampleDataSeeder = {
  id: 'campaign-showcase',
  label: 'Campaign Studio showcase',
  description: 'A coherent fictional DTC brand ("Solstice Roasters") across the Campaign Studio cluster: a Brand with a real voice profile + guardrails, two personas, a confirmed campaign brief carrying its messaging kernel, the finalized marketing campaign, a two-platform 14-day ad-performance series feeding the KPI and intelligence surfaces, and (when the Creative Briefs feature is enabled) one visual creative brief tied to the campaign. Requires the Campaign Brief, Campaign Orchestration, and Campaign Connectors features to be enabled (enabling them stays an explicit admin action — this seeder never flips toggles).',
  async count(tenantId) {
    return (await loadCampaignShowcaseSeed()).countCampaignShowcase(tenantId);
  },
  async seed(tenantId, storage) {
    const r = await (await loadCampaignShowcaseSeed()).seedCampaignShowcase(tenantId, storage);
    return {
      created: r.created,
      details: r.skipped ? { skipped: r.skipped } : r.details,
    };
  },
  async clear(tenantId, storage) {
    const r = await (await loadCampaignShowcaseSeed()).clearCampaignShowcase(tenantId, storage);
    return { cleared: r.cleared, details: r.details };
  },
};

export const campaignOrchestrationDemo: FeatureDemoContribution = { seeders: [campaignShowcaseSeeder] };
