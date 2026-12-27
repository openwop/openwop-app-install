/**
 * Campaign Studio BEH-01 (ADR 1288) — the heat page key of an app-served public page
 * that has no CMS slug of its own. The leading `/` keeps these apart from CMS slugs
 * (a CMS page may be called `blog`). React-free: the custom-domain runtime reads it.
 */
export const HEAT_PAGE = {
  blog: '/blog',
  store: '/store',
  funnelStep: (funnelSlug: string, stepId: string): string => `/fn/${funnelSlug}/${stepId}`,
} as const;
