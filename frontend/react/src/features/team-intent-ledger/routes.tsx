import type { FrontendFeature } from '../registry.js';

/** Core-shrink W2c (ADR 1241 P5 Wave 2) — the team intent ledger's frontend. It has no
 *  page of its own: the project Ledger tab, "Record as decision" in chat and the
 *  channel ledger panel are declared in `extensions.tsx` and reach core only through
 *  registry slots, so this entry-chunk descriptor costs one line and a distribution
 *  that excludes the feature ships none of it. */
export const teamIntentLedgerFeature: FrontendFeature = {
  id: 'team-intent-ledger',
  routes: [],
  lazyExtensions: () => import('./extensions.js').then((m) => m.extensions),
};
