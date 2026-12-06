/**
 * ADR 0879 D6 — DSAR erasure of a person's chat POSTS (S6).
 *
 * `eraseSubjectConversations` anonymizes conversation METAS (owner, participants,
 * dmKey) and deliberately keeps every conversation, because a channel or group is
 * other people's history too. Nothing reached the messages themselves, so an erased
 * member's words — and their `author_subject` id — stayed readable in every channel
 * they had posted in. This eraser closes that, in ONE tenant-scoped storage write:
 * each of the subject's messages becomes the ADR 0195 tombstone (the same thing a
 * moderator's delete leaves), its author becomes `ERASED_USER_REF`, and the session
 * is re-stamped so the search index stops matching the old text. Every conversation
 * type, not only channels: a DM and a branched copy carry the same words.
 *
 * Matching is the D0 set (`subjectKeyForms`): channel rows store
 * `userRef(<id>)`, so `user:<hash>` is written as `user:user:<hash>`. Never an alias
 * principal⇄user. Legal hold is asserted by `eraseSubject` before any eraser runs.
 *
 * Not reached here (stated, ADR 0879 D6): `meta.deletedBy` on OTHER rows the subject
 * moderated, notification excerpts (the notifications eraser's scope), and a run's
 * `configurable.task` (CH2WF-4).
 */
import { hostExtStorage } from './hostExtPersistence.js';
import { registerSubjectEraser } from './subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from './subjectExport.js';
import { ERASED_USER_REF, subjectKeyForms } from './subjectErasureRedaction.js';

export async function eraseSubjectChatPosts(tenantId: string, subjectKey: string): Promise<void> {
  if (!tenantId || !subjectKey) return;
  const refs = [...subjectKeyForms(subjectKey).forms].filter((r) => r !== ERASED_USER_REF);
  await hostExtStorage().redactChatMessagesByAuthor(tenantId, refs, ERASED_USER_REF, new Date().toISOString());
}

/** Idempotent (the seam dedupes by reference). Called from `hostSubjectErasers.ts`. */
export function registerChatPostErasure(): void {
  registerSubjectEraser(eraseSubjectChatPosts);
  registerSubjectExporter(exportSubjectChatPosts, { mirrors: ['eraseSubjectChatPosts'] });
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseSubjectChatPosts`: the messages
 * `redactChatMessagesByAuthor` would rewrite, read through its SQL twin
 * (`listChatMessagesByAuthor`, the same tenant join and author match). Each row is
 * the person's own post: session, message id, role, time and the message body.
 * `meta` is left out (provider, model and token bookkeeping, and a moderator's
 * `deletedBy` on a tombstone). Read only.
 */
export async function exportSubjectChatPosts(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const refs = [...subjectKeyForms(subjectKey).forms].filter((r) => r !== ERASED_USER_REF);
  const rows = await hostExtStorage().listChatMessagesByAuthor(tenantId, refs);
  const out = rows.map((m) => {
    let content: unknown = m.content;
    try { content = JSON.parse(m.content); } catch { /* keep the stored text */ }
    return { sessionId: m.sessionId, messageId: m.messageId, role: m.role, authorSubject: m.authorSubject, createdAt: m.createdAt, content };
  });
  return out.length ? { chatPosts: out } : {};
}
