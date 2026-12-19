/**
 * Core-shrink S2 (ADR 1241 Wave 0) — the `kb_collection` share resolver, registered into the sharing
 * resolver seam (`sharing/shareResolverRegistry.ts`) by this feature's
 * `feature.ts`. Moved VERBATIM from the closed `RESOLVERS` map that used to live
 * in `sharing/sharingService.ts`: the toggle id, the mint `validate`, the
 * publisher `entitlement` and the public `load`/`card` projections are
 * unchanged. A build without this feature has no resolver for `kb_collection`, so
 * those links answer the uniform 404 (fail closed).
 */
import { registerShareResolver, shareResourceNotFound, SHARE_DESCR_MAX } from '../sharing/shareResolverRegistry.js';
import { PREAUTHORIZED_CALLER } from '../../host/subjectAccess.js'; // KBC-1 — `PREAUTHORIZED_CALLER` only to read a collection UNFILTERED: the public lane of an already-minted link, and the existence half of `validate`/`entitlement`
import { getCollection, listDocuments } from './kbService.js';

/** Documents listed in a shared KB-collection overview (public, bounded). */
const KB_SHARE_COLLECTION_DOCS = 200;

/** Register `kb_collection` (idempotent: a later registration replaces). */
export function registerKbShareResolvers(): void {
  registerShareResolver('kb_collection', {
    // SHARE-1 — null: `kb` graduated off its toggle (ADR 0010/0024). Same
    // reasoning as `cms_page` above.
    toggleId: null,
    async validate(tenantId, orgId, resourceId) {
      if (!(await getCollection(tenantId, orgId, resourceId, PREAUTHORIZED_CALLER))) throw shareResourceNotFound(resourceId); // KBC-1 — existence only
    },
    // ADR 0643 R3 (Blocker 2) — the minter must resolve the collection's subject.
    // ADR 0887 D1 — and the PUBLISHER must still resolve it on every read, so a
    // collection that becomes subject-bound after mint stops serving (SHWF-11).
    // `load`/`card` below stay PREAUTHORIZED: they serve viewers who are anonymous
    // by design, behind a link this hook has just re-admitted.
    async entitlement(tenantId, orgId, resourceId, subject) {
      if (!(await getCollection(tenantId, orgId, resourceId, PREAUTHORIZED_CALLER))) return null; // KBC-1 — UNFILTERED existence (H2)
      return (await getCollection(tenantId, orgId, resourceId, { subject })) ? null : shareResourceNotFound(resourceId); // KBC-1
    },
    async load(tenantId, orgId, resourceId) {
      const col = await getCollection(tenantId, orgId, resourceId, PREAUTHORIZED_CALLER); // KBC-1 — public lane after mint
      if (!col) return null;
      // `.catch(() => [])`: listDocuments re-validates the collection, so a delete
      // racing between getCollection and here would throw — degrade to an empty
      // doc list rather than surfacing an inconsistent error.
      const docs = (await listDocuments(tenantId, orgId, resourceId, PREAUTHORIZED_CALLER).catch(() => [])).slice(0, KB_SHARE_COLLECTION_DOCS); // KBC-1
      // R2 SR-1 — prerender the collection as markdown for the generic viewer
      // (description + document list); the structured fields stay on the wire.
      const lines = [
        ...(col.description ? [col.description, ''] : []),
        `**${col.documentCount} document(s)**`,
        '',
        ...docs.map((d) => `- ${d.title}`),
        ...(col.documentCount > docs.length ? ['', `…and ${col.documentCount - docs.length} more.`] : []),
      ];
      return {
        kind: 'kb_collection',
        name: col.name,
        description: col.description,
        documentCount: col.documentCount,
        chunkCount: col.chunkCount,
        documents: docs.map((d) => ({ documentId: d.documentId, title: d.title })),
        markdown: lines.join('\n'),
      };
    },
    async card(tenantId, orgId, resourceId) {
      const col = await getCollection(tenantId, orgId, resourceId, PREAUTHORIZED_CALLER); // KBC-1
      if (!col) return null;
      return { title: col.name, description: (col.description ?? `${col.documentCount} document(s)`).slice(0, SHARE_DESCR_MAX) };
    },
  });
}
