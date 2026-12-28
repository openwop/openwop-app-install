/**
 * Structured handoffs (ADR 0829) — every transfer of work carries a record of
 * the intent, the decisions made and who made them, the open questions, what
 * was tried, and a confidence, stamped once on the event that carries it.
 *
 * This entry owns the ADR 0829 P5 tripwire evidence (`evidence.ts`: one
 * superadmin read route and its usage store), the ADR 0854 approval handoffs and
 * the handoff channel cards. The emission lives in core
 * (`host/handoff/handoffRecord.ts`, called from the `core.dispatch` loop and the
 * executor's suspend site) and never imports this package.
 *
 * ALWAYS ON from 2026-10-07 (maintainer decision): no toggle. It was shipped
 * OFF for a pilot, then default ON; a stored per-workspace override could still
 * hide it, so the toggle was removed.
 *
 * Core-shrink Wave 1 (ADR 1241 P5, 2026-12-16): it left core for the `agents`
 * bundle, so it has a toggle again (`structured-handoffs`, default ON; a bundle
 * member must be a toggle id, ADR 0820 §1). The stored rows the 10-07 note worried
 * about were orphans from then on, and the boot prune (`pruneOrphanedConfigs`)
 * deletes an orphaned row at every boot, so the restored default is what a
 * workspace sees unless an admin saves a choice now. OFF (or not on the plan) for
 * a workspace, the feature behaves there as a build without it: the approval
 * handoff routes answer 404 (403 when only the plan refuses), and neither observer
 * acts for that workspace's handoffs. The handoff RECORD is still stamped by core.
 * The approval-handoff eraser and exporter stay registered whatever the toggle
 * says. The superadmin evidence route reads across tenants and is not a workspace
 * surface, so it is not toggle-gated (it is the steward-only half, SYNTHESIS §7).
 *
 * @see docs/adr/0829-structured-handoff-record.md
 */
import type { BackendFeature } from '../types.js';
import { registerHandoffObserver, type HandoffRecorded } from '../../host/handoff/handoffObservers.js';
import { resolveOne } from '../../host/featureToggles/service.js';
import { handoffEvidenceObserver, registerHandoffEvidenceRoute } from './evidence.js';
import { handoffCardObserver } from './handoffCards.js';
import { registerApprovalHandoffErasure, registerApprovalHandoffRoutes } from './approvalHandoffs.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportApprovalHandoffsData } from './approvalHandoffs.js';

/** The toggle id (= the feature id and the bundle member id). */
export const STRUCTURED_HANDOFFS_TOGGLE = 'structured-handoffs';
export const STRUCTURED_HANDOFFS_LABEL = 'Structured handoffs';

/** Core-shrink Wave 1 (ADR 1106 D3.5) — run `fn` only for a workspace where the
 *  feature resolves enabled (toggle + plan, through `resolveOne`). A resolver
 *  fault throws, and `notifyHandoffRecorded` logs it and skips: fail-closed. */
export function whenHandoffsEnabled(fn: (e: HandoffRecorded) => Promise<void>): (e: HandoffRecorded) => Promise<void> {
  return async (e) => {
    const access = await resolveOne(STRUCTURED_HANDOFFS_TOGGLE, { tenantId: e.tenantId });
    if (access?.enabled !== true) return;
    await fn(e);
  };
}

export const structuredHandoffsFeature: BackendFeature = {
  id: 'structured-handoffs',
  // The id is spelled literally (= STRUCTURED_HANDOFFS_TOGGLE) so gen-distribution's
  // toggle catalog, which reads string literals only, sees it.
  toggleDefault: {
    id: 'structured-handoffs',
    label: STRUCTURED_HANDOFFS_LABEL,
    description:
      'Ask someone else to decide a pending approval, with a note of what they need to know, and post a short card in the project chat when work is handed to a person. '
      + 'Turn OFF to hide the handoff control on approvals, refuse its routes and stop the cards for this workspace. '
      + 'Every handoff keeps its record either way, and saved handoff notes are kept.',
    category: 'Agents',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'structured-handoffs',
  },
  registerRoutes: (deps) => {
    registerFeatureDataExporter('structured-handoffs', exportApprovalHandoffsData); // ADR 1227 P5 — read-only workspace export
    // ADR 0829 P5 — measure the protocol tripwire instead of recollecting it.
    registerHandoffObserver('structured-handoffs.evidence', whenHandoffsEnabled(handoffEvidenceObserver(deps.storage)));
    registerHandoffEvidenceRoute(deps);
    // ADR 0854 D2 — a card in the project's chat / bound channels when a handoff reaches a person.
    registerHandoffObserver('structured-handoffs.card', whenHandoffsEnabled(handoffCardObserver(deps.storage)));
    // ADR 0854 D1 — "Ask someone else to decide" (never grants authority).
    registerApprovalHandoffRoutes(deps);
    registerApprovalHandoffErasure();
  },
};
