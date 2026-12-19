/**
 * Dashboard catalog invariants (ADR 0375 Phase 3 + ADR 0377 Wave 1) —
 * regression guards for the architect-review pins baked into ALL_DASHBOARD_TILES:
 *  - Every toggle-gated tile ships defaultEnabled:false (opt-in — keeps
 *    first-paint reads low).
 *  - Every Business tile is toggle-gated + default-disabled. (The ADR 0375-era
 *    "Business ⇒ admin" pin was superseded by ADR 0377's generalized rule —
 *    tile tier = the tier of the page it deep-links to — so Business tiles whose
 *    page is workspace-tier are workspace. The TIER_BY_TILE table below pins the
 *    verified page-tier mapping instead.)
 *  - Pin 4: the to-dos tile is admin-tier (its rows link to the admin-gated /boards).
 *  - Ids and default orders are unique.
 *
 * Sabotage-witnessed (grade-tests w116): a duplicated defaultOrder, a tile tier
 * flipped, a host tile dropped while its pin stays, an opt-in tile shipped on,
 * a toggle tile's `defaultEnabled` removed, a Business tile's toggle removed,
 * `todos` re-tiered or toggled, and `defaultLayoutFrom` ignoring a field each
 * red a case.
 */
import { describe, it, expect } from 'vitest';
import { ALL_DASHBOARD_TILES, HOST_DASHBOARD_TILES, defaultLayoutFrom } from '../allTiles.js';
import { FRONTEND_FEATURES } from '../../registry.js';
import { ADOPTER_FRONTEND_FEATURES } from '../../adopterFeatures.js';
import { loadFeatureExtensions } from '../../featureExtensions.js';
import { FEATURE_DASHBOARD_TILES } from '../../dashboardTiles.registry.js';

/** The tiles this repo ships: the host's plus those its own features contribute
 *  (core-shrink S8 moved 28 product tiles onto their features). An adopter's
 *  features declare their own tiers beside their pages, which this table cannot see. */
const FIRST_PARTY_TILES = [
  ...HOST_DASHBOARD_TILES,
  ...FEATURE_DASHBOARD_TILES.flatMap((f) => f.tiles),
  ...(await loadFeatureExtensions(FRONTEND_FEATURES.filter((f) => !ADOPTER_FRONTEND_FEATURES.includes(f))))
    .flatMap(({ feature, ext }) => [...(feature.dashboardTiles ?? []), ...(ext.dashboardTiles ?? [])]),
];

/** ADR 0377 pin — tile tier mirrors the nav tier of the page each tile links to
 *  (verified against chrome/features.tsx + each feature's routes.tsx). A change
 *  here must follow a change to the PAGE's tier, never drift independently.
 *  A deliberate CHANGE-DETECTOR: a tile def carries no link path, so the page's
 *  tier cannot be read from a source of truth here. What it catches: a tile whose
 *  tier drifts to 'workspace' while its page stays admin-tier — a member then sees
 *  admin data and links that dead-end (probe w50g1-cat-tier). */
const TIER_BY_TILE: Record<string, 'workspace' | 'admin'> = {
  // ADR 0844 — workspace-tier; the run-linking tiles drop their links for a
  // non-admin rather than point at the admin-tier `/runs` pages. Issue 4511: Run
  // health / Run activity summarise the WORKSPACE's runs, so they share the
  // /runs pages' admin tier; Needs you reads a member's own runs.
  ask: 'workspace', 'get-started': 'workspace', 'needs-you': 'workspace', 'run-health': 'admin', 'run-activity': 'admin',
  'active-runs': 'workspace', 'recent-conversations': 'workspace', todos: 'admin',
  'scheduled-agents': 'workspace', 'ai-briefing': 'workspace', 'recent-documents': 'workspace',
  'crm-pipeline': 'admin', 'commerce-summary': 'admin', 'campaign-kpis': 'admin',
  'funnel-conversion': 'admin', 'top-priorities': 'admin',
  'approvals-inbox': 'workspace', notifications: 'workspace', 'my-projects': 'workspace',
  'agent-fleet': 'workspace', 'task-deck': 'workspace', 'strategy-health': 'workspace',
  'csm-health': 'workspace', 'advisory-boards': 'workspace', 'recent-notebooks': 'workspace',
  'workforce-ops': 'admin', 'site-traffic': 'workspace', 'ai-spend': 'admin',
  'ad-spend-roas': 'workspace', commissions: 'workspace', 'model-leaderboard': 'admin',
  'live-promotions': 'workspace', 'suggested-automations': 'admin',
  'campaigns-in-flight': 'workspace', 'recent-media': 'admin', 'kb-overview': 'admin',
  'deal-registrations': 'workspace', 'bi-metric': 'workspace',
  // ADR 0377 Wave 2 — chart tiles
  'pipeline-trend': 'admin', 'funnel-daily': 'admin', 'spend-pacing': 'admin',
  'platform-performance': 'workspace', 'cost-by-model': 'admin', 'content-status': 'admin',
  'production-status': 'workspace', 'quota-attainment': 'workspace', 'health-distribution': 'workspace',
  // ADR 0377 Wave 3 — interaction types
  'quick-create': 'workspace', 'continue-working': 'workspace', 'upcoming-agenda': 'workspace',
  'team-workload': 'admin',
  // ADR 0377 Wave 4 — admin-ops health
  'connection-health': 'admin', 'plugin-health': 'admin',
  'personal-note': 'workspace',
  'mentions-inbox': 'workspace',
};

describe('dashboard catalog invariants', () => {
  it('has unique tile ids and unique default orders', () => {
    const ids = ALL_DASHBOARD_TILES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    const orders = ALL_DASHBOARD_TILES.map((t) => t.defaultOrder);
    expect(new Set(orders).size).toBe(orders.length);
  });

  // ADR 1031 — the FIRST-PARTY tiles (host + this repo's features): a tile an
  // adopter's feature contributes declares its own tier beside the page it links
  // to, which this table cannot see or pin.
  it('every first-party tile has a pinned tier matching its deep-link page (ADR 0377)', () => {
    for (const t of FIRST_PARTY_TILES) {
      expect(TIER_BY_TILE[t.id], `${t.id} missing from TIER_BY_TILE — add it with the linked page's tier`).toBeDefined();
      expect(t.requiredTier, `${t.id} tier must match its page`).toBe(TIER_BY_TILE[t.id]);
    }
    // TWO-SIDED (grade-tests w116): the pin names exactly the first-party tiles. A
    // tile that is deleted or renamed must leave the table too, or a stale pin
    // reads as a live guarantee; it also proves the loop above was not over an
    // empty list (55 host tiles at 63e4c73654; since core-shrink S8, 27 host + 28
    // feature-contributed).
    expect(Object.keys(TIER_BY_TILE).sort()).toEqual(FIRST_PARTY_TILES.map((t) => t.id).sort());
  });

  it('the default-ON set is EXACTLY the pinned launchpad (everything else opt-in)', () => {
    // Home-page graduation follow-through (2026-07-16): the research-backed
    // launchpad ships default-on (5–9-element guardrail). continue-working is
    // the ONE deliberate toggle-gated default (fail-closed absent when
    // `documents` is off; ~6 first-paint reads stay far under the rate budget).
    // ADR 0844 (2026-10-06) re-cut the launchpad around a hierarchy: ask →
    // get started → needs you → run health → activity. It REPLACES quick-create
    // (by ask), approvals-inbox (folded into needs-you) and active-runs (by
    // run-activity) — each still in the catalog, opt-in. Nine, the guardrail's top.
    const DEFAULT_ON = ['ask', 'continue-working', 'get-started', 'needs-you', 'notifications', 'recent-conversations', 'run-activity', 'run-health', 'todos'];
    const on = ALL_DASHBOARD_TILES.filter((t) => t.defaultEnabled).map((t) => t.id).sort();
    expect(on).toEqual(DEFAULT_ON);
    for (const t of ALL_DASHBOARD_TILES) {
      if (t.owningFeatureToggle && !DEFAULT_ON.includes(t.id)) {
        expect(t.defaultEnabled, `${t.id} should be opt-in`).toBe(false);
      }
    }
  });

  it('every Business tile is toggle-gated and default-disabled', () => {
    const business = ALL_DASHBOARD_TILES.filter((t) => t.category === 'Business');
    expect(business.length).toBeGreaterThan(0);
    for (const t of business) {
      expect(t.owningFeatureToggle, `${t.id} toggle`).toBeTruthy();
      expect(t.defaultEnabled, `${t.id} default`).toBe(false);
    }
  });

  it('Pin 4 — the to-dos tile is admin-tier (links to the admin-gated /boards)', () => {
    const todos = ALL_DASHBOARD_TILES.find((t) => t.id === 'todos');
    expect(todos).toBeDefined();
    expect(todos!.requiredTier).toBe('admin');
    expect(todos!.owningFeatureToggle).toBeUndefined(); // /boards is core, not toggled
  });

  it('defaultLayoutFrom mirrors each tile default', () => {
    // Every row, every field — not just the first. (defaultLayoutFrom has no
    // product caller today; recorded as a grade-code row, the case stays.)
    const layout = defaultLayoutFrom(ALL_DASHBOARD_TILES);
    expect(layout).toEqual(ALL_DASHBOARD_TILES.map((t) => ({ id: t.id, order: t.defaultOrder, size: t.defaultSize, enabled: t.defaultEnabled })));
  });
});
