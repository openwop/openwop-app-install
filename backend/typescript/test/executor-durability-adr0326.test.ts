/**
 * ADR 0326 P1/P2/P3 (CS-WF-3/4) — executor durability (TST-DBC-3).
 *
 * P1 — bounded opt-in node retry: `config.retry.maxAttempts` re-queues a
 * failing node (each attempt = its own node.started/node.failed pair in the
 * event log; existing vocabulary), the budget caps the attempts, and a node
 * with no retry config makes exactly one attempt. A code after which another attempt could
 * repeat a tool call (ADR 1011) also makes exactly one. (The other non-retryable classes
 * and the recursion cap are NOT exercised here — CORRECTED in w70: this header
 * used to claim both.)
 *
 * P2 — cross-instance SSE fan-out: run-event ticks coalesce on the host-ext
 * bus (fake `setTimeout`, so the 100 ms window is advanced, not slept), and the
 * stream's per-connection watermark delivers each event at most once even when
 * the in-proc path AND a tick-triggered gap fetch both see it. That "at most
 * once" is a TRIPLE guard in routes/streams.ts — `deliverOnce`'s
 * `ev.sequence <= deliveredThrough`, `scheduleGapFetch`'s same check (twice),
 * and the gap fetch reading `fromSeq: deliveredThrough` — on non-adjacent
 * lines, so no single-edit sabotage can produce a duplicate (round-1 probe
 * w70g2-dur-once was vacuous by design). The case still guards the sum.
 *
 * P3a/P3b + ADR 0341 — failed provider calls record and replay at their
 * attempt key in the same class family; a branch fork resumes from its
 * checkpoint; a replay fork never fires a side-effecting node.
 *
 * The `countChatSessionMessages` case is a storage-adapter claim that came out
 * of the same architect review (findings 1–2). It lives here because its only
 * other coverage is the Postgres testcontainers parity test, which skips in the
 * gate; it is the sqlite/memory adapter's witness.
 *
 * Dedupe row TST-DBC-3-DEDUPE (protected, human decision): "a branch fork whose
 * fromSeq lands on a suspended checkpoint inherits the gate" is covered in full
 * by adr0751-fork-suspended-checkpoint.test.ts.
 *
 * Red when: retries are disabled or the budget is off by one, a no-config node
 * retries, the coalesce flushes per publish or a terminal tick waits, an
 * in-proc event skips the gap fetch, the count adapter miscounts, a branch fork
 * re-runs its prefix, a failure is not recorded or replays in the wrong family,
 * or a replay fork fires a side-effecting node (probes w70g2-dur-*).
 */
import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { createApp } from '../src/index.js';
import { getNodeRegistry } from '../src/executor/nodeRegistry.js';
import { publishRunEventTick, subscribeRunEventTicks } from '../src/host/runEventBus.js';
import { bareRunId } from './support/bareRunId.js';
import type { AiCallRequest, NodeContext, NodeOutcome } from '../src/executor/types.js';
import { executeRun } from '../src/executor/executor.js';
import { PARENT_STEP_KEY } from '../src/host/runLinkage.js';
import { stripReservedRunMetadata } from '../src/host/runDispatch.js';
import { registerWorkflow } from '../src/host/workflowsRegistry.js';
import { getEventLog } from '../src/executor/eventLog.js';
import { getAgentRegistry } from '../src/executor/agentRegistry.js';
import { runChatToolLoop } from '../src/host/agentDispatch.js';
import agentRunnerNode from '../src/host/agentRunnerNode.js';
import { ASK_USER_TOOL } from '../src/host/clarificationLift.js';
import { createReplayToolGuard, replayMissFailure } from '../src/host/replayToolResults.js';
import { runClarifyingDispatch } from '../src/host/agentClarificationTurn.js';
import { CLARIFICATION_CHECKPOINT_MAX_BYTES } from '../src/host/clarificationCheckpoint.js';
import type { AgentDispatchResult } from '../src/host/agentDispatch.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';
import type { ProviderPolicyResolver } from '../src/host/index.js';

const NO_POLICIES: ProviderPolicyResolver = { async resolveForRun() { return []; } };
const TERMINAL = ['completed', 'failed', 'cancelled'];

let server: http.Server;
let appStorage: Storage;
let BASE: string;
const H = { 'content-type': 'application/json', authorization: 'Bearer dev-token' };

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
  process.env.OPENWOP_TEST_SEAM_ENABLED = 'true'; // the mock provider for the SSE exchange leg
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  appStorage = app.locals.storage as Storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });

  // A node that fails until its Nth call (per-run isolation via input marker).
  const callsByRun = new Map<string, number>();
  getNodeRegistry().register({
    typeId: 'test.flaky-until',
    version: '1.0.0',
    async execute(ctx) {
      const key = ctx.runId;
      const n = (callsByRun.get(key) ?? 0) + 1;
      callsByRun.set(key, n);
      const succeedAt = Number(ctx.config?.succeedAt ?? 3);
      if (n < succeedAt) throw new Error(`transient failure #${n}`);
      return { status: 'success', outputs: { output: `ok after ${n}` } };
    },
  });
});
afterAll(async () => {
  delete process.env.OPENWOP_TEST_SEAM_ENABLED;
  await new Promise<void>((res) => server.close(() => res()));
});

async function api<T = Record<string, unknown>>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${path}`, { ...init, headers: { ...H, ...(init.headers ?? {}) } });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

/** Wait (polling the run, never a fixed settle) until `pred(status)` holds. */
async function waitForStatus(runId: string, pred: (s: string) => boolean, timeout = 10_000): Promise<string> {
  let status = '';
  await vi.waitFor(async () => {
    status = (await api<{ status: string }>(`/runs/${runId}`)).body.status;
    if (!pred(status)) throw new Error(`run ${runId} still ${status}`);
  }, { timeout, interval: 25 });
  return status;
}

/** Drain pending immediates/microtasks (in-proc fan-out + sqlite reads). */
async function drain(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r));
}

async function runToTerminal(workflowId: string, nodes: unknown[], inputs: Record<string, unknown> = {}): Promise<{ runId: string; status: string; events: Array<{ type?: string; nodeId?: string }> }> {
  await api('/host/openwop-app/workflows', { method: 'POST', body: JSON.stringify({ workflowId, nodes, edges: [] }) });
  const create = await api<{ runId: string }>('/runs', { method: 'POST', body: JSON.stringify({ workflowId, inputs, tenantId: '_anon' }) });
  expect(create.status).toBe(201);
  const runId = create.body.runId;
  // The executor's retry backoff is real (250 ms base, unexported) — the
  // 10 s budget absorbs it under load.
  const status = await waitForStatus(runId, (s) => TERMINAL.includes(s));
  const events = (await api<{ events?: Array<{ type?: string; nodeId?: string }> }>(`/host/openwop-app/runs/${bareRunId(runId)}/debug-bundle`)).body.events ?? [];
  return { runId, status, events };
}

describe('ADR 0326 P1 — bounded opt-in node retry', () => {
  it('a config.retry node retries to success; the event log records every attempt', async () => {
    const { status, events } = await runToTerminal('adr0326.retry-succeeds', [
      { nodeId: 'flaky', typeId: 'test.flaky-until', config: { succeedAt: 3, retry: { maxAttempts: 3 } } },
    ]);
    expect(status).toBe('completed');
    const started = events.filter((e) => e.type === 'node.started' && e.nodeId === 'flaky').length;
    const failed = events.filter((e) => e.type === 'node.failed' && e.nodeId === 'flaky').length;
    const completed = events.filter((e) => e.type === 'node.completed' && e.nodeId === 'flaky').length;
    expect(started).toBe(3);
    expect(failed).toBe(2);
    expect(completed).toBe(1);
  });

  it('retry budget exhausted → the run fails with the last error (attempts capped)', async () => {
    const { status, events } = await runToTerminal('adr0326.retry-exhausted', [
      { nodeId: 'flaky', typeId: 'test.flaky-until', config: { succeedAt: 99, retry: { maxAttempts: 2 } } },
    ]);
    expect(status).toBe('failed');
    expect(events.filter((e) => e.type === 'node.started' && e.nodeId === 'flaky').length).toBe(2);
  });

  it('no retry config → exactly one attempt (unchanged behavior)', async () => {
    const { status, events } = await runToTerminal('adr0326.no-retry', [
      { nodeId: 'flaky', typeId: 'test.flaky-until', config: { succeedAt: 2 } },
    ]);
    expect(status).toBe('failed');
    expect(events.filter((e) => e.type === 'node.started' && e.nodeId === 'flaky').length).toBe(1);
  });
});

describe('ADR 1011 — a failure after which another attempt could repeat a tool call is not retried', () => {
  type Body = (ctx: NodeContext, write: () => void) => Promise<NodeOutcome>;
  let n = 0;

  /** Runs one step with `retry: { maxAttempts: 2 }`. `cutOff`: an earlier execution made the
   *  write and died before recording it, and this one is its recovery. `source`: how each
   *  execution of the step ended in an earlier run, which this run replays (a code = failed). */
  async function attempts(body: Body, opts: { cutOff?: boolean; before?: (runId: string) => void; source?: string[]; unregistered?: boolean } = {}) {
    n += 1;
    const [typeId, runId] = [`test.in-doubt-${n}`, `run-in-doubt-${n}`];
    const writes: string[] = [];
    let bodies = 0;
    if (!opts.unregistered) getNodeRegistry().register({
      typeId,
      version: '1.0.0',
      async execute(ctx) { bodies += 1; const attempt = bodies; return body(ctx, () => { writes.push(`attempt ${attempt}`); }); },
    });
    const now = new Date().toISOString();
    const run: RunRecord = { runId, workflowId: `wf-in-doubt-${n}`, tenantId: '_anon', status: 'running', inputs: {}, metadata: {}, configurable: {}, createdAt: now, updatedAt: now };
    const sourceRunId = opts.source ? `${runId}-source` : undefined;
    if (sourceRunId) {
      await appStorage.insertRun({ ...run, runId: sourceRunId, status: opts.source?.at(-1) === 'completed' ? 'completed' : 'failed' });
      for (const end of opts.source ?? []) {
        await getEventLog().append({ runId: sourceRunId, nodeId: 'turn', type: 'node.started', payload: { nodeId: 'turn', typeId } });
        await getEventLog().append({ runId: sourceRunId, nodeId: 'turn', ...(end === 'completed'
          ? { type: 'node.completed', payload: { nodeId: 'turn', outputs: {} } }
          : { type: 'node.failed', payload: { nodeId: 'turn', error: { code: end, message: 'as recorded' } } }) });
      }
      Object.assign(run, { forkMode: 'replay', parentRunId: sourceRunId, parentSeq: 0 });
    }
    await appStorage.insertRun(run);
    if (opts.cutOff) {
      await getEventLog().append({ runId, nodeId: 'turn', type: 'node.started', payload: { nodeId: 'turn', typeId } });
      writes.push('cut-off execution');
    }
    opts.before?.(runId);
    await executeRun(appStorage, run, { workflowId: run.workflowId, nodes: [{ nodeId: 'turn', typeId, config: { retry: { maxAttempts: 2 } } }], edges: [] },
      { executionPreclaimed: true, ...(opts.cutOff ? { reclaimRecovery: true } : {}), ...(sourceRunId ? { replayInvocationsFromRunId: sourceRunId } : {}) });
    const row = await appStorage.getRun(runId);
    return { writes, bodies, status: row?.status, code: row?.error?.code };
  }

  /** One guarded write, the way the agent runner makes it. */
  const guardedWrite: Body = async (_ctx, write) => {
    const guard = createReplayToolGuard(async () => { write(); return { content: 'written' }; });
    await guard.executeTool({ name: 'demo_write', input: { title: 'Follow up' }, callId: 'c1' });
    const miss = guard.miss();
    return miss ? replayMissFailure(miss) : { status: 'success', outputs: {} };
  };

  /** A turn that made its write, then stopped for the reason `stop` gives. */
  const stoppedTurn = (stop: Partial<AgentDispatchResult>, approver?: string): Body => async (ctx, write) => {
    const out = await runClarifyingDispatch({
      ctx,
      stamp: approver ? null : { v: 1, cap: 1 },
      ...(approver ? { approver } : {}),
      emitEvents: async () => undefined,
      dispatch: async () => {
        write();
        return { agentId: 'demo', persona: 'Demo', modelClass: 'chat', status: 'failed', toolSurface: [], confidence: 0, threshold: 0, events: [], ...stop };
      },
    });
    return out.kind === 'failure' ? out.outcome : { status: 'success', outputs: {} };
  };

  it('tool_outcome_unknown: a recovered write in doubt is not made again', async () => {
    const r = await attempts(guardedWrite, { cutOff: true });
    expect(r).toEqual({ writes: ['cut-off execution'], bodies: 1, status: 'failed', code: 'tool_outcome_unknown' });
  });

  it('tool_result_record_failed: a write whose result could not be recorded is not made again', async () => {
    const real = appStorage.putInvocation.bind(appStorage);
    let failing = '';
    const spy = vi.spyOn(appStorage, 'putInvocation').mockImplementation(async (...args) => {
      if (args[0].runId === failing) { failing = ''; throw new Error('storage blip'); }
      return real(...args);
    });
    try {
      const r = await attempts(guardedWrite, { before: (runId) => { failing = runId; } });
      expect(failing, 'the record write failed once').toBe('');
      expect(r).toEqual({ writes: ['attempt 1'], bodies: 1, status: 'failed', code: 'tool_result_record_failed' });
    } finally { spy.mockRestore(); }
  });

  it('cap_breached: a turn past its question limit does not make its earlier writes again', async () => {
    const r = await attempts(stoppedTurn({ error: { code: 'cap_breached', message: 'round 2 refused' }, capBreach: { kind: 'clarification', limit: 1, observed: 2 } }));
    expect(r).toEqual({ writes: ['attempt 1'], bodies: 1, status: 'failed', code: 'cap_breached' });
  });

  it('trust_hold_unavailable: a turn too large to pause for approval does not make its earlier writes again', async () => {
    const r = await attempts(stoppedTurn({
      status: 'escalated',
      trustHold: {
        call: { id: 'c2', name: 'demo_send', input: {} }, digest: 'd',
        messages: [{ role: 'user', content: 'first' }, { role: 'user', content: 'x'.repeat(CLARIFICATION_CHECKPOINT_MAX_BYTES + 1) }],
      },
    }, 'user:owner'));
    expect(r).toEqual({ writes: ['attempt 1'], bodies: 1, status: 'failed', code: 'trust_hold_unavailable' });
  });

  it('clarification_ask_invalid: a turn whose question was refused twice does not make its earlier writes again', async () => {
    const r = await attempts(async (_ctx, write) => {
      const badAsk = { name: ASK_USER_TOOL, input: { questions: [] } };
      const rounds = [{ name: 'demo_write', input: { title: 'Follow up' } }, badAsk, badAsk];
      let round = 0;
      const out = await runChatToolLoop({
        provider: 'mock', model: 'mock-1', credentialRef: 'mock', systemPrompt: 'You write.', agentId: 'demo', persona: 'Demo',
        messages: [{ role: 'user', content: 'go' }],
        tools: [{ def: { name: 'demo_write', description: 'write', inputSchema: { type: 'object', properties: {} } }, validate: () => ({ ok: true }) }],
        toolOrigin: () => 'workspace',
        clarification: { roundsUsed: 0, cap: 5, runId: 'r', nodeId: 'turn', untrusted: false },
      }, {
        callAIWithTools: async () => {
          const next = rounds[round];
          round += 1;
          return next ? { content: '', toolCalls: [{ id: `c${round}`, ...next }] } : { content: 'done', toolCalls: [] };
        },
        executeTool: async () => { write(); return { content: 'written' }; },
      });
      return out.error ? { status: 'failure', error: out.error } : { status: 'success', outputs: {} };
    });
    expect(r).toEqual({ writes: ['attempt 1'], bodies: 1, status: 'failed', code: 'clarification_ask_invalid' });
  });

  it('conversation_write_refused: a turn whose reply may not be posted is not run again', async () => {
    getAgentRegistry().register({ agentId: 'test.adr0326-poster', persona: 'Poster', modelClass: 'general', systemPrompt: 'help', packName: 'test', packVersion: '0', toolAllowlist: [] });
    const r = await attempts(async (ctx, write) => agentRunnerNode.execute({
      ...ctx,
      inputs: { agentId: 'test.adr0326-poster', task: 'x', conversationId: 'no-such-conversation' },
      config: { offerTools: [] },
      callAI: async () => { write(); return { content: 'the reply' }; },
      callAIWithTools: async () => { throw new Error('no tools offered'); },
    }));
    expect(r).toEqual({ writes: ['attempt 1'], bodies: 1, status: 'failed', code: 'conversation_write_refused' });
  });

  describe('a replay repeats the attempts its source made, whatever the code set says today', () => {
    it('a source that retried cap_breached and completed replays to completed', async () => {
      const breached = stoppedTurn({ error: { code: 'cap_breached', message: 'round 2 refused' }, capBreach: { kind: 'clarification', limit: 1, observed: 2 } });
      let first = true;
      const r = await attempts(async (ctx, write) => {
        if (!first) return { status: 'success', outputs: {} };
        first = false;
        return breached(ctx, write);
      }, { source: ['cap_breached', 'completed'] });
      expect(r).toMatchObject({ bodies: 2, status: 'completed' });
    });

    it.each(['tool_outcome_unknown', 'tool_result_record_failed'])('a source that stopped at %s gets no second attempt, though the replay fails with another code', async (code) => {
      const r = await attempts(guardedWrite, { source: [code] });
      expect(r).toEqual({ writes: [], bodies: 1, status: 'failed', code: 'replay_source_missing' });
    });

    it('a step the source completed and visited again (a loop) is not retried when its replay fails', async () => {
      const r = await attempts(guardedWrite, { source: ['completed', 'completed'] });
      expect(r).toEqual({ writes: [], bodies: 1, status: 'failed', code: 'replay_source_missing' });
    });

    it('a step refused before it starts is not an execution, so it is refused once', async () => {
      let id = '';
      const r = await attempts(guardedWrite, { source: ['demo_unavailable', 'completed'], unregistered: true, before: (runId) => { id = runId; } });
      expect(r).toEqual({ writes: [], bodies: 0, status: 'failed', code: 'workflow_not_found' });
      expect((await getEventLog().list(id)).filter((e) => e.type === 'node.failed')).toHaveLength(1);
    });
  });

  it('control: an ordinary failure still uses its second attempt, even one that says retryable: false', async () => {
    let first = true;
    const r = await attempts(async (_ctx, write) => {
      write();
      if (!first) return { status: 'success', outputs: {} };
      first = false;
      return { status: 'failure', retryable: false, error: { code: 'demo_unavailable', message: 'try again' } };
    });
    expect(r).toEqual({ writes: ['attempt 1', 'attempt 2'], bodies: 2, status: 'completed', code: undefined });
  });

  describe('a parent step does not start its child again when the child stopped at one of these codes', () => {
    /** A parent whose only step runs a child workflow, with two attempts by default. The
     *  child's step makes its write and then ends as `ends` says, one entry per child
     *  started; past the list it succeeds. `nested`: a workflow stands between the two. */
    function family(ends: string[], opts: { nested?: boolean; onChildFailure?: 'continue'; maxAttempts?: number } = {}) {
      n += 1;
      const [typeId, child, middle, parent] = [`test.child-step-${n}`, `wf-child-${n}`, `wf-middle-${n}`, `wf-parent-${n}`];
      const writes: string[] = [];
      getNodeRegistry().register({
        typeId, version: '1.0.0',
        async execute(ctx) {
          const end = ends[writes.length];
          writes.push(ctx.runId);
          return end ? { status: 'failure', error: { code: end, message: 'as told' } } : { status: 'success', outputs: {} };
        },
      });
      const calls = (workflowId: string, config: Record<string, unknown> = {}) => [{ nodeId: 'sub', typeId: 'core.subWorkflow', config: { workflowId, ...config } }];
      registerWorkflow({ workflowId: child, nodes: [{ nodeId: 'write', typeId, config: {} }], edges: [] });
      if (opts.nested) registerWorkflow({ workflowId: middle, nodes: calls(child), edges: [] });
      const definition = { workflowId: parent, edges: [], nodes: calls(opts.nested ? middle : child, { retry: { maxAttempts: opts.maxAttempts ?? 2 }, ...(opts.onChildFailure ? { onChildFailure: opts.onChildFailure } : {}) }) };
      registerWorkflow(definition);
      return { writes, parent, child, definition };
    }
    const start = async (workflowId: string): Promise<string> => {
      const r = await api<{ runId: string }>('/runs', { method: 'POST', body: JSON.stringify({ workflowId, inputs: {}, tenantId: '_anon' }) });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.runId;
    };
    const starts = async (runId: string): Promise<number> => (await getEventLog().list(bareRunId(runId))).filter((e) => e.type === 'node.started').length;
    const childrenOf = async (runId: string) => (await appStorage.listRunsByParent(bareRunId(runId))).filter((r) => r.forkMode === undefined);

    it.each([['its child', false], ['a run further down', true]])('stopped by %s: one child, the code clients read is unchanged, and nothing about it is visible', async (_who, nested) => {
      const f = family(['cap_breached'], { nested });
      const runId = await start(f.parent);
      expect(await waitForStatus(runId, (s) => TERMINAL.includes(s))).toBe('failed');
      expect(f.writes, 'the write was made once').toHaveLength(1);
      expect(await starts(runId)).toBe(1);
      const children = await childrenOf(runId);
      expect(children).toHaveLength(1);
      const childId = children[0]?.runId ?? '';

      const failed = (await getEventLog().list(bareRunId(runId))).filter((e) => e.type === 'node.failed');
      expect(failed.map((e) => (e.payload as { error?: unknown }).error)).toEqual([{ code: 'subworkflow_child_failed', message: `child run ${childId} terminated failed` }]);
      expect((await appStorage.getRun(bareRunId(runId)))?.error?.code).toBe('subworkflow_child_failed');
      // The stamp is on the child's row only.
      expect(children[0]?.metadata[PARENT_STEP_KEY]).toMatchObject({ nodeId: 'sub' });
      for (const id of [bareRunId(runId), childId]) {
        expect(JSON.stringify(await getEventLog().list(id))).not.toContain(PARENT_STEP_KEY);
        const read = await api(`/runs/${runId.replace(bareRunId(runId), id)}`);
        expect(read.status).toBe(200);
        expect(JSON.stringify(read.body)).not.toContain(PARENT_STEP_KEY);
      }
    });

    it('control: a child that failed for an ordinary reason is started again', async () => {
      const f = family(['demo_unavailable']);
      const runId = await start(f.parent);
      expect(await waitForStatus(runId, (s) => TERMINAL.includes(s))).toBe('completed');
      expect(await childrenOf(runId)).toHaveLength(2);
    });

    it('an ordinary first failure is retried, and a second child that stops in doubt ends it', async () => {
      const f = family(['demo_unavailable', 'cap_breached'], { maxAttempts: 3 });
      const runId = await start(f.parent);
      expect(await waitForStatus(runId, (s) => TERMINAL.includes(s))).toBe('failed');
      expect(await childrenOf(runId)).toHaveLength(2);
    });

    it('a caller cannot write the stamp', () => {
      expect(stripReservedRunMetadata({ [PARENT_STEP_KEY]: { nodeId: 'sub', seq: 1 }, kept: 1 })).toEqual({ kept: 1 });
    });

    /** The host died after the child failed. `step`: whether the parent's step had already
     *  recorded its own failure. Returns the run after its recovery. */
    async function recovered(f: ReturnType<typeof family>, code: string, step: 'open' | 'failed') {
      const [runId, childId] = [`run-parent-${n}`, `run-child-${n}`];
      const now = new Date().toISOString();
      const row = { tenantId: '_anon', inputs: {}, configurable: {}, createdAt: now, updatedAt: now };
      const run: RunRecord = { ...row, runId, workflowId: f.parent, status: 'running', metadata: {} };
      await appStorage.insertRun(run);
      await getEventLog().append({ runId, type: 'run.started', payload: { workflowId: f.parent } });
      const started = await getEventLog().append({ runId, nodeId: 'sub', type: 'node.started', payload: { nodeId: 'sub', typeId: 'core.subWorkflow' } });
      await appStorage.insertRun({ ...row, runId: childId, workflowId: f.child, status: 'failed', parentRunId: runId, metadata: { [PARENT_STEP_KEY]: { nodeId: 'sub', seq: started.sequence } } });
      await getEventLog().append({ runId: childId, nodeId: 'write', type: 'node.started', payload: { nodeId: 'write' } });
      await getEventLog().append({ runId: childId, nodeId: 'write', type: 'node.failed', payload: { nodeId: 'write', error: { code, message: 'as recorded' } } });
      if (step === 'failed') await getEventLog().append({ runId, nodeId: 'sub', type: 'node.failed', payload: { nodeId: 'sub', error: { code: 'subworkflow_child_failed', message: 'as recorded' } } });
      await executeRun(appStorage, run, f.definition, { executionPreclaimed: true, reclaimRecovery: true });
      return { childId, row: await appStorage.getRun(runId), children: await childrenOf(runId) };
    }

    it.each(['open', 'failed'] as const)('a restart after the child failed in doubt (the step still %s) reports that child and starts none', async (step) => {
      const f = family([]);
      const r = await recovered(f, 'tool_outcome_unknown', step);
      expect(f.writes, 'no child ran after the restart').toEqual([]);
      expect(r.children.map((c) => c.runId)).toEqual([r.childId]);
      expect(r.row?.status).toBe('failed');
      expect(r.row?.error).toMatchObject({ code: 'subworkflow_child_failed', message: `child run ${r.childId} terminated failed` });
    });

    it('control: a restart after an ordinary child failure starts a new child', async () => {
      const f = family([]);
      const r = await recovered(f, 'demo_unavailable', 'open');
      expect(f.writes).toHaveLength(1);
      expect(r.row?.status).toBe('completed');
    });

    it('a step that continues past a failed child does so after the restart too, without a new child', async () => {
      const f = family([], { onChildFailure: 'continue' });
      const r = await recovered(f, 'tool_outcome_unknown', 'open');
      expect(f.writes).toEqual([]);
      expect(r.row?.status).toBe('completed');
    });

    it.each([['cap_breached', 'failed', 0], ['demo_unavailable', 'completed', 1]] as const)('a branch cut right after the step first failed, on a child that stopped at %s, ends %s', async (code, status, started) => {
      const f = family([code]);
      const runId = await start(f.parent);
      expect(await waitForStatus(runId, (s) => TERMINAL.includes(s)), 'the source and the branch end alike').toBe(status);
      const failed = (await getEventLog().list(bareRunId(runId))).find((e) => e.type === 'node.failed');
      const fork = await api<{ runId: string }>(`/runs/${runId}:fork`, { method: 'POST', body: JSON.stringify({ fromSeq: (failed?.sequence ?? -1) + 1, mode: 'branch' }) });
      expect(fork.status, JSON.stringify(fork.body)).toBe(201);
      expect(await waitForStatus(fork.body.runId, (s) => TERMINAL.includes(s))).toBe(status);
      expect(await childrenOf(fork.body.runId)).toHaveLength(started);
    });

    it('a replay of a run that did start a second child follows that run', async () => {
      const f = family([]);
      const [sourceId, childId, runId] = [`run-old-parent-${n}`, `run-old-child-${n}`, `run-old-replay-${n}`];
      const now = new Date().toISOString();
      const row = { tenantId: '_anon', inputs: {}, configurable: {}, createdAt: now, updatedAt: now };
      const source: RunRecord = { ...row, runId: sourceId, workflowId: f.parent, status: 'completed', metadata: {} };
      await appStorage.insertRun(source);
      for (const [type, payload] of [
        ['node.started', {}], ['node.failed', { error: { code: 'subworkflow_child_failed', message: 'as recorded' } }],
        ['node.started', {}], ['node.completed', { outputs: { childRunId: 'second', childStatus: 'completed' } }],
      ] as const) await getEventLog().append({ runId: sourceId, nodeId: 'sub', type, payload: { nodeId: 'sub', ...payload } });
      await appStorage.insertRun({ ...row, runId: childId, workflowId: f.child, status: 'failed', parentRunId: sourceId, metadata: { [PARENT_STEP_KEY]: { nodeId: 'sub', seq: 0 } } });
      await getEventLog().append({ runId: childId, nodeId: 'write', type: 'node.failed', payload: { nodeId: 'write', error: { code: 'tool_outcome_unknown', message: 'as recorded' } } });
      const replay: RunRecord = { ...source, runId, status: 'running', forkMode: 'replay', parentRunId: sourceId, parentSeq: 0 };
      await appStorage.insertRun(replay);
      await executeRun(appStorage, replay, f.definition, { executionPreclaimed: true, replayInvocationsFromRunId: sourceId });
      expect((await appStorage.getRun(runId))?.status).toBe('completed');
      expect(await starts(runId)).toBe(2);
      expect(await childrenOf(runId), 'a replay starts no child').toHaveLength(0);
      expect(f.writes).toEqual([]);
    });
  });
});

describe('ADR 0326 P2 — run-event ticks + the SSE watermark', () => {
  it('ticks coalesce (many publishes → one bus frame carrying the max seq); terminal flushes immediately', async () => {
    const seen: number[] = [];
    const unsub = await subscribeRunEventTicks('run-tick-co', (seq) => { seen.push(seq); });
    // The memory bus delivers synchronously; only the coalesce timer is faked.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      publishRunEventTick('run-tick-co', 1);
      publishRunEventTick('run-tick-co', 2);
      publishRunEventTick('run-tick-co', 3);
      expect(seen).toEqual([]); // nothing before the window closes
      vi.advanceTimersByTime(150); // > the 100 ms coalesce window
      expect(seen).toEqual([3]);
      publishRunEventTick('run-tick-co', 4, true); // terminal — immediate, no timer advance
      expect(seen).toEqual([3, 4]);
    } finally {
      vi.useRealTimers();
      await unsub();
    }
  });

  it('the SSE stream delivers each event exactly once despite in-proc + tick double-sighting', async () => {
    // A run that suspends (conversation gate) so the stream stays open.
    await api('/host/openwop-app/workflows', { method: 'POST', body: JSON.stringify({ workflowId: 'adr0326.sse', nodes: [{ nodeId: 'gate', typeId: 'core.conversationGate', config: { prompt: 'x' } }], edges: [] }) });
    const create = await api<{ runId: string }>('/runs', { method: 'POST', body: JSON.stringify({ workflowId: 'adr0326.sse', inputs: { provider: 'mock', model: 'mock-1' }, tenantId: '_anon' }) });
    const runId = create.body.runId;
    await waitForStatus(runId, (s) => s.startsWith('waiting'));

    const ac = new AbortController();
    const res = await fetch(`${BASE}/runs/${runId}/events?stream=1`, { headers: { ...H, accept: 'text/event-stream' }, signal: ac.signal });
    expect(res.status).toBe(200);
    if (!res.body) throw new Error('no SSE body');
    const reader = res.body.getReader();
    let buf = '';
    const readAll = (async () => {
      const dec = new TextDecoder();
      for (;;) { const { value, done } = await reader.read(); if (done) return; buf += dec.decode(value, { stream: true }); }
    })();
    // Subscribed: the buffered replay has reached the client.
    await vi.waitFor(() => { if (!buf.includes('"sequence"')) throw new Error('no replay frame yet'); }, { timeout: 5000, interval: 10 });
    const ticks: number[] = [];
    const unsubTicks = await subscribeRunEventTicks(bareRunId(runId), (seq) => { ticks.push(seq); });

    // One exchange appends events; the in-proc fanout AND the (self-)tick both fire.
    const before = buf.length;
    const ex = await api(`/runs/${runId}/interrupts/gate`, { method: 'POST', body: JSON.stringify({ resumeValue: { operation: 'exchange', turn: { content: 'watermark probe' } } }) });
    expect(ex.status).toBe(200);
    // Await BOTH sightings: new frames on the wire AND the coalesced tick that
    // triggers the second (gap-fetch) path; then drain that fetch.
    await vi.waitFor(() => {
      if (buf.length === before) throw new Error('no new frames yet');
      if (ticks.length === 0) throw new Error('no tick yet');
    }, { timeout: 5000, interval: 10 });
    await drain();
    await unsubTicks();
    ac.abort();
    await readAll.catch(() => undefined);

    // Every conversation.exchanged sequence number appears exactly once.
    const seqs = [...buf.matchAll(/"sequence":(\d+)/g)].map((m) => Number(m[1]));
    const dupes = seqs.filter((s, i) => seqs.indexOf(s) !== i);
    expect(seqs.length).toBeGreaterThan(0);
    expect(dupes).toEqual([]);
  });
});

describe('post-merge review fixes (architect findings 1-2)', () => {
  it('an out-of-order in-proc event does NOT skip the watermark past a durable gap (contiguity rule)', async () => {
    // A suspended run + open stream; then simulate "instance B appended 2
    // events straight to durable" (no in-proc fanout, no tick) followed by an
    // in-proc append from "instance A" — the non-contiguous in-proc event must
    // trigger a gap fetch so ALL events deliver, in order.
    await api('/host/openwop-app/workflows', { method: 'POST', body: JSON.stringify({ workflowId: 'adr0326.gap', nodes: [{ nodeId: 'gate', typeId: 'core.conversationGate', config: { prompt: 'x' } }], edges: [] }) });
    const create = await api<{ runId: string }>('/runs', { method: 'POST', body: JSON.stringify({ workflowId: 'adr0326.gap', inputs: { provider: 'mock', model: 'mock-1' }, tenantId: '_anon' }) });
    const runId = create.body.runId;
    await waitForStatus(runId, (s) => s.startsWith('waiting'));

    const ac = new AbortController();
    const res = await fetch(`${BASE}/runs/${runId}/events?stream=1`, { headers: { ...H, accept: 'text/event-stream' }, signal: ac.signal });
    if (!res.body) throw new Error('no SSE body');
    const reader = res.body.getReader();
    let buf = '';
    const readAll = (async () => { const dec = new TextDecoder(); for (;;) { const { value, done } = await reader.read(); if (done) return; buf += dec.decode(value, { stream: true }); } })();
    await vi.waitFor(() => { if (!buf.includes('"sequence"')) throw new Error('no replay frame yet'); }, { timeout: 5000, interval: 10 });

    const { hostExtStorage } = await import('../src/host/hostExtPersistence.js');
    const storage = hostExtStorage();
    // "Instance B": two durable appends that bypass the in-proc fanout + tick.
    await storage.appendEvent({ eventId: `gapb-1-${runId}`, runId: bareRunId(runId), type: 'custom.gap-b', payload: { i: 1 }, timestamp: new Date().toISOString() });
    await storage.appendEvent({ eventId: `gapb-2-${runId}`, runId: bareRunId(runId), type: 'custom.gap-b', payload: { i: 2 }, timestamp: new Date().toISOString() });
    // "Instance A": an in-proc append — NON-contiguous with the stream's watermark.
    const { getEventLog } = await import('../src/executor/eventLog.js');
    await getEventLog().append({ runId: bareRunId(runId), type: 'custom.gap-a', payload: { i: 3 } });
    // The in-proc event is the LAST appended; once it is on the wire the
    // stream has either fetched the gap before it or skipped it for good.
    await vi.waitFor(() => { if (!buf.includes('custom.gap-a')) throw new Error('gap-a not delivered yet'); }, { timeout: 5000, interval: 10 });
    await drain();
    ac.abort();
    await readAll.catch(() => undefined);

    const kinds = [...buf.matchAll(/"type":"custom\.gap-([ab])"/g)].map((m) => m[1]);
    expect(kinds).toEqual(['b', 'b', 'a']); // nothing dropped, delivered in order
    const seqs = [...buf.matchAll(/"sequence":(\d+)/g)].map((m) => Number(m[1]));
    expect([...seqs].sort((x, y) => x - y)).toEqual(seqs); // strictly ordered
    expect(new Set(seqs).size).toBe(seqs.length); // no duplicates
  });

  it('countChatSessionMessages is exact and agrees with the adapter-maintained counter', async () => {
    // Review correction: the adapter bumps message_count ATOMICALLY on append
    // (an earlier hardening moved it out of the racy route RMW) — the Storage
    // interface doc-comment claiming "caller updates" was stale. The COUNT
    // primitive is the belt-and-braces truth for unread math either way
    // (immune to any path that writes rows without the adapter). Pin both.
    const { hostExtStorage } = await import('../src/host/hostExtPersistence.js');
    const storage = hostExtStorage();
    const sessionId = `count-probe-${Date.now()}`;
    const now = new Date().toISOString();
    await storage.createChatSession({ sessionId, tenantId: '_anon', title: 'probe', createdAt: now, updatedAt: now, messageCount: 0 });
    for (let i = 1; i <= 4; i++) {
      await storage.appendChatMessage({ messageId: `cp-${i}`, sessionId, role: 'user', content: `m${i}`, meta: null, authorSubject: null, createdAt: new Date(Date.now() + i).toISOString() });
    }
    await expect(storage.countChatSessionMessages(sessionId)).resolves.toBe(4);
    const session = await storage.getChatSession('_anon', sessionId);
    expect(session?.messageCount).toBe(4); // adapter-maintained — both sources agree
  });
});

describe('ADR 0326 P3b — fork re-execution (branch resumes from the checkpoint; replay reads the source invocation log)', () => {
  type EvDoc = { sequence: number; type: string; nodeId?: string; payload?: { outputs?: Record<string, unknown> } };
  async function listRunEvents(runId: string): Promise<EvDoc[]> {
    const res = await fetch(`${BASE}/runs/${runId}/events`, { headers: { ...H, accept: 'application/json' } });
    return ((await res.json()) as { events: EvDoc[] }).events;
  }
  const pollTerminal = (runId: string): Promise<string> => waitForStatus(runId, (s) => TERMINAL.includes(s));

  it('a branch fork from a mid-run checkpoint does NOT re-execute the copied prefix; its outputs flow into the suffix', async () => {
    const emitExecutions: string[] = [];
    getNodeRegistry().register({
      typeId: 'test.p3b.emit', version: '1.0.0',
      async execute(ctx) {
        emitExecutions.push(ctx.runId);
        return { status: 'success', outputs: { output: 'prefix-payload' } };
      },
    });
    getNodeRegistry().register({
      typeId: 'test.p3b.consume', version: '1.0.0',
      async execute(ctx) {
        return { status: 'success', outputs: { output: `saw:${JSON.stringify(ctx.inputs)}` } };
      },
    });
    await api('/host/openwop-app/workflows', { method: 'POST', body: JSON.stringify({
      workflowId: 'adr0326.p3b-branch',
      nodes: [
        { nodeId: 'emit', typeId: 'test.p3b.emit' },
        { nodeId: 'consume', typeId: 'test.p3b.consume' },
      ],
      edges: [{ edgeId: 'e1', sourceNodeId: 'emit', targetNodeId: 'consume' }],
    }) });
    const create = await api<{ runId: string }>('/runs', { method: 'POST', body: JSON.stringify({ workflowId: 'adr0326.p3b-branch', inputs: {}, tenantId: '_anon' }) });
    expect(create.status).toBe(201);
    const sourceRunId = create.body.runId;
    expect(await pollTerminal(sourceRunId)).toBe('completed');

    // Checkpoint = the seq of emit's node.completed (before consume started).
    const sourceEvents = await listRunEvents(sourceRunId);
    const emitDone = sourceEvents.find((e) => e.type === 'node.completed' && e.nodeId === 'emit');
    expect(emitDone).toBeDefined();

    const fork = await api<{ runId: string }>(`/runs/${sourceRunId}:fork`, {
      // `replay.md` §Endpoint: events with `sequence < fromSeq` are FIXED HISTORY.
      // To make everything through `emitDone` fixed, fork from the NEXT sequence.
      // This test previously passed `emitDone.sequence` and still saw emit treated
      // as history because the host's prefix copied `sequence <= fromSeq` — an
      // off-by-one the 1-based numbering hid, and which the 0-based fix corrected.
      method: 'POST', body: JSON.stringify({ fromSeq: emitDone!.sequence + 1, mode: 'branch' }),
    });
    expect(fork.status).toBe(201);
    const forkRunId = fork.body.runId;
    expect(await pollTerminal(forkRunId)).toBe('completed');

    const forkEvents = await listRunEvents(forkRunId);
    // The prefix was COPIED, not re-executed: exactly one emit start/complete
    // pair (the copied one), and emit's execute() never ran under the fork run.
    expect(forkEvents.filter((e) => e.type === 'node.started' && e.nodeId === 'emit').length).toBe(1);
    expect(forkEvents.filter((e) => e.type === 'node.completed' && e.nodeId === 'emit').length).toBe(1);
    expect(emitExecutions).toEqual([bareRunId(sourceRunId)]);
    // The suffix DID re-execute, fed by the checkpoint snapshot's outputs.
    const consumeDone = forkEvents.filter((e) => e.type === 'node.completed' && e.nodeId === 'consume');
    expect(consumeDone.length).toBe(1);
    expect(JSON.stringify(consumeDone[0]!.payload?.outputs ?? {})).toContain('prefix-payload');
  });

  // CORRECTED (ADR 0751) — this pinned `501 fork_checkpoint_unsupported`, a
  // refusal neither runs.md §Fork nor replay.md licenses. The fork now inherits
  // the open gate as state and re-creates its live interrupt; the full contract
  // is witnessed in `adr0751-fork-suspended-checkpoint.test.ts`.
  it('a branch fork whose fromSeq lands on a suspended checkpoint inherits the gate (ADR 0751 — was a 501)', async () => {
    await api('/host/openwop-app/workflows', { method: 'POST', body: JSON.stringify({
      workflowId: 'adr0326.p3b-suspended',
      nodes: [{ nodeId: 'gate', typeId: 'core.conversationGate', config: { prompt: 'x' } }],
      edges: [],
    }) });
    const create = await api<{ runId: string }>('/runs', { method: 'POST', body: JSON.stringify({ workflowId: 'adr0326.p3b-suspended', inputs: { provider: 'mock', model: 'mock-1' }, tenantId: '_anon' }) });
    const runId = create.body.runId;
    await waitForStatus(runId, (s) => s.startsWith('waiting'));

    const events = await listRunEvents(runId);
    const maxSeq = Math.max(...events.map((e) => e.sequence));
    const fork = await api<{ runId?: string; error?: string }>(`/runs/${runId}:fork`, {
      method: 'POST', body: JSON.stringify({ fromSeq: maxSeq, mode: 'branch' }),
    });
    expect(fork.status).toBe(201);
    const forkId = String(fork.body.runId);
    const forkStatus = await waitForStatus(forkId, (s) => s.startsWith('waiting') || s === 'failed');
    expect(forkStatus).toMatch(/^waiting/);
    const gates = await api<{ interrupts: Array<{ kind: string }> }>(`/host/openwop-app/runs/${bareRunId(forkId)}/interrupts`);
    expect(gates.body.interrupts.map((g) => g.kind)).toEqual(['conversation']);
  });

  it('a replay fork of a RETRIED run reproduces the attempt sequence from the source invocation log (P3a + P3b e2e)', async () => {
    const { programMock, resetMockPrograms } = await import('../src/providers/dispatchMock.js');
    getNodeRegistry().register({
      typeId: 'test.p3b.ai', version: '1.0.0',
      async execute(ctx) {
        if (!ctx.callAI) throw new Error('callAI missing from node ctx');
        const res = await ctx.callAI({ provider: 'mock', model: 'mock-1', messages: [{ role: 'user', content: 'deterministic probe' }] });
        return { status: 'success', outputs: { output: res.content ?? '' } };
      },
    });
    resetMockPrograms();
    // Live behavior: attempt 1 → provider failure (recorded, P3a); attempt 2 → success.
    programMock('ai', [{ errorCode: 'provider_unavailable' }, { content: 'recovered' }]);

    await api('/host/openwop-app/workflows', { method: 'POST', body: JSON.stringify({
      workflowId: 'adr0326.p3b-replay',
      nodes: [{ nodeId: 'ai', typeId: 'test.p3b.ai', config: { retry: { maxAttempts: 2 } } }],
      edges: [],
    }) });
    const create = await api<{ runId: string }>('/runs', { method: 'POST', body: JSON.stringify({ workflowId: 'adr0326.p3b-replay', inputs: {}, tenantId: '_anon' }) });
    const sourceRunId = create.body.runId;
    expect(await pollTerminal(sourceRunId)).toBe('completed');
    const sourceEvents = await listRunEvents(sourceRunId);
    expect(sourceEvents.filter((e) => e.type === 'node.started' && e.nodeId === 'ai').length).toBe(2);
    expect(sourceEvents.filter((e) => e.type === 'node.failed' && e.nodeId === 'ai').length).toBe(1);

    // Replay fork — the mock program is EXHAUSTED, so any live dispatch would
    // return the default ''. Reproducing the failed→recovered attempt pair
    // proves both reads came from the SOURCE run's invocation log.
    const fork = await api<{ runId: string }>(`/runs/${sourceRunId}:fork`, {
      method: 'POST', body: JSON.stringify({ fromSeq: 0, mode: 'replay' }),
    });
    expect(fork.status).toBe(201);
    const forkRunId = fork.body.runId;
    expect(await pollTerminal(forkRunId)).toBe('completed');
    const forkEvents = await listRunEvents(forkRunId);
    expect(forkEvents.filter((e) => e.type === 'node.started' && e.nodeId === 'ai').length).toBe(2);
    expect(forkEvents.filter((e) => e.type === 'node.failed' && e.nodeId === 'ai').length).toBe(1);
    const done = forkEvents.filter((e) => e.type === 'node.completed' && e.nodeId === 'ai');
    expect(done.length).toBe(1);
    expect(JSON.stringify(done[0]!.payload?.outputs ?? {})).toContain('recovered');

    // Fork-of-a-fork: the fallback reads only ONE level up, so this stays
    // deterministic only because the first fork's log self-healed via
    // copy-on-read (architect finding). Same attempt shape, same output.
    const fork2 = await api<{ runId: string }>(`/runs/${forkRunId}:fork`, {
      method: 'POST', body: JSON.stringify({ fromSeq: 0, mode: 'replay' }),
    });
    expect(fork2.status).toBe(201);
    expect(await pollTerminal(fork2.body.runId)).toBe('completed');
    const fork2Events = await listRunEvents(fork2.body.runId);
    expect(fork2Events.filter((e) => e.type === 'node.started' && e.nodeId === 'ai').length).toBe(2);
    expect(fork2Events.filter((e) => e.type === 'node.failed' && e.nodeId === 'ai').length).toBe(1);
    const done2 = fork2Events.filter((e) => e.type === 'node.completed' && e.nodeId === 'ai');
    expect(JSON.stringify(done2[0]?.payload?.outputs ?? {})).toContain('recovered');
  });
});

describe('ADR 0326 P3a — invocation-log attempt fidelity (record failures, replay them)', () => {
  it('a failed provider call records at its attempt key; the same attempt REPLAYS the failure; the next attempt succeeds', async () => {
    const { createAiProvidersAdapter } = await import('../src/aiProviders/aiProvidersHost.js');
    const { beginNodeActivity } = await import('../src/host/effectIdentity.js');
    const { programMock, resetMockPrograms } = await import('../src/providers/dispatchMock.js');
    resetMockPrograms();
    const nodeId = 'p3a.fidelity';
    // Program: call 1 throws (transient), call 2 succeeds.
    programMock(nodeId, [{ errorCode: 'provider_unavailable' }, { content: 'recovered' }]);
    const mk = (attempt: number) => createAiProvidersAdapter({
      runId: 'run-p3a-1', nodeId, tenantId: '_anon', attempt, secrets: {}, policyResolver: NO_POLICIES,
    });
    const req: AiCallRequest = { provider: 'mock', model: 'mock-1', messages: [{ role: 'user', content: 'x' }] };

    // ADR 0549 P3 — each "replay" below re-enters the NODE BODY, so it declares
    // that explicitly. Under RFC 0150 §B a bare second `callAI` at the same
    // attempt is a SECOND logical effect ("a node that calls the same provider
    // twice on purpose is performing two effects, and they MUST NOT deduplicate
    // against each other"), so the ordinal advances and nothing is replayed.
    // Before P3 the two cases were indistinguishable, which is the ambiguity the
    // ordinal exists to remove — the executor calls this at every node launch.
    const reenter = (attempt: number) => beginNodeActivity('run-p3a-1', nodeId, attempt);

    // Attempt 1 LIVE — the programmed failure throws AND records.
    reenter(1);
    await expect(mk(1).callAI(req)).rejects.toMatchObject({ name: 'AiProviderError' });
    // Attempt 1 "REPLAY" — the recorded failure re-throws WITHOUT reaching the
    // dispatch (the mock program cursor stays on behavior 2 — proven below,
    // since attempt 2 still gets 'recovered').
    reenter(1);
    await expect(mk(1).callAI(req)).rejects.toMatchObject({ name: 'AiProviderError' });
    // Attempt 2 LIVE — the identity is UNCHANGED (that is §B retry stability),
    // but the record at it is a FAILURE, which never short-circuits a live
    // retry — otherwise `config.retry` could not exist for an AI node. So the
    // mock's SECOND behavior runs.
    reenter(2);
    const ok = await mk(2).callAI(req);
    expect(ok.content).toBe('recovered');
    // Attempt 2 "REPLAY" — cached success (the program is exhausted; a real
    // dispatch would return '' — 'recovered' proves the invocation-log hit).
    reenter(2);
    const replayed = await mk(2).callAI(req);
    expect(replayed.content).toBe('recovered');
  });

  // GC-CHAT-3 (grade pass 2026-07-10) — failure envelopes carry their CLASS
  // FAMILY. Replay must re-throw the same family (provider vs generic) or the
  // node-failure event's code/recovery-hint payload diverges from live; an
  // envelope with NO kind (recorded before the field existed) replays as a
  // provider failure — old runs keep replaying as they did. The generic
  // RECORD half is exercised at the classification seam by seeding (dispatch
  // wraps its own throws into AiProviderError, so a live generic throw needs
  // a non-dispatch fault — the branch is 3 lines, pinned here via replay).
  it('a generic failure envelope replays as a plain Error (name restored), and a kind-less envelope stays provider-classed', async () => {
    const { createAiProvidersAdapter, __lastInvocationCacheKeyForTests, AiProviderError } = await import('../src/aiProviders/aiProvidersHost.js');
    const { beginNodeActivity } = await import('../src/host/effectIdentity.js');
    const { getInvocationLog } = await import('../src/executor/invocationLog.js');
    const { programMock, resetMockPrograms } = await import('../src/providers/dispatchMock.js');
    resetMockPrograms();
    const nodeId = 'gcchat3.family';
    programMock(nodeId, [{ errorCode: 'provider_unavailable' }]);
    const mk = () => createAiProvidersAdapter({
      runId: 'run-gcchat3-1', nodeId, tenantId: '_anon', attempt: 1, secrets: {}, policyResolver: NO_POLICIES,
    });
    const req: AiCallRequest = { provider: 'mock', model: 'mock-1', messages: [{ role: 'user', content: 'x' }] };

    // ADR 0549 P3 — see the sibling case: each `callAI` below stands for a fresh
    // node-body entry, so the ordinal (and therefore the identity) is rewound.
    const reenter = () => beginNodeActivity('run-gcchat3-1', nodeId, 1);

    // LIVE provider failure → records with kind:'provider' at the attempt key.
    reenter();
    await expect(mk().callAI(req)).rejects.toMatchObject({ name: 'AiProviderError' });
    const key = __lastInvocationCacheKeyForTests();
    if (!key) throw new Error('no invocation key recorded');
    expect(await getInvocationLog().get(key)).toMatchObject({ __openwopInvocationOutcome: 'failure', kind: 'provider' });

    // Seed a GENERIC envelope at the same key → replay throws a plain Error
    // with the live name restored, NOT an AiProviderError.
    await getInvocationLog().put(key, { __openwopInvocationOutcome: 'failure', kind: 'generic', name: 'TypeError', message: 'boom from a dispatcher' });
    reenter();
    const genericErr = await mk().callAI(req).then(() => null, (e: unknown) => e);
    expect(genericErr).toBeInstanceOf(Error);
    expect(genericErr).not.toBeInstanceOf(AiProviderError);
    if (!(genericErr instanceof Error)) throw new Error('unreachable');
    expect(genericErr.name).toBe('TypeError');
    expect(genericErr.message).toBe('boom from a dispatcher');

    // Back-compat: a kind-LESS envelope (pre-change record) replays provider-classed.
    await getInvocationLog().put(key, { __openwopInvocationOutcome: 'failure', code: 'rate_limited', message: 'old-style envelope' });
    reenter();
    const legacyErr = await mk().callAI(req).then(() => null, (e: unknown) => e);
    expect(legacyErr).toBeInstanceOf(AiProviderError);
    if (!(legacyErr instanceof AiProviderError)) throw new Error('unreachable');
    expect(legacyErr.code).toBe('rate_limited');
  });
});

// ── ADR 0341 (GC-FORK-2) — side-effecting nodes never fire on a replay fork ──
describe('ADR 0341 — replay-fork side-effect suppression', () => {
  type Ev341 = { type: string; nodeId?: string; payload?: { outputs?: Record<string, unknown>; error?: { code?: string } } };
  // The events route content-negotiates: SSE by default, JSON with accept.
  const listEv = async (runId: string): Promise<Ev341[]> => {
    const res = await fetch(`${BASE}/runs/${runId}/events`, { headers: { ...H, accept: 'application/json' } });
    return ((await res.json()) as { events: Ev341[] }).events;
  };
  const terminal = (runId: string): Promise<string> => waitForStatus(runId, (s) => TERMINAL.includes(s));
  const mkRun = async (workflowId: string): Promise<string> => {
    const r = await api<{ runId: string }>('/runs', { method: 'POST', body: JSON.stringify({ workflowId, inputs: {}, tenantId: '_anon' }) });
    expect(r.status).toBe(201);
    return r.body.runId;
  };
  const fork = async (runId: string): Promise<string> => {
    const r = await api<{ runId: string }>(`/runs/${runId}:fork`, { method: 'POST', body: JSON.stringify({ fromSeq: 0, mode: 'replay' }) });
    expect(r.status).toBe(201);
    return r.body.runId;
  };

  it('a flagged node does NOT re-execute on replay — the source outcome is reproduced; a pure node DOES', async () => {
    let effectFires = 0;
    let pureFires = 0;
    getNodeRegistry().register({
      typeId: 'test.adr0341.effect', version: '1.0.0', sideEffecting: true,
      async execute() { effectFires += 1; return { status: 'success', outputs: { receipt: `sent-${effectFires}` } }; },
    });
    getNodeRegistry().register({
      typeId: 'test.adr0341.pure', version: '1.0.0',
      async execute() { pureFires += 1; return { status: 'success', outputs: { n: 1 } }; },
    });
    await api('/host/openwop-app/workflows', { method: 'POST', body: JSON.stringify({
      workflowId: 'adr0341.suppress',
      nodes: [{ nodeId: 'fx', typeId: 'test.adr0341.effect' }, { nodeId: 'p', typeId: 'test.adr0341.pure' }],
      edges: [],
    }) });
    const src = await mkRun('adr0341.suppress');
    expect(await terminal(src)).toBe('completed');
    expect(effectFires).toBe(1);

    const forked = await fork(src);
    expect(await terminal(forked)).toBe('completed');
    expect(effectFires).toBe(1); // the side effect did NOT fire again
    expect(pureFires).toBe(2);   // the pure node re-executed live
    const done = (await listEv(forked)).find((e) => e.type === 'node.completed' && e.nodeId === 'fx');
    expect(JSON.stringify(done?.payload?.outputs ?? {})).toContain('sent-1'); // the SOURCE outcome, verbatim
  });

  it('a retried flagged node reproduces the full attempt sequence without firing (P3a fidelity)', async () => {
    let fires = 0;
    getNodeRegistry().register({
      typeId: 'test.adr0341.retry-effect', version: '1.0.0', sideEffecting: true,
      async execute() {
        fires += 1;
        if (fires === 1) return { status: 'failure', error: { code: 'internal_error', message: 'transient send failure' } };
        return { status: 'success', outputs: { receipt: 'sent-after-retry' } };
      },
    });
    await api('/host/openwop-app/workflows', { method: 'POST', body: JSON.stringify({
      workflowId: 'adr0341.retry',
      nodes: [{ nodeId: 'fx', typeId: 'test.adr0341.retry-effect', config: { retry: { maxAttempts: 2 } } }],
      edges: [],
    }) });
    const src = await mkRun('adr0341.retry');
    expect(await terminal(src)).toBe('completed');
    expect(fires).toBe(2);

    const forked = await fork(src);
    expect(await terminal(forked)).toBe('completed');
    expect(fires).toBe(2); // NEITHER attempt fired live
    const evs = await listEv(forked);
    expect(evs.filter((e) => e.type === 'node.failed' && e.nodeId === 'fx').length).toBe(1);
    expect(evs.filter((e) => e.type === 'node.completed' && e.nodeId === 'fx').length).toBe(1);
  });

  it('a flagged node the source never reached fails CLOSED (replay_source_missing) — a replay never fires a NEW side effect', async () => {
    let gateCalls = 0;
    let effectFires = 0;
    getNodeRegistry().register({
      typeId: 'test.adr0341.flaky-gate', version: '1.0.0',
      // Source run: fails (call 1) so the downstream effect never runs.
      // Replay: succeeds (call 2) — the divergence that exposes the gap.
      async execute() {
        gateCalls += 1;
        if (gateCalls === 1) return { status: 'failure', error: { code: 'internal_error', message: 'first pass fails' } };
        return { status: 'success', outputs: { ok: true } };
      },
    });
    getNodeRegistry().register({
      typeId: 'test.adr0341.effect2', version: '1.0.0', sideEffecting: true,
      async execute() { effectFires += 1; return { status: 'success', outputs: { receipt: 'should-never-send' } }; },
    });
    await api('/host/openwop-app/workflows', { method: 'POST', body: JSON.stringify({
      workflowId: 'adr0341.missing',
      nodes: [{ nodeId: 'gate', typeId: 'test.adr0341.flaky-gate' }, { nodeId: 'fx', typeId: 'test.adr0341.effect2' }],
      edges: [{ edgeId: 'e1', sourceNodeId: 'gate', targetNodeId: 'fx' }],
    }) });
    const src = await mkRun('adr0341.missing');
    expect(await terminal(src)).toBe('failed');
    expect(effectFires).toBe(0);

    const forked = await fork(src);
    expect(await terminal(forked)).toBe('failed');
    expect(effectFires).toBe(0); // fail-closed: the NEW side effect never fired
    const failedFx = (await listEv(forked)).find((e) => e.type === 'node.failed' && e.nodeId === 'fx');
    expect(failedFx?.payload?.error?.code).toBe('replay_source_missing');
  });
});
