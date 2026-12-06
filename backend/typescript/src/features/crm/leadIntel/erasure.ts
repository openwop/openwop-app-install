/** ADR0954 P4 recovery: visitor submissions live on the contact-owner primary;
 * frozen evidence and assessments live on the grade primary. The existing
 * contact closure fences both before text is removed, including absent rows.
 * Subject erasure and hard contact deletion use this same idempotent path. */
import { onCrmRecordDeleted } from '../../../host/crmRecordLifecycle.js';
import { declarePiiFields } from '../../../host/dataClassification.js';
import { registerSubjectEraser, type SubjectEraseReport } from '../../../host/subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../../host/subjectExport.js';
import { deleteAssessmentsOf } from './assessment.js';
import { closeLeadBinding, hasLeadBinding, leadOrgOf, readLeadIntelForExport } from './leadStore.js';
import { getContact } from '../contactsService.js';
import { deleteStatedAnswers } from './statedAnswers.js';

/** Idempotent; a key that is no contact of this tenant touches nothing. */
export async function eraseLeadIntelSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey) return { rowsTouched: 0 };
  const contact = await getContact(subjectKey);
  if (contact?.tenantId === tenantId || await hasLeadBinding(tenantId, subjectKey)) await closeLeadBinding(tenantId, subjectKey);
  let rowsTouched = await deleteStatedAnswers(tenantId, subjectKey);
  const orgId = await leadOrgOf(tenantId, subjectKey);
  if (orgId) rowsTouched += await deleteAssessmentsOf(tenantId, orgId, subjectKey);
  return { rowsTouched };
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseLeadIntelSubject`, gated the
 * SAME way (the key is a contact of this tenant, or has a lead binding here).
 *  - `leadStatedAnswers`: each submission the visitor stated (answers, when).
 *  - `leadProfiles`: the client the contact is a lead of: source, status,
 *    when. The member who bound it and the assigned owner are
 *    `other-participant`; the routing history (other members' ids) is left out.
 *  - `leadGrades`: the grade the model gave: model, score, band, signal parts.
 *  - `leadAssessments`: each qualification assessment: answers with their
 *    evidence references, summary, band adjustment and reason.
 *  - `leadQualificationEvidence`: the evidence frozen for each qualification
 *    run: kind, label, text, when (no fingerprint).
 * Reservation pins, digests and the requester hash are left out. Rows already
 * closed by an erasure are not returned. Read only.
 */
export async function exportLeadIntelSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const contact = await getContact(subjectKey);
  if (contact?.tenantId !== tenantId && !(await hasLeadBinding(tenantId, subjectKey))) return {};
  const r = await readLeadIntelForExport(tenantId, subjectKey);
  const stated = r.stated.map((sub) => ({ contactId: subjectKey, ...(r.boundOrg ? { orgId: r.boundOrg } : {}), submissionId: sub.submissionId, at: sub.at, answers: sub.answers }));
  return {
    ...(stated.length ? { leadStatedAnswers: stated } : {}),
    ...(r.profiles.length ? { leadProfiles: r.profiles } : {}),
    ...(r.grades.length ? { leadGrades: r.grades } : {}),
    ...(r.assessments.length ? { leadAssessments: r.assessments } : {}),
    ...(r.evidence.length ? { leadQualificationEvidence: r.evidence } : {}),
  };
}

export function registerLeadIntelErasure(): void {
  registerSubjectEraser(eraseLeadIntelSubject);
  registerSubjectExporter(exportLeadIntelSubject, { mirrors: ['eraseLeadIntelSubject'] });
  onCrmRecordDeleted('crm-lead-intel', async ({ tenantId, entity, recordId }) => {
    if (entity === 'contact') await eraseLeadIntelSubject(tenantId, recordId);
  });
  // Generic field names: mask them for these two stores only, never repo-wide.
  declarePiiFields('crm:lead-profile-of', ['statedSubmissions'], { maskGloballyByFieldName: false });
  declarePiiFields('crm:lead-grade', ['assessments', 'qualificationReads'], { maskGloballyByFieldName: false });
}
