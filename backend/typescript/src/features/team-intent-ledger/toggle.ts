/**
 * Core-shrink W2c (ADR 1241 P5 Wave 2) — the team ledger's toggle. The feature left
 * core for the `leadership` bundle ("Planning & Strategy"), and a bundle member must
 * be a toggle id (ADR 0820 §1). It was always on since 2026-10-07 with no toggle;
 * the new toggle defaults ON, so no workspace changes (ADR 1106 D3.4).
 *
 * What it gates, per workspace (ADR 1106 D3.5): every project route (404 while off),
 * both chat tools (a typed `feature_disabled`), the run-start stamp (no new stamp, so no
 * drift check either), the project-chat context block and the decision suggester's
 * enqueue (no model call). What it leaves alone: a run already stamped keeps its
 * context (replay reads the stamp, never the live toggle), the other observers keep
 * recording proposals, and the superadmin evidence route.
 */
import { resolveOne } from '../../host/featureToggles/service.js';

export const TEAM_LEDGER_TOGGLE = 'team-intent-ledger';
export const TEAM_LEDGER_LABEL = 'Team intent ledger';

/** Is the ledger on for this workspace? Fail closed: an unknown toggle (a build
 *  without the feature) resolves to off. */
export async function teamLedgerEnabled(tenantId: string): Promise<boolean> {
  return (await resolveOne(TEAM_LEDGER_TOGGLE, { tenantId }))?.enabled === true;
}
