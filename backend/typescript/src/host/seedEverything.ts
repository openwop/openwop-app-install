/**
 * Comprehensive demo seed orchestrator.
 *
 * Today the stock seed is centered on the agent-coworker demo, but that one
 * seed already writes the surfaces a first visitor expects to see: inventory
 * agents, roster entries, boards, cards, schedules, and the org chart. Keep
 * the domain list explicit so future host-extension domains can register here
 * and tests can prove the first-load seed stays comprehensive.
 *
 * HONESTY CONTRACT: `domains` reports what is VERIFIED present in the durable
 * stores after the seed ran — each entry is backed by a live read, never a
 * constant. A domain whose store is empty (seed disabled, partial failure, a
 * future seeder that silently skipped) is simply absent, so the agents-demo
 * test asserting the full list actually proves per-domain coverage.
 */

import { seedExampleAgents, type SeedOptions, type SeedResult } from './exampleDataSeed.js';
import { featureSeedEverythingHooks } from './featureDemoContributions.js';
import { seedZeroConfigWorkflows } from './seedWorkflows.js';
import { HostExtValueSchemaError } from './hostExtSchema.js';
import { listRoster } from './rosterService.js';
import { listBoardsWithCards } from './kanbanService.js';
import { listJobs } from './schedulingService.js';
import { getChart } from './orgChartService.js';
import { listOwned } from './workflowOwnership.js';
import { createLogger } from '../observability/logger.js';
import type { Storage } from '../storage/storage.js';

const log = createLogger('seed-everything');

export const EXAMPLE_SEED_DOMAINS = [
  'user-agents',
  'roster',
  'workflows',
  'boards',
  'cards',
  'schedules',
  'org-chart',
] as const;

export type ExampleSeedDomain = (typeof EXAMPLE_SEED_DOMAINS)[number];

export interface SeedEverythingResult extends SeedResult {
  /** Domains verified non-empty in the durable stores after this call. */
  domains: ExampleSeedDomain[];
}

/** Read-through verification per domain. Listed in EXAMPLE_SEED_DOMAINS order so
 *  the response (and the test asserting it) stays stable. */
async function verifyDomains(tenantId: string, storage: Storage): Promise<ExampleSeedDomain[]> {
  const boards = await listBoardsWithCards(tenantId);
  const checks: Record<ExampleSeedDomain, boolean> = {
    'user-agents': (await storage.listUserAgents(tenantId)).length > 0,
    roster: (await listRoster(tenantId)).length > 0,
    workflows: (await listOwned(tenantId)).length > 0,
    boards: boards.length > 0,
    cards: boards.some((b) => b.cards.length > 0),
    schedules: (await listJobs(tenantId)).length > 0,
    'org-chart': (await getChart(tenantId)) !== null,
  };
  return EXAMPLE_SEED_DOMAINS.filter((d) => checks[d]);
}

export async function seedEverything(
  tenantId: string,
  storage: Storage,
  opts: SeedOptions = {},
): Promise<SeedEverythingResult> {
  const result = await seedExampleAgents(tenantId, storage, opts);
  // Owned dashboard workflows (2026-07-16) — idempotent, deterministic-id;
  // replaces the deleted silent frontend preload. Best-effort: never break the
  // core demo seed if a chain fails to expand.
  // FIWF-3 — except a schema refusal, which only enforce mode raises: that is a
  // drifted writer, and enforce exists to fail on it (ADR 1182 P5).
  await seedZeroConfigWorkflows(tenantId).catch((err) => {
    if (err instanceof HostExtValueSchemaError) throw err;
    log.warn('workflow_seed_failed', { tenantId, error: String(err) });
  });
  // ADR 1241 S4 — feature steps (today only the Board of Advisors, ADR 0040, which
  // used to be called from here directly). Each hook is best-effort and logs its own
  // failure; the catch below only guards a hook that breaks that contract, so a
  // feature can never break the core demo seed.
  for (const hook of featureSeedEverythingHooks()) {
    await hook(tenantId, storage, opts).catch((err: unknown) =>
      log.warn('feature_seed_failed', { tenantId, error: String(err) }),
    );
  }
  return {
    ...result,
    domains: await verifyDomains(tenantId, storage),
  };
}
