/**
 * ADR 1241 S4 — the app-builder feature's demo contribution (Q17: seeders go through
 * the registry, so an excluded feature's seed leaves with it). Moved verbatim from
 * `host/exampleDataSeeders.ts`; each seed module loads on first use, so declaring
 * a seeder adds nothing to the boot import graph.
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import type { FeatureDemoContribution } from '../types.js';

const loadDemoAppBuilderSeed = () => import('./demoAppBuilderSeed.js');

const demoAppBuilderSeeder: ExampleDataSeeder = {
  id: 'demo-app-builder',
  label: 'App builder — a 5-screen mobile app (Aurora)',
  description: 'A populated `canvas.app-builder` app — Welcome → Login → Home → Profile → Settings, real components from the closed catalog, connectors with triggers/labels, and spread-out x/y — so the graph-first screen-flow board opens framed with a legible flow instead of a blank frame. Requires the `app-builder` toggle; skips honestly when off.',
  async count(tenantId) { return (await loadDemoAppBuilderSeed()).countDemoAppBuilder(tenantId); },
  async seed(tenantId) { return (await loadDemoAppBuilderSeed()).seedDemoAppBuilder(tenantId); },
  async clear(tenantId) { return (await loadDemoAppBuilderSeed()).clearDemoAppBuilder(tenantId); },
};

export const appBuilderDemo: FeatureDemoContribution = { seeders: [demoAppBuilderSeeder] };
