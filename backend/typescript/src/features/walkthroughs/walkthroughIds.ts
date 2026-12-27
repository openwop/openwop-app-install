/**
 * Walkthrough identifier constants, shared by the feature (`feature.ts`, which
 * registers routes/nodes/surface) and its demo seeder (`demoSeed.ts`, which owns the
 * seeded sample definitions since ADR 0435). Its only import is the host leaf
 * `host/retiredChainAliases.ts`, which owns the Campaign Studio ids and the
 * retired-chain map since core-shrink Wave 4 (U14): host modules read that map, so
 * it cannot live in this package.
 *
 * The node type ids are re-declared here rather than imported from
 * `walkthroughNodes.ts` because that module pulls the node
 * registration machinery, which the seeder has no business importing. The
 * `demo-walkthroughs-seed.test.ts` pins the two copies together so they cannot
 * drift.
 */

/** Step / checkpoint node type ids (mirror of `walkthroughNodes.ts`). */
export const WALKTHROUGH_STEP_TYPE_ID = 'ui.walkthrough.step';
export const WALKTHROUGH_CHECKPOINT_TYPE_ID = 'ui.walkthrough.checkpoint';

/** The Campaign Studio ids and the retired-chain map live in host (core-shrink
 *  Wave 4, U14); re-exported so feature code and tests keep one import. */
export { CAMPAIGN_STUDIO_WALKTHROUGH_ID, LEGACY_CAMPAIGN_STUDIO_ID, RETIRED_CHAIN_ALIASES } from '../../host/retiredChainAliases.js';

/** The chat first-message walkthrough (ADR 0378 P4; seeded since 0429). */
export const CHAT_WALKTHROUGH_ID = 'walkthrough.chat.first-message';
