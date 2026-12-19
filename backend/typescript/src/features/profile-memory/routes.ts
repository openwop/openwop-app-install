/**
 * Personal memory routes (ADR 0041) — host-extension, best-effort.
 *
 * The human counterpart of the per-agent Knowledge surface (ADR 0038): a person
 * trains their OWN profile with personal memories (facts/notes), building toward
 * a digital twin of themselves. Memories live in the shared RFC-0004 store under
 * `user:<userId>` (the subject-memory seam), NEVER inlined into the descriptive
 * `Profile` record (ADR 0005 boundary).
 *
 * Surface under /v1/host/openwop-app/profiles/me/memory:
 *   GET    /                 list the caller's own memories (newest first)
 *   POST   /                 add a memory                          [self only]
 *   DELETE /:noteId          remove a memory                       [self only]
 *
 * Authority is INTRINSIC self-ownership: every handler keys the subject on the
 * caller's OWN resolved `userId` (a caller can only ever touch their own memory).
 * Tenant-scoped (CTI-1 — `tenantId` bound from the principal). ADR 0041 § Correction
 * (2026-06-15) graduated it off its toggle; core-shrink W2 (ADR 1241) restored the
 * toggle (`profile-memory`, default ON): the add handler asks it first (404 while off).
 * Listing and DELETE never do: while it is off no agent recalls or writes the notes
 * (`host/personalMemoryGate.ts`, user decision 2026-12-17), but they stay stored, so
 * their owner can always see and erase them. `resolveCallerUser` fails closed for anonymous callers.
 *
 * @see docs/adr/0041-subject-memory.md
 */

import { OpenwopError } from '../../types.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { resolveCallerUser } from '../users/usersGuards.js';
import { requireFeatureEnabled } from '../featureRoute.js';
import { addSubjectNote, listSubjectNotes, removeSubjectNote, countRecallOnlyEntries, forgetLearnedFact, type MemorySubject } from '../../host/subjectMemory.js';

/** Core-shrink W2 (ADR 1241) — Personal Memory's toggle id (= the feature id), default
 *  ON. `feature.ts` spells it literally for gen-distribution. */
export const PROFILE_MEMORY_TOGGLE = 'profile-memory';
export const PROFILE_MEMORY_LABEL = 'Personal memory';

export function registerProfileMemoryRoutes(deps: RouteDeps): void {
  const { app } = deps;
  const BASE = '/host/openwop-app/profiles/me/memory';

  const selfSubject = (userId: string): MemorySubject => ({ kind: 'user', id: userId });

  // GET /me/memory — the caller's own memories.
  app.get(BASE, async (req, res, next) => {
    try {
      // Core-shrink W2 (user decision 2026-12-17, "off means off") — listing is never
      // refused, whatever the toggle says: while Personal Memory is off nothing is recalled
      // or written, but the notes stay stored, so their owner must always be able to see
      // them and erase them. Only adding is toggle-gated.
      const user = await resolveCallerUser(req);
      const [notes, recallOnlyCount] = await Promise.all([
        listSubjectNotes(user.tenantId, selfSubject(user.userId)),
        // MEM-UX-1 — what the assistant recalls but this list does not show.
        countRecallOnlyEntries(user.tenantId, selfSubject(user.userId)),
      ]);
      res.json({ notes, recallOnlyCount });
    } catch (err) { next(err); }
  });

  // POST /me/memory — add a memory. Validation + cap are owned by the seam.
  app.post(BASE, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, PROFILE_MEMORY_TOGGLE, PROFILE_MEMORY_LABEL); // core-shrink W2 — 404 while off
      const user = await resolveCallerUser(req);
      await addSubjectNote(user.tenantId, selfSubject(user.userId), (req.body ?? {})?.content);
      res.status(201).json({ notes: await listSubjectNotes(user.tenantId, selfSubject(user.userId)) });
    } catch (err) { next(err); }
  });

  // DELETE /me/memory/:noteId — remove a memory (only a curated memory is
  // removable). 404 when none matched (no existence leak).
  app.delete(`${BASE}/:noteId`, async (req, res, next) => {
    try {
      // Core-shrink W2 review — deleting is never refused, whatever the toggle says: host
      // recall keeps using a note while Personal Memory is off, so its owner must be able
      // to remove it (and forget a learned fact). Only reading and adding are toggle-gated.
      const user = await resolveCallerUser(req);
      // ADR 0982 D6 — read the row first: deleting a LEARNED fact also tells the extraction lane
      // never to learn it again. `removeSubjectNote` deletes by id and cannot know the source.
      const learned = (await listSubjectNotes(user.tenantId, selfSubject(user.userId)))
        .find((n) => n.id === req.params.noteId && n.source === 'auto-extract');
      // Tombstone FIRST (MAE2CD-5): if it failed after the delete, a retry would 404 and the
      // tombstone would never be written. A tombstone for a fact still present is harmless.
      if (learned) await forgetLearnedFact(user.tenantId, selfSubject(user.userId), learned.content);
      const outcome = await removeSubjectNote(user.tenantId, selfSubject(user.userId), req.params.noteId);
      if (!outcome.removed) throw new OpenwopError('not_found', 'Memory not found.', 404, { noteId: req.params.noteId });
      // ADR 0666 D2 follow-up — 204 only when the recall index was ALSO cleared. When it was
      // not, the note is deleted but the assistant may still recall it until the index catches
      // up, and a bare 204 would be the same unqualified success the eraser stopped claiming.
      // 200 + the flag rather than an error: the durable delete SUCCEEDED, so failing the
      // request would be a second lie (a retry would 404 and the person could never finish).
      // The client rendering of this is filed as `PKWF-15` — the wire is honest first.
      if (outcome.recallCleared) { res.status(204).end(); return; }
      res.status(200).json({ removed: true, recallCleared: false });
    } catch (err) { next(err); }
  });
}
