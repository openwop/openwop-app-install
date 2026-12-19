/**
 * Personal Memory (ADR 0041). A THIN feature-package — the human counterpart of
 * Agent Knowledge (ADR 0038) — that lets a person train their OWN profile with
 * personal memories, building toward a digital twin of themselves.
 *
 * Adds NO new store and NO parallel architecture: memories live in the shared
 * RFC-0004 subject-memory store (`host/subjectMemory.ts`) under `user:<userId>`,
 * the SAME primitive agents use under `agent:<id>`. The descriptive `Profile`
 * record (ADR 0005) is untouched — memory is referenced by the opaque userId,
 * never inlined.
 *
 * § Correction (2026-06-15) — GRADUATED off the feature toggle (always-on), like
 * `profiles` itself (ADR 0005 § Correction). Personal Memory is a sub-surface of
 * the always-on profiles substrate: it would be odd for a person's own profile to
 * carry an admin-gated tab they can't turn on themselves, and durability (the
 * original gating rationale, ADR 0041 Finding 4) is satisfied — curated notes are
 * durable. The routes now serve unconditionally; identity + self-ownership still
 * gate every handler (`resolveCallerUser` fails closed for anonymous callers, and
 * the subject is always the caller's own `userId`).
 *
 * Core-shrink W2 (ADR 1241 P5, user decision U2): Personal Memory left core WITH
 * memory-auto-extract (its consent switch lives in this feature's Memory tab) for the
 * non-sellable `chat-extras` grouping, and has its toggle back (`profile-memory`,
 * default ON, so no workspace changes). The id came OFF `RETIRED_TOGGLE_IDS` (ADR 0820
 * §8.2). Every read and add route asks the toggle first (404 while off); the DELETE
 * routes never do, because recall keeps using what exists. The frontend tabs arrive
 * through the `profileTabs` slot only while it is on. Chat recall of a person's memory
 * is host (`host/subjectMemory.ts`), not this feature, so switching it off hides the
 * curation surface and does not delete or stop recalling anything.
 *
 * @see docs/adr/0041-subject-memory.md
 */

import type { BackendFeature } from '../types.js';
import { registerProfileMemoryRoutes, PROFILE_MEMORY_LABEL } from './routes.js';
import { registerProfileKnowledgeRoutes } from './knowledgeRoutes.js';

export const profileMemoryFeature: BackendFeature = {
  id: 'profile-memory',
  registerRoutes: (deps) => {
    registerProfileMemoryRoutes(deps);
    // ADR 0042 — documents alongside notes (the human "Knowledge & Memory" mirror
    // of the single agent-knowledge feature). Same always-on surface.
    registerProfileKnowledgeRoutes(deps);
  },
  // Core-shrink W2 (ADR 1241) — default ON (ADR 1106 D3.4). The id is spelled literally
  // (= PROFILE_MEMORY_TOGGLE) so gen-distribution's toggle catalog sees it.
  toggleDefault: {
    id: 'profile-memory',
    label: PROFILE_MEMORY_LABEL,
    description:
      'The Memory and Knowledge tabs on My Profile, where each person keeps notes and documents about themselves for their assistant, and reviews or deletes what it learned from their chats. Turn OFF to hide both tabs and refuse reading and adding through their routes; deleting a note or document always stays allowed, saved ones are kept, and learning from chats stops too.',
    category: 'Chat',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'profile-memory',
  },
};
