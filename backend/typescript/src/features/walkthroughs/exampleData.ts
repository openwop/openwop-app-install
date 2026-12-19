/**
 * The walkthroughs example-data seeder (`demo-walkthroughs`), contributed through
 * the feature's own `demo.seeders` (ADR 1031) rather than listed in
 * `host/exampleDataSeeders.ts`.
 *
 * Core-shrink Wave 4, U14 (ADR 1241 P5; user decision 2026-12-19; the tutorials
 * precedent, #6841): the host registry used to import `host/demoWalkthroughsSeed.ts`
 * to build this entry. With the seed module and the seeder in this package, a
 * distribution that leaves walkthroughs out drops both. The id, copy and behaviour
 * are unchanged, and `EXAMPLE_DATA_SEED_ORDER` keeps its position.
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import { countDemoWalkthroughs, seedDemoWalkthroughs, clearDemoWalkthroughs } from './demoSeed.js';

export const demoWalkthroughsSeeder: ExampleDataSeeder = {
  id: 'demo-walkthroughs',
  label: 'Guided walkthroughs',
  description: 'The two sample guided walkthroughs — Campaign Studio "your first brief" and Chat "send your first message" — seeded as TENANT-OWNED walkthroughs (ADR 0435), so they list under "Your walkthroughs", open in the builder, and delete like any walkthrough you record yourself. They also back the connect-your-ai / campaign-studio tutorials and manual test CHAT-01. Requires the Guided walkthroughs toggle to be visible in the app.',
  async count(tenantId) {
    return countDemoWalkthroughs(tenantId);
  },
  async seed(tenantId) {
    return seedDemoWalkthroughs(tenantId);
  },
  async clear(tenantId) {
    return clearDemoWalkthroughs(tenantId);
  },
};
