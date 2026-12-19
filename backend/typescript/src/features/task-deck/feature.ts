/**
 * Run/task deck (ADR 0133) — a read-only projection over runs + delegated sub-runs,
 * bucketed pending/running/blocked/delegated/completed/failed. No new store, no
 * tasks table ([[no-parallel-architecture]]); a task is a view of an existing run.
 *
 * Core-shrink W1c (ADR 1241 P5 Wave 1, ADR 1106 Q5): task-deck left core for the
 * `agents` bundle. It has a toggle again (`task-deck`, default ON), because a bundle
 * member must be a toggle id (ADR 0820 §1). The id came OFF `RETIRED_TOGGLE_IDS`
 * (ADR 0820 §8.2): leaving it there would delete every stored override of the
 * restored toggle at each boot. The stock distribution keeps it ON. Every lane that
 * reaches it resolves that toggle (ADR 1106 D3.5): the route through
 * `requireFeatureEnabled` (404 when off, the plan check when sellable) and the
 * `openwop:tasks.deck` chat tool through `resolveFeatureAccess`. The frontend shows
 * the chat-header button and the dashboard tile only while it is on and entitled.
 *
 * @see docs/adr/0133-run-task-deck.md
 */
import type { BackendFeature } from '../types.js';
import { registerTaskDeckAgentTools } from './agentTools.js';
import { registerTaskDeckRoutes, TASK_DECK_LABEL } from './routes.js';

export const taskDeckFeature: BackendFeature = {
  id: 'task-deck',
  registerRoutes: (deps) => {
    registerTaskDeckRoutes(deps);
    registerTaskDeckAgentTools(deps.storage, deps.hostSuite.workflowCatalog); // XCH-HOLE-4 (Wave 4) — openwop:tasks.deck (ADR 0308 seam)
  },
  // Core-shrink W1c (ADR 1241) — the toggle that lets the run deck be sold in the
  // `agents` bundle and switched off live. Default ON (ADR 1106 Q4), so no workspace
  // changes. The id is spelled literally (= TASK_DECK_TOGGLE) so gen-distribution's
  // toggle catalog, which reads string literals only, sees it.
  toggleDefault: {
    id: 'task-deck',
    label: TASK_DECK_LABEL,
    description:
      'A read-only board of your runs and the work they delegated, by state: pending, running, blocked, delegated, completed and failed. Turn OFF to hide the chat-header button and the dashboard tile and to refuse the run-deck route and chat tool; runs are not affected.',
    category: 'Agents',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'task-deck',
  },
};
