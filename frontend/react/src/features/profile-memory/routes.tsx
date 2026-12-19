import type { FrontendFeature } from '../registry.js';

/** Personal Memory (ADR 0041/0042). Core-shrink W2 (ADR 1241, user decision U2): left
 *  core with memory-auto-extract for the non-sellable `chat-extras` grouping. Its two My
 *  Profile tabs (Memory, which also holds memory-auto-extract's consent switch, and
 *  Knowledge) are declared in `extensions.tsx` and reach the profile page through the
 *  `profileTabs` slot, so this entry-chunk descriptor costs one line and a distribution
 *  that excludes the feature ships none of it. The feature has no page of its own. */
export const profileMemoryFeature: FrontendFeature = {
  id: 'profile-memory',
  routes: [],
  lazyExtensions: () => import('./extensions.js').then((m) => m.extensions),
};
