/**
 * ADR 1246 D2.4 — campaign-intel's sections of the per-campaign results read
 * (`host/campaignResults.ts`): the INTEL layer, present when campaign-intel is on
 * for the caller and `unavailable` (never empty) when it is off.
 *
 * Every section reads the same performance store and the same aggregation as the
 * base layer (ADR 1246 D2.5); none keeps its own totals.
 */
import { registerCampaignResultsSection } from '../../host/campaignResults.js';
import { listRecords } from '../campaign-connectors/performanceService.js';
import { detectAnomalies, funnelByPlatform, type Anomaly } from './budgetPlanner.js';
import { buildPacing, type PacingRow } from './pacing.js';
import { listPlans, type ReallocationPlan } from './reallocation.js';
import { resolveReadModel } from './attributionSettings.js';
import { readCampaignRevenue, type CampaignDealRow, type DealRevenueCoverage } from './campaignRevenue.js';
import type { AttributionModel } from './attributionModels.js';

const FEATURE = 'campaign-intel';

declare module '../../host/campaignResults.js' {
  interface CampaignResultsSectionMap {
    /** This campaign's pacing row, or `null` when it has no budget plan. */
    pacing: { row: PacingRow | null; computedAt: string };
    anomalies: { anomalies: Anomaly[] };
    reallocations: { plans: ReallocationPlan[] };
    funnel: { funnel: ReturnType<typeof funnelByPlatform> };
    /** ADR 1296 — this campaign's credited deals. `coverage` is the ORG's: which
     *  deals could be credited to any campaign at all. */
    revenue: { model: AttributionModel; lookbackDays: number; deals: CampaignDealRow | null; coverage: DealRevenueCoverage; computedAt: string };
  }
}

export function registerCampaignIntelResultsSections(): void {
  registerCampaignResultsSection('pacing', {
    featureId: FEATURE,
    read: async ({ tenantId, orgId, campaignId }) => {
      const report = await buildPacing(tenantId, orgId);
      return { row: report.rows.find((r) => r.campaignId === campaignId) ?? null, computedAt: report.computedAt };
    },
  });
  registerCampaignResultsSection('anomalies', {
    featureId: FEATURE,
    read: async ({ tenantId, orgId, campaignId }) => ({ anomalies: detectAnomalies(await listRecords(tenantId, orgId, campaignId)) }),
  });
  registerCampaignResultsSection('reallocations', {
    featureId: FEATURE,
    read: async ({ tenantId, orgId, campaignId }) => ({ plans: (await listPlans(tenantId, orgId)).filter((p) => p.campaignId === campaignId) }),
  });
  registerCampaignResultsSection('revenue', {
    featureId: FEATURE,
    alsoRequires: ['crm'],
    read: async ({ tenantId, orgId, campaignId, viewerSubject }) => {
      const model = await resolveReadModel(tenantId, viewerSubject, undefined);
      const report = await readCampaignRevenue({ tenantId, orgId, viewerSubject, model });
      // No viewer, or CRM went off since the seam's check: fail the section
      // rather than show it as a campaign with no deals.
      if (report.deals.status !== 'ok') throw new Error(`deals unavailable: ${report.deals.reason}`);
      return {
        model: report.model,
        lookbackDays: report.lookbackDays,
        deals: report.deals.rows.find((r) => r.campaignId === campaignId) ?? null,
        coverage: report.deals.coverage,
        computedAt: report.computedAt,
      };
    },
  });
  registerCampaignResultsSection('funnel', {
    featureId: FEATURE,
    read: async ({ tenantId, orgId, campaignId }) => ({ funnel: funnelByPlatform(await listRecords(tenantId, orgId, campaignId)) }),
  });
}
