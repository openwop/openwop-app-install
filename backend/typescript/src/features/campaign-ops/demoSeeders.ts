/**
 * ADR 1241 S4 — the campaign-ops feature's demo contribution (Q17: seeders go through
 * the registry, so an excluded feature's seed leaves with it). Moved verbatim from
 * `host/exampleDataSeeders.ts`; each seed module loads on first use, so declaring
 * a seeder adds nothing to the boot import graph.
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import type { FeatureDemoContribution } from '../types.js';

const loadDemoAgencyOpsSeed = () => import('./demoAgencyOpsSeed.js');

/** ADR 0927 D2 — the synthetic agency demo for campaign operations. */
const demoAgencyOpsSeeder: ExampleDataSeeder = {
  id: 'demo-agency-ops',
  label: 'Agency campaign operations (synthetic)',
  description: 'Two fictional clients of this agency workspace — Northwind Events and Bluefin Analytics, both labelled synthetic — each with one live webinar landing page registered as a campaign-operations asset, ready for a change request. Workspace owners and admins become admins of both clients. Skipped while the Campaign operations feature is off.',
  count: async (tenantId) => (await loadDemoAgencyOpsSeed()).countAgencyOpsDemo(tenantId),
  seed: async (tenantId, storage) => (await loadDemoAgencyOpsSeed()).seedAgencyOpsDemo(tenantId, storage),
  clear: async (tenantId) => (await loadDemoAgencyOpsSeed()).clearAgencyOpsDemo(tenantId),
};

export const campaignOpsDemo: FeatureDemoContribution = { seeders: [demoAgencyOpsSeeder] };
