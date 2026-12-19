/**
 * Durable persistence for one conversation exchange (ADR 0327 P1).
 *
 * Owns the `conversation.exchanged` append pair, the `messages`-channel
 * mirror, and the post-persist observer seam (core-shrink S1, ADR 1241): the
 * ADR 0151 autotitle and the ADR 0120 Phase 2d memory extraction used to be
 * imported from their features here; they now register an exchange observer
 * from their own `feature.ts`, so core names neither. Idempotency
 * claim/commit/release ORDERING stays in the orchestrator (claim before
 * dispatch, release on failure, commit after both appends) — this module only
 * persists; it never decides the sequence.
 */

import { getEventLog } from '../../executor/eventLog.js';
import { appendChannelMessage } from '../channelsRuntime.js';
import type { ConversationTurn } from '../conversation.js';
import type { RunRecord } from '../../types.js';
import type { Storage } from '../../storage/storage.js';
import type { ServedModel } from '../turnAttribution.js';
import { stripSecretsFromPersisted } from '../../byok/ephemeralRunSecrets.js';

/** Append the user+agent turn pair as `conversation.exchanged` events (SR-1:
 *  secrets stripped at the persistence boundary, parity with ctx.emit). */
export async function persistExchangedPair(input: {
  runId: string;
  nodeId: string;
  conversationId: string;
  entries: ReadonlyArray<readonly [number, ConversationTurn]>;
}): Promise<void> {
  const log = getEventLog();
  // ADR 0491 — the log is a pure APPEND (no overwrite, no dedup by index), and
  // `loadTurns` folds with a bare push, so two turns written at one index both
  // survive and sort against each other. That is exactly how the tool-dispatched
  // run bubble collided with the user's own message. Turn the single-allocator
  // invariant into an enforced precondition for anything this function writes.
  //
  // HONEST LIMIT: this catches a duplicate WITHIN one batch — which is the shape
  // a multi-entry caller (user + agent + N run turns) can regress into. It cannot
  // see a collision against turns already in the log; that one is prevented by
  // there being a single allocator, which is what the seam exists to guarantee.
  const indices = input.entries.map(([idx]) => idx);
  if (new Set(indices).size !== indices.length) {
    throw new Error(`persistExchangedPair: duplicate turnIndex in one batch (${indices.join(',')}) — conversation ${input.conversationId}`);
  }
  for (const [idx, turn] of input.entries) {
    await log.append({
      runId: input.runId, nodeId: input.nodeId, type: 'conversation.exchanged',
      payload: stripSecretsFromPersisted({ conversationId: input.conversationId, turnIndex: idx, turn }),
    });
  }
}

/** Mirror one turn onto the run's `messages` channel (the string projection —
 *  the authoritative structured turn is the `conversation.exchanged` event). */
export function mirrorTurnToChannel(runId: string, msg: {
  messageId: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  agentId?: string | undefined;
}): void {
  appendChannelMessage(runId, 'messages', {
    messageId: msg.messageId, role: msg.role, content: msg.content,
    timestamp: msg.timestamp, ...(msg.agentId ? { agentId: msg.agentId } : {}),
  });
}

/**
 * Core-shrink S1 (ADR 1241 Wave 0) — the exchange observer seam.
 *
 * A feature that acts on a finished exchange (ADR 0151 autotitle) or on a closed
 * conversation (ADR 0120 Phase 2d memory extraction) registers an observer from its
 * own `feature.ts`; this module never imports a feature (ADR 1176), so a slim
 * distribution that leaves the feature out persists exchanges exactly as before and
 * simply has nobody to tell. With nothing registered both notifiers are no-ops.
 *
 * PARITY WITH THE OLD DIRECT CALLS (no behaviour change, ADR 1241 Wave 0):
 *  - The notifiers sit at the same two call sites the direct calls did
 *    (`conversationExchange.ts`), so timing relative to the persist/commit/settled
 *    steps is unchanged.
 *  - Order is deterministic: registration order, i.e. `BACKEND_FEATURES` order.
 *    Re-registering an id replaces it IN PLACE (idempotent repeat boots in tests).
 *  - Errors are NOT caught here. The old code called the bindings bare, so a throw
 *    propagated to the caller; it still does. Each observer owns its own fail-soft
 *    (autotitle is fire-and-forget and never throws; extraction catches its lane).
 *    A wrapper try/catch would change behaviour, so there is none.
 */

/** What a settled chat exchange hands an `afterExchange` observer. */
export interface ExchangeCompletedEvent {
  run: RunRecord;
  chatSessionId: string | undefined;
  conversationId: string;
  nodeId: string;
  userText: string;
  replyText: string;
  storage: Storage;
  /** ADR 1019 D3 — what served this exchange. */
  served: ServedModel | undefined;
  /** ADR 1019 D1 — no earlier user turn in this conversation run. */
  firstExchange: boolean;
}

export interface ExchangeObserver {
  /** Stable id (the owning feature id); re-registering it replaces the entry in place. */
  id: string;
  /** After a settled exchange (both turns durable, claim committed). SYNCHRONOUS: it
   *  must not block the turn; fire-and-forget work detaches inside the observer. */
  afterExchange?: (event: ExchangeCompletedEvent) => void;
  /** At conversation close, after the node resumed. AWAITED in-request (ADR 0699 D1:
   *  a detached continuation has no guaranteed CPU); the observer bounds itself. */
  onConversationClose?: (run: RunRecord, turns: readonly ConversationTurn[]) => Promise<void>;
}

const exchangeObservers: ExchangeObserver[] = [];

/** Register an exchange observer (called from a feature's `registerRoutes`). */
export function registerExchangeObserver(observer: ExchangeObserver): void {
  const at = exchangeObservers.findIndex((o) => o.id === observer.id);
  if (at >= 0) exchangeObservers[at] = observer;
  else exchangeObservers.push(observer);
}

/** The registered observer ids, in call order (tests and boot diagnostics). */
export function exchangeObserverIds(): string[] {
  return exchangeObservers.map((o) => o.id);
}

/** Test-only: drop every registered observer. */
export function __resetExchangeObserversForTest(): void {
  exchangeObservers.length = 0;
}

/** Tell every `afterExchange` observer, in order. Not caught: see the seam note. */
export function notifyExchangeObservers(event: ExchangeCompletedEvent): void {
  for (const o of [...exchangeObservers]) o.afterExchange?.(event);
}

/** Await every `onConversationClose` observer, in order. Not caught: see the seam note. */
export async function notifyConversationClosed(run: RunRecord, turns: readonly ConversationTurn[]): Promise<void> {
  for (const o of [...exchangeObservers]) {
    if (o.onConversationClose) await o.onConversationClose(run, turns);
  }
}
