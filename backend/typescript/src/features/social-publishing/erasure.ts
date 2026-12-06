/**
 * Social publishing subject erasure (ADR 0464 store ledger). A post is the
 * client's content, so it is kept; the person in it (`createdBy`,
 * `approval.decidedBy`) becomes the erased-user tombstone. Tenant-scoped only: a
 * principal id is not issuer-qualified, so it is never matched in another tenant.
 */
import { registerSubjectEraser, type SubjectEraseReport } from '../../host/subjectErasure.js';
import { subjectKeyForms, ERASED_USER_REF } from '../../host/subjectErasureRedaction.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { eraseSocialPostSubjects, listPostsForSubjectExport } from './postService.js';

export async function eraseSocialPublishingSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return { rowsTouched: 0 }; // never an unscoped sweep
  return { rowsTouched: await eraseSocialPostSubjects(tenantId, subjectKeyForms(subjectKey).forms, ERASED_USER_REF) };
}

export function registerSocialPublishingErasure(): void {
  registerSubjectEraser(eraseSocialPublishingSubject);
  registerSubjectExporter(exportSocialPublishingSubject, { mirrors: ['eraseSocialPublishingSubject'] });
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseSocialPublishingSubject`,
 * matched the SAME way (`subjectKeyForms` against `createdBy` and
 * `approval.decidedBy`, this tenant only):
 *  - `socialPostsCreated`: posts the person drafted: id, org, campaign, platform,
 *    the text and link they wrote, AI disclosure, schedule, status, publish time
 *    and times, and the approver masked as `other-participant` when it is
 *    someone else;
 *  - `socialPostsDecided`: posts they approved or rejected that someone else
 *    drafted: id, org, platform, status and times, the drafter masked. Not the
 *    other person's text.
 * Left out: the platform account ref, connection id, platform post id and URL,
 * media ids, content hash, approval id, scheduler job id, the generating run and
 * the last error. Read only.
 */
export async function exportSocialPublishingSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const mask = (v: string): string => (forms.has(v) ? v : 'other-participant');
  const created: unknown[] = [];
  const decided: unknown[] = [];
  for (const p of await listPostsForSubjectExport(tenantId)) {
    const decider = p.approval?.decidedBy;
    const base = { postId: p.postId, orgId: p.orgId, platform: p.platform, status: p.status, createdAt: p.createdAt, updatedAt: p.updatedAt };
    if (forms.has(p.createdBy)) {
      created.push({
        ...base, ...(p.campaignId ? { campaignId: p.campaignId } : {}), text: p.text, ...(p.link ? { link: p.link } : {}),
        aiDisclosure: p.aiDisclosure, ...(p.scheduledFor ? { scheduledFor: p.scheduledFor } : {}), ...(p.publishedAt ? { publishedAt: p.publishedAt } : {}),
        createdBy: p.createdBy, ...(decider ? { decidedBy: mask(decider) } : {}),
      });
    } else if (decider && forms.has(decider)) {
      decided.push({ ...base, createdBy: mask(p.createdBy), decidedBy: decider });
    }
  }
  return {
    ...(created.length ? { socialPostsCreated: created } : {}),
    ...(decided.length ? { socialPostsDecided: decided } : {}),
  };
}
