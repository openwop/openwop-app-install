/**
 * ADR 1241 S4 — the production feature's demo contribution (Q17: seeders go through
 * the registry, so an excluded feature's seed leaves with it). Moved verbatim from
 * `host/exampleDataSeeders.ts`; each seed module loads on first use, so declaring
 * a seeder adds nothing to the boot import graph.
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import type { FeatureDemoContribution } from '../types.js';

const loadDemoProductionSeed = () => import('./demoProductionSeed.js');

const demoProductionSeeder: ExampleDataSeeder = {
  id: 'demo-production',
  label: 'Production intelligence (Solstice Roasters)',
  description: '5 external creative vendors (video / photography / branding / copy / audio contractors + agencies with capabilities, price ranges and quality ratings) plus 2 asset-production plans — an approved Spring-launch plan and a draft holiday plan routing each asset internal / contractor / agency / hybrid. Requires the Production Intelligence feature.',
  dependsOn: ['demo-people', 'demo-crm'],
  async count(tenantId) {
    return (await loadDemoProductionSeed()).countDemoProduction(tenantId);
  },
  async seed(tenantId) {
    return (await loadDemoProductionSeed()).seedDemoProduction(tenantId);
  },
  async clear(tenantId) {
    return (await loadDemoProductionSeed()).clearDemoProduction(tenantId);
  },
};

export const productionDemo: FeatureDemoContribution = { seeders: [demoProductionSeeder] };
