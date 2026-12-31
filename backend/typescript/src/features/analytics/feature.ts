/**
 * Analytics feature (ADR 0018) — the MEASURE leg. A public beacon (consent-gated when the `consent` feature is enabled — PERMISSIVE by default, see ADR 0651 D4;
 * via ADR 0020) + authed org-scoped reporting, plus a `ctx.features.analytics`
 * read surface (ADR 0014) + `feature.analytics.{nodes,agents}`, all behind the
 * same `analytics` toggle.
 *
 * Default status: `on` (ADR 0191). Originally `off` (a new product surface);
 * reversed so the default-installed ADR 0149 lighthouse templates (which read
 * `ctx.features.analytics` via `feature.analytics.nodes.query`) resolve out of
 * the box on this reference app. The toggle gates only the authed READ surface;
 * the public beacon is consent-gated ONLY when `consent` is on — `isAllowed` returns true when that toggle is off (ADR 0651 D4) — so default-on
 * changes nothing about consent. An operator can turn it off per-tenant.
 */

import type { BackendFeature } from '../types.js';
import { registerFeatureDataPagedExporter } from '../../host/featureDataExport.js';
import { exportAnalyticsDataPage } from './exportData.js';
import { registerAnalyticsRoutes } from './routes.js';
import { buildAnalyticsSurface } from './surface.js';
import { registerAnalyticsAgentTools } from './agentTools.js';
import { onOrgDeleted } from '../../host/accessControlService.js';
import { deleteAiCrawlerDaysOf } from '../../host/traffic/aiCrawlers.js';
import { registerAnalyticsClientSetupCheck } from './clientSetupCheck.js';
import { onFormDeleted } from '../../host/formLifecycle.js';
import { deleteFormBehavior } from './formBehavior.js';

/** ADR 1377 item 19 — the crawler counts go with their organisation. */
export function registerAiCrawlerOrgDeletedHook(): void {
  onOrgDeleted('analytics.ai-crawlers', (d) => deleteAiCrawlerDaysOf(d.tenantId, d.orgId), { collections: ['traffic:ai-crawler-daily'] });
}

export const analyticsFeature: BackendFeature = {
  id: 'analytics',
  registerRoutes: (deps) => {
    registerFeatureDataPagedExporter('analytics', exportAnalyticsDataPage); // ADR 1227 P5
    registerAnalyticsRoutes(deps);
    // ADR 1278 (PLT-01) — this feature's area of the client guided setup.
    registerAnalyticsClientSetupCheck();
    registerAiCrawlerOrgDeletedHook();
    // CFP-1 — the Analytics Insights agent's real summary read tool. Process-wide
    // + inert until the pack allowlists the id; per-tenant toggle honesty lives
    // inside the tool's run().
    registerAnalyticsAgentTools();
    // ADR 1322 D1 — a form's analysis counts go with the form.
    onFormDeleted('analytics-form-behavior', async ({ tenantId, orgId, formId }) => { await deleteFormBehavior(tenantId, orgId, formId); });
  },
  // Face 2 (ADR 0014): `ctx.features.analytics` — a thin read surface (query) that
  // backs the feature.analytics.nodes pack.
  surface: { id: 'analytics', build: buildAnalyticsSurface },
  // ADR 0512 — workspace navigation telemetry: a MEMBER-measurement surface,
  // so it is its own deliberate opt-in (default OFF everywhere, including the
  // demo), AND-ed with the parent toggle at the route gate. Counts-only
  // (route pattern × source × ISO week); members see an in-product disclosure
  // while it is on.
  extraToggleDefaults: [{
    // ADR 0569 — the per-operator opt-out for the cookieless visitor dimension.
    // Default ON (decision 3): the mechanism is anonymous-by-construction (daily-
    // rotating salted hash, raw IP/UA never persisted, no cookie, no cross-day
    // identity — the Plausible/Fathom lineage), and the white-label disclosure
    // copy rides the reporting UI. OFF ⇒ the beacon stores NO visitor dimension
    // at all (counts only) and the reporting page adapts.
    id: 'analytics-visitor-identity',
    label: 'Analytics visitor identity (cookieless)',
    description: 'Daily unique visitors via a daily-rotating salted hash (no cookie, no stored IP/UA, no cross-day identity). Turn OFF to store event counts only, with no visitor dimension.',
    category: 'CRM',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'analytics-visitor-identity',
  }, {
    id: 'workspace-nav-telemetry',
    label: 'Workspace navigation telemetry',
    description: 'Anonymous, counts-only navigation totals (destination × menu source) for this workspace, to guide menu and layout decisions. No individual activity is stored; members see a notice while it is on.',
    category: 'CRM',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'workspace-nav-telemetry',
  }, {
    // ADR 0951 D1 — aggregate heat maps (clicks, scroll, attention) under the
    // `analytics` consent category. Cells carry no visitor identifier. ADR 0941 D5
    // sub-toggle: AND-gated with `analytics` in code, no dependsOn.
    id: 'analytics.heatmaps',
    label: 'Heat maps',
    description: 'Aggregate click, scroll and attention maps for public pages, and form analysis (where people slow down or leave each form field, never what they type). Counts only, with no visitor identifier; recorded only where the visitor allowed analytics.',
    category: 'CRM',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'analytics.heatmaps',
  }, {
    // ADR 0951 D1 — masked session recording under the STRICT `analytics.replay`
    // consent category (explicit opt-in in every region). Also needs durable blob
    // storage; without it the settings say "not configured" and nothing records.
    id: 'analytics.session-replay',
    label: 'Session replay',
    description: 'Masked recordings of individual visits, only for visitors who explicitly opt in to session recording. Needs blob storage. Playback needs the host:analytics:replay permission and every view is logged.',
    category: 'CRM',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'analytics.session-replay',
  }],
  toggleDefault: {
    id: 'analytics',
    label: 'Analytics',
    description: 'Public-surface measurement (page/event/conversion) + reporting — product feature.',
    category: 'CRM',
    status: 'on', // ADR 0191 — default-on so the bundled lighthouse templates resolve OOTB
    bucketUnit: 'tenant',
    salt: 'analytics',
  },
  requiredPacks: [
    'feature.analytics.nodes', // WF-ANL-1 config+inputs merge
    'vendor.openwop-app.analytics.agents', // CFP-1 real query tool
  ],
  // ADR 0194 Phase 5 — a SOFT dependency (advisory, not a lock): analytics works
  // better with Consent present, since the public beacon is consent-gated ONLY with Consent present (ADR 0020; permissive without it — ADR 0651 D4)
  // — measurement stays compliant when consent management is on. The console
  // suggests enabling `consent`; it never blocks analytics from running without it.
  recommends: ['consent'],
  // Core-shrink Wave 2 (ADR 1241 P5, W2d1; user decision Q15) — consent left core.
  // The beacon's consent gate and the replay store import the consent store,
  // so every build that ships this feature must ship consent: without it the store
  // would compile unregistered, and it reads an unregistered toggle as OFF
  // (permissive). Build scope only: no disable-lock, no bundle pull-in.
  buildRequires: ['consent'],
};
