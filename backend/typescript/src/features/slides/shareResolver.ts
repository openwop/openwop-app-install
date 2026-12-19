/**
 * Core-shrink S2 (ADR 1241 Wave 0) — the `slides_canvas` share resolver, registered into the sharing
 * resolver seam (`sharing/shareResolverRegistry.ts`) by this feature's
 * `feature.ts`. Moved VERBATIM from the closed `RESOLVERS` map that used to live
 * in `sharing/sharingService.ts`: the toggle id, the mint `validate`, the
 * publisher `entitlement` and the public `load`/`card` projections are
 * unchanged. A build without this feature has no resolver for `slides_canvas`, so
 * those links answer the uniform 404 (fail closed).
 */
import { registerShareResolver, shareResourceNotFound, canvasEntitlement } from '../sharing/shareResolverRegistry.js';
import { getCanvasForTenant } from '../../host/canvasSurface.js';

/** Register `slides_canvas` (idempotent: a later registration replaces). */
export function registerSlidesShareResolvers(): void {
  // ADR 0328 Phase 7 — a shared slide DECK (the `canvas.slides` working copy),
  // rendered by the public one-frame pager (SlideFrame — speaker notes are
  // structurally absent from the audience path, the S7 posture). Same LIVING-
  // document + tenant-isolation + toggle-fail-closed contract as app designs.
  registerShareResolver('slides_canvas', {
    toggleId: 'slides',
    // Canvas-access fix (ADR 0768 Phase 0): the MINTER must be able to read the
    // canvas (THE shared predicate); refusal = the same uniform 404.
    // ADR 0887 D1 — existence only; read + write moved to `entitlement`.
    async validate(tenantId, _orgId, resourceId) {
      const c = await getCanvasForTenant(tenantId, resourceId);
      if (!c || c.canvasTypeId !== 'canvas.slides') throw shareResourceNotFound(resourceId);
    },
    entitlement: (tenantId, orgId, resourceId, subject, mode) => canvasEntitlement('canvas.slides', tenantId, orgId, resourceId, subject, mode),
    async load(tenantId, _orgId, resourceId) {
      const c = await getCanvasForTenant(tenantId, resourceId);
      if (!c || c.canvasTypeId !== 'canvas.slides') return null;
      const state = (c.state ?? {}) as Record<string, unknown>;
      const title = typeof state.title === 'string' && state.title ? state.title : (c.name ?? 'Slide deck');
      // R2 SL-SP-1 — the AUDIENCE projection, on the WIRE. `deck: state`
      // verbatim served every slide's speaker `notes` and the FULL content of
      // `skip:true` slides to any anonymous link holder: the S7 posture
      // ("notes are STRUCTURALLY absent from the audience path") was true only
      // of the DOM. Notes are stripped from every slide; a skipped slide is
      // reduced to a positional `{skip:true}` stub — never removed, because
      // the per-frame analytics contract is pinned to RAW deck indices.
      const slides = Array.isArray(state.slides)
        ? (state.slides as Record<string, unknown>[]).map((s) => {
          // Review F2 — a primitive entry must not launder into an
          // indexed-char object on the public wire (rest-spread of a string).
          if (!s || typeof s !== 'object') return {};
          if (s.skip === true) return { skip: true };
          const { notes: _notes, ...audience } = s as Record<string, unknown>;
          return audience;
        })
        : state.slides;
      return { kind: 'slides_canvas', title, deck: { ...state, ...(slides !== undefined ? { slides } : {}) } };
    },
    async card(tenantId, _orgId, resourceId) {
      const c = await getCanvasForTenant(tenantId, resourceId);
      if (!c || c.canvasTypeId !== 'canvas.slides') return null;
      const state = (c.state ?? {}) as Record<string, unknown>;
      const title = typeof state.title === 'string' && state.title ? state.title : (c.name ?? 'Slide deck');
      const n = Array.isArray(state.slides) ? state.slides.length : 0;
      return { title, description: `${n} slide${n === 1 ? '' : 's'}` };
    },
  });
}
