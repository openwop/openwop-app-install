/**
 * DSAR erasure for creative video (ADR 1051 D8).
 *
 * - `creative-video:job` — RE-ATTRIBUTED, not deleted. A job is the org's record
 *   that money was spent and, for an avatar, that someone attested consent; the
 *   evidence that matters (`attestedAt`, `textVersion`, `avatarId`) names nobody,
 *   so it stays. Every field that names the subject becomes `ERASED_USER_REF`
 *   (`createdBy`, `submitterUserId`, `likenessConsent.attestedBy`), and the prompt
 *   snippet, which may quote a person, becomes `ERASED`. `promptHash` stays: it
 *   identifies nothing. The house tombstone, not a hashed pseudonym: hashing each
 *   member id would reverse a hash.
 * - `creative-video:likeness-consent` — DELETED (the record's key names the
 *   person). An erased person can no longer run avatar workflows on it, which is
 *   right; the job snapshots keep the evidence.
 *
 * The asset carries only a pointer (`lineage.likenessConsent.jobId`), so the media
 * eraser needs no change for this feature.
 */
import type { SubjectEraseReport } from '../../host/subjectErasure.js';
import { ERASED, ERASED_USER_REF, subjectKeyForms, mentionsSubject, freeTextMentionForms } from '../../host/subjectErasureRedaction.js';
import { listJobsForTenant, getJobByHash, casJob, type VideoJob } from './entities/videoJob.js';
import { eraseLikenessConsents, listLikenessConsentsForSubjectExport } from './likenessConsent.js';
import type { SubjectExportSections } from '../../host/subjectExport.js';

/** The row with every field naming the subject tombstoned, or null when none does. */
function scrub(job: VideoJob, forms: ReadonlySet<string>): VideoJob | null {
  const createdBy = forms.has(job.createdBy);
  const submitter = !!job.submitterUserId && forms.has(job.submitterUserId);
  const attester = !!job.likenessConsent && forms.has(job.likenessConsent.attestedBy);
  // CAT-11 (ADR 1169/1170) — someone else's snippet that MENTIONS the subject
  // (an email or a tagged id, case-insensitive) is redacted too.
  const mentioned = snippetMentions(job, forms);
  if (!createdBy && !submitter && !attester && !mentioned) return null;
  return {
    ...job,
    ...(createdBy ? { createdBy: ERASED_USER_REF } : {}),
    ...(submitter ? { submitterUserId: ERASED_USER_REF } : {}),
    ...(attester && job.likenessConsent ? { likenessConsent: { ...job.likenessConsent, attestedBy: ERASED_USER_REF } } : {}),
    // The snippet is the requester's own words; redact it on THEIR erasure only.
    ...((createdBy || mentioned) && job.promptSnippet ? { promptSnippet: ERASED } : {}),
  };
}

function snippetMentions(job: VideoJob, forms: ReadonlySet<string>): boolean {
  return !!job.promptSnippet && job.promptSnippet !== ERASED && mentionsSubject(job.promptSnippet, freeTextMentionForms(forms));
}

export async function eraseCreativeVideoSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  const { forms } = subjectKeyForms(subjectKey);
  let rowsTouched = 0;
  for (const listed of await listJobsForTenant(tenantId)) {
    // CAS, re-reading on a lost race (grade-code CV83CD-8): an in-flight job writes
    // its row while it runs, and a plain put here could be overwritten by its
    // stale copy, restoring the erased fields.
    let job: VideoJob | null = listed;
    for (let attempt = 0; job && attempt < 5; attempt += 1) {
      const next = scrub(job, forms);
      if (!next) break;
      if (await casJob(job, next)) { rowsTouched += 1; break; }
      job = await getJobByHash(tenantId, job.requestHash);
    }
  }
  rowsTouched += await eraseLikenessConsents(tenantId, subjectKey);
  return { rowsTouched };
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseCreativeVideoSubject`, matched
 * the SAME way (`subjectKeyForms` against `createdBy`, `submitterUserId` and
 * `likenessConsent.attestedBy`, this tenant's jobs; the consent records' `userId`):
 *  - `creativeVideoJobs`: jobs the person requested, submitted or attested for:
 *    id, org, kind, model, status, the requested shape and times, which of the
 *    three roles are theirs (the others masked as `other-participant`), the
 *    attestation snapshot, and the prompt snippet only on a job they requested
 *    or whose snippet mentions them (the two cases the eraser redacts it);
 *  - `creativeVideoLikenessConsents`: their own attestation records.
 * Left out: provider job ids, the connection id, the request and prompt hashes,
 * the units reservation, source asset ids and hashes, the result asset id and
 * provider error text. Read only.
 */
export async function exportCreativeVideoSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const mask = (v: string): string => (forms.has(v) ? v : 'other-participant');
  const jobs: unknown[] = [];
  for (const j of await listJobsForTenant(tenantId)) {
    if (j.tenantId !== tenantId) continue;
    const createdBy = forms.has(j.createdBy);
    const submitter = !!j.submitterUserId && forms.has(j.submitterUserId);
    const attester = !!j.likenessConsent && forms.has(j.likenessConsent.attestedBy);
    const mentioned = snippetMentions(j, forms);
    if (!createdBy && !submitter && !attester && !mentioned) continue;
    jobs.push({
      jobId: j.jobId, orgId: j.orgId, kind: j.kind, ...(j.model ? { model: j.model } : {}), status: j.status,
      ...(j.requested ? { requested: j.requested } : {}),
      createdBy: mask(j.createdBy),
      ...(j.submitterUserId ? { submitterUserId: mask(j.submitterUserId) } : {}),
      ...(j.likenessConsent ? { likenessConsent: { ...j.likenessConsent, attestedBy: mask(j.likenessConsent.attestedBy) } } : {}),
      ...((createdBy || mentioned) && j.promptSnippet ? { promptSnippet: j.promptSnippet } : {}),
      createdAt: j.createdAt, updatedAt: j.updatedAt,
    });
  }
  const consents = await listLikenessConsentsForSubjectExport(tenantId, subjectKey);
  return {
    ...(jobs.length ? { creativeVideoJobs: jobs } : {}),
    ...(consents.length ? { creativeVideoLikenessConsents: consents } : {}),
  };
}
