/**
 * Core-shrink S2 (ADR 1241 Wave 0) — the `creative_brief` share resolver, registered into the sharing
 * resolver seam (`sharing/shareResolverRegistry.ts`) by this feature's
 * `feature.ts`. Moved VERBATIM from the closed `RESOLVERS` map that used to live
 * in `sharing/sharingService.ts`: the toggle id, the mint `validate`, the
 * publisher `entitlement` and the public `load`/`card` projections are
 * unchanged. A build without this feature has no resolver for `creative_brief`, so
 * those links answer the uniform 404 (fail closed).
 */
import { registerShareResolver, shareResourceNotFound, ORG_SCOPED_ENTITLEMENT } from '../sharing/shareResolverRegistry.js';
import { OpenwopError } from '../../types.js';
import { getBrief as getCreativeBrief } from './creativeBriefsService.js';
import { briefToSharedMarkdown as creativeBriefToSharedMarkdown } from './routes.js';

/** Register `creative_brief` (idempotent: a later registration replaces). */
export function registerCreativeBriefsShareResolvers(): void {
  // ADR 0353 P4 — a creative brief an external designer executes from.
  // APPROVED-ONLY (the documents precedent): a draft/review brief never mints,
  // and demotion purges links (routes). The projection is the SHARED markdown
  // (CB-CODE-6): mood-board items render as resolvable asset NAMES only — raw
  // `masset:` ids, serve tokens, and the internal needsAsset note never reach
  // the public page, and ids that no longer resolve (deleted assets) drop.
  registerShareResolver('creative_brief', {
    toggleId: 'creative-briefs',
    async validate(tenantId, orgId, resourceId) {
      const b = await getCreativeBrief(tenantId, orgId, resourceId);
      if (!b) throw shareResourceNotFound(resourceId);
      if (b.status !== 'approved') {
        throw new OpenwopError('validation_error', 'Only an APPROVED creative brief can be shared.', 409, { status: b.status });
      }
    },
    async load(tenantId, orgId, resourceId) {
      const b = await getCreativeBrief(tenantId, orgId, resourceId);
      if (!b || b.status !== 'approved') return null; // demoted after mint ⇒ dark
      return { kind: 'creative_brief', title: b.title, markdown: await creativeBriefToSharedMarkdown(b) };
    },
    async card(tenantId, orgId, resourceId) {
      const b = await getCreativeBrief(tenantId, orgId, resourceId);
      if (!b || b.status !== 'approved') return null;
      return { title: b.title, description: `Creative brief — ${b.assetType}. ${b.directions.length} direction(s).` };
    },
    entitlement: ORG_SCOPED_ENTITLEMENT,
  });
}
