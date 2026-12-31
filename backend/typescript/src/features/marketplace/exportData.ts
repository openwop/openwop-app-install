/**
 * ADR 1227 P5 (PRV-7) — the marketplace business export: the workspace's pack
 * reviews and the provenance of each imported SKILL.md agent.
 */
import type { FeatureDataSections } from '../../host/featureDataExport.js';
import { exportMarketplaceReviews } from './reviewService.js';
import { exportImportedSkills } from './skillImport/service.js';

export async function exportMarketplaceData(tenantId: string): Promise<FeatureDataSections> {
  return { reviews: await exportMarketplaceReviews(tenantId), importedSkills: await exportImportedSkills(tenantId) };
}
