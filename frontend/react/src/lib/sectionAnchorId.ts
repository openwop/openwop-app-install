/**
 * ADR 0951 P1 — the id a published section carries on its root element
 * (`data-owx-section`): its stored `sectionId`, unchanged, so it survives
 * reordering and names the section in the heat-map read. An id outside this
 * alphabet (only an imported one can be) gets no attribute and is not measured.
 *
 * Dependency-free: the visitor runtime on custom domains loads it too. LOCKSTEP
 * with the prerender's `backend/typescript/src/host/sectionAnchor.ts`, compared by
 * `backend/typescript/test/adr0951-heat-capture-markup.test.ts`.
 */
export const SECTION_ANCHOR_RE = /^[A-Za-z][A-Za-z0-9._:-]{0,159}$/;

export function sectionAnchorId(raw: unknown): string | null {
  return typeof raw === 'string' && SECTION_ANCHOR_RE.test(raw) ? raw : null;
}
