/**
 * ADR 0363 P2 — CMS page → ContentA11yModel projector. Pure; imports only the
 * shared model type. CMS sections carry flat per-section headings (no H1/H2/H3
 * hierarchy) and author no colors, so this projects images and link text.
 * heading-skip and low-contrast do not apply.
 *
 * ADR 1100 D3 — images are found by the field names every renderer reads, not
 * per section type. Any object in a section's data (list items included, up to
 * {@link CMS_A11Y_MAX_DEPTH} levels) with a non-empty `token` or `imageToken` is a
 * picture whose alt is the `alt` beside it. Before this the projector read
 * `image.token` and `hero.imageToken` only, and called a page with a dozen
 * unlabelled column and gallery pictures clean. The two exceptions are where a
 * renderer shows the top-level picture only for one `visual` (hero, richText),
 * so a token left behind after switching the visual is not reported. CMS inline
 * markdown renders no images, so there is no markdown-image rule. Markdown links
 * in other fields are not checked (`A11Y89-19`). Callers pass the RESOLVED
 * sections, so shared-section content is seen (a reference carries `data: {}`).
 *
 * A section with more than one picture gives each its own ref,
 * `<sectionId>#<n>` (1-based, document order), so the panel can say which one.
 */

import type { ContentA11yModel } from '../../a11y/contentA11y.js';
import type { Section } from './cmsClient.js';
import { HERO_VISUALS } from './sectionStyles.js';

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The image-token field names (the Reviewer prompt names the same set; a
 *  backend test pins the two together). */
export const CMS_IMAGE_TOKEN_KEYS = ['token', 'imageToken'] as const;

/** How deep below a section's `data` a picture is looked for (shared with the
 *  library alt fill, `altFromLibrary.ts`). */
export const CMS_A11Y_MAX_DEPTH = 4;

/** `<sectionId>#<n>` → `{ sectionId, item }`; a bare section id has no item. */
export function splitA11yRef(ref: string): { sectionId: string; item?: number } {
  const m = /^(.*)#(\d+)$/.exec(ref);
  return m ? { sectionId: m[1]!, item: Number(m[2]) } : { sectionId: ref };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function imageTokenOf(o: Record<string, unknown>): string {
  for (const k of CMS_IMAGE_TOKEN_KEYS) if (str(o[k])) return str(o[k]);
  return '';
}

export interface ShownPicture { token: string; alt: string; decorative: boolean }

/** Every picture a section renders that owes a reader words, in document order (twin of the
 *  server's `picturesOf`). */
export function picturesOf(s: Pick<Section, 'type' | 'data'>): ShownPicture[] {
  const out: ShownPicture[] = [];
  const see = (o: Record<string, unknown>): void => {
    const token = imageTokenOf(o);
    if (token) out.push({ token, alt: str(o.alt).trim(), decorative: o.decorative === true });
  };
  const below = (value: unknown, depth: number): void => {
    if (depth > CMS_A11Y_MAX_DEPTH) return;
    for (const child of Array.isArray(value) ? value : isRecord(value) ? Object.values(value) : []) {
      if (isRecord(child)) see(child);
      below(child, depth + 1);
    }
  };
  // A component's design is for whoever arranges it, not for readers.
  const { design: _design, ...d } = s.data ?? {};
  if (s.type === 'hero') {
    // `resolveHeroVisual`: an authored visual wins; with none, a picture means
    // `image`. Only that visual's own subtree (`d[visual]`, e.g. the hub) renders.
    const visual = (HERO_VISUALS as readonly string[]).includes(str(d.visual)) ? str(d.visual) : '';
    if (visual === '' || visual === 'image') see(d);
    const shown = visual && visual !== 'image' ? d[visual] : undefined;
    if (isRecord(shown)) { see(shown); below(shown, 1); }
    return out;
  }
  if (s.type !== 'richText' || d.visual === 'image') see(d);
  below(d, 0);
  return out;
}
/** Neither described nor said to be decoration. */
export const withoutWords = (p: ShownPicture): boolean => !p.alt && !p.decorative;
export const undescribedPictures = (sections: readonly Section[]): ReadonlySet<string> => new Set(sections.flatMap((s) => picturesOf(s).filter(withoutWords).map((p) => p.token)));

export function cmsPageToA11yModel(sections: readonly Section[], without: ReadonlySet<string> = new Set()): ContentA11yModel {
  const images: ContentA11yModel['images'] = [];
  const links: ContentA11yModel['links'] = [];
  sections.forEach((s, i) => {
    const d = s.data ?? {};
    const ref = s.sectionId || `section-${i}`;
    const shown = picturesOf(s);
    shown.forEach((p, k) => { if (!without.has(p.token)) images.push({ alt: p.alt, ...(p.decorative ? { decorative: true } : {}), ref: shown.length > 1 ? `${ref}#${k + 1}` : ref }); });
    if (s.type === 'hero') {
      // Hero CTAs are links; check their label text (empty/generic).
      if (str(d.ctaUrl)) links.push({ text: str(d.ctaLabel), ref });
      if (str(d.ctaUrl2)) links.push({ text: str(d.ctaLabel2), ref });
    } else if (s.type === 'cta' && str(d.url)) {
      links.push({ text: str(d.label), ref });
    }
  });
  return { images, headings: [], links };
}
