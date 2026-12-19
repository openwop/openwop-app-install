/**
 * ADR 0942 — subject erasure for the autonomy stores (ADR 0464 store ledger).
 * Policies and bindings are the org's configuration, so they are kept; the
 * person who saved them (`createdBy` / `updatedBy`) becomes the erased-user
 * tombstone. Tenant-scoped only: a principal id is not issuer-qualified.
 */
import { registerSubjectEraser, type SubjectEraseReport } from '../subjectErasure.js';
import { subjectKeyForms, ERASED_USER_REF } from '../subjectErasureRedaction.js';
import { registerSubjectExporter, type SubjectExportSections } from '../subjectExport.js';
import { autonomyActorRows, eraseAutonomyActors } from './store.js';
import { digestItemsFor, eraseDigestItemsFor } from './notify.js';
import { eraseVetoSubjects, vetoesCastBy, vetoWindowsNaming } from './veto.js';

export async function eraseAutonomyPolicySubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return { rowsTouched: 0 };
  const forms = subjectKeyForms(subjectKey).forms;
  // The policy rows stay (actor tombstoned); the person's queued digest notices are theirs and go.
  return { rowsTouched: (await eraseAutonomyActors(tenantId, forms, ERASED_USER_REF)) + (await eraseDigestItemsFor(tenantId, forms)) + (await eraseVetoSubjects(tenantId, forms, ERASED_USER_REF)) };
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseAutonomyPolicySubject`, through
 * the read half of each helper the eraser calls (same forms, same tenant):
 *  - `autonomyBindingsSet`: each client or campaign binding the person saved.
 *  - `autonomyPoliciesSaved`: each custom policy version they saved (name, not rules).
 *  - `autonomyDigestNotices`: the daily-digest notices queued for them.
 *  - `autonomyVetoesCast`: each veto they cast, with their reason.
 *  - `autonomyVetoWindowsNamed`: each veto window whose notify spec names them
 *    (id, campaign, status only; never the other recipients). ADR 1227 P2.
 * Read only.
 */
export async function exportAutonomyPolicySubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return {};
  const forms = subjectKeyForms(subjectKey).forms;
  const { bindings, policies } = await autonomyActorRows(tenantId, forms);
  const digest = await digestItemsFor(tenantId, forms);
  const vetoes = await vetoesCastBy(tenantId, forms);
  const named = await vetoWindowsNaming(tenantId, forms);
  return {
    ...(bindings.length ? { autonomyBindingsSet: bindings } : {}),
    ...(policies.length ? { autonomyPoliciesSaved: policies } : {}),
    ...(digest.length ? { autonomyDigestNotices: digest } : {}),
    ...(vetoes.length ? { autonomyVetoesCast: vetoes } : {}),
    ...(named.length ? { autonomyVetoWindowsNamed: named } : {}),
  };
}

export function registerAutonomyPolicyErasure(): void {
  registerSubjectEraser(eraseAutonomyPolicySubject);
  registerSubjectExporter(exportAutonomyPolicySubject, { mirrors: ['eraseAutonomyPolicySubject'] }); // ADR 1170 P2
}
