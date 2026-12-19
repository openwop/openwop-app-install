/**
 * Core-shrink S2 (ADR 1241 Wave 0) — the `document` share resolver, registered into the sharing
 * resolver seam (`sharing/shareResolverRegistry.ts`) by this feature's
 * `feature.ts`. Moved VERBATIM from the closed `RESOLVERS` map that used to live
 * in `sharing/sharingService.ts`: the toggle id, the mint `validate`, the
 * publisher `entitlement` and the public `load`/`card` projections are
 * unchanged. A build without this feature has no resolver for `document`, so
 * those links answer the uniform 404 (fail closed).
 */
import { registerShareResolver, shareResourceNotFound, SHARE_DESCR_MAX } from '../sharing/shareResolverRegistry.js';
import { publicDocumentView, getDocument, canReadDocument } from './documentsService.js';

/** Register `document` (idempotent: a later registration replaces). */
export function registerDocumentsShareResolvers(): void {
  // ADR 0053 — a business document. Confidentiality: a link may only be minted
  // for an APPROVED/FINAL document, and the public projection re-checks status
  // (a later revert to draft makes the link go dark). Draft SOW/RFP never leaks.
  registerShareResolver('document', {
    // SHARE-1 — was UNGATED: an approved SOW/RFP kept resolving on the public
    // internet after the tenant disabled `documents`.
    toggleId: 'documents',
    async validate(tenantId, orgId, resourceId) {
      if (!(await publicDocumentView(tenantId, orgId, resourceId))) throw shareResourceNotFound(resourceId);
    },
    // ADR 0838 A3 — publishing is a read of the text: the publisher must pass the
    // same document read gate as every other exit (uniform 404) — at mint, and
    // (ADR 0887 D1) on every public read.
    async entitlement(tenantId, orgId, resourceId, subject) {
      const doc = await getDocument(tenantId, orgId, resourceId); // UNFILTERED existence (H2)
      if (!doc) return null;
      return (await canReadDocument(tenantId, doc, subject)) ? null : shareResourceNotFound(resourceId);
    },
    async load(tenantId, orgId, resourceId) {
      return publicDocumentView(tenantId, orgId, resourceId);
    },
    async card(tenantId, orgId, resourceId) {
      // Gate the social card on the SAME approved/final-only rule as `load` — else
      // the public OG card would keep leaking a document's title after it reverts
      // to draft (the link's content already goes dark via `load`).
      const view = await publicDocumentView(tenantId, orgId, resourceId);
      if (!view) return null;
      return { title: String(view.title), description: `${String(view.documentKind)} · ${String(view.status)}`.slice(0, SHARE_DESCR_MAX) };
    },
  });
}
