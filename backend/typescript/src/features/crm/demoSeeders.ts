/**
 * ADR 1241 S4 — the crm feature's demo contribution (Q17: seeders go through the
 * registry, so an excluded feature's seed leaves with it). Moved verbatim from
 * `host/exampleDataSeeders.ts`; the seed module loads on first use.
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import type { FeatureDemoContribution } from '../types.js';

const loadDemoCrmSeed = () => import('./demoCrmSeed.js');

const demoCrmSeeder: ExampleDataSeeder = {
  id: 'demo-crm',
  label: 'CRM — the B2B anchor (Solstice Roasters)',
  description: '15 wholesale accounts (cafés, hotels, grocers), 75+ contacts with CDP identifiers and one reversible near-duplicate merge, 4 probability-weighted pipelines, 30 deals, ~60 activities, 25 tasks, 6 overlapping segments, 4 custom fields, and 13 weeks of backdated pipeline snapshots. The anchor CRM reports, quota attainment, CDP, and strategy KRs read from. Requires the CRM feature.',
  dependsOn: ['demo-people'],
  async count(tenantId) {
    return (await loadDemoCrmSeed()).countDemoCrm(tenantId);
  },
  async seed(tenantId) {
    return (await loadDemoCrmSeed()).seedDemoCrm(tenantId);
  },
  async clear(tenantId) {
    return (await loadDemoCrmSeed()).clearDemoCrm(tenantId);
  },
};

export const crmDemo: FeatureDemoContribution = { seeders: [demoCrmSeeder] };
