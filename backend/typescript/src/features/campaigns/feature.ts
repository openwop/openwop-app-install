/**
 * Campaign Studio console (ADR 0200 Phase 2) — a FRONTEND-ONLY consolidation console.
 *
 * The backend half exists solely to register the `campaigns` feature toggle (default
 * OFF, tenant-bucketed) so the frontend nav gate resolves server-side (the FE is
 * never the authority — ADR 0001 §3.4). There is NO route, service, surface, pack,
 * or wire: the console mounts the existing Campaign Studio owners (Briefs, Campaigns,
 * Performance, Intelligence) as tabs and adds nothing to the protocol surface.
 * Opt-in: OFF ⇒ the four campaign features keep their standalone Marketing nav; ON ⇒
 * they collapse into the one console (`nav.hiddenWhenFeature: 'campaigns'`).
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
  toggleDefault: {
    id: 'campaigns',
    label: 'Campaign Studio console',
    description:
      'One console for the Campaign Studio chain — Briefs, Campaigns, Performance, and Intelligence behind one nav entry. ON ⇒ they collapse into this console; OFF ⇒ each appears as its own Marketing nav item. (Distinct from the in-chat Campaign Studio canvas.)',
    category: 'Marketing',
    // ADR 1154 P6 (user decision 2026-12-01): on by default, with the guided
    // flow below, so a workspace using campaign features gets one entry.
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'campaigns',
  },
  // ADR 1154 D9 — the guided flow rides the console's toggle: readers check the
  // parent (`campaigns`) and this id. The id is a literal so the distribution
  // generator sees it.
  extraToggleDefaults: [{
    id: 'campaigns.guided',
    label: 'Campaign Studio guided flow',
    description:
      'Shows each campaign as one path: Brief, Plan, Create, Review, Launch, Measure, with the next thing to do. Needs the Campaign Studio console. OFF shows the console as tabs.',
    category: 'Marketing',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'campaigns-guided',
  }],
};
