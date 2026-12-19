/**
 * ADR 1241 S4 — the cdp feature's demo contribution (Q17: seeders go through
 * the registry, so an excluded feature's seed leaves with it). Moved verbatim from
 * `host/exampleDataSeeders.ts`; each seed module loads on first use, so declaring
 * a seeder adds nothing to the boot import graph.
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import type { FeatureDemoContribution } from '../types.js';

const loadDemoCdpSeed = () => import('./demoCdpSeed.js');

const demoCdpSeeder: ExampleDataSeeder = {
  id: 'demo-cdp',
  label: 'CDP — events, identity, syncs, journey (Solstice Roasters)',
  description: 'Event schemas (one versioned), ~400 collected + ~1800 analytics events over 45 days with 40 identity links (so GoldenRecord / segment estimates / traits / attribution are non-empty), CDC + event destination syncs with a purpose-label dry-run, a segment-enrolled journey with a 20% holdout, and scoped developer keys (only hashes persist). The consent policy and records are the separate `demo-consent` step. Each sub-step requires its feature toggle (cdp / destination-sync / campaign-journeys / developer-keys) and skips honestly when off.',
  dependsOn: ['demo-crm', 'demo-commerce-depth'],
  async count(tenantId) {
    return (await loadDemoCdpSeed()).countDemoCdp(tenantId);
  },
  async seed(tenantId) {
    return (await loadDemoCdpSeed()).seedDemoCdp(tenantId);
  },
  async clear(tenantId) {
    return (await loadDemoCdpSeed()).clearDemoCdp(tenantId);
  },
};

export const cdpDemo: FeatureDemoContribution = { seeders: [demoCdpSeeder] };
