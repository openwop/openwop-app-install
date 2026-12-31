/**
 * The CMS slug of the page a public path shows: `/` is the home page, `/pricing` the
 * pricing page, and `/p/<slug>` or `/blog/<slug>` the page with that slug. Null for
 * any other path. Pure.
 *
 * The same rule as `pageSlugOf` in `frontend/react/src/site-runtime/main.ts`, which
 * the page beacon's own runtime uses; `test/exp05-measured-traffic.test.ts` pins the
 * cases, so a new public page address must be added in both.
 */
export function pageSlugOfPath(path: string): string | null {
  if (path === '/') return 'home';
  if (path === '/pricing') return 'pricing';
  const m = /^\/(?:p|blog)\/([^/]+)$/.exec(path);
  if (!m) return null;
  try { return decodeURIComponent(m[1]!); } catch { return null; }
}

/** `/es/p/x` without its language: a customer site serves the page there too (ADR 1370 D5,
 *  `middleware/customDomain.ts` `languageRewrite`). Any other path as it is; a bare `/es`
 *  too, because an old address such as `/faq` looks the same. */
export function withoutLanguage(path: string): string {
  const rest = /^\/[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}(\/.+)$/.exec(path)?.[1];
  return rest && (rest === '/blog' || pageSlugOfPath(rest) !== null) ? rest : path;
}

/** The other way round: the path a customer site serves a page at. */
export function sitePathOfPage(page: { slug: string; kind?: string }): string {
  if (page.kind === 'post') return `/blog/${encodeURIComponent(page.slug)}`;
  if (page.slug === 'home') return '/';
  if (page.slug === 'pricing') return '/pricing';
  return `/p/${encodeURIComponent(page.slug)}`;
}
