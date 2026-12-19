/**
 * ADR 1241 S4 — the sales-maps feature's demo contribution (Q17: seeders go through
 * the registry, so an excluded feature's seed leaves with it). Moved verbatim from
 * `host/exampleDataSeeders.ts`; each seed module loads on first use, so declaring
 * a seeder adds nothing to the boot import graph.
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import type { FeatureDemoContribution } from '../types.js';

const loadDemoSalesMapsSeed = () => import('./demoSalesMapsSeed.js');

const demoSalesMapsSeeder: ExampleDataSeeder = {
  id: 'demo-sales-maps',
  label: 'Sales map (Solstice Roasters)',
  description: 'Warms the sales-map geocode cache with manual points for the demo metros. The visible map pins come from the dealer outlets (seeded by demo-dealers) and the choropleth from territory attainment (demo-territories) — no external geocoder is ever called. Requires the Sales Maps feature.',
  dependsOn: ['demo-dealers', 'demo-territories'],
  async count(tenantId) {
    return (await loadDemoSalesMapsSeed()).countDemoSalesMaps(tenantId);
  },
  async seed(tenantId) {
    return (await loadDemoSalesMapsSeed()).seedDemoSalesMaps(tenantId);
  },
  async clear(tenantId) {
    return (await loadDemoSalesMapsSeed()).clearDemoSalesMaps(tenantId);
  },
};

export const salesMapsDemo: FeatureDemoContribution = { seeders: [demoSalesMapsSeeder] };
