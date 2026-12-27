/**
 * Strategy (ADR 0079). A toggle-gated feature-package: an executive **strategy
 * portfolio** (narrative rationale + OKR-compatible objectives/key-results +
 * initiatives + horizon + owner + status/confidence/risk) that becomes the
 * connective tissue across Priority Matrix, Projects, and Board of Advisors.
 *
 * No parallel architecture: alignment links are CANONICAL on the strategy and
 * read BACK into the surfaces they connect — no denormalized `strategyIds[]` on
 * those stores, no overload of `Project.charter`, and NOT a reuse of `goals`
 * (judge-owned / execution-bounded, RFC 0097).
 *
 * RFC gate (ADR 0079): host-extension under /v1/host/openwop-app/strategy/*,
 * linking existing host entities. NO new RFC.
 *
 * Ships REST + RBAC + the read-only `ctx.features.strategy` workflow surface
 * (list/get/context/health — tenant-trusted, shared strategies only; user-scoped
 * private drafts excluded) + the `feature.strategy.nodes` pack (ADR 0080): read
 * nodes over the surface + a create-board-memo write node that persists to
 * Documents (the strategy surface stays read-only) + the `vendor.openwop-app.strategy.agents`
 * Strategy Analyst pack (chat-drivable per ADR 0080 §Phase C / ADR 0058).
 *
 * @see docs/adr/0079-strategic-planning.md
 */

import type { BackendFeature } from '../types.js';
import { STRATEGY_TOGGLE_ID } from './types.js';
import { registerStrategyRoutes } from './routes.js';
import { CADENCE_JOB_PREFIX } from './cadence.js';
import { registerScheduledJobFireGate } from '../../host/scheduledJobFireGates.js';
import { registerSubjectEraser } from '../../host/subjectErasure.js';
import { eraseSubjectStrategy, exportSubjectStrategy } from './strategyService.js';
import { registerSubjectExporter } from '../../host/subjectExport.js';
import { buildStrategySurface } from './surface.js';
import { registerStrategyAgentTools } from './agentTools.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportStrategyData } from './dataExport.js';
import { strategyAppMigrations } from './appMigrations.js';
import { strategyDemo } from './demoSeeders.js';

export const strategyFeature: BackendFeature = {
  id: 'strategy',
  demo: strategyDemo, // ADR 1241 S4 — this feature's example-data seeders
  registerRoutes: (deps) => {
    registerFeatureDataExporter('strategy', exportStrategyData); // ADR 0820 §7 — read-only export, served after a plan lapse
    // CFP-1 / ADR 0080 §Phase C — the Strategy Analyst's REAL conversational
    // tools (four surface-backed reads + a board-memo Document write), the ADR
    // 0308 D2 feature-registered-builtin seam. Registration is process-wide +
    // inert until the agent allowlists the ids; per-tenant toggle honesty lives
    // inside each tool's run().
    registerStrategyAgentTools();
    registerStrategyRoutes(deps);
    // Reserve the cadence jobs' id prefix. The fire-time feature check is already the
    // job's `featureId` (ADR 0676 D3), so the gate itself lets every fire through.
    registerScheduledJobFireGate('strategy-cadence', {
      owns: (job) => job.jobId.startsWith(CADENCE_JOB_PREFIX),
      gate: async () => null,
      refusal: 'dispatch-error',
      reservedJobIdPrefix: CADENCE_JOB_PREFIX,
      managedBy: { id: 'strategy', message: 'This schedule belongs to the strategy cadence. Change it in the strategy cadence settings.' },
    });
    // R2 STR2-M7 — GDPR subject erasure. Registered unconditionally: an erasure must not
    // depend on a feature toggle being on today.
    registerSubjectEraser(eraseSubjectStrategy);
    registerSubjectExporter(exportSubjectStrategy, { mirrors: ['eraseSubjectStrategy'] });
  },
  surface: { id: 'strategy', build: buildStrategySurface },
  hostContributions: { appMigrations: strategyAppMigrations }, // ADR 1241 S4 — this feature's app-migration bodies
  toggleDefault: {
    id: STRATEGY_TOGGLE_ID,
    label: 'Strategy',
    description:
      'Define, manage, and communicate company strategy as an executive portfolio: narrative rationale + OKR-compatible objectives and key results + initiatives, with a planning horizon (quarter / half-year / annual / multi-year / custom), owner / accountable executive, and status / confidence / risk. Strategies link to projects, Priority Matrix lists and ideas, and advisory boards, and project a compact strategy context packet into those surfaces. Scopeable to a user (private draft), the workspace, or one organization.',
    category: 'Leadership',
    // ADR 0892 — opt-in like CRM: OFF by default so a white-label install starts lean
    // (supersedes ADR 0229's default-on). App migration 24 keeps it on for an
    // install that already has data for it.
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'strategy',
  },
  requiredPacks: [
    // ADR 0080 — read nodes over ctx.features.strategy + a create-board-memo
    // write node (persists to Documents) + the Strategy Analyst agent that
    // tool-calls them through the existing chat (ADR 0058 chat-drivability).
    'feature.strategy.nodes',
    'vendor.openwop-app.strategy.agents',
  ],
  // ADR 0194 Phase 5 — a SOFT dependency (advisory, never a lock): the Strategy
  // Analyst drafts board memos as Documents `board-update` docs (ADR 0080) when
  // `documents` is enabled; strategy is fail-soft on unresolvable Document links
  // (strategyHealth.ts), so nothing breaks without it. The console suggests it.
  recommends: ['documents'],
};
