/**
 * Event log singleton. Wires the executor's emit calls to the storage
 * adapter's atomic-sequence appendEvent.
 *
 * As of P3.3 every method is async — the underlying Storage interface
 * is async-native (Promise-returning). Callers `await`.
 */

import { randomUUID } from 'node:crypto';
import type { EventRecord } from '../types.js';
import type { Storage } from '../storage/storage.js';
import type { AppendEventOptions } from '../storage/analyticsOutbox.js';
import { publishRunEventTick } from '../host/runEventBus.js';
import { isForwardExecutionEvent, RunLogClosedError } from '../storage/runLogClosure.js';

/** Terminal run events flush the cross-instance tick immediately (CS-WF-4). */
const TERMINAL_TICK_TYPES: ReadonlySet<string> = new Set(['run.completed', 'run.failed', 'run.cancelled']);

/**
 * RFC 0194 §A — the per-process FAST PATH of the closed-log rule. The rule and
 * the error live in `storage/runLogClosure.ts`; the STORE is the authority
 * (it holds across instances). This refuses without a round-trip once THIS
 * process has appended a run's terminal event.
 */
const MAX_CLOSED_RUNS = 10_000;
const closedRuns = new Map<string, string>(); // runId → the terminal type that closed it
function markClosed(runId: string, type: string): void {
  if (closedRuns.size >= MAX_CLOSED_RUNS) {
    const oldest = closedRuns.keys().next();
    if (!oldest.done) closedRuns.delete(oldest.value);
  }
  closedRuns.set(runId, type);
}

export { RunLogClosedError };

let backend: Storage | null = null;

const subscribers = new Set<(event: EventRecord) => void>();
const keyedSubscribers = new Map<string, (event: EventRecord) => void>();

export function setEventLogBackend(storage: Storage): void {
  // The closed-run fast path describes the store it was filled from. A different
  // store has its own runs (one per test file in a warm worker, ADR 1237 P2), and a
  // run id closed in the old one must not refuse the same id in the new one. The
  // store stays the authority either way (storage/runLogClosure.ts).
  if (storage !== backend) closedRuns.clear();
  backend = storage;
}

export function getEventLog() {
  return {
    /**
     * `timestamp` is for exactly ONE caller: the `:fork` handler copying a
     * source run's inherited prefix (`routes/runs.ts`). `persistence.md`
     * §"The reader rule" says `timestamp` passes through untouched, and the
     * corpus asserts it on the fork's prefix — copying an event while stamping
     * it `now` rewrites history into the copy.
     *
     * A LIVE append must never set it. Nothing a node can reach passes it:
     * `ctx.emit` goes through `normaliseEmitArgs` and the executor, neither of
     * which forwards a timestamp, so this is not a forgery seam for workflow
     * code — it is a copy seam for one host-side loop.
     */
    async append(input: { runId: string; type: string; nodeId?: string; payload?: unknown; causationId?: string; timestamp?: string; eventId?: string }, opts?: AppendEventOptions): Promise<EventRecord> {
      if (!backend) throw new Error('EventLog backend not installed');
      const closedBy = closedRuns.get(input.runId);
      if (closedBy !== undefined && isForwardExecutionEvent(input.type)) {
        throw new RunLogClosedError(input.runId, input.type, closedBy);
      }
      const record = await backend.appendEvent({
        // Host-only retry seam. Node emitters never forward a caller eventId.
        eventId: input.eventId ?? randomUUID(),
        runId: input.runId,
        type: input.type,
        nodeId: input.nodeId,
        payload: input.payload ?? null,
        timestamp: input.timestamp ?? new Date().toISOString(),
        causationId: input.causationId,
      }, opts);
      // A terminal append closes the log, marked only once it is durable. The
      // store applies the same rule to every append, including the `:fork` copy
      // seam, so a fork whose copied prefix holds the source's terminal event
      // cannot run forward either (that would be a second terminal).
      if (TERMINAL_TICK_TYPES.has(input.type)) markClosed(input.runId, input.type);
      // Best-effort fanout to in-process subscribers (SSE, webhooks).
      for (const sub of subscribers) {
        try {
          sub(record);
        } catch {
          /* swallow — subscriber failures must not abort the append */
        }
      }
      // CS-WF-4 (ADR 0326) — cross-instance tick (coalesced, best-effort):
      // an SSE connection on ANOTHER instance learns new events exist and
      // fetches them from durable storage. Terminal events flush immediately.
      publishRunEventTick(record.runId, record.sequence, TERMINAL_TICK_TYPES.has(record.type));
      return record;
    },
    async list(runId: string, opts?: { fromSeq?: number; limit?: number; contract?: 1 | 2 }): Promise<readonly EventRecord[]> {
      if (!backend) throw new Error('EventLog backend not installed');
      return await backend.listEvents(runId, opts);
    },
    async getMaxSequence(runId: string): Promise<number> {
      if (!backend) throw new Error('EventLog backend not installed');
      return await backend.getMaxSequence(runId);
    },
    subscribe(fn: (event: EventRecord) => void): () => void {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    /**
     * ADR 1237 P2 — a boot-time subscription, at most one per `key`: a repeat
     * boot in the same process REPLACES the previous boot's subscriber instead of
     * adding a second one bound to the previous boot's storage (which kept every
     * earlier app alive and fanned each event out to every earlier storage).
     */
    subscribeAs(key: string, fn: (event: EventRecord) => void): () => void {
      const prev = keyedSubscribers.get(key);
      if (prev) subscribers.delete(prev);
      keyedSubscribers.set(key, fn);
      subscribers.add(fn);
      return () => {
        subscribers.delete(fn);
        if (keyedSubscribers.get(key) === fn) keyedSubscribers.delete(key);
      };
    },
  };
}

/** Every event of `runId`, oldest first — the adapters cap `listEvents` at
 *  1000/page, so this drains in batches. */
export async function drainRunEvents(storage: Pick<Storage, 'listEvents'>, runId: string): Promise<EventRecord[]> {
  const out: EventRecord[] = [];
  let fromSeq = -1;
  for (;;) {
    const batch = await storage.listEvents(runId, { fromSeq, limit: 1000 });
    for (const e of batch) { if (e.sequence > fromSeq) fromSeq = e.sequence; out.push(e); }
    if (batch.length < 1000) break;
  }
  return out;
}
