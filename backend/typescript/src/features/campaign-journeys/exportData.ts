/**
 * ADR 1227 P5 (PRV-7) — the campaign-journeys business export: the workspace's
 * journey enrollments and each client org's send windows.
 */
import type { FeatureDataSections } from '../../host/featureDataExport.js';
import { exportJourneyEnrollments } from './journeyService.js';
import { exportSendPolicies } from './sendPolicy.js';

export async function exportCampaignJourneysData(tenantId: string): Promise<FeatureDataSections> {
  return { enrollments: await exportJourneyEnrollments(tenantId), sendPolicies: await exportSendPolicies(tenantId) };
}
