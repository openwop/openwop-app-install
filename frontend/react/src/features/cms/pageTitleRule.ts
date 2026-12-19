/**
 * ADR 1244 — which section's heading is the page's <h1>.
 *
 * A published CMS page's <h1> is its hero's heading. A page with no hero (a
 * calculator page, a legal page) used to have none, because every section heading
 * is an <h2>. On such a page, the FIRST section with a heading is the page title:
 * its heading renders as <h1> (same look, class-driven); every other stays <h2>.
 *
 * The server prerender applies the same rule (publishing/sectionHtml.ts
 * `pageTitleSectionIndex`), and a test holds the two halves to one answer.
 */
export function pageTitleSectionIndex(sections: readonly { type: string; data?: unknown }[]): number {
  if (sections.some((s) => s.type === 'hero')) return -1;
  return sections.findIndex((s) => {
    const d = (s.data && typeof s.data === 'object' ? s.data : {}) as Record<string, unknown>;
    if (typeof d.heading !== 'string' || d.heading.trim() === '') return false;
    // The SPA draws these with no content as an empty band, heading and all
    // (the ADR 1244 audit), so their heading cannot be the page title.
    const items = Array.isArray(d.items) ? (d.items as Record<string, unknown>[]) : [];
    const filled = (k: string): boolean => items.some((it) => typeof it?.[k] === 'string' && (it[k] as string).trim() !== '');
    if (s.type === 'faq') return items.some((it) => typeof it?.q === 'string' && it.q.trim() !== '' && typeof it?.a === 'string' && it.a.trim() !== '');
    if (s.type === 'quotes') return filled('quote');
    if (s.type === 'form') return typeof d.formId === 'string' && d.formId.trim() !== '';
    return true;
  });
}
