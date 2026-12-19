/**
 * Intent Ledger (ADR 0136) — a reviewable pre-flight mission contract (goal / allowed /
 * forbidden / approvals / success-criteria / expiry) drafted for complex requests; it
 * PROJECTS onto the ADR 0132 capability scope (enforcement reused) + adds success
 * criteria, a relative-TTL expiry, and an authored-vs-completed reckoning.
 *
 * Core-shrink Wave 4 (ADR 1241 P5, U13): SPLIT. The store, its eraser and the tool
 * gate that enforces a saved mission are host (`host/intentLedger/`,
 * `host/conversationToolScope.ts`), so a mission approved earlier keeps restricting
 * tools in a build without this package, or while it is switched off. The product
 * half here (routes, agent tools, reckoning, draft inheritance, and the frontend's
 * Mission button and dialog) left core for the non-sellable `chat-extras` grouping.
 * It has a toggle again (`intent-ledger`, default ON, ADR 1106 D3.4), because a
 * bundle member must be a toggle id (ADR 0820 §1); the id came OFF
 * `RETIRED_TOGGLE_IDS` (ADR 0820 §8.2). It was always-on from 2026-06-24 (ADR 0134
 * graduation) until then. Every lane resolves it (ADR 1106 D3.5): the routes 404,
 * the agent tools refuse with `feature_disabled`, and the chat hides the button.
 *
 * Phase 1 = the pure projection + stamp. Phase 2 = entity + extractor + complexity gate.
 * Phase 3 = REST + the out_of_mandate expiry term (registerRoutes a no-op until then).
 * Phase 4 = run-end reckoning. Phase 5 = FE.
 *
 * @see docs/adr/0136-intent-ledger.md
 */
import type { BackendFeature } from '../types.js';
import { INTENT_LEDGER_LABEL, registerIntentLedgerRoutes } from './routes.js';
import { registerIntentLedgerAgentTools } from './agentTools.js';

// Core-shrink Wave 4 (ADR 1241 U13) — the store, its eraser and exporter, its
// retention purger and its conversation-delete cleanup are HOST now
// (`host/intentLedger/store.ts`, registered from `host/hostSubjectErasers.ts` and
// `host/conversationCascade.ts`), as is the enforcement that reads it
// (`host/conversationToolScope.ts`). A saved mission therefore restricts tools in a
// build without this feature. What is left here is the product: routes, agent tools,
// the reckoning and the draft inheritance.
export const intentLedgerFeature: BackendFeature = {
  id: 'intent-ledger',
  registerRoutes: (deps) => {
    registerIntentLedgerRoutes(deps);
    registerIntentLedgerAgentTools(); // XCH-HOLE-7 (round 3) — openwop:intent-ledger.get (ADR 0308 seam)
  },
  // Core-shrink Wave 4 (ADR 1241 U13) — default ON, so no workspace changes. The id is
  // spelled literally (= INTENT_LEDGER_TOGGLE) so gen-distribution's toggle catalog sees it.
  toggleDefault: {
    id: 'intent-ledger',
    label: INTENT_LEDGER_LABEL,
    description:
      'Draft a mission contract for a conversation (its goal, the tools it may and may not use, what needs approval, success criteria and an optional time limit), approve it, and let the assistant draft one. Turn OFF to hide the Mission button and refuse the mission routes and chat tools. A mission someone already approved keeps restricting the assistant\'s tools while this is off.',
    category: 'Chat',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'intent-ledger',
  },
};
