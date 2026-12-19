/**
 * ADR 1241 S4 — the strategy feature's demo contribution (Q17: seeders go through
 * the registry, so an excluded feature's seed leaves with it). Moved verbatim from
 * `host/exampleDataSeeders.ts`; each seed module loads on first use, so declaring
 * a seeder adds nothing to the boot import graph.
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import type { FeatureDemoContribution } from '../types.js';

const loadStrategyShowcaseSeed = () => import('./strategyShowcaseSeed.js');
const loadDemoOpsPlanningSeed = () => import('./demoOpsPlanningSeed.js');

const strategyShowcaseSeeder: ExampleDataSeeder = {
  id: 'strategy-showcase',
  label: 'Strategy showcase',
  description: 'A coherent fictional company ("Northwind AI") across Strategy + Priority Matrix + Board of Advisors: scored priority lists, strategies linked to those priorities, and a Board of Directors that carries the org strategies as context — so the board (or the Strategy Analyst) can access and analyze the whole plan. Requires the Strategy, Priority Matrix, and Board of Advisors features to be enabled.',
  dependsOn: ['advisors'],
  async count(tenantId) {
    return (await loadStrategyShowcaseSeed()).countStrategyShowcase(tenantId);
  },
  async seed(tenantId, storage) {
    const r = await (await loadStrategyShowcaseSeed()).seedStrategyShowcase(tenantId, storage);
    return {
      created: r.created,
      details: r.skipped ? { skipped: r.skipped } : r.details,
    };
  },
  async clear(tenantId, storage) {
    const r = await (await loadStrategyShowcaseSeed()).clearStrategyShowcase(tenantId, storage);
    return { cleared: r.cleared, details: r.details };
  },
};

const demoOpsPlanningSeeder: ExampleDataSeeder = {
  id: 'demo-ops-planning',
  label: 'Ops & planning (Solstice Roasters)',
  description: '2 strategies whose KRs bind to LIVE seeded metrics (commerce revenue, deal total, conversions) + check-ins, 5 projects with kanban boards, 2 priority-matrix lists with 12 scored ideas + a planning session, 10 CSM accounts linked to CRM companies, and a Go-to-Market advisory board carrying a strategy as context. Strategy / priority-matrix / advisory-board / CSM require their toggles; projects are always-on. The Iris assistant graph is its own step (Assistant graph).',
  dependsOn: ['demo-crm', 'demo-commerce-depth', 'demo-people'],
  async count(tenantId) {
    return (await loadDemoOpsPlanningSeed()).countDemoOpsPlanning(tenantId);
  },
  async seed(tenantId) {
    return (await loadDemoOpsPlanningSeed()).seedDemoOpsPlanning(tenantId);
  },
  async clear(tenantId, storage) {
    return (await loadDemoOpsPlanningSeed()).clearDemoOpsPlanning(tenantId, storage);
  },
};

export const strategyDemo: FeatureDemoContribution = { seeders: [strategyShowcaseSeeder, demoOpsPlanningSeeder] };
