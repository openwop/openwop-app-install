/**
 * KNO-06 (ADR 1286) — which knowledge-base documents a person may open, without a
 * feature importing the knowledge base.
 *
 * A campaign draft cites passages by reference (collection, document, chunk). When the
 * campaign page shows those citations, it must name only the documents the viewer may
 * read, by the knowledge base's own access check, and nothing about the rest. The KB
 * registers the lister at boot; with no lister (a distribution without the KB), no
 * document is readable, so every citation shows as unavailable.
 */
import type { SubjectCaller } from './subjectAccess.js';

export interface KnowledgeDocumentRef { collectionId: string; documentId: string }
/** Titles of the documents the caller may read, keyed `${collectionId}:${documentId}`.
 *  A document missing from the map is one the caller may not open (or that is gone). */
export type KnowledgeTitleLister = (tenantId: string, orgId: string, caller: SubjectCaller, refs: readonly KnowledgeDocumentRef[]) => Promise<Map<string, string>>;

let lister: KnowledgeTitleLister | null = null;

export function registerKnowledgeTitleLister(fn: KnowledgeTitleLister): void { lister = fn; }

export const knowledgeRefKey = (r: KnowledgeDocumentRef): string => `${r.collectionId}:${r.documentId}`;

export async function readableKnowledgeTitles(tenantId: string, orgId: string, caller: SubjectCaller, refs: readonly KnowledgeDocumentRef[]): Promise<Map<string, string>> {
  if (!lister || refs.length === 0) return new Map();
  return lister(tenantId, orgId, caller, refs);
}
