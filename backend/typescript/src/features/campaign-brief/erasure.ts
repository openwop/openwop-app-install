/**
 * Data A+ assessment and ADR 0464 census wave F (user decision 2026-11-27) — the
 * campaign-brief subject eraser.
 *
 * Every campaign-brief store (personas, briefs and their versions, ad angles,
 * hooks, targeting packs, voice-of-customer evidence) is org marketing collateral
 * that names the member who authored it. The decision recorded for these rows
 * (KB-3: "re-attribute, do not delete") is honoured: the rows stay, and the
 * member's id (`createdBy`, and `actor` on a brief-version snapshot) becomes the
 * erased-user marker by a fresh-read compare-and-swap (`tombstoneSubjectFields`),
 * the same re-attribution campaign-ops, CRM and commerce use.
 *
 * Matching is `subjectKeyForms` (every spelling a writer may have stored), never a
 * substring. Tenant-scoped only: a principal id is not issuer-qualified.
 *
 * Not reached, stated rather than implied: free text a member typed INTO a brief,
 * a persona or a hook is org content and stays, and third-party prose quoted
 * inside voice-of-customer evidence is NOT reachable by an id-keyed eraser and is
 * not claimed as covered.
 */
import { registerSubjectEraser, type SubjectEraseReport } from '../../host/subjectErasure.js';
import { subjectKeyForms, ERASED_USER_REF } from '../../host/subjectErasureRedaction.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { listPersonasAuthoredBy, tombstonePersonaActors } from './personaService.js';
import { listBriefsAuthoredBy, listBriefVersionsAuthoredBy, tombstoneBriefActors } from './briefService.js';
import { listAnglesAuthoredBy, tombstoneAngleActors } from './angleService.js';
import { listHooksAuthoredBy, tombstoneHookActors } from './hookBankService.js';
import { listPacksAuthoredBy, tombstoneTargetingActors } from './targetingService.js';
import { listEvidenceAuthoredBy, tombstoneVocActors } from './vocService.js';

// The member ids each store records, in colon form so the census reads the store
// as subject-bearing and checks this eraser covers it.
const ACTOR = { maskGloballyByFieldName: false } as const;
declarePiiFields('campaign-brief:brief', ['createdBy'], ACTOR);
declarePiiFields('campaign-brief:briefversion', ['actor'], ACTOR);
declarePiiFields('campaign-brief:persona', ['createdBy'], ACTOR);
declarePiiFields('campaign-brief:hook', ['createdBy', 'decidedBy'], ACTOR);
declarePiiFields('campaign-brief:ad-angle', ['createdBy'], ACTOR);
declarePiiFields('campaign-brief:targeting-pack', ['createdBy'], ACTOR);
declarePiiFields('campaign-brief:voc-evidence', ['createdBy'], ACTOR);

export async function eraseCampaignBriefSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return { rowsTouched: 0 }; // never an unscoped sweep
  const { forms } = subjectKeyForms(subjectKey);
  const rowsTouched = (await tombstoneBriefActors(tenantId, forms))
    + (await tombstonePersonaActors(tenantId, forms))
    + (await tombstoneHookActors(tenantId, forms))
    + (await tombstoneAngleActors(tenantId, forms))
    + (await tombstoneTargetingActors(tenantId, forms))
    + (await tombstoneVocActors(tenantId, forms));
  return { rowsTouched };
}

/** Called from the feature's route registration, regardless of the toggle: an
 *  erasure obligation is not a purchased feature (the CONS-5 reasoning). */
export function registerCampaignBriefErasure(): void {
  registerSubjectEraser(eraseCampaignBriefSubject);
  registerSubjectExporter(exportCampaignBriefSubject, { mirrors: ['eraseCampaignBriefSubject'] });
}

/** ADR 1170 P2 — the campaign-brief rows a person authored (what the eraser re-attributes). */
export async function exportCampaignBriefSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const forms = subjectKeyForms(subjectKey).forms;
  const all: Record<string, unknown[]> = {
    personas: await listPersonasAuthoredBy(tenantId, forms),
    briefs: await listBriefsAuthoredBy(tenantId, forms),
    briefVersions: await listBriefVersionsAuthoredBy(tenantId, forms),
    angles: await listAnglesAuthoredBy(tenantId, forms),
    hooks: await listHooksAuthoredBy(tenantId, forms),
    packs: await listPacksAuthoredBy(tenantId, forms),
    evidence: await listEvidenceAuthoredBy(tenantId, forms),
  };
  return Object.fromEntries(Object.entries(all).filter(([, rows]) => rows.length > 0));
}
