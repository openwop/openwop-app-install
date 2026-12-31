/**
 * ADR 1227 P5 (PRV-7) — the profiles business export: the descriptive profile of
 * each user of this workspace, and the workspace directory's opt-ins.
 */
import type { FeatureDataSections } from '../../host/featureDataExport.js';
import { exportWorkspaceShares } from './directory.js';
import { exportProfiles } from './profilesService.js';

export async function exportProfilesData(tenantId: string): Promise<FeatureDataSections> {
  return { profiles: await exportProfiles(tenantId), directory: await exportWorkspaceShares(tenantId) };
}
