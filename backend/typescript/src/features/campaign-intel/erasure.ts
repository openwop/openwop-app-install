/**
 * Campaign intelligence subject erasure (ADR 0464 store ledger; ADRs 0952, 0956).
 * Keep client configuration, tombstone its actors. A spend cap (and a
 * reallocation plan, the client's spend record) keeps protecting a client's spend
 * after its author leaves, so it is never deleted on a person's erasure. What
 * goes is the person in it: `createdBy` becomes the erased-user tombstone.
 * Tenant-scoped only: a principal id is not issuer-qualified, so it is never
 * matched in another tenant.
 */
import { registerSubjectEraser, subjectEraserRowGuard, type SubjectEraseReport } from '../../host/subjectErasure.js';
import { subjectKeyForms, ERASED_USER_REF } from '../../host/subjectErasureRedaction.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { eraseSpendCapCreators, spendCapsCreatedBy } from './spendCaps.js';
import { erasePlanCreators, plansNamingSubject } from './reallocation.js';
import { eraseUtmGovernanceActors, utmGovernanceActorRows } from './utmGovernance.js';
import { attributionSettingsSavedBy, eraseAttributionSettingsActors } from './attributionSettings.js';
import { erasePredictionCreators, predictionsCreatedBy } from './predictions.js';
import { declarePiiFields } from '../../host/dataClassification.js';

// Census wave F — each is an editor's member id, tombstoned by the eraser below.
declarePiiFields('campaign-intel:attribution-settings', ['updatedBy'], { maskGloballyByFieldName: false });
declarePiiFields('campaign-intel:utm-policy', ['updatedBy'], { maskGloballyByFieldName: false });

export async function eraseCampaignIntelSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return { rowsTouched: 0 }; // never an unscoped sweep
  const { forms } = subjectKeyForms(subjectKey);
  // ADR 1237 P5 — each store is a step: one that fails is recorded, and the next still runs.
  const guard = subjectEraserRowGuard('eraseCampaignIntelSubject');
  let rowsTouched = 0;
  rowsTouched += (await guard.row(() => eraseSpendCapCreators(tenantId, forms, ERASED_USER_REF), 'eraseSpendCapCreators')) ?? 0;
  rowsTouched += (await guard.row(() => erasePlanCreators(tenantId, forms, ERASED_USER_REF), 'erasePlanCreators')) ?? 0;
  rowsTouched += (await guard.row(() => eraseUtmGovernanceActors(tenantId, forms, ERASED_USER_REF), 'eraseUtmGovernanceActors')) ?? 0;
  rowsTouched += (await guard.row(() => eraseAttributionSettingsActors(tenantId, forms, ERASED_USER_REF), 'eraseAttributionSettingsActors')) ?? 0;
  rowsTouched += (await guard.row(() => erasePredictionCreators(tenantId, forms, ERASED_USER_REF), 'erasePredictionCreators')) ?? 0;
  guard.done();
  return { rowsTouched };
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseCampaignIntelSubject`, through
 * the read half of each helper the eraser calls (same forms, same tenant):
 *  - `spendCapsCreated`: each spend cap the person created (limit, period).
 *  - `reallocationPlans`: each budget plan that names them, with their role
 *    (proposer, withdrawer, submitter); other people are `other-participant`.
 *  - `utmPoliciesSaved` / `utmAliasesCreated`: the UTM governance they set.
 *  - `attributionSettingsSaved`: the attribution settings they last saved.
 *  - `predictionsSaved`: each budget plan or forecast they saved (ADR 1305).
 * Read only.
 */
export async function exportCampaignIntelSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const capsRows = await spendCapsCreatedBy(tenantId, forms);
  const planRows = await plansNamingSubject(tenantId, forms);
  const utm = await utmGovernanceActorRows(tenantId, forms);
  const attribution = await attributionSettingsSavedBy(tenantId, forms);
  const saved = await predictionsCreatedBy(tenantId, forms);
  return {
    ...(capsRows.length ? { spendCapsCreated: capsRows } : {}),
    ...(planRows.length ? { reallocationPlans: planRows } : {}),
    ...(utm.policies.length ? { utmPoliciesSaved: utm.policies } : {}),
    ...(utm.aliases.length ? { utmAliasesCreated: utm.aliases } : {}),
    ...(attribution.length ? { attributionSettingsSaved: attribution } : {}),
    ...(saved.length ? { predictionsSaved: saved } : {}),
  };
}

export function registerCampaignIntelErasure(): void {
  registerSubjectEraser(eraseCampaignIntelSubject);
  registerSubjectExporter(exportCampaignIntelSubject, { mirrors: ['eraseCampaignIntelSubject'] }); // ADR 1170 P2
}
