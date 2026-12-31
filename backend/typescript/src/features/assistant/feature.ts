/**
 * Executive Assistant / Chief-of-Staff feature (ADR 0023).
 *
 * A self-contained feature-package (ADR 0001) added by appending to
 * BACKEND_FEATURES — zero core edits. It OWNS one new concept: the structured
 * memory graph (assistantService). Every other concern is composed from existing
 * host surfaces — RAG is the `kb` feature, action items are host.kanban, people
 * are CRM, approvals are the Notifications/heartbeat loop, credentials are the
 * Connections broker (ADR 0024), and all I/O is the existing core node packs.
 *
 * Faces: REST (routes) + ctx.features.assistant (surface) + the
 * feature.assistant.{nodes,agents} packs.
 *
 * § Correction (2026-12-17, core-shrink Wave 2, ADR 1241 P5 / ADR 0820 §8.2): the
 * toggle is BACK (`assistant`, default ON, tenant bucket). The feature left `core`
 * for the sellable `agents` bundle, and a bundle member must be a toggle id
 * (ADR 0820 §1). Its substrate half (the pending-action queue and approval gate)
 * moved to `host/actionQueue/` first, so the service desk's replies do not depend
 * on this toggle. Every lane that reaches the feature resolves it (ADR 1106 D3.5):
 * the routes through `requireFeatureEnabled` (404 when off, the plan check when
 * sold), the six chat tools through `resolveFeatureAccess`, the loop workflows
 * through the run-start gate (a scheduled fire is refused while off, and resumes
 * when it is on again), and `ctx.features.assistant` through the surface gate. The
 * id was never on `RETIRED_TOGGLE_IDS`, and the boot prune already removed the old
 * stored rows, so no stale override comes back. The 2026-06-12 note below is the
 * history it overrides.
 *
 * § Correction (2026-06-12): NO toggle (graduated below). The three
 * prioritization PROFILES (ADR 0023 §4) were originally pitched as toggle
 * variants stamped into `run.metadata.featureVariant`, but nothing in the
 * assistant ever READ that variant — `composeBriefing`, the `prioritize`
 * surface, and the board projection all take an explicit profile arg defaulting
 * to `balanced`. The variants were vestigial, so graduating the toggle drops no
 * behavior. (A future per-workspace surfacing posture would be a setting on the
 * agent/profile, not a resurrected toggle.)
 */

import type { BackendFeature } from '../types.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportAssistantData } from './assistantService.js';
import { registerAssistantRoutes } from './routes.js';
import { buildAssistantSurface } from './surface.js';
import { LOOP_JOB_PREFIX, onLoopRunTerminal, registerAssistantLoopWorkflows } from './loops.js';
import { registerDerivedScheduledJobIds } from '../../host/scheduledJobFireGates.js';
import { onAnyRunTerminal } from '../../executor/runLifecycle.js';
import { registerAssistantActionExecutions } from './actionExecution.js';
import { registerAssistantApprovalOwner } from './capability.js';
import { registerAssistantAgentTools } from './agentTools.js';
import { backfillCommitmentIndexes, purgeTenantAssistantIndexes } from './assistantService.js';
import { eraseAssistantSubject, exportAssistantSubject, subjectCommitmentIdsFor } from './erasure.js';
import { registerPendingActionSubjectLinker } from '../../host/actionQueue/erasure.js';
import { registerSubjectExporter } from '../../host/subjectExport.js';
import { registerSubjectEraser } from '../../host/subjectErasure.js';
import { registerTenantPurgeHook } from '../../host/hostExtPersistence.js';
import { declarePurgeHook } from '../../host/dataCatalog.js';
import { createLogger } from '../../observability/logger.js';
import { assistantDemo } from './demoSeeders.js';
import { ASSISTANT_LABEL } from './access.js';

const log = createLogger('features.assistant');

export const assistantFeature: BackendFeature = {
  id: 'assistant',
  registerRoutes: (deps) => {
    registerFeatureDataExporter('assistant', exportAssistantData); // ADR 1227 P5
    registerAssistantRoutes(deps);
    // ADR 0023 §12 T2 — the loop workflow definitions enter the catalog at
    // boot (tenant-agnostic; activation is the per-tenant scheduler job).
    registerAssistantLoopWorkflows();
    // A loop's job stays editable in the agent's Schedules tab; only its id is ours to mint.
    registerDerivedScheduledJobIds('assistant-loops', (jobId) => jobId.startsWith(LOOP_JOB_PREFIX));
    // ADR 0023 §12 T4/T6 — the single approval loop. Core-shrink S10 (ADR 1241
    // P5): the queue and its approval wiring are host substrate now
    // (`host/actionQueue/`, registered at host boot). The assistant registers
    // what is its own: the agent its approvals are attributed to, and the
    // executor for its provider kinds (the chain-backed send workflows).
    // Every kind: with the assistant in the build, its capability agent owns the
    // service desk's replies too, exactly as before the seam.
    registerAssistantApprovalOwner();
    registerAssistantActionExecutions();
    // CFP-1 (CHAT-FIRST-PORT-AUDIT #1) — restore the personas' agency in the ONE
    // chat: register the assistant-owned capabilities as real chat tools (ADR
    // 0308 seam) so the allowlisted ids resolve instead of being silently dropped.
    registerAssistantAgentTools();
    // COS-1 — GDPR subject erasure + the PII declarations (importing the module
    // runs its module-scope `declarePiiFields` calls). Registered
    // UNCONDITIONALLY, like strategy's: an erasure must never depend on a
    // toggle, and this feature has no toggle to depend on anyway.
    registerSubjectEraser(eraseAssistantSubject);
    registerSubjectExporter(exportAssistantSubject, { mirrors: ['eraseAssistantSubject'] });
    // Core-shrink S10 — the pending-action queue's eraser and exporter are host
    // code now; they reach an action through the commitment it was drafted from
    // via this read-only linker.
    registerPendingActionSubjectLinker('assistant', subjectCommitmentIdsFor);
    // PMXWF-1 (ADR 0590) — tenant-teardown pre-hook: the commitment secondary
    // indexes key `${tenantId}:…` with no top-level `tenantId`, so the generic
    // purgeTenantHostExt walk cannot reach them (they would orphan on account
    // deletion). Registered unconditionally, like the eraser above.
    registerTenantPurgeHook('assistant', purgeTenantAssistantIndexes);
    declarePurgeHook({ id: 'assistant', owner: 'assistant', covers: ['assistant:commitment:by-tenant', 'assistant:commitment:by-status'], description: "The tenant's commitment index rows, which the collection walk cannot attribute to a tenant" });
    // ADR 0862 — a loop refused by its connection AUTH_PAUSE_AFTER times in a row pauses
    // itself and tells its owner once, instead of failing every tick (1,233 runs in prod).
    onAnyRunTerminal('assistant-loop-auth-pause', (runId, status) => onLoopRunTerminal(runId, status).catch((err) => {
      log.warn('assistant_loop_terminal_handler_failed', { runId, error: err instanceof Error ? err.message : String(err) });
    }));
    // ADR 0029 — index commitment rows written before the secondary indexes
    // existed. Fire-and-forget so it never blocks boot, and — COS-4 — safe to be
    // fire-and-forget because the READ path no longer depends on it:
    // `listCommitments` reads through the base collection's COMPLETE built-in
    // tenant index (`listForTenantIndexed`), so an un-backfilled ADR 0029 row is
    // NOT invisible (the old docblock here claimed "a backfill failure degrades
    // to the old scan behavior" — the inverse of the truth: before COS-4 an
    // unindexed commitment was INVISIBLE, not degraded). The backfill is now
    // gated on a DURABLE marker, so it runs at most once fleet-wide instead of
    // re-scanning the cross-tenant collection on every cold start.
    void backfillCommitmentIndexes()
      .then((n) => {
        if (n > 0) log.info('assistant commitment indexes backfilled', { rows: n });
      })
      .catch((err) => log.warn('assistant index backfill failed', { error: String(err) }));
  },
  // ADR 1241 S4 — the assistant graph's example data (moved out of `demo-ops-planning`).
  demo: assistantDemo,
  // Face 2 (ADR 0014): `ctx.features.assistant` — the typed graph surface the
  // loop node-pack calls (reads + idempotent role:action writes).
  surface: { id: 'assistant', build: buildAssistantSurface },
  requiredPacks: [
    // ADR 0820 §8 item 4 — 2.0.0 removes the list-projects / get-project nodes
    // (the assistant:project store is retired). WF-COS-2/3 — bumped WITH the pack (1.3.0 -> 1.4.0). This pin is the
    // registry install TARGET, so a bumped pack with an unbumped pin fetches the
    // OLD content and the `role:"side-effect"` flip would never reach the host.
    'feature.assistant.nodes',
    'vendor.openwop-app.assistant.agents',
  ],
  // § Correction (2026-06-11) — graduated OFF the feature toggle. The Chief of
  // Staff is now a real roster agent (capability.ts) and its surfaces live on
  // the generic agent-workspace page (the standalone /assistant page is
  // removed) — there is no separate product to A/B.
  // § Correction (2026-12-17, core-shrink Wave 2) — the toggle is back so the
  // assistant can be sold in the `agents` bundle (see the header). Default ON, so
  // no workspace changes. The id is spelled literally (= ASSISTANT_TOGGLE) so
  // gen-distribution's toggle catalog, which reads string literals only, sees it.
  toggleDefault: {
    id: 'assistant',
    label: ASSISTANT_LABEL,
    description:
      'The operating-rhythm assistant: commitments, decisions, meetings and stakeholders it tracks, recurring perception loops, the morning briefing, and drafting outbound email and calendar actions for your approval. Turn OFF to refuse its routes, chat tools and loops and to hide its panels on the agent workspace; drafts already waiting in the approvals inbox can still be decided, and support replies are not affected.',
    category: 'Agents',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'assistant',
  },
};
