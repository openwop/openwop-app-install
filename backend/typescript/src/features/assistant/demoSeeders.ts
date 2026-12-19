/**
 * ADR 1241 S4 — the assistant's demo contribution (Q17: seeders go through the
 * registry, so an excluded feature's seed leaves with it). The seed module loads
 * on first use, so declaring the seeder adds nothing to the boot import graph.
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import type { FeatureDemoContribution } from '../types.js';

const loadDemoAssistantSeed = () => import('./demoAssistantSeed.js');

const demoAssistantSeeder: ExampleDataSeeder = {
  id: 'demo-assistant',
  label: 'Assistant graph (Solstice Roasters)',
  description: 'The Iris assistant graph: 8 stakeholders over the demo CRM contacts, 12 commitments (some projected onto the demo projects\' boards), 6 decisions, 6 meetings and 3 pending actions in the approval queue. Requires the Assistant feature to be enabled.',
  dependsOn: ['demo-ops-planning'],
  async count(tenantId) {
    return (await loadDemoAssistantSeed()).countDemoAssistant(tenantId);
  },
  async seed(tenantId) {
    return (await loadDemoAssistantSeed()).seedDemoAssistant(tenantId);
  },
  async clear(tenantId) {
    return (await loadDemoAssistantSeed()).clearDemoAssistant(tenantId);
  },
};

export const assistantDemo: FeatureDemoContribution = { seeders: [demoAssistantSeeder], enableToggles: ['assistant'] };
