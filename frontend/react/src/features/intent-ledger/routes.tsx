import type { FrontendFeature } from '../registry.js';

/** Core-shrink Wave 4 (ADR 1241 P5, U13) — the intent ledger's frontend: the chat
 *  header's Mission button and the multi-tab deck's Mission menu entry, both declared
 *  in `extensions.tsx`, so this entry-chunk descriptor costs one line. The feature has
 *  no page. A distribution that excludes the feature ships none of it; a mission
 *  already approved still restricts tools there, because the gate is host. */
export const intentLedgerFeature: FrontendFeature = {
  id: 'intent-ledger',
  routes: [],
  lazyExtensions: () => import('./extensions.js').then((m) => m.extensions),
};
