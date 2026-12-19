/**
 * ADR 1241 S4 — the sales-commissions feature's demo contribution (Q17: seeders go through
 * the registry, so an excluded feature's seed leaves with it). Moved verbatim from
 * `host/exampleDataSeeders.ts`; each seed module loads on first use, so declaring
 * a seeder adds nothing to the boot import graph.
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import type { FeatureDemoContribution } from '../types.js';

const loadDemoSalesCommissionsSeed = () => import('./demoSalesCommissionsSeed.js');

const demoSalesCommissionsSeeder: ExampleDataSeeder = {
  id: 'demo-sales-commissions',
  label: 'Sales commissions (Solstice Roasters)',
  description: 'An AE commission plan (6% of won-deal value, a 9% accelerator past quota, a per-period cap) plus a computed statement per rep for the quarter(s) they actually closed deals — real numbers, with one statement walked through draft → approved → paid. Requires the Sales Commissions feature.',
  dependsOn: ['demo-people', 'demo-crm', 'demo-territories'],
  async count(tenantId) {
    return (await loadDemoSalesCommissionsSeed()).countDemoCommissions(tenantId);
  },
  async seed(tenantId) {
    return (await loadDemoSalesCommissionsSeed()).seedDemoCommissions(tenantId);
  },
  async clear(tenantId) {
    return (await loadDemoSalesCommissionsSeed()).clearDemoCommissions(tenantId);
  },
};

export const salesCommissionsDemo: FeatureDemoContribution = { seeders: [demoSalesCommissionsSeeder] };
