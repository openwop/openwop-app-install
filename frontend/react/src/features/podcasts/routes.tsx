/**
 * Podcasts frontend feature (ADR 0390; ADR 0630 P1d) — the public show/episode
 * pages (`/pod/:orgId[/:showSlug[/:episodeSlug]]`) in the bare PublicShell
 * (published-only, org→tenant server-side). The studio is a PROJECT tab (ADR 0084
 * correction), so this feature declares no workspace routes.
 *
 * Before core-shrink S8 App.tsx imported the public page directly, so a
 * distribution that excluded `podcasts` still shipped it.
 */
import { lazy } from 'react';
import type { FrontendFeature } from '../registry.js';
import { matchPodcastView } from './podcastRoute.js';

const PublicPodcastPage = lazy(() => import('./PublicPodcastPage.js').then((mm) => ({ default: mm.PublicPodcastPage })));

export const podcastsFeature: FrontendFeature = {
  id: 'podcasts',
  routes: [],
  publicRoutes: [{ match: (p) => matchPodcastView(p) !== null, render: ({ pathname }) => <PublicPodcastPage view={matchPodcastView(pathname)!} /> }],
};
