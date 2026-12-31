/**
 * ADR 1227 P5 (PRV-7) — the campaign-playbooks business export: drafts,
 * published versions, the agency config layers, installations per client org,
 * content-slot apply state and rollouts. The installed-workflow index is derived
 * from the installations and stays out.
 */
import type { FeatureDataSections } from '../../host/featureDataExport.js';
import { exportPlaybookContentRows } from './contentService.js';
import { exportPlaybookAgencyLayers, exportPlaybookInstallations } from './installService.js';
import { exportPlaybookDrafts, exportPlaybookVersions } from './playbookStore.js';
import { exportPlaybookRollouts } from './rolloutService.js';

export async function exportCampaignPlaybooksData(tenantId: string): Promise<FeatureDataSections> {
  return {
    drafts: await exportPlaybookDrafts(tenantId),
    versions: await exportPlaybookVersions(tenantId),
    agencyLayers: await exportPlaybookAgencyLayers(tenantId),
    installations: await exportPlaybookInstallations(tenantId),
    contentSlots: await exportPlaybookContentRows(tenantId),
    rollouts: await exportPlaybookRollouts(tenantId),
  };
}
