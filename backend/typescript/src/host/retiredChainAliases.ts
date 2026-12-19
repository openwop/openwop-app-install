/**
 * Retired chain ids → their replacement (CC-CHAIN-4). The chain-pack catalog
 * (`GET /workflow-chains`) omits these, `from-chain` refuses to mint them, and the
 * seed sweep skips them; they stay registered so old runs still replay and fork.
 *
 * Core-shrink Wave 4, U14 (ADR 1241 P5; user decision 2026-12-19): this map moved
 * here from `features/walkthroughs/walkthroughIds.ts`. Two host modules read it
 * (`host/seedWorkflows.ts`, `routes/workflows.ts`), and they must keep refusing a
 * retired id in a build that leaves the walkthroughs feature out, because the runs
 * that carry the id are still in storage. The walkthroughs package re-exports the
 * two ids from here, so there is one copy of each.
 *
 * A LEAF module: no imports.
 */

/** The Campaign Studio reference walkthrough (ADR 0368 P4; seeded since ADR 0429). */
export const CAMPAIGN_STUDIO_WALKTHROUGH_ID = 'walkthrough.campaign-studio.first-brief';

/** ADR 0376 Phase 2 — its pre-rename id. Kept REGISTERED as an alias (same
 *  definition) so runs and progress rows created before the rename still resolve on
 *  replay / `:fork`. Excluded from every user-facing listing. */
export const LEGACY_CAMPAIGN_STUDIO_ID = 'tour.campaign-studio.first-brief';

export const RETIRED_CHAIN_ALIASES: ReadonlyMap<string, string> = new Map([
  [LEGACY_CAMPAIGN_STUDIO_ID, CAMPAIGN_STUDIO_WALKTHROUGH_ID],
]);
