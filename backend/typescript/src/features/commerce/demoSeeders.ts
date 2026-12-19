/**
 * ADR 1241 S4 — the commerce feature's demo contribution (Q17: seeders go through
 * the registry, so an excluded feature's seed leaves with it). Moved verbatim from
 * `host/exampleDataSeeders.ts`; each seed module loads on first use, so declaring
 * a seeder adds nothing to the boot import graph.
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import type { FeatureDemoContribution } from '../types.js';

const loadCommerceShowcaseSeed = () => import('./commerceShowcaseSeed.js');
const loadDemoCommerceDepthSeed = () => import('./demoCommerceDepthSeed.js');
const loadDemoMerchandisingSeed = () => import('./demoMerchandisingSeed.js');
const loadUcpReferenceMerchantSeed = () => import('./ucpReferenceMerchantSeed.js');

const commerceShowcaseSeeder: ExampleDataSeeder = {
  id: 'commerce-showcase',
  label: 'Commerce showcase',
  description: 'The "Solstice Roasters" storefront (same fictional brand as the campaign showcase): four products spanning all three types — physical with variants + inventory, one deliberately low-stock so the alert surface lights up, a digital download, a service — plus a coupon and three orders exercising the lifecycle (pending / paid / delivered→fulfilled). Requires the E-Commerce feature to be enabled (enabling it stays an explicit admin action — this seeder never flips toggles).',
  async count(tenantId) {
    return (await loadCommerceShowcaseSeed()).countCommerceShowcase(tenantId);
  },
  async seed(tenantId) {
    return (await loadCommerceShowcaseSeed()).seedCommerceShowcase(tenantId);
  },
  async clear(tenantId) {
    return (await loadCommerceShowcaseSeed()).clearCommerceShowcase(tenantId);
  },
};

const demoCommerceDepthSeeder: ExampleDataSeeder = {
  id: 'demo-commerce-depth',
  label: 'Commerce depth (Solstice Roasters)',
  description: '24 products across 6 categories with images, variants, typed facet fields, and low-stock cases; 2 bundles; 3 subscribe-and-save products + 5 subscriptions; 3 per-company wholesale price lists; 4 coupons; 2 affiliates; 45 orders over 60 days with deliberate co-purchase patterns; and 8 quotes. Adds depth under distinct ids alongside the commerce-showcase. Requires the E-Commerce feature.',
  dependsOn: ['demo-media', 'demo-crm', 'commerce-showcase'],
  async count(tenantId) {
    return (await loadDemoCommerceDepthSeed()).countDemoCommerceDepth(tenantId);
  },
  async seed(tenantId) {
    return (await loadDemoCommerceDepthSeed()).seedDemoCommerceDepth(tenantId);
  },
  async clear(tenantId) {
    return (await loadDemoCommerceDepthSeed()).clearDemoCommerceDepth(tenantId);
  },
};

const demoMerchandisingSeeder: ExampleDataSeeder = {
  id: 'demo-merchandising',
  label: 'Merchandising — promotions, discovery, recos (Solstice Roasters)',
  description: 'Promotions (every type incl. a budget-capped loss leader and a scheduled sale), discovery collections + a one-level taxonomy + pin/boost/bury/hide merch rules (then an embeddings rebuild), and recommendation placements (then an affinity rebuild over the seeded orders). Each sub-step requires its feature toggle (promotions / discovery / recommendations) and skips honestly when off.',
  dependsOn: ['demo-commerce-depth'],
  async count(tenantId) {
    return (await loadDemoMerchandisingSeed()).countDemoMerchandising(tenantId);
  },
  async seed(tenantId) {
    return (await loadDemoMerchandisingSeed()).seedDemoMerchandising(tenantId);
  },
  async clear(tenantId) {
    return (await loadDemoMerchandisingSeed()).clearDemoMerchandising(tenantId);
  },
};

const ucpReferenceMerchantSeeder: ExampleDataSeeder = {
  id: 'ucp-reference-merchant',
  label: 'UCP reference merchant',
  description: 'A demo reach:\'mcp\' merchant (ADR 0260) — a real, conformant UCP-over-MCP merchant projecting commerce, plus a workspace Connection so the UCP buyer can be pointed at it to VALIDATE the ucp.<op> convention (ADR 0258) end-to-end. The merchant only serves when its dev route is enabled (OPENWOP_UCP_REF_MERCHANT_ENABLED); it moves NO money (checkout creates a PENDING, unpaid order).',
  dependsOn: ['commerce-showcase'],
  async count(tenantId) {
    return (await loadUcpReferenceMerchantSeed()).countUcpReferenceMerchant(tenantId);
  },
  async seed(tenantId) {
    return (await loadUcpReferenceMerchantSeed()).seedUcpReferenceMerchant(tenantId);
  },
  async clear(tenantId) {
    return (await loadUcpReferenceMerchantSeed()).clearUcpReferenceMerchant(tenantId);
  },
};

export const commerceDemo: FeatureDemoContribution = { seeders: [commerceShowcaseSeeder, demoCommerceDepthSeeder, demoMerchandisingSeeder, ucpReferenceMerchantSeeder] };
