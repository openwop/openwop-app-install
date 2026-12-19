/**
 * ADR 1241 S4 — the advisory-board feature's demo contribution (Q17: seeders go
 * through the registry, so an excluded feature's seed leaves with it).
 *
 * Moved verbatim from `host/exampleDataSeeders.ts`. The seed module is loaded on
 * first use, so declaring the seeder adds nothing to the boot import graph.
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import type { FeatureDemoContribution } from '../types.js';
import { createLogger } from '../../observability/logger.js';

const loadAdvisoryBoardSeed = () => import('./advisoryBoardSeed.js');

const advisorsSeeder: ExampleDataSeeder = {
  id: 'advisors',
  label: 'Advisory boards',
  description: 'Simulated-persona advisors (e.g. Elon Trask, Ben Franklan) grouped into boards you can convene together via @@ — each with its own instructions and preseeded memory. Requires the Board of Advisors feature to be enabled.',
  async count(tenantId) {
    return (await loadAdvisoryBoardSeed()).countAdvisors(tenantId);
  },
  async seed(tenantId, storage) {
    const r = await (await loadAdvisoryBoardSeed()).seedAdvisoryBoards(tenantId, storage, { heal: true });
    return {
      created: r.advisorsCreated + r.boardsCreated,
      details: r.skippedToggleOff
        ? { skipped: 'advisory-board feature is off' }
        : { advisors: r.advisorsCreated, boards: r.boardsCreated, ...(r.duplicatesMerged ? { duplicatesMerged: r.duplicatesMerged } : {}) },
      ...(r.duplicatesMerged ? { message: `${r.duplicatesMerged} duplicate advisor(s) merged` + (r.advisorsCreated + r.boardsCreated > 0 ? `, ${r.advisorsCreated + r.boardsCreated} created` : '') } : {}),
    };
  },
  async clear(tenantId, storage) {
    const { advisorsCleared, boardsCleared } = await (await loadAdvisoryBoardSeed()).clearAdvisoryBoards(tenantId, storage);
    return { cleared: advisorsCleared + boardsCleared, details: { advisors: advisorsCleared, boards: boardsCleared } };
  },
};

/** Moved from `host/seedEverything.ts` (same logger name and event, same catch). */
const seedEverythingLog = createLogger('seed-everything');

export const advisoryBoardDemo: FeatureDemoContribution = {
  seeders: [advisorsSeeder],
  // Board of Advisors (ADR 0040) — best-effort + gated on the `advisory-board`
  // toggle. A failure here (e.g. no org yet) must NOT break the core demo seed.
  async seedEverything(tenantId, storage, opts) {
    try {
      await (await loadAdvisoryBoardSeed()).seedAdvisoryBoards(tenantId, storage, opts);
    } catch (err) {
      seedEverythingLog.warn('advisory_seed_failed', { tenantId, error: String(err) });
    }
  },
};
