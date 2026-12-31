/**
 * ADR 1227 P5 (PRV-7) — the campaign-intel business export: attribution
 * settings, saved budget plans and forecasts, reallocation plans, spend caps,
 * UTM policies and UTM aliases. Left out as operational state: the last pacing
 * alert band per campaign and each cap's per-period state.
 */
import type { FeatureDataSections } from '../../host/featureDataExport.js';
import { exportAttributionSettings } from './attributionSettings.js';
import { exportPredictions } from './predictions.js';
import { exportReallocationPlans } from './reallocation.js';
import { exportSpendCaps } from './spendCaps.js';
import { exportUtmAliases, exportUtmPolicies } from './utmGovernance.js';

export async function exportCampaignIntelData(tenantId: string): Promise<FeatureDataSections> {
  return {
    attributionSettings: await exportAttributionSettings(tenantId),
    predictions: await exportPredictions(tenantId),
    reallocationPlans: await exportReallocationPlans(tenantId),
    spendCaps: await exportSpendCaps(tenantId),
    utmPolicies: await exportUtmPolicies(tenantId),
    utmAliases: await exportUtmAliases(tenantId),
  };
}
