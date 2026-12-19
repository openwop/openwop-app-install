/**
 * Conversation turn reconstruction from the durable event log (ADR 0327 P1).
 *
 * A leaf module. Extracted from `conversationExchange.ts` — which re-exports it
 * under the same public names — so `chatContext.ts` can import it directly
 * instead of reaching back into the orchestrator (that edge was one half of a
 * circular import; see the ADR 0327 correction note).
 */

import type { Storage } from '../../storage/storage.js';
import type { ConversationTurn } from '../conversation.js';
import { TOOL_APPROVAL_SETTLED_EVENT, type UnreportedCall } from '../heldCallCard.js';
import { CLARIFICATION_ANSWERED_EVENT, CLARIFICATION_REQUESTED_EVENT, type ChatAnswerRecord, type ChatAskRecord } from '../clarificationChat.js';

/** Reconstruct the conversation's turns from the durable event log (sorted by
 *  turnIndex). The open turn + every exchanged turn for this conversationId. */
/** CS-BE-2 (conversation-stack audit 2026-07-09) — incremental turn fold.
 *  The old implementation re-listed + re-folded the run's ENTIRE event log on
 *  EVERY exchange — O(all events) per turn — and, worse, silently truncated at
 *  the storage adapters' default `limit: 1000`, so a very long conversation
 *  quietly lost its oldest turns. Now a per-instance cache remembers the last
 *  folded sequence per run and only new events are listed (drained in batches,
 *  no truncation). The EVENT LOG stays the durable truth: a cache miss on
 *  another instance simply refolds from sequence 0; a fork copies events to a
 *  NEW runId (fresh cache entry), so replay determinism is untouched. */
interface TurnsCacheEntry {
  lastSeq: number;
  byConversation: Map<string, ConversationTurn[]>;
  /** ADR 1001 D7 — the chat clarification asks and answers, folded from the
   *  same events in the same pass (conversationId → askId → record). */
  asks: Map<string, Map<string, ChatAskRecord>>;
  answers: Map<string, Map<string, ChatAnswerRecord>>;
  /** ADR 1156 (2026-12-17) — approved calls that ran in failed turns since the last reply. */
  unreported: Map<string, UnreportedCall[]>;
}
const turnsCache = new Map<string, TurnsCacheEntry>();
const TURNS_CACHE_MAX_RUNS = 500; // oldest-entry eviction backstop
const EVENT_BATCH = 1000;

/** Test-only: drop the fold cache (suite isolation across in-memory storages). */
export function __resetTurnsCacheForTests(): void { turnsCache.clear(); }

export async function loadTurns(storage: Storage, runId: string, conversationId: string): Promise<ConversationTurn[]> {
  let entry = turnsCache.get(runId);
  if (entry) {
    // Grade-code polish — LRU touch: an ACTIVE long conversation must not be
    // the eviction victim just because it was inserted first.
    turnsCache.delete(runId);
    turnsCache.set(runId, entry);
  } else {
    if (turnsCache.size >= TURNS_CACHE_MAX_RUNS) {
      const oldest = turnsCache.keys().next().value; // least-recently USED (Map order + touch)
      if (oldest) turnsCache.delete(oldest);
    }
    // The cursor is EXCLUSIVE and the first event is sequence 0 (RFC 0171 §A.3),
    // so a fresh entry starts at -1; 0 skipped the run's first turn.
    entry = { lastSeq: -1, byConversation: new Map(), asks: new Map(), answers: new Map(), unreported: new Map() };
    turnsCache.set(runId, entry);
  }
  // Drain new events in batches (fromSeq is EXCLUSIVE in the adapters).
  for (;;) {
    const events = await storage.listEvents(runId, { fromSeq: entry.lastSeq, limit: EVENT_BATCH });
    for (const e of events) {
      if (e.sequence > entry.lastSeq) entry.lastSeq = e.sequence;
      const p = (e.payload ?? {}) as { conversationId?: string; initialTurn?: ConversationTurn; turn?: ConversationTurn };
      if (typeof p.conversationId !== 'string') continue;
      if (e.type === CLARIFICATION_REQUESTED_EVENT || e.type === CLARIFICATION_ANSWERED_EVENT) {
        // Host-written events; a shape this host did not write is skipped.
        const rec = e.payload as ChatAskRecord & ChatAnswerRecord;
        if (typeof rec.askId !== 'string') continue;
        if (e.type === CLARIFICATION_REQUESTED_EVENT && (!Array.isArray(rec.questions) || !rec.resumeSchema || typeof rec.resumeSchema !== 'object')) continue;
        if (e.type === CLARIFICATION_ANSWERED_EVENT && typeof rec.modelText !== 'string') continue;
        const store = e.type === CLARIFICATION_REQUESTED_EVENT ? entry.asks : entry.answers;
        const m = store.get(p.conversationId) ?? new Map();
        // First write wins: an answer is recorded once (the exchange claim
        // keyed `clarify:<askId>` makes a second one unreachable).
        if (!m.has(rec.askId)) m.set(rec.askId, rec);
        store.set(p.conversationId, m);
        continue;
      }
      if (e.type === TOOL_APPROVAL_SETTLED_EVENT) {
        const s = e.payload as { askId?: unknown; toolName?: unknown; outcome?: unknown; replyFailed?: unknown };
        if (s.replyFailed === true && s.outcome === 'ran' && typeof s.askId === 'string' && typeof s.toolName === 'string') {
          entry.unreported.set(p.conversationId, [...(entry.unreported.get(p.conversationId) ?? []), { askId: s.askId, toolName: s.toolName }]);
        }
        continue;
      }
      const turn = e.type === 'conversation.opened' ? p.initialTurn : e.type === 'conversation.exchanged' ? p.turn : undefined;
      if (!turn) continue;
      if (turn.role === 'agent') entry.unreported.delete(p.conversationId); // that reply was told
      const list = entry.byConversation.get(p.conversationId) ?? [];
      list.push(turn);
      entry.byConversation.set(p.conversationId, list);
    }
    if (events.length < EVENT_BATCH) break;
  }
  // Sorted by turnIndex, and — for the historical rows where two turns share an
  // index (ADR 0491: a tool wrote a run turn at the same index the exchange had
  // reserved) — by EVENT ORDER within that index. `Array.prototype.sort` is
  // stable per ES2019 and the list is built by pushing in event-sequence order,
  // so the tiebreak is the write order. Stated explicitly because the ordering of
  // those duplicate rows is user-visible and would otherwise look accidental.
  return [...(entry.byConversation.get(conversationId) ?? [])].sort((a, b) => a.turnIndex - b.turnIndex);
}

/** ADR 1001 D7 — the conversation's chat clarification asks and answers, read
 *  from the same event fold as its turns (call after, or instead of, loadTurns:
 *  it drains first). */
export async function loadClarificationState(
  storage: Storage, runId: string, conversationId: string,
): Promise<{ asks: ReadonlyMap<string, ChatAskRecord>; answers: ReadonlyMap<string, ChatAnswerRecord> }> {
  await loadTurns(storage, runId, conversationId);
  const entry = turnsCache.get(runId);
  return {
    asks: entry?.asks.get(conversationId) ?? new Map(),
    answers: entry?.answers.get(conversationId) ?? new Map(),
  };
}

/** ADR 1156 (2026-12-17) — the approved calls that ran in failed turns since the last agent
 *  reply, from the same fold (it drains first). */
export async function loadUnreportedCalls(storage: Storage, runId: string, conversationId: string): Promise<readonly UnreportedCall[]> {
  await loadTurns(storage, runId, conversationId);
  return turnsCache.get(runId)?.unreported.get(conversationId) ?? [];
}
