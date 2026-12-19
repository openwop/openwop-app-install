/**
 * ADR 1241 S4 — the email feature's demo contribution (Q17: seeders go through
 * the registry, so an excluded feature's seed leaves with it). Moved verbatim from
 * `host/exampleDataSeeders.ts`; each seed module loads on first use, so declaring
 * a seeder adds nothing to the boot import graph.
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import type { FeatureDemoContribution } from '../types.js';

const loadDemoContentMarketingSeed = () => import('./demoContentMarketingSeed.js');

const demoContentMarketingSeeder: ExampleDataSeeder = {
  id: 'demo-content-marketing',
  label: 'Content & marketing (Solstice Roasters)',
  description: 'A Solstice brand kit, a 6-page CMS site (with a publish transition + an A/B experiment), 4 forms with UTM-tagged submissions, an email program (8 templates + 6 campaigns + engagement), the campaign brief→campaign cluster (one confirmed brief with a filled messaging kernel + 4 personas), and a 12-document library. Brand + CMS are always-on core; forms / email / campaign-brief / campaign-orchestration / documents each require their toggle and skip honestly.',
  dependsOn: ['demo-crm', 'demo-media', 'demo-commerce-depth'],
  async count(tenantId) {
    return (await loadDemoContentMarketingSeed()).countDemoContentMarketing(tenantId);
  },
  async seed(tenantId) {
    return (await loadDemoContentMarketingSeed()).seedDemoContentMarketing(tenantId);
  },
  async clear(tenantId) {
    return (await loadDemoContentMarketingSeed()).clearDemoContentMarketing(tenantId);
  },
};

export const emailDemo: FeatureDemoContribution = { seeders: [demoContentMarketingSeeder] };
