import type { FrontendFeature } from '../registry.js';

/** Core-shrink Wave 2 (ADR 1241) — the assistant's frontend: its recurring-tasks and
 *  health panels on the agent workspace's Overview tab, declared in `extensions.tsx`
 *  so this entry-chunk descriptor costs one line. No page of its own. */
export const assistantFeature: FrontendFeature = {
  id: 'assistant',
  routes: [],
  lazyExtensions: () => import('./extensions.js').then((m) => m.extensions),
};
