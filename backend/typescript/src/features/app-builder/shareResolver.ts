/**
 * Core-shrink S2 (ADR 1241 Wave 0) — the `app_builder_canvas` share resolver, registered into the sharing
 * resolver seam (`sharing/shareResolverRegistry.ts`) by this feature's
 * `feature.ts`. Moved VERBATIM from the closed `RESOLVERS` map that used to live
 * in `sharing/sharingService.ts`: the toggle id, the mint `validate`, the
 * publisher `entitlement` and the public `load`/`card` projections are
 * unchanged. A build without this feature has no resolver for `app_builder_canvas`, so
 * those links answer the uniform 404 (fail closed).
 */
import { registerShareResolver, shareResourceNotFound, canvasEntitlement } from '../sharing/shareResolverRegistry.js';
import { getCanvasForTenant } from '../../host/canvasSurface.js';
import { projectAppForShare } from './shareProjection.js';

/** Register `app_builder_canvas` (idempotent: a later registration replaces). */
export function registerAppBuilderShareResolvers(): void {
  // ADR 0305 Phase D — a shared app design (the `canvas.app-builder` working copy),
  // rendered interactively by the public viewer. LIVING document: `load` serves the
  // CURRENT state (the cms_page precedent), NOT a mint-time snapshot — only
  // time-ordered content (conversations) snapshots. Canvases are TENANT-scoped
  // (no org column, ADR 0153 §R6): tenant isolation is enforced by
  // `getCanvasForTenant`; the link's org is the minting org. Mint stays
  // workspace:write — parity with the editor's own PATCH authz.
  registerShareResolver('app_builder_canvas', {
    // Grade pass 2026-07-07 (F16): a tenant that turns the app-builder feature
    // OFF stops serving designs on existing links (the sharing toggle alone
    // guarded this surface before). SHARE-1 moved the check to the one gate.
    toggleId: 'app-builder',
    // Canvas-access fix (ADR 0768 Phase 0): the MINTER must be able to read the
    // canvas (THE shared predicate); refusal = the same uniform 404.
    // ADR 0887 D1 — existence only; the MINTER's read + write (ADR 0768 Phase 0,
    // ADR 0886 D1) moved to `entitlement`, which the read lane re-runs.
    async validate(tenantId, _orgId, resourceId) {
      const c = await getCanvasForTenant(tenantId, resourceId);
      if (!c || c.canvasTypeId !== 'canvas.app-builder') throw shareResourceNotFound(resourceId);
    },
    entitlement: (tenantId, orgId, resourceId, subject, mode) => canvasEntitlement('canvas.app-builder', tenantId, orgId, resourceId, subject, mode),
    async load(tenantId, _orgId, resourceId) {
      const c = await getCanvasForTenant(tenantId, resourceId);
      if (!c || c.canvasTypeId !== 'canvas.app-builder') return null;
      const state = (c.state ?? {}) as Record<string, unknown>;
      const title = typeof state.name === 'string' && state.name ? state.name : (c.name ?? 'App design');
      // ADR 0345 3a (DS-08): the public wire carries a SANITIZED projection —
      // sample rows redacted by default (sharePolicy opts in), app-contract
      // facets stripped. Never the raw working state.
      return { kind: 'app_builder_canvas', title, app: projectAppForShare(state) };
    },
    async card(tenantId, _orgId, resourceId) {
      const c = await getCanvasForTenant(tenantId, resourceId);
      if (!c || c.canvasTypeId !== 'canvas.app-builder') return null;
      const state = (c.state ?? {}) as Record<string, unknown>;
      const title = typeof state.name === 'string' && state.name ? state.name : (c.name ?? 'App design');
      const description = typeof state.description === 'string' && state.description
        ? state.description
        : `Interactive app design — ${Array.isArray(state.screens) ? state.screens.length : 0} screen(s).`;
      return { title, description };
    },
  });
}
