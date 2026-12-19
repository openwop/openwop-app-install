/**
 * ADR 0951 P1 — the id a published section carries on its root element
 * (`data-owx-section`), and the key its attention and click counts are stored
 * under. It IS the stored `sectionId`, unchanged: reordering keeps it, and the
 * heat-map read looks the section up by it directly.
 *
 * Stored ids are `sec:<uuid>` or `sec:<protocol id>` (letters, digits, `._:-`,
 * ≤ 128), so every id the app mints passes. `validateSection` checks only the
 * `sec:` prefix, so an imported id can hold anything: one outside this alphabet
 * gets no attribute and is not measured, rather than reaching markup or a key.
 *
 * LOCKSTEP with `frontend/react/src/lib/sectionAnchorId.ts`
 * (`test/adr0951-heat-capture-markup.test.ts` compares the two).
 */
export const SECTION_ANCHOR_RE = /^[A-Za-z][A-Za-z0-9._:-]{0,159}$/;

export function sectionAnchorId(raw: unknown): string | null {
  return typeof raw === 'string' && SECTION_ANCHOR_RE.test(raw) ? raw : null;
}
