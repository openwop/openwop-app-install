/**
 * Consent feature (ADR 0020) — the GOVERN leg of the growth loop. A region-aware
 * consent store + the centralized enforcement helper Analytics (0018) + Email
 * (0019) call, plus a `ctx.features.consent` surface + `feature.consent.nodes`
 * (ADR 0014). No agent pack (honest — consent is a policy gate, not an AI surface).
 * Off by default (a new product surface; off ⇒ permissive, honest opt-in).
 *
 * > CORRECTED 2026-12-17 (core-shrink Wave 2, ADR 1241 P5, W2d1; user decision
 * > Q15): consent left core as a STANDALONE feature. Its toggle is unchanged
 * > (`consent`, default OFF, so the stock distribution behaves exactly as
 * > before), and it is never in a sellable bundle, so it is never plan-gated.
 * > Every feature that statically imports the consent store now declares
 * > `buildRequires: ['consent']` (crm, email, analytics, cdp, campaign-journeys,
 * > destination-sync, funnels, campaign-connectors, whatsapp; build scope only,
 * > no disable-lock), so a distribution that ships any of them must ship
 * > consent too; one without them ships no
 * > consent, and core then asks `host/consentSeam.ts`, which denies every
 * > non-essential purpose. No host module imports this package: core publishing
 * > reads visitor consent through that seam (S10), the account delete hashes
 * > through `host/subjectKeyHash.ts` (S9), and the CDP showcase's consent rows
 * > are this feature's own `demo-consent` seeder (`exampleData.ts`,
 * > `demo.seeders`). The erasers and exporters are reached from `subjectData.ts`
 * > (ADR 1241 Q5), so a distribution that drops consent after shipping it keeps
 * > them.
 */

import type { BackendFeature } from '../types.js';
import { registerConsentRoutes } from './routes.js';
import { registerSubjectData } from './subjectData.js';
import { demoConsentSeeder } from './exampleData.js';
import { buildConsentSurface } from './surface.js';
import { registerVisitorConsentPort } from './visitorConsent.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportConsentRecordsData } from './consentService.js';
import { exportClientChannelGrantsBusinessData } from './clientChannelConsent.js';
import { exportTopicOptOutsBusinessData } from './topicOptOuts.js';

// Core-shrink S10 (ADR 1241): composing the feature registers its answers on the host
// consent seam (host/consentSeam.ts), which core publishing asks. Here, at this
// module's load, and nowhere else: only the feature registry imports this module, so
// a distribution without consent leaves the seam empty and it denies (Q15, W2d1).
registerVisitorConsentPort();

export const consentFeature: BackendFeature = {
  id: 'consent',
  registerRoutes: (deps) => {
    // ADR 1227 P5 — read-only workspace export.
    registerFeatureDataExporter('consent', async (tenantId) => ({ ...await exportConsentRecordsData(tenantId), ...await exportClientChannelGrantsBusinessData(tenantId), ...await exportTopicOptOutsBusinessData(tenantId) }));
    registerConsentRoutes(deps);
    // ADR 0657 D1 / ADR 0905 D7 / ADR 0955 Q7 — the consent record, topic opt-out and
    // per-client grant erasers (+ exporters, merge hooks), toggle-independent. One
    // module, so a distribution that drops consent after shipping it keeps them (Q5).
    registerSubjectData();
  },
  // Core-shrink Wave 2 (ADR 1241 P5, W2d1) — the CDP showcase's consent rows, moved
  // out of the CDP showcase seeder (host/demoCdpSeed.ts then; features/cdp/demoCdpSeed.ts
  // since S4), so the showcase no longer imports this package. `consent` is
  // already in the host demo toggle list (host/demoProvision.ts).
  demo: { seeders: [demoConsentSeeder] },
  // Face 2 (ADR 0014): `ctx.features.consent` — the same isAllowed/record helper,
  // exposed to workflow nodes (single enforcement path).
  //
  // ADR 0849 D2 — `record` writes a subject's consent on their behalf, which no HTTP door
  // lets a non-admin do, so the run's PERSON — its actor, else the member who caused it
  // (kanban Run, a canvas invoke, an armed trigger, an approval) — must hold the DSAR /
  // regime authority. No person (a system job) ⇒ no check, as on every floor. Corrected
  // by grade-code CN2CD-1: an actor-lane-only exemption let every cause-lane run through.
  surface: {
    id: 'consent',
    build: buildConsentSurface,
    orgPolicy: { tenantMethodScopes: { record: 'host:members:manage' } },
  },
  toggleDefault: {
    id: 'consent',
    label: 'Consent',
    description: 'Region-aware consent + the enforcement gate for Analytics / Email — product feature.',
    category: 'Customer Data Platform',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'consent',
  },
  // CONS-17 / WF-CONS-7 — bumped 1.0.0 -> 1.0.1 with the manifest text fix. The
  // pack sat at BIRTH 1.0.0 and `shouldShadow` is a strict `>`, so the moment a
  // registry copy is published at 1.0.0 every local fix becomes unshippable
  // without a version bump. Bumping WITH the first real correction keeps the
  // local mount ahead of any future registry copy rather than tied with it.
  //
  // WF-CONS-3 — 1.0.1 -> 1.1.0 with the fabricated-verdict fix. This pin is the
  // registry install TARGET when the pack is absent from disk, so it MUST move
  // in the same commit as `pack.json`: a bumped pack.json against a stale pin
  // fetches the OLD content under the new version.
  requiredPacks: ['feature.consent.nodes'],
};
