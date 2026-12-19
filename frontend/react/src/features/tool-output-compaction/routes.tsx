import type { FrontendFeature } from '../registry.js';

/** Core-shrink Wave 1 (ADR 1241) — tool-output compaction's frontend: the per-agent
 *  `lossy` opt-in on the agent workspace's Instructions tab (ADR 0999 D7), declared
 *  in `extensions.tsx` so this entry-chunk descriptor costs one line. The feature has
 *  no page. A distribution that excludes the feature ships none of it. */
export const toolOutputCompactionFeature: FrontendFeature = {
  id: 'tool-output-compaction',
  routes: [],
  lazyExtensions: () => import('./extensions.js').then((m) => m.extensions),
};
