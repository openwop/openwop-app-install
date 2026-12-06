/**
 * Campaign playbooks subject erasure (ADR 0464 store ledger). Playbooks and installations are
 * the agency's method and configuration, so they are never deleted on a person's erasure. What
 * goes is the person in them: `updatedBy` / `publishedBy` / `installedBy` / history `by` become
 * the erased-user tombstone. Tenant-scoped only (a principal id is not issuer-qualified).
 */
import { registerSubjectEraser, type SubjectEraseReport } from '../../host/subjectErasure.js';
import { subjectKeyForms, ERASED_USER_REF } from '../../host/subjectErasureRedaction.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { erasePlaybookAuthors, playbookAuthorRows } from './playbookStore.js';
import { eraseInstallers, installerRows } from './installService.js';
import { eraseRolloutPeople, rolloutPeopleRows } from './rolloutService.js';
import { declarePiiFields } from '../../host/dataClassification.js';

// Census wave F — each is an author's member id, tombstoned by the eraser below.
declarePiiFields('campaign-playbooks:agency-layer', ['updatedBy'], { maskGloballyByFieldName: false });
declarePiiFields('campaign-playbooks:draft', ['updatedBy'], { maskGloballyByFieldName: false });
declarePiiFields('campaign-playbooks:version', ['publishedBy'], { maskGloballyByFieldName: false });

export async function eraseCampaignPlaybooksSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return { rowsTouched: 0 };
  const forms = subjectKeyForms(subjectKey).forms;
  return { rowsTouched: (await erasePlaybookAuthors(tenantId, forms, ERASED_USER_REF)) + (await eraseInstallers(tenantId, forms, ERASED_USER_REF)) + (await eraseRolloutPeople(tenantId, forms, ERASED_USER_REF)) };
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseCampaignPlaybooksSubject`,
 * through the read half of each helper the eraser calls (same forms, same tenant):
 *  - `playbookDraftsSaved` / `playbookVersionsPublished`: what the person authored.
 *  - `playbookInstallations`: installs they made or upgraded (their history entries).
 *  - `playbookAgencyLayersSaved`: agency layers they last saved.
 *  - `playbookRollouts`: rollouts they requested, decided or moved a client in.
 * The playbook bodies and layer values (the agency's method) stay out; anyone
 * else named is `other-participant`. Read only.
 */
export async function exportCampaignPlaybooksSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return {};
  const forms = subjectKeyForms(subjectKey).forms;
  const authored = await playbookAuthorRows(tenantId, forms);
  const installed = await installerRows(tenantId, forms);
  const rollouts = await rolloutPeopleRows(tenantId, forms);
  return {
    ...(authored.drafts.length ? { playbookDraftsSaved: authored.drafts } : {}),
    ...(authored.versions.length ? { playbookVersionsPublished: authored.versions } : {}),
    ...(installed.installs.length ? { playbookInstallations: installed.installs } : {}),
    ...(installed.agencyLayers.length ? { playbookAgencyLayersSaved: installed.agencyLayers } : {}),
    ...(rollouts.length ? { playbookRollouts: rollouts } : {}),
  };
}

export function registerCampaignPlaybooksErasure(): void {
  registerSubjectEraser(eraseCampaignPlaybooksSubject);
  registerSubjectExporter(exportCampaignPlaybooksSubject, { mirrors: ['eraseCampaignPlaybooksSubject'] }); // ADR 1170 P2
}
