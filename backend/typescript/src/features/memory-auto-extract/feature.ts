/**
 * Chat memory auto-extraction (ADR 0120, backlog B10) — opt-in extraction of
 * durable memory from chat into the existing subject-memory namespace. FENCED
 * like a consent grant (ADR 0044): fail-closed, per-user opt-in. Phase 1 ships
 * ONLY the grant gate — no extraction yet. The per-USER consent grant is the gate
 * (it writes into one person's personal memory).
 *
 * ALWAYS-ON (ADR 0820 §8.6 / core-audit M8 correction): the `memory-auto-extract` toggle this header
 * used to describe was removed when the feature graduated (ADR 0134 / 2026-06-24).
 *
 * Core-shrink W2 (ADR 1241 P5, user decision U2): it left core TOGETHER with
 * profile-memory, whose Memory tab holds its consent switch, for the non-sellable
 * `chat-extras` grouping, and has its toggle back (`memory-auto-extract`, default ON;
 * ADR 0820 §8.2 took it off `RETIRED_TOGGLE_IDS`). The per-user grant is still the
 * real gate. Every lane asks the toggle too (ADR 1106 D3.5), on the person's HOME
 * workspace where the grant lives: reading the grant and opting in 404 while it is off,
 * and the close observer skips (`feature-off`) unless both this toggle and
 * `profile-memory`'s are on (`toggle.ts`). Opting OUT is never refused. `buildRequires:
 * ['profile-memory']` ships Personal Memory with it (build scope only: no toggle lock;
 * merge chain T16 replaced the runtime `dependsOn`, which locked Personal Memory on).
 *
 * @see docs/adr/0120-chat-memory-auto-extraction.md
 */
import type { BackendFeature } from '../types.js';
import { registerMemoryExtractRoutes } from './routes.js';
import { registerExchangeObserver } from '../../host/exchange/persistExchange.js';
import { memoryAutoExtractCloseObserver } from './closeObserver.js';
import { MEMORY_AUTO_EXTRACT_LABEL } from './toggle.js';

export const memoryAutoExtractFeature: BackendFeature = {
  id: 'memory-auto-extract',
  registerRoutes: (deps) => {
    registerMemoryExtractRoutes(deps);
    // Core-shrink S1 (ADR 1241) — the close-time extraction, registered rather than
    // imported by `persistExchange` (core never names this feature). Idempotent by id.
    registerExchangeObserver(memoryAutoExtractCloseObserver);
  },
  // The consent switch and the review of learned facts live in Personal Memory's tab,
  // so a build that ships this ships Personal Memory. Build scope only (`buildRequires`,
  // merge chain T16, release manager's call 2026-12-17): no ADR 0194 disable-lock on
  // profile-memory's toggle. The close observer checks that toggle itself (`toggle.ts`).
  buildRequires: ['profile-memory'],
  // Core-shrink W2 (ADR 1241) — default ON (ADR 1106 D3.4): nobody extracts without
  // their own grant, so ON changes nothing. Spelled literally for gen-distribution.
  toggleDefault: {
    id: 'memory-auto-extract',
    label: MEMORY_AUTO_EXTRACT_LABEL,
    description:
      'Lets each person opt in, on the Memory tab of My Profile, to having durable facts learned from their own chats in their personal workspace. Nobody is opted in by default. Turn OFF to hide the opt-in and stop all learning, whatever each person chose; facts already learned are kept and stay deletable.',
    category: 'Chat',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'memory-auto-extract',
  },
};
