/**
 * Docs frontend feature (ADR 0392; ADR 0630 P1d) — the public docs tier at `/docs`
 * (index) and `/docs/:slug`, in the bare PublicShell (published-only, enforced
 * server-side). It has no workspace routes: the docs are authored in the CMS.
 *
 * Before core-shrink S8 App.tsx imported these pages directly, so a distribution
 * that excluded `docs` dropped its backend and still shipped the UI. Declaring them
 * here puts them behind the registry like every other feature's pages.
 */
import { lazy } from 'react';
import { Navigate } from 'react-router-dom';
import type { FrontendFeature } from '../registry.js';
import { canonicalDocsPath, matchDocsIndex, matchDocsSlug } from './docsRoute.js';

const DocsPublicPage = lazy(() => import('./DocsPublicPage.js').then((m) => ({ default: m.DocsPublicPage })));

/** The reserved host-global system-site org (ADR 0027; backend host/systemSite.ts). */
const SYSTEM_SITE_ORG = 'host-site';

export const docsFeature: FrontendFeature = {
  id: 'docs',
  routes: [],
  publicRoutes: [{
    match: (p) => matchDocsSlug(p) !== null || matchDocsIndex(p),
    // ADR 1057 D1 (grade-ux N1) — one spelling per doc, the same rule the crawler door 301s by.
    render: ({ pathname, search, hash }) => {
      const canonical = canonicalDocsPath(pathname);
      return canonical !== null
        ? <Navigate replace to={`${canonical}${search}${hash}`} />
        : <DocsPublicPage orgId={SYSTEM_SITE_ORG} slug={matchDocsSlug(pathname)} />;
    },
  }],
};
