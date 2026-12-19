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
