/**
 * ADR 1011 — when a parent step must not start its child workflow again.
 *
 * `core.subWorkflow` reports every failed child as `subworkflow_child_failed`. That code is
 * retryable, and it is what clients read, so it stays. But a second child starts from the
 * top: when the first one stopped at one of {@link IN_DOUBT_CODES}, it can repeat a call
 * that already ran.
 *
 * The answer is read from records that are already durable, so it survives a restart: the
 * child's own log says how it stopped, and a stamp on the child's row says which execution of
 * the parent's step started it ({@link PARENT_STEP_KEY}). Nothing is added to an event, to an
 * error or to what the API returns. A child from before the stamp is not found, and its
 * parent retries as it did.
 *
 * Not used on a replay, which repeats its source's attempts (ADR 0772 D2).
 */
import { currentEffectContext } from '../host/runEffectContext.js';
import { PARENT_STEP_KEY } from '../host/runLinkage.js';
import type { Storage } from '../storage/storage.js';
import type { EventRecord, RunRecord } from '../types.js';
import { drainRunEvents } from './eventLog.js';
import { readLoopbackMarker } from './loopback.js';

/** The step stopped after calls that may have run, so another attempt could repeat them. */
export const IN_DOUBT_CODES = [
  // ADR 1011 — a tool call of this attempt may have run, and nothing recorded what it did.
  // Another attempt runs live, so it could repeat that call.
  'tool_outcome_unknown', 'tool_result_record_failed',
  // ADR 1001 / 1006 / 1009 — the turn stopped after tool calls ran. Another attempt starts
  // from the person's last answer, or from the top when there is none, so it can make the
  // calls after that point again.
  'cap_breached', 'clarification_ask_invalid', 'trust_hold_unavailable',
  // ADR 0879 D7 — the whole turn ran and only posting its reply was refused.
  'conversation_write_refused',
] as const;
const IN_DOUBT: ReadonlySet<string> = new Set(IN_DOUBT_CODES);

/** Under {@link PARENT_STEP_KEY}: the parent step's `node.started` that started the child. */
interface ParentStep { nodeId: string; seq: number }

/** The stamp for a child the CURRENT node execution of `parentRunId` starts. */
export function parentStepStamp(parentRunId: string): Record<string, ParentStep> {
  const ctx = currentEffectContext();
  if (ctx?.runId !== parentRunId || ctx.nodeId === undefined || ctx.startedSeq === undefined) return {};
  return { [PARENT_STEP_KEY]: { nodeId: ctx.nodeId, seq: ctx.startedSeq } };
}

function parentStepOf(run: RunRecord): ParentStep | null {
  const v = run.metadata[PARENT_STEP_KEY] as Partial<ParentStep> | undefined;
  return v && typeof v.nodeId === 'string' && typeof v.seq === 'number' ? { nodeId: v.nodeId, seq: v.seq } : null;
}

/**
 * `nodeId → the node.started sequences of its last execution`, for each node whose last
 * execution is open or failed. A completed one is settled, and one that a loop re-armed is
 * over: a person sent the work back, so what runs next is new work. An execution can hold
 * several starts, because a recovery starts it again.
 */
export function unsettledStarts(events: ReadonlyArray<Pick<EventRecord, 'type' | 'nodeId' | 'payload' | 'sequence'>>): Map<string, number[]> {
  const starts = new Map<string, number[]>();
  const open = new Set<string>();
  for (const { type, nodeId, payload, sequence } of events) {
    if (!nodeId) continue;
    if (type === 'node.started') {
      starts.set(nodeId, open.has(nodeId) ? [...(starts.get(nodeId) ?? []), sequence] : [sequence]);
      open.add(nodeId);
    } else if (type === 'node.failed') {
      open.delete(nodeId);
    } else if (type === 'node.completed') {
      for (const id of [nodeId, ...(readLoopbackMarker(payload)?.rearmed ?? [])]) { open.delete(id); starts.delete(id); }
    }
  }
  return starts;
}

type Reads = Pick<Storage, 'getRun' | 'listEvents' | 'listRunsByParent'>;
/** Deeper than any chain the dispatcher or a fork builds. Past it the answer is "in doubt". */
const MAX_DEPTH = 64;

/** Sub-workflow children only: a fork also names its source as its parent. */
const childrenOf = async (storage: Reads, runId: string): Promise<RunRecord[]> =>
  (await storage.listRunsByParent(runId)).filter((r) => r.forkMode === undefined);

/** Did a step of this run, or of any run under it, stop at one of the codes? */
async function stoppedInDoubt(storage: Reads, runId: string, depth = 0): Promise<boolean> {
  if (depth > MAX_DEPTH) return true;
  const hit = (await drainRunEvents(storage, runId)).some((e) => e.type === 'node.failed'
    && IN_DOUBT.has(String((e.payload as { error?: { code?: unknown } } | null)?.error?.code)));
  if (hit) return true;
  for (const child of await childrenOf(storage, runId)) if (await stoppedInDoubt(storage, child.runId, depth + 1)) return true;
  return false;
}

/**
 * Of the steps in `starts` (from {@link unsettledStarts} of `run`'s log), those whose last
 * execution started a child that failed in doubt, with that child's run id. A fork's copied
 * prefix keeps the source's sequences, so there the child is found under the source run.
 */
export async function stepsWithChildInDoubt(storage: Reads, run: RunRecord, starts: ReadonlyMap<string, readonly number[]>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (starts.size === 0) return out;
  let at: RunRecord | null = run;
  /** Only events before every cut on the way up are shared with `at`. */
  let before = Number.POSITIVE_INFINITY;
  for (let i = 0; at && i < MAX_DEPTH; i += 1) {
    for (const child of await childrenOf(storage, at.runId)) {
      const step = parentStepOf(child);
      if (child.status !== 'failed' || !step || step.seq >= before || !starts.get(step.nodeId)?.includes(step.seq)) continue;
      if (await stoppedInDoubt(storage, child.runId)) out.set(step.nodeId, child.runId);
    }
    if (at.forkMode === undefined || !at.parentRunId) break;
    before = Math.min(before, at.parentSeq ?? 0);
    at = await storage.getRun(at.parentRunId);
  }
  return out;
}
