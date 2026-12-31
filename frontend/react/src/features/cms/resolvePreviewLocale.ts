/**
 * ADR 0592 §5 (CMSLU-5) — preview-in-locale resolution for the editor's
 * Public preview. A CLIENT-SIDE mirror of the normative per-section merge
 * (`backend host/i18n/resolveSection.ts`, RFC 0103 §C): exact-locale
 * override → script-family → language-family override → base `data`, shallow field replace.
 *
 * Mirror, not a fork: the semantics are pinned by the shared spec doc
 * (`openwop/spec/v1/localized-content.md §C`) and by the tests beside this
 * file — the preview must show what delivery will serve, so any divergence
 * here is a preview lie. Fail-closed by construction: callers only offer
 * locales from the org's configured set, and an unknown locale resolves to
 * base (never throws, never invents content).
 */
import type { Section } from './cmsClient.js';

function primarySubtag(tag: string): string {
  return tag.toLowerCase().split('-')[0] ?? tag.toLowerCase();
}

/** The stored language a reader of `locale` gets, or null for the base text: exact, then the script
 *  (`zh-Hant` for `zh-Hant-TW`), then the language. Twin of the server's `matchedLocalizationTag`. */
function matchedOverlayTag(localizations: Section['localizations'], locale: string, baseLocale: string): string | null {
  if (locale === baseLocale || !localizations || typeof localizations !== 'object') return null;
  const usable = (tag: string): boolean => { const v: unknown = localizations[tag]; return !!v && typeof v === 'object'; };
  const parts = locale.split('-');
  const script = parts.length >= 3 && /^[A-Za-z]{4}$/.test(parts[1] ?? '') ? [`${parts[0]}-${parts[1]}`] : [];
  return [locale, ...script, ...(parts.length > 1 ? [primarySubtag(locale)] : [])].find(usable) ?? null;
}

/** ADR 1377 — which stored languages readers get, given the ones the organisation offers and the
 *  ones withheld on the page. Twin of the server's `servedLocalizationTags`. */
export function servedOverlayTags(localizations: Section['localizations'], offered: readonly string[], withheld: readonly string[], baseLocale: string): ReadonlySet<string> {
  const left = Object.fromEntries(Object.entries(localizations ?? {}).filter(([tag]) => !withheld.includes(tag)));
  return new Set(offered.filter((l) => !withheld.includes(l)).flatMap((l) => matchedOverlayTag(left, l, baseLocale) ?? []));
}

/** Resolve one section's fields for the preview locale (exact → script → family → base). */
export function resolvePreviewSection(
  section: Pick<Section, 'data' | 'localizations'>,
  locale: string,
  baseLocale: string,
): { data: Record<string, unknown>; fellBack: boolean } {
  const base = section.data ?? {};
  const tag = matchedOverlayTag(section.localizations, locale, baseLocale);
  if (tag !== null) return { data: { ...base, ...section.localizations![tag] }, fellBack: false };
  return { data: { ...base }, fellBack: locale !== baseLocale };
}

/**
 * Resolve a whole section list for the preview locale. Returns the resolved
 * sections (same ids/types, resolved `data`, no `localizations` leaked — the
 * delivery shape) plus how many of them FELL BACK to base, for the honesty
 * badge ("previewing es — N of M sections fall back").
 */
export function resolvePreviewSections(
  sections: readonly Section[],
  locale: string,
  baseLocale: string,
  /** ADR 0592 §5 correction (review F5) — locales WITHHELD from delivery
   *  (`localePublishState[l] === 'draft'`). Their overlays are stripped
   *  BEFORE resolution, mirroring `localizePage`: a real visitor never sees
   *  a withheld overlay (not even via family fallback), so neither may the
   *  preview — previewing a withheld locale showing its overlay + a
   *  "complete" badge was a preview lie. */
  opts?: { withheld?: readonly string[] },
): { sections: Section[]; fallbackCount: number } {
  const withheld = opts?.withheld ?? [];
  let fallbackCount = 0;
  const resolved = sections.map((s) => {
    let source: Pick<Section, 'data' | 'localizations'> = s;
    if (withheld.length > 0 && s.localizations) {
      const loc = { ...s.localizations };
      for (const l of withheld) delete loc[l];
      source = { data: s.data, ...(Object.keys(loc).length > 0 ? { localizations: loc } : {}) };
    }
    const { data, fellBack } = resolvePreviewSection(source, locale, baseLocale);
    if (fellBack && locale !== baseLocale) fallbackCount += 1;
    const next: Section = { sectionId: s.sectionId, type: s.type, data };
    return next;
  });
  return { sections: resolved, fallbackCount };
}
