/**
 * ADR 1039 D7 (CB82WF-7) — DSAR erasure for creative briefs.
 *
 * Every row here is the org's creative record that a person happened to author
 * or last touch: a brief, its version snapshots, a render (the provenance of a
 * library asset) and a client org's grounding opt-in. So the erasure is
 * RE-ATTRIBUTE, not delete (the ADR 0464 actor-attribution rule), with the
 * tombstone as the target: `createdBy`/`updatedBy` on briefs, `capturedBy` on
 * versions, `createdBy` on renders and `updatedBy` on grounding settings.
 *
 * Matching is `subjectKeyForms` (every spelling a writer may have stored,
 * including the doubled `user:user:`), never a raw string compare. Each rewrite
 * is its own compare-and-swap and never goes through `mutateBrief`, which would
 * bump the version, snapshot and demote an approved brief; a row it cannot
 * rewrite after three lost races fails the eraser rather than being skipped.
 * Run ids and the `'workflow'` literal in `createdBy` are left alone, unless a
 * subject's raw id IS one of those strings (`subjectKeyForms` includes the bare
 * id; real ids are opaque hashes, so this is stated rather than special-cased).
 *
 * Not reached, stated rather than implied: free text a person typed INTO a brief
 * (scene, directions) is org content and stays; a brief's comment threads are
 * erased by the comments feature's own eraser.
 */
import { registerSubjectEraser, type SubjectEraseReport } from '../../host/subjectErasure.js';
import { subjectKeyForms } from '../../host/subjectErasureRedaction.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { listBriefRowsForSubjectExport, tombstoneBriefActors } from './creativeBriefsService.js';
import { listRendersForSubjectExport, tombstoneRenderActors } from './render/renderService.js';
import { listGroundingSettingsForSubjectExport, tombstoneGroundingActors } from './groundingSettings.js';
import { declarePiiFields } from '../../host/dataClassification.js';

// Census wave F — each is a member id, tombstoned by the eraser below.
declarePiiFields('creative-briefs:grounding-settings', ['updatedBy'], { maskGloballyByFieldName: false });
declarePiiFields('creative-briefs:version', ['capturedBy'], { maskGloballyByFieldName: false });

/** Same token as documents/media/environments — "erased on request", not "nobody". */
export const ERASED_SUBJECT = 'erased:subject';

export async function eraseCreativeBriefsSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey) return { rowsTouched: 0 };
  const { forms } = subjectKeyForms(subjectKey);
  const rowsTouched = (await tombstoneBriefActors(tenantId, forms, ERASED_SUBJECT))
    + (await tombstoneRenderActors(tenantId, forms, ERASED_SUBJECT))
    + (await tombstoneGroundingActors(tenantId, forms, ERASED_SUBJECT));
  return { rowsTouched };
}

/** Registered from `feature.ts` with the routes (the media/brand precedent). */
export function registerCreativeBriefsErasure(): void {
  registerSubjectEraser(eraseCreativeBriefsSubject);
  registerSubjectExporter(exportCreativeBriefsSubject, { mirrors: ['eraseCreativeBriefsSubject'] });
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseCreativeBriefsSubject`, matched
 * the SAME way (`subjectKeyForms` against `createdBy`/`updatedBy` on briefs,
 * `capturedBy` on versions, `createdBy` on renders, `updatedBy` on grounding
 * settings, this tenant's rows only). Every row is the org's creative record, so
 * what comes back is the person's ATTRIBUTION on it, not the content:
 *  - `creativeBriefsAttributed`: id, org, title, asset type, status, version and
 *    times, with the other of creator/updater masked as `other-participant`;
 *  - `creativeBriefVersionsCaptured`: version id, brief, version and time, without
 *    the snapshot;
 *  - `creativeRendersCreated`: render id, brief, template, brief version and time;
 *  - `creativeGroundingSettings`: the client org and the edit-mode flag they set.
 * Left out: scene, directions and every other content field, version snapshots,
 * render copy, layer and composed media ids and hashes, brand snapshots, reel
 * prompts. Read only.
 */
export async function exportCreativeBriefsSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const mask = (v: string): string => (forms.has(v) ? v : 'other-participant');
  const { briefs, versions } = await listBriefRowsForSubjectExport(tenantId);
  const briefRows = briefs
    .filter((b) => forms.has(b.createdBy) || forms.has(b.updatedBy))
    .map((b) => ({
      briefId: b.briefId, orgId: b.orgId, title: b.title, assetType: b.assetType, status: b.status, version: b.version,
      createdBy: mask(b.createdBy), updatedBy: mask(b.updatedBy), createdAt: b.createdAt, updatedAt: b.updatedAt,
    }));
  const versionRows = versions
    .filter((v) => forms.has(v.capturedBy))
    .map((v) => ({ versionId: v.versionId, briefId: v.briefId, orgId: v.orgId, version: v.version, capturedBy: v.capturedBy, capturedAt: v.capturedAt }));
  const renderRows = (await listRendersForSubjectExport(tenantId))
    .filter((r) => forms.has(r.createdBy))
    .map((r) => ({
      renderId: r.renderId, briefId: r.briefId, orgId: r.orgId, briefVersion: r.briefVersion, templateId: r.templateId,
      kind: r.reel ? 'reel' : 'image', createdBy: r.createdBy, createdAt: r.createdAt,
    }));
  const groundingRows = (await listGroundingSettingsForSubjectExport(tenantId))
    .filter((g) => forms.has(g.updatedBy))
    .map((g) => ({ orgId: g.orgId, editModeEnabled: g.editModeEnabled, updatedBy: g.updatedBy, updatedAt: g.updatedAt }));
  return {
    ...(briefRows.length ? { creativeBriefsAttributed: briefRows } : {}),
    ...(versionRows.length ? { creativeBriefVersionsCaptured: versionRows } : {}),
    ...(renderRows.length ? { creativeRendersCreated: renderRows } : {}),
    ...(groundingRows.length ? { creativeGroundingSettings: groundingRows } : {}),
  };
}
