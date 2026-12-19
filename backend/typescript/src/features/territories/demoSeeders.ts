/**
 * ADR 1241 S4 — the territories feature's demo contribution (Q17: seeders go through
 * the registry, so an excluded feature's seed leaves with it). Moved verbatim from
 * `host/exampleDataSeeders.ts`; each seed module loads on first use, so declaring
 * a seeder adds nothing to the boot import graph.
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import type { FeatureDemoContribution } from '../types.js';

const loadDemoTerritoriesSeed = () => import('./demoTerritoriesSeed.js');

const demoTerritoriesSeeder: ExampleDataSeeder = {
  id: 'demo-territories',
  label: 'Sales territories (Solstice Roasters)',
  description: '3 territory types, 1 active + 1 planning model (the one-active-pointer CAS), 8 territories in a 2-level West/East → metro hierarchy managed by the seeded reps, 6 first-match-wins assignment rules over company region/industry (then a reassignment), and 4 quarters of quotas per leaf with rep splits so attainment shows real numbers against the CRM deals. Requires the Sales Territories feature.',
  dependsOn: ['demo-people', 'demo-crm'],
  async count(tenantId) {
    return (await loadDemoTerritoriesSeed()).countDemoTerritories(tenantId);
  },
  async seed(tenantId) {
    return (await loadDemoTerritoriesSeed()).seedDemoTerritories(tenantId);
  },
  async clear(tenantId) {
    return (await loadDemoTerritoriesSeed()).clearDemoTerritories(tenantId);
  },
};

export const territoriesDemo: FeatureDemoContribution = { seeders: [demoTerritoriesSeeder] };
