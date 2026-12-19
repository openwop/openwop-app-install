/**
 * Core-shrink S2 (ADR 1241 Wave 0) — the `prompt` share resolver, registered into the sharing
 * resolver seam (`sharing/shareResolverRegistry.ts`) by this feature's
 * `feature.ts`. Moved VERBATIM from the closed `RESOLVERS` map that used to live
 * in `sharing/sharingService.ts`: the toggle id, the mint `validate`, the
 * publisher `entitlement` and the public `load`/`card` projections are
 * unchanged. A build without this feature has no resolver for `prompt`, so
 * those links answer the uniform 404 (fail closed).
 */
import { registerShareResolver, shareResourceNotFound, SHARE_DESCR_MAX } from '../sharing/shareResolverRegistry.js';
import { getEntryUnfiltered, resolveEntryBody, readableBy as promptReadableBy } from './promptLibraryService.js';

/** Register `prompt` (idempotent: a later registration replaces). */
export function registerPromptsShareResolvers(): void {
  // ADR 0116 Phase 2b — a read-only public PROMPT (a library entry + its resolved
  // template body). Org-scoped; the template text is the org's own (trusted).
  registerShareResolver('prompt', {
    // SHARE-1 — `prompts` has a toggle again (core-shrink W2, ADR 1241): a link
    // answers the uniform 404 while the library is off for the link's workspace.
    toggleId: 'prompts',
    // SHWF-1 / ADR 0644 D1 — the ENTITLEMENT answers "may THIS actor grant public
    // access?", so it must apply the resource's own visibility predicate (it was
    // `validate` until ADR 0887 D1 split it out as `entitlement`). `load`/`card` below deliberately keep the unfiltered
    // read — they answer "what does an already-granted link show?", they have no
    // caller to compare against, and filtering them would break an owner sharing
    // their OWN private prompt. `promptLibraryService`'s "a minted public link IS
    // the grant" rationale is sound for the read hooks and CIRCULAR here, where
    // whether the minter was entitled to mint is the open question.
    async validate(tenantId, orgId, resourceId) {
      if (!(await getEntryUnfiltered(tenantId, orgId, resourceId))) throw shareResourceNotFound(resourceId);
    },
    // ADR 0887 D1 — and re-asked for the PUBLISHER on every read: a prompt its
    // owner makes private after another member published it stops serving.
    async entitlement(tenantId, orgId, resourceId, subject) {
      const entry = await getEntryUnfiltered(tenantId, orgId, resourceId); // UNFILTERED existence (H2)
      if (!entry) return null;
      // ADR 0993 D2 — the same uniform 404 a read gives. The 403 ("Only the owner
      // may share a private prompt") confirmed to a non-owner that the entry exists.
      return promptReadableBy(entry, subject) ? null : shareResourceNotFound(resourceId);
    },
    async load(tenantId, orgId, resourceId) {
      const entry = await getEntryUnfiltered(tenantId, orgId, resourceId);
      if (!entry) return null;
      // ADR 0993 D4 — the library's ONE resolver: a published body, or a binding
      // resolved for the entry's own tenant (honouring its `@version` pin, PLC-2).
      // An entry whose text no longer resolves serves NOTHING (the link's uniform
      // not-found), never a success carrying an empty body (grade-code P61CD-10).
      const resolved = await resolveEntryBody(entry);
      if (!resolved) return null;
      return { kind: 'prompt', name: entry.name, description: entry.description ?? '', body: resolved.text };
    },
    async card(tenantId, orgId, resourceId) {
      const entry = await getEntryUnfiltered(tenantId, orgId, resourceId);
      if (!entry) return null;
      return { title: entry.name, description: (entry.description ?? 'Shared prompt').slice(0, SHARE_DESCR_MAX) };
    },
  });
}
