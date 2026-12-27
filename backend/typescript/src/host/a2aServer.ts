/**
 * A7 — a real A2A (Agent-to-Agent) SERVER handler (RFC 0076), turning the
 * sample host from "A2A client only / server stubs" into one that answers as an
 * A2A agent. A peer can discover this host's agent card and `message/send` a
 * task, which is routed to a real manifest-agent dispatch (the deterministic
 * RFC 0070 seam — replay-safe, no external dependency).
 *
 * ADR 0035 / RFC 0100 ("Async / Durable A2A Tasks") extends this beyond the
 * synchronous core: when `durableTasks` is wired (a task store is injected),
 * `message/send` PERSISTS an `A2ATaskState` per backing run (`a2aTaskStore.ts`),
 * `tasks/get` returns the live persisted state after a caller disconnect,
 * `tasks/resubscribe` re-attaches the update stream from the current state
 * forward without re-executing, and `tasks/pushNotificationConfig/set`
 * registers an SSRF-guarded push target that fires on the terminal/blocking
 * transitions. The run-status → TaskState mapping is the one
 * `a2a-integration.md` §"State projection" already specifies — persisted, not
 * changed (it does not fork the run lifecycle). When NO task store is injected,
 * the handler behaves exactly as the synchronous core did (no regression):
 * `tasks/get` is not-found and no Task is persisted.
 *
 * @see RFCS/0100-async-durable-a2a-tasks.md
 * @see spec/v1/a2a-integration.md
 * @see docs/adr/0035-async-durable-a2a-tasks.md
 */

import { createHash } from 'node:crypto';
import { runAgentDispatch, AgentNotFoundError } from './agentDispatch.js';
import { isA2aDispatchable } from './a2aCard.js';
import { A2aPushCredentialInvalidError, pushAuthorizationFrom } from './a2aPushCredential.js';
import { classifyA2aOutcome, recordA2aRequest } from '../observability/metricSeams.js';
import {
  getA2aTaskFor,
  upsertA2aTask,
  setA2aTaskPushConfig,
  projectTaskRecordToA2aTask,
  taskStatusUpdateEvent,
  isTerminalTaskState,
  A2aPushUrlDeniedError,
  type A2aReadMode,
  type A2aTaskRecord,
  type A2aTaskState,
  type A2aInterruptKind,
} from './a2aTaskStore.js';

export interface A2aJsonRpcRequest {
  jsonrpc: '2.0';
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface A2aJsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number;
  result?: unknown;
  /** `data` carries the upstream `reason` (and, for a version refusal, the
   *  supported list) — the closed vocabulary §D.7 lets across, never a raw
   *  message body. The 1.0 codec emits the A2A 1.0.1 §9.5 `Any[]` of
   *  `google.rpc.ErrorInfo` (ADR 0744); the 0.3 codec keeps its object. */
  error?: { code: number; message: string; data?: Record<string, unknown> | ReadonlyArray<Record<string, unknown>> };
}

export interface A2aServerOptions {
  /** The agent card this host publishes (served on `agent/getCard`). */
  agentCard: unknown;
  /** Per-turn tools the dispatched agent may use (intersected with its allowlist). */
  availableTools?: string[];
  /**
   * ADR 0035 / RFC 0100 — enable durable Tasks. When `true`, `message/send`
   * persists an `A2ATaskState`, `tasks/get`/`tasks/resubscribe`/push-config are
   * served from the store, and the `a2a.durableTasks` capability is advertised.
   * When `false`/absent the handler is the synchronous core (today's behavior).
   */
  durableTasks?: boolean;
  /**
   * ADR 0552 P2 — the tenant of record for tasks this codec opens.
   *
   * The 0.3 profile predates any tenant binding on the task record, and its
   * task ids are derived (`a2a:<agentId>`) rather than run ids, so records
   * written before P2 have none. Stamping it going forward means a task opened
   * at 0.3 today is scoped like a 1.0 one. A row with none is read only for the
   * wildcard operator ({@link operator}).
   */
  tenantId?: string;
  /** The caller is the wildcard operator key (`A2aCaller.operator`), the one
   *  caller that may read and resume a record with no tenant binding. */
  operator?: boolean;
  /** ADR 1045 D1 — the authenticated peer principal, stamped on every record
   *  this codec writes (attribution; never projected onto the wire). */
  principalId?: string;
}

/**
 * ADR 1045 D4 — the task id a `message/send` that names no task opens.
 *
 * It used to be `a2a:<agentId>` for EVERY tenant, so tenant B's send overwrote
 * tenant A's task and carried A's push config forward: B's transitions were
 * pushed to A's URL. With a tenant of record the id is per tenant (a digest, so
 * the tenant id itself is not echoed to the peer). Without one (the unit-level
 * handler with no tenant) it keeps the legacy shape.
 */
export function derivedA2aTaskId(agentId: string, tenantId: string | undefined): string {
  if (!tenantId) return `a2a:${agentId}`;
  return `a2a:${agentId}:${createHash('sha256').update(tenantId).digest('hex').slice(0, 16)}`;
}

function ok(id: string | number, result: unknown): A2aJsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}
function rpcError(id: string | number, code: number, message: string): A2aJsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

/** Pull the text out of an A2A message `{ parts: [{ kind:'text', text }] }`. */
function messageText(message: unknown): string {
  const parts = (message as { parts?: Array<{ text?: string }> })?.parts ?? [];
  return parts.map((p) => p.text ?? '').join('').trim();
}

/** Read `params.id` (the A2A `Task.id`) for tasks/* methods. */
function taskIdOf(params: Record<string, unknown> | undefined): string | undefined {
  return typeof params?.id === 'string' ? params.id : undefined;
}

/** The task a `message/send` names: `message.taskId`, where A2A 0.3 puts it
 *  (`a2a-integration.md` §4), or `params.id`, which this host took before. An
 *  empty `message.taskId` names nothing, as on the 1.0 interface. */
function sendTaskIdsOf(params: Record<string, unknown> | undefined): { inMessage?: string; inParams?: string } {
  const inMessage = (params?.message as { taskId?: unknown } | null | undefined)?.taskId;
  const inParams = taskIdOf(params);
  return { ...(typeof inMessage === 'string' && inMessage ? { inMessage } : {}), ...(inParams !== undefined ? { inParams } : {}) };
}

/** Whether a manifest agent is registered (so a durable Task is opened only for
 *  a real agent — an unknown agent is a request error with no Task created). */
function agentExists(agentId: string): boolean {
  // ADR 0379 P2 — deliberately tenant-less: only PACK agents (globally keyed)
  // resolve here. Correction (grade-pass): pre-#1954 the bare-keyed registry
  // DID let a2a peers dispatch any tenant's user agent — a cross-tenant hole
  // this closes, intentionally. The agent card advertises pack agents only
  // (synthesizeAgentCard) so the wire claim matches dispatchability.
  // ADR 0962 D8 — and only the agents the card lists (one predicate).
  return isA2aDispatchable(agentId);
}

/**
 * Project a deterministic agent-dispatch outcome onto a durable A2A TaskState.
 * An `escalated` turn is a HITL-style block: it projects to `input-required`
 * (`clarification` — the agent is asking the caller for input, matching the
 * `waiting-input` → INPUT_REQUIRED row of a2a-integration.md §"State
 * projection"). The mapping is the spec table — not a new one.
 */
function projectDispatchOutcome(
  status: 'completed' | 'failed' | 'escalated',
): { state: A2aTaskState; interruptKind?: A2aInterruptKind } {
  switch (status) {
    case 'completed':
      return { state: 'completed' };
    case 'escalated':
      return { state: 'input-required', interruptKind: 'clarification' };
    case 'failed':
      return { state: 'failed' };
  }
}

/**
 * Handle one A2A JSON-RPC request. Supports:
 *  - `agent/getCard`            → the published agent card (discovery).
 *  - `message/send`             → dispatch `params.agentId` over `params.message`;
 *                                 when durable, persist the projected Task and
 *                                 advance it (submitted → working → terminal /
 *                                 input-required); returns the A2A Task.
 *  - `tasks/get`                → durable: the live persisted Task; sync: not-found.
 *  - `tasks/resubscribe`        → durable: re-attach the update stream (read-only,
 *                                 no re-execution); sync: not-found.
 *  - `tasks/pushNotificationConfig/set` → durable: register an SSRF-guarded push.
 */
export async function handleA2aRequest(
  req: A2aJsonRpcRequest,
  opts: A2aServerOptions,
): Promise<A2aJsonRpcResponse> {
  // ADR 0556 P1 — one counter for every served request, wrapped around the
  // dispatcher rather than sprinkled through it. `dispatchA2aRequest` has ~20
  // returns across five methods; instrumenting each is how a new branch ships
  // uncounted, and an outcome counter with a silent branch is worse than none
  // because the gap looks like an absence of errors.
  //
  // A THROW is counted as `internal_error` and rethrown: the route turns it
  // into a -32603 body, so not counting it here would leave the host's own
  // 500-equivalent invisible to the only metric that reports A2A health.
  let response: A2aJsonRpcResponse;
  try {
    response = await dispatchA2aRequest(req, opts);
  } catch (err) {
    recordA2aRequest(req?.method, 'internal_error');
    throw err;
  }
  recordA2aRequest(req?.method, classifyA2aOutcome(response.error?.code));
  return response;
}

async function dispatchA2aRequest(
  req: A2aJsonRpcRequest,
  opts: A2aServerOptions,
): Promise<A2aJsonRpcResponse> {
  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
    return rpcError(req?.id ?? 0, -32600, 'invalid request');
  }
  const durable = opts.durableTasks === true;
  const readMode: A2aReadMode = opts.operator === true ? 'operator' : 'strict';

  switch (req.method) {
    case 'agent/getCard':
      return ok(req.id, opts.agentCard);

    case 'message/send': {
      const agentId = typeof req.params?.agentId === 'string' ? req.params.agentId : undefined;
      if (!agentId) return rpcError(req.id, -32602, 'params.agentId is required');
      const task = messageText(req.params?.message);
      // The taskId/runId binding (a2a-integration.md §2 — runId becomes Task.id).
      // A `message/send` carrying an existing task id is a resume into that Task
      // (a2a-integration.md §4); otherwise a fresh handoff opens one.
      const contextId =
        typeof req.params?.contextId === 'string'
          ? req.params.contextId
          : undefined;
      const { inMessage, inParams } = sendTaskIdsOf(req.params);
      if (inMessage !== undefined && inParams !== undefined && inMessage !== inParams) {
        return rpcError(req.id, -32602, 'params.message.taskId and params.id name different tasks');
      }
      const suppliedTaskId = inMessage ?? inParams;
      const taskId = suppliedTaskId ?? derivedA2aTaskId(agentId, opts.tenantId);
      // Carry forward any existing record's contextId + push-config across a
      // resume re-send into the same task id (read once, reused on each upsert).
      // ADR 1045 D4 — read through the tenant check: a record another tenant
      // holds is neither resumed nor carried from (its push config would send
      // this tenant's transitions to that tenant's URL). A peer-supplied id
      // held elsewhere answers exactly as a missing task does (§E).
      const existing = durable ? await getA2aTaskFor(taskId, opts.tenantId ?? 'default', readMode) : null;
      // A supplied id only ever names a task the caller can read; it never opens
      // one (`a2a-integration.md` §D.2: unknown, purged and unreadable tasks all
      // answer TaskNotFoundError). The derived id is this tenant's own: if a
      // record of another tenant sits under it, it is replaced below and nothing
      // is carried from it.
      if (durable && suppliedTaskId !== undefined && !existing) {
        return rpcError(req.id, -32001, `task not found: ${taskId}`);
      }
      // A record with a tenant and not marked 0.3 was not opened by this lane: a
      // workflow run stands behind it (1.0 `SendMessage`, `tasks/start`). There is no
      // input path into that run, and what follows would write this turn's outcome
      // over the run's. Refused as the 1.0 interface refuses it (§D.2).
      if (existing?.tenantId !== undefined && existing.protocolVersion !== '0.3') {
        return rpcError(req.id, -32004, 'this host has no A2A input path into a running task');
      }
      // Nothing is carried from a record with no tenant into a tenant's: whose
      // context and push target those were is not recorded.
      const carried = opts.tenantId && existing?.tenantId === undefined ? null : existing;
      const carry = {
        ...(contextId ? { contextId } : carried?.contextId ? { contextId: carried.contextId } : {}),
        ...(carried?.pushConfig ? { pushConfig: carried.pushConfig } : {}),
        // ADR 0552 P2 — bind the tenant of record on every record this codec
        // writes, including the operator's resume into an unbound pre-P2 task.
        ...(opts.tenantId ? { tenantId: opts.tenantId, protocolVersion: '0.3' } : {}),
        ...(opts.principalId ? { principalId: opts.principalId } : {}),
      };

      // Durable lifecycle: persist `working` for the turn, so a caller that
      // disconnects `tasks/get`s a live `working`, not a stale absence (RFC 0100
      // §3). The deterministic dispatch is synchronous; a production host backing
      // a long-running run leaves the Task `working`/`input-required` across the
      // pause and projects from the live run-status. We do NOT fork the
      // lifecycle — `working` then the projected outcome is the spec table.
      // Persisted AFTER agentId validation so a never-existing task isn't
      // created for an unknown agent (which is a request error, not a Task).
      try {
        if (durable) {
          // Validate the agent exists before opening a durable Task: an unknown
          // agent maps to a JSON-RPC error with NO Task created.
          if (!agentExists(agentId)) {
            return rpcError(req.id, -32001, `agent not found: ${agentId}`);
          }
          await upsertA2aTask({ taskId, runId: taskId, ...carry, state: 'working' });
        }

        // ADR 0962 D8 — the non-durable lane refuses an unlisted agent exactly as
        // it refuses an unknown one, so a hidden id is not probeable.
        if (!durable && !agentExists(agentId)) throw new AgentNotFoundError(agentId);
        const r = runAgentDispatch({
          agentId,
          task,
          ...(opts.availableTools ? { availableTools: opts.availableTools } : {}),
          validateHandoff: false,
        });
        const projected = projectDispatchOutcome(r.status);

        if (durable) {
          const rec = await upsertA2aTask({
            taskId,
            runId: taskId,
            ...carry,
            state: projected.state,
            ...(projected.interruptKind ? { interruptKind: projected.interruptKind } : {}),
          });
          return ok(req.id, {
            ...projectTaskRecordToA2aTask(rec),
            agentId: r.agentId,
            result: r.result,
          });
        }

        // Synchronous core (no store): today's response shape, unchanged.
        return ok(req.id, {
          kind: 'task',
          id: taskId,
          status: { state: projected.state },
          agentId: r.agentId,
          result: r.result,
        });
      } catch (err) {
        // A dispatch failure AFTER the durable Task opened transitions it to the
        // terminal `failed` projection (run.failed → FAILED) rather than leaving
        // a dangling `working` — and fires the push on the `failed` transition.
        if (durable) {
          try {
            await upsertA2aTask({ taskId, runId: taskId, ...carry, state: 'failed' });
          } catch {
            /* store failure must not mask the original dispatch error */
          }
        }
        if (err instanceof AgentNotFoundError) return rpcError(req.id, -32001, err.message);
        return rpcError(req.id, -32603, err instanceof Error ? err.message : String(err));
      }
    }

    case 'tasks/get': {
      if (!durable) {
        return rpcError(req.id, -32001, 'task not found (synchronous server keeps no task store)');
      }
      const taskId = taskIdOf(req.params);
      if (!taskId) return rpcError(req.id, -32602, 'params.id is required');
      // §E — a task bound to another tenant answers exactly as a missing one
      // does, and so does a row with no binding, except for the operator.
      const rec = await getA2aTaskFor(taskId, opts.tenantId ?? 'default', readMode);
      if (!rec) return rpcError(req.id, -32001, `task not found: ${taskId}`);
      return ok(req.id, projectTaskRecordToA2aTask(rec));
    }

    case 'tasks/resubscribe': {
      if (!durable) {
        return rpcError(req.id, -32001, 'task not found (synchronous server keeps no task store)');
      }
      const taskId = taskIdOf(req.params);
      if (!taskId) return rpcError(req.id, -32602, 'params.id is required');
      const rec = await getA2aTaskFor(taskId, opts.tenantId ?? 'default', readMode);
      if (!rec) return rpcError(req.id, -32001, `task not found: ${taskId}`);
      // Read-only re-attachment (RFC 0100 §3): re-deliver the current state as a
      // `TaskStatusUpdateEvent` from the current state forward, WITHOUT
      // re-executing the run or re-accepting the originating message. The
      // backing runId is unchanged — resubscribe is an observer, not a new run.
      return ok(req.id, taskStatusUpdateEvent(rec, isTerminalTaskState(rec.state)));
    }

    case 'tasks/pushNotificationConfig/set': {
      if (!durable) {
        return rpcError(req.id, -32601, `method not found: ${req.method}`);
      }
      const taskId =
        taskIdOf(req.params) ??
        (typeof req.params?.taskId === 'string' ? req.params.taskId : undefined);
      if (!taskId) return rpcError(req.id, -32602, 'params.id is required');
      const cfg = req.params?.pushNotificationConfig as
        | { url?: unknown; tokenFingerprint?: unknown; authentication?: unknown; token?: unknown }
        | undefined;
      const url = typeof cfg?.url === 'string' ? cfg.url : undefined;
      if (!url) return rpcError(req.id, -32602, 'params.pushNotificationConfig.url is required');
      // §E — authorize the task before touching the push store, so a config
      // cannot be attached to (or used to probe for) another tenant's task.
      if (!(await getA2aTaskFor(taskId, opts.tenantId ?? 'default', readMode))) {
        return rpcError(req.id, -32001, `task not found: ${taskId}`);
      }
      try {
        // RFC 0214 §A/§C — 0.3 `authentication` ({schemes[], credentials}) or
        // `token` is the destination credential each push to `url` carries;
        // sealed before it is persisted, never echoed.
        const authorization = pushAuthorizationFrom(cfg);
        const rec = await setA2aTaskPushConfig(taskId, {
          protocol: '0.3', // CHAN-F7 — a 0.3 client keeps the 0.3 push body
          url,
          ...(typeof cfg?.tokenFingerprint === 'string'
            ? { tokenFingerprint: cfg.tokenFingerprint }
            : {}),
          ...(authorization !== undefined ? { authorization } : {}),
        });
        if (!rec) return rpcError(req.id, -32001, `task not found: ${taskId}`);
        return ok(req.id, { taskId: rec.taskId, pushNotificationConfig: { url: rec.pushConfig?.url } });
      } catch (err) {
        // SSRF refusal or an unusable credential — invalid-params JSON-RPC error.
        if (err instanceof A2aPushUrlDeniedError) return rpcError(req.id, -32602, err.message);
        if (err instanceof A2aPushCredentialInvalidError) return rpcError(req.id, -32602, err.message);
        return rpcError(req.id, -32603, err instanceof Error ? err.message : String(err));
      }
    }

    default:
      return rpcError(req.id, -32601, `method not found: ${req.method}`);
  }
}

export type { A2aTaskRecord };
