/**
 * ADR 1241 S4 — the dealers feature's demo contribution (Q17: seeders go through
 * the registry, so an excluded feature's seed leaves with it). Moved verbatim from
 * `host/exampleDataSeeders.ts`; each seed module loads on first use, so declaring
 * a seeder adds nothing to the boot import graph.
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import type { FeatureDemoContribution } from '../types.js';

const loadDemoDealersSeed = () => import('./demoDealersSeed.js');

const demoDealersSeeder: ExampleDataSeeder = {
  id: 'demo-dealers',
  label: 'Dealer network (Solstice Roasters)',
  description: '8 reseller dealers over the CRM companies (channel tiers + one suspended partner), 1–3 retail outlets each with real lat/lng (which also drive the Sales Map pins), a partner-portal token per dealer, and deal registrations in mixed states (pending / approved / rejected). Requires the Dealers feature.',
  dependsOn: ['demo-crm'],
  async count(tenantId) {
    return (await loadDemoDealersSeed()).countDemoDealers(tenantId);
  },
  async seed(tenantId) {
    return (await loadDemoDealersSeed()).seedDemoDealers(tenantId);
  },
  async clear(tenantId) {
    return (await loadDemoDealersSeed()).clearDemoDealers(tenantId);
  },
};

export const dealersDemo: FeatureDemoContribution = { seeders: [demoDealersSeeder] };
