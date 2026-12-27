/**
 * ADR 0946 P0 — campaign-orchestration subject erasure (ADR 0464 store
 * ledger). A variant set is the org's creative record that reviews and
 * experiments name by hash, and a campaign is org marketing state, so neither
 * is deleted on erasure: `createdBy` is tombstoned on every variant-set version
 * and every campaign (the `brand` eraser precedent). This took
 * `campaign-orchestration:campaign` off the actor-attribution debt ledger.
 */
import { registerSubjectEraser, type SubjectEraseReport } from '../../../host/subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../../host/subjectExport.js';
import { subjectKeyForms, ERASED_USER_REF } from '../../../host/subjectErasureRedaction.js';
import { eraseVariantSetAuthor, variantSetVersionsCreatedBy } from './variantSetService.js';
import { campaignActorRows, eraseCampaignAuthor } from '../campaignService.js';
import { eraseImportReporters, importReportsBy } from '../adUploadReports.js';

export async function eraseCampaignVariantSetSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return { rowsTouched: 0 }; // never an unscoped sweep
  const forms = subjectKeyForms(subjectKey).forms;
  // eraseCampaignAuthor also tombstones the actor on each version snapshot (census wave F).
  // ADR 1310 D8 — and on each "this file imported" report they made (the report is kept).
  const rowsTouched = (await eraseVariantSetAuthor(tenantId, forms, ERASED_USER_REF)) + (await eraseCampaignAuthor(tenantId, forms, ERASED_USER_REF))
    + (await eraseImportReporters(tenantId, forms, ERASED_USER_REF));
  return { rowsTouched };
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseCampaignVariantSetSubject`,
 * through the read half of each of its helpers (same tenant, same forms):
 *  - `campaignVariantSetVersionsCreated`: each variant-set version they created.
 *  - `campaignsCreated`: each campaign they created.
 *  - `campaignsOwned`: each campaign they are the owner of (CMP-01).
 *  - `campaignVersionsActedOn`: each campaign version snapshot they were the actor on.
 *  - `adUploadImportsReported`: each platform whose upload file they reported as imported (ADR 1310 D8).
 * Identifiers, names and times only; not the creative concepts or the snapshot. Read only.
 */
export async function exportCampaignVariantSetSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return {};
  const forms = subjectKeyForms(subjectKey).forms;
  const sets = await variantSetVersionsCreatedBy(tenantId, forms);
  const { campaigns, versions, owned } = await campaignActorRows(tenantId, forms);
  const reports = await importReportsBy(tenantId, forms);
  return {
    ...(sets.length ? { campaignVariantSetVersionsCreated: sets } : {}),
    ...(campaigns.length ? { campaignsCreated: campaigns } : {}),
    ...(versions.length ? { campaignVersionsActedOn: versions } : {}),
    ...(owned.length ? { campaignsOwned: owned } : {}), // CMP-01
    ...(reports.length ? { adUploadImportsReported: reports } : {}), // ADR 1310 D8
  };
}

export function registerVariantSetErasure(): void {
  registerSubjectEraser(eraseCampaignVariantSetSubject);
  registerSubjectExporter(exportCampaignVariantSetSubject, { mirrors: ['eraseCampaignVariantSetSubject'] }); // ADR 1170 P2
}
