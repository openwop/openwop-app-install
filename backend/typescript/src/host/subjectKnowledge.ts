/**
 * Subject knowledge bindings (ADR 0046 follow-on / ADR 0045) — ONE subject-keyed
 * store for "which KB collections + retrieval tuning a subject has bound." The
 * generalization of the per-entity knowledge bindings (`agentProfile.knowledge`
 * ADR 0038, `Profile.knowledge` ADR 0042) — the binding now keys on the canonical
 * `Subject` (`subjectScope`), so a `project:<id>` (or any new kind) gets cited
 * documents with zero new infrastructure.
 *
 * The binding is a REFERENCE only (`collectionIds` point into `kbService`); no
 * document bytes live here. Tenant-scoped (CTI-1: `tenantId` baked into the key).
 *
 * Migration note: agents/users keep their existing entity-local bindings (no data
 * migration); this store is the FORWARD home and is used by projects today. Folding
 * the agent/user bindings into it is a future, additive step.
 *
 * @see docs/adr/0046-project-subject.md
 */

import { DurableCollection } from './hostExtPersistence.js';
import { declareCollection } from './dataCatalog.js';
import { subjectScope, personSubject, type Subject } from './subject.js';
import type { SubjectKnowledgeBinding } from './agentKnowledgeComposition.js';
import { registerSubjectEraser } from './subjectErasure.js';
import { subjectKeyForms } from './subjectErasureRedaction.js';
import { registerSubjectExporter, type SubjectExportSections } from './subjectExport.js';

interface StoredBinding {
  /** Collection key `${tenantId}:${kind}:${id}` — bounds reads to one subject. */
  key: string;
  tenantId: string;
  scope: string;
  collectionIds: string[];
  retrieval?: SubjectKnowledgeBinding['retrieval'];
}

const store = new DurableCollection<StoredBinding>('subject-knowledge', (r) => r.key);
declareCollection('subject-knowledge', { // ADR 1169 P2
  owner: 'host', description: 'Which knowledge-base collections and retrieval tuning one subject (a user, agent or project) has bound', tenantKey: 'id-prefix', pii: ['scope', 'key'], erasure: 'eraser', eraser: 'eraseSubjectKnowledge', retention: { kind: 'permanent', reason: 'kept until the binding is cleared or its subject is deleted' }, references: [{ field: 'scope', target: 'projects:project', onDelete: 'cascade' }, { field: 'collectionIds', target: 'kb:collection', onDelete: 'keep' }],
});
const keyOf = (tenantId: string, subject: Subject): string => `${tenantId}:${subjectScope(subject)}`;

/** The subject's knowledge binding (empty when none). */
export async function getSubjectKnowledge(tenantId: string, subject: Subject): Promise<SubjectKnowledgeBinding> {
  const row = await store.get(keyOf(tenantId, subject));
  if (!row || row.tenantId !== tenantId) return {};
  return { collectionIds: row.collectionIds, ...(row.retrieval ? { retrieval: row.retrieval } : {}) };
}

/** Shallow-merge a binding patch onto the subject's binding (idempotent upsert).
 *  Caller enforces ownership/scope first. Tenant-scoped. */
export async function setSubjectKnowledge(tenantId: string, subject: Subject, patch: SubjectKnowledgeBinding): Promise<void> {
  const key = keyOf(tenantId, subject);
  const existing = await store.get(key);
  const merged: StoredBinding = {
    key,
    tenantId,
    scope: subjectScope(subject),
    collectionIds: patch.collectionIds ?? existing?.collectionIds ?? [],
    ...((patch.retrieval ?? existing?.retrieval) ? { retrieval: patch.retrieval ?? existing?.retrieval } : {}),
  };
  await store.put(merged);
}

/** Drop a subject's binding entirely (the delete-subject cascade — e.g. a project
 *  removed). The referenced KB collections are NOT deleted (shareable). */
export async function clearSubjectKnowledge(tenantId: string, subject: Subject): Promise<void> {
  await store.delete(keyOf(tenantId, subject));
}

// ── ADR 0464 P2 — DSAR subject erasure ───────────────────────────────────────
// A subject's knowledge binding is THEIR OWN reference data (which KB
// collections + retrieval tuning they bound), so a DSAR DELETES it — the same
// taxonomy the subject-memory notes follow (own data → delete). The referenced
// KB collections are shareable and NOT touched (clearSubjectKnowledge's rule).
// The binding key embeds the subject SCOPE (`${tenantId}:user:<id>`), so the
// erasure targets the `user:` scope directly; idempotent (a second run finds no
// row). Fail-closed on a falsy tenant/subject.

/** DSAR eraser — drop the subject's knowledge binding under their `user:` scope. */
export async function eraseSubjectKnowledge(tenantId: string, subjectKey: string): Promise<void> {
  if (!tenantId || !subjectKey) return;
  // ADR 0464 correction (DSAR-DBL) — `personSubject(User.userId)` scopes as
  // `user:user:<hash>`, which the raw-only key missed. Delete that spelling too:
  // the user-tagged scope re-wrapped, never an `agent:` scope (no bridge).
  const { raw, scope } = subjectKeyForms(subjectKey);
  const ids = new Set([raw, ...(scope.startsWith('user:') ? [scope] : [])]);
  for (const id of ids) await store.delete(keyOf(tenantId, personSubject(id)));
}

/** Register the subject-knowledge DSAR eraser (idempotent — the seam dedupes by
 *  reference). Called from the host-erasers boot step (host/hostSubjectErasers.ts). */
export function registerSubjectKnowledgeErasure(): void {
  registerSubjectEraser(eraseSubjectKnowledge);
  registerSubjectExporter(exportSubjectKnowledge, { mirrors: ['eraseSubjectKnowledge'] });
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseSubjectKnowledge`, read the
 * SAME way (a point read of the person's `user:` scope for the raw key and the
 * re-wrapped scoped key).
 *  - `knowledgeBindings`: the knowledge-base collections the person bound and
 *    their retrieval tuning. The collections themselves are shareable and not
 *    returned. Read only.
 */
export async function exportSubjectKnowledge(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { raw, scope } = subjectKeyForms(subjectKey);
  const ids = new Set([raw, ...(scope.startsWith('user:') ? [scope] : [])]);
  const out: unknown[] = [];
  for (const id of ids) {
    const row = await store.get(keyOf(tenantId, personSubject(id)));
    if (row && row.tenantId === tenantId) out.push({ scope: row.scope, collectionIds: row.collectionIds, ...(row.retrieval ? { retrieval: row.retrieval } : {}) });
  }
  return out.length ? { knowledgeBindings: out } : {};
}
