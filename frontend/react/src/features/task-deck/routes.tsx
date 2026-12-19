import type { FrontendFeature } from '../registry.js';

/** Core-shrink W1c (ADR 1241 P5 Wave 1) — the run deck's frontend: the chat-header
 *  button (declared in `extensions.tsx`, so this entry-chunk descriptor costs one line)
 *  and the dashboard tile (`dashboardTiles.ts`). The feature has no page. A
 *  distribution that excludes the feature ships none of it. */
export const taskDeckFeature: FrontendFeature = {
  id: 'task-deck',
  routes: [],
  lazyExtensions: () => import('./extensions.js').then((m) => m.extensions),
};
