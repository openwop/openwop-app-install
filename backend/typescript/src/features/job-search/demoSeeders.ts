/**
 * ADR 1241 S4 — the job-search feature's demo contribution (Q17: seeders go through
 * the registry, so an excluded feature's seed leaves with it). Moved verbatim from
 * `host/exampleDataSeeders.ts`; each seed module loads on first use, so declaring
 * a seeder adds nothing to the boot import graph.
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import type { FeatureDemoContribution } from '../types.js';

const loadDemoJobSearchSeed = () => import('./demoJobSearchSeed.js');

const demoJobSearchSeeder: ExampleDataSeeder = {
  id: 'demo-job-search',
  label: 'Job search — applications pipeline (ADR 0539/0540)',
  description:
    'The job-search vertical showcase: a NON-REVENUE pipeline (ADR 0540 D3) whose Reports tab shows counts with no currency rollup, four applications as real CRM deals across Applied→Offer, each carrying a structured job digest. Applications are created through crmEntitiesService so CRM authz + stage history apply. Requires the job-search toggle; skips honestly when off.',
  dependsOn: ['demo-crm'],
  async count(tenantId) {
    return (await loadDemoJobSearchSeed()).countDemoJobSearch(tenantId);
  },
  async seed(tenantId) {
    return (await loadDemoJobSearchSeed()).seedDemoJobSearch(tenantId);
  },
  async clear(tenantId) {
    return (await loadDemoJobSearchSeed()).clearDemoJobSearch(tenantId);
  },
};

export const jobSearchDemo: FeatureDemoContribution = { seeders: [demoJobSearchSeeder] };
