/**
 * Campaign Studio console (ADR 0200 Phase 2) — a FRONTEND-ONLY consolidation console.
 *
 * The backend half exists solely to register the `campaigns` feature toggle (default
 * OFF, tenant-bucketed) so the frontend nav gate resolves server-side (the FE is
 * never the authority — ADR 0001 §3.4). There is NO route, service, surface, pack,
 * or wire: the console mounts the existing Campaign Studio owners (Briefs, Campaigns,
 * Performance, Intelligence) as tabs and adds nothing to the protocol surface.
 * OFF ⇒ the campaign features keep their standalone Marketing nav; ON ⇒ they
 * collapse into the one console (`nav.hiddenWhenFeature: 'campaigns'`).
 * CORRECTED (ADR 1154 D9, 2026-12-22): the toggle now chooses only the MENU
 * LAYOUT. The campaign page is always guided; the console entry shows only while
 * a campaign page is on; a page's own entry hides only while that entry is usable
 * (visible and not locked by the plan).
 *
 * Mirrors the `models` / `chat-deployment` hub-anchor precedent (ADR 0145). NOTE the
 * anchor id is `campaigns`, NOT `campaign-studio` — the latter is a DIFFERENT feature
 * (the ADR 0153 in-chat campaign CANVAS). This console groups the five `campaign-*`
 * chain features; it is unrelated to the canvas.
 *
 * @see docs/adr/0200-feature-chain-consolidation.md §Phase 2
 */
import type { BackendFeature } from '../types.js';

export const campaignsFeature: BackendFeature = {
  id: 'campaigns',
  // Frontend-only: no HTTP surface. The console composes existing owners' routes.
  registerRoutes: () => {},
  // A build that ships Campaign Studio ships its tutorials (user direction
  // 2026-12-26): the per-page Campaign Studio tutorials live in the `tutorials`
  // feature, which an include-mode distribution leaves out unless it is named.
  // Build scope only (`buildRequires`): gen-distribution refuses a distribution
  // with this and without `tutorials`; there is no disable-lock on its toggle.
  buildRequires: ['tutorials'],
  toggleDefault: {
    id: 'campaigns',
    label: 'Campaign Studio console',
    description:
      'The Campaign Studio menu layout. ON: one Campaign Studio menu entry, shown while at least one campaign page is on, that opens the guided home. OFF: each campaign page has its own Marketing menu entry. Either way a campaign opens on its guided path. (Distinct from the in-chat Campaign Studio canvas.)',
    category: 'Marketing',
    // ADR 1154 P6 (user decision 2026-12-01): on by default, so a workspace
    // using campaign features gets one entry.
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'campaigns',
  },
  // ADR 1154 D9 — `campaigns.guided` (the guided flow's own switch) is RETIRED
  // (user decision 2026-12-20; correction 2026-12-22): nothing has read it since
  // the tabs were retired, and the campaign page is always guided. It is listed
  // in RETIRED_TOGGLE_IDS so stored overrides of it are deleted at boot.
};
