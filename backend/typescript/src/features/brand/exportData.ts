/**
 * ADR 1227 P5 (PRV-7) — the brand feature's business export: brands, their change
 * history, rule proposals, custom fonts and the workspace identity pointer.
 */
import type { FeatureDataSections } from '../../host/featureDataExport.js';
import { exportBrandRows } from './brandService.js';
import { exportBrandFonts } from './brandFonts.js';
import { exportRuleProposals } from './ruleImport.js';
import { getWorkspaceIdentityPointer } from './workspaceIdentity.js';

export async function exportBrandData(tenantId: string): Promise<FeatureDataSections> {
  const { brands, brandAudit } = await exportBrandRows(tenantId);
  const pointer = await getWorkspaceIdentityPointer(tenantId);
  return {
    brands,
    brandAudit,
    ruleProposals: await exportRuleProposals(tenantId),
    fonts: await exportBrandFonts(tenantId),
    workspaceIdentity: pointer ? [pointer] : [],
  };
}
