/** ADR1149 R2 F2/F3: actual conversationTransport + conversationClient and
 * workflowRunSubscription. Only lower run/interrupt clients are controlled.
 * Held remote ACKs stay unknown; these assertions cover later local work.
 * No real HTTP/provider/media calls. Source-authored; native execution0. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RunEventDoc } from '@openwop/openwop';
import type { OpenInterrupt } from '../../../client/interruptsClient.js';
import type { ChatSession, WorkflowRunState } from '../../types.js';
const f = vi.hoisted(() => ({ create: vi.fn(), resolve: vi.fn(), poll: vi.fn(), run: vi.fn(), interrupts: vi.fn() }));
vi.mock('../../../client/runsClient.js', () => ({ createRun: f.create, pollEvents: f.poll, getRun: f.run }));
vi.mock('../../../client/interruptsClient.js', () => ({ listOpenInterrupts: f.interrupts, resolveByRun: f.resolve }));
import { fetchTurns, openConversationSession, sendConversationTurn, type ConversationLifetime } from '../../conversationTransport.js';
import { makeWorkflowRunHandlers, reconcileWorkflowRunFromLog, type WorkflowRunHandlerContext } from '../workflowRunSubscription.js';

const retireFixtures: Array<() => void> = [];
const releaseFixtures: Array<() => void> = [];
function lease() {
  let current = true;
  const cleanups = new Set<() => void>();
  const lifetime: ConversationLifetime = {
    isCurrent: () => current,
    own: (cleanup) => {
      if (current) cleanups.add(cleanup); else cleanup();
      return () => { cleanups.delete(cleanup); };
    },
  };
  const retire = (): void => {
    current = false;
    const pending = [...cleanups]; cleanups.clear();
    for (const cleanup of pending) cleanup();
  };
  retireFixtures.push(retire);
  return { lifetime, retire };
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  void promise.catch(() => {}); // Teardown rejection also covers pre-dispatch fixtures.
  releaseFixtures.push(() => reject(new Error('Owned fixture teardown')));
  return { promise, resolve, reject };
}
const resultOf = <T,>(promise: Promise<T>) => promise.then((value) => ({ value }), (error: unknown) => ({ error }));
async function flush() { for (let i = 0; i < 12; i++) await Promise.resolve(); }
const gate: OpenInterrupt = { interruptId: 'gate-open', nodeId: 'gate', kind: 'approval', data: {}, createdAt: '2026-11-20T00:00:00Z' };
const event = (type: string, payload: unknown = {}, nodeId?: string): RunEventDoc => ({
  eventId: 'event-1', runId: 'workflow', type, payload, ...(nodeId ? { nodeId } : {}),
  timestamp: '2026-11-20T00:00:00Z', sequence: 1, schemaVersion: 3,
});
const closedFetch = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  for (const mock of Object.values(f)) mock.mockReset();
  f.create.mockResolvedValue({ runId: 'conversation' }); f.resolve.mockResolvedValue({});
  f.interrupts.mockResolvedValue([gate]); f.run.mockResolvedValue({ status: 'running' });
  f.poll.mockResolvedValue({ events: [], isTerminal: false });
  closedFetch.mockReset().mockRejectedValue(new Error('Unadmitted helper-fixture HTTP'));
  vi.stubGlobal('fetch', closedFetch);
});
afterEach(async () => {
  for (const retire of retireFixtures.splice(0)) retire();
  for (const release of releaseFixtures.splice(0)) release();
  await flush();
  try { expect(closedFetch).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0); }
  finally { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); }
});

it('held actual run creation cannot start the nested gate read after retirement', async () => {
  const a = lease(), created = deferred<{ runId: string }>(); f.create.mockReturnValueOnce(created.promise);
  const pending = resultOf(openConversationSession({}, a.lifetime));
  expect(f.create).toHaveBeenCalledTimes(1); a.retire();
  created.resolve({ runId: 'late-created' });
  expect(await pending).toEqual({ error: expect.objectContaining({ message: 'chat_session_work_retired' }) });
  expect(f.interrupts).not.toHaveBeenCalled(); expect(f.run).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['empty', 'reject'] as const)('held gate interrupt %s cannot arm a new poll wait after retirement', async (outcome) => {
  const a = lease(), interrupts = deferred<readonly OpenInterrupt[]>(); f.interrupts.mockReturnValueOnce(interrupts.promise);
  const pending = resultOf(openConversationSession({}, a.lifetime)); await flush();
  expect(f.interrupts).toHaveBeenCalledTimes(1); a.retire();
  if (outcome === 'empty') interrupts.resolve([]); else interrupts.reject(new Error('Closed read'));
  expect(await pending).toHaveProperty('error');
  expect(vi.getTimerCount()).toBe(0); expect(f.run).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000); expect(f.interrupts).toHaveBeenCalledTimes(1);
});

it('retiring a gate wait clears its timer immediately and a separate current B can open', async () => {
  f.interrupts.mockResolvedValueOnce([]);
  const a = lease(), pending = resultOf(openConversationSession({}, a.lifetime)); await flush();
  expect(vi.getTimerCount()).toBe(1); a.retire(); expect(vi.getTimerCount()).toBe(0);
  expect(await pending).toHaveProperty('error');
  const b = lease(); f.create.mockResolvedValueOnce({ runId: 'B' });
  expect(await openConversationSession({}, b.lifetime)).toEqual({ runId: 'B', nodeId: 'gate' });
  await vi.advanceTimersByTimeAsync(1000); expect(f.interrupts).toHaveBeenCalledTimes(2);
});

it('held fourth gate status read cannot schedule another wait after retirement', async () => {
  f.interrupts.mockResolvedValue([]);
  const a = lease(), run = deferred<{ status: string }>(); f.run.mockReturnValueOnce(run.promise);
  const pending = resultOf(openConversationSession({}, a.lifetime)); await flush();
  await vi.advanceTimersByTimeAsync(60 + 90 + 135);
  expect(f.interrupts).toHaveBeenCalledTimes(4); expect(f.run).toHaveBeenCalledTimes(1);
  a.retire(); run.resolve({ status: 'running' }); expect(await pending).toHaveProperty('error');
  expect(vi.getTimerCount()).toBe(0);
});

it('held actual exchange ACK cannot start the dependent event-tail GET after retirement', async () => {
  const a = lease(), ack = deferred<object>(); f.resolve.mockReturnValueOnce(ack.promise);
  const pending = resultOf(sendConversationTurn('A', 'gate', { content: 'Held mutation' }, 8, a.lifetime));
  expect(f.resolve).toHaveBeenCalledTimes(1); a.retire(); ack.resolve({});
  expect(await pending).toHaveProperty('error'); expect(f.poll).not.toHaveBeenCalled();
  expect(f.resolve).toHaveBeenCalledTimes(1); // No automatic close/cancel/rollback request.
});

it('held actual event tail produces no returned conversation after retirement', async () => {
  const a = lease(), polled = deferred<{ events: RunEventDoc[]; isTerminal: boolean }>(); f.poll.mockReturnValueOnce(polled.promise);
  const pending = resultOf(sendConversationTurn('A', 'gate', { content: 'Tail in flight' }, 8, a.lifetime));
  await flush(); expect(f.poll).toHaveBeenCalledWith('A', 8, 1000); a.retire();
  polled.resolve({ events: [event('conversation.exchanged', { turn: { messageId: 'late', from: 'assistant', role: 'agent', content: 'Late', turnIndex: 1, ts: 0 } })], isTerminal: false });
  expect(await pending).toHaveProperty('error'); expect(f.poll).toHaveBeenCalledTimes(1);
});

it('current actual gate retries and exchange still reconstructs its tail and notice', async () => {
  const current = lease(); f.interrupts.mockResolvedValueOnce([]);
  const opened = openConversationSession({}, current.lifetime); await flush();
  expect(vi.getTimerCount()).toBe(1); await vi.advanceTimersByTimeAsync(60);
  expect(await opened).toEqual({ runId: 'conversation', nodeId: 'gate' });
  const turn = { messageId: 'reply', from: 'assistant', role: 'agent', content: 'Current reply', turnIndex: 1, ts: 0 };
  f.resolve.mockResolvedValueOnce({ notice: { code: 'deep_run_budget_exceeded', limit: 2 } });
  f.poll.mockResolvedValueOnce({ events: [{ ...event('conversation.exchanged', { turn }), sequence: 9 }], isTerminal: false });
  expect(await sendConversationTurn('conversation', 'gate', { content: 'Current prompt' }, 8, current.lifetime))
    .toEqual({ turns: [turn], lastSeq: 9, notice: { code: 'deep_run_budget_exceeded', limit: 2 } });
  expect(f.poll).toHaveBeenCalledWith('conversation', 8, 1000); expect(vi.getTimerCount()).toBe(0);
});

it('already retired helper entries dispatch no create, exchange or tail request', async () => {
  const a = lease(); a.retire();
  expect(await resultOf(openConversationSession({}, a.lifetime))).toHaveProperty('error');
  expect(await resultOf(sendConversationTurn('A', 'gate', { content: 'Old' }, 0, a.lifetime))).toHaveProperty('error');
  expect(await resultOf(fetchTurns('A', 0, a.lifetime))).toHaveProperty('error');
  expect(f.create).not.toHaveBeenCalled(); expect(f.resolve).not.toHaveBeenCalled(); expect(f.poll).not.toHaveBeenCalled();
});

function workflow(lifetime: ConversationLifetime) {
  const state: WorkflowRunState = { slug: 'test', workflowName: 'Controlled workflow', workflowId: 'controlled', runId: 'workflow',
    status: 'running', totalNodes: 1, completedNodeIds: [], failedNodeIds: [], nodeOutputs: {}, nodeNames: {}, currentNodeName: null, startedAt: '2026-11-20T00:00:00Z' };
  let session: ChatSession = { id: 'session', title: 'Controlled', createdAt: '2026-11-20T00:00:00Z', messages: [
    { id: 'run-message', role: 'workflow_run', content: '', createdAt: '2026-11-20T00:00:00Z', workflowRun: state },
  ] };
  const persist = vi.fn(async () => {}), close = vi.fn();
  const setSession = vi.fn<WorkflowRunHandlerContext['setSession']>((update) => { session = typeof update === 'function' ? update(session) : update; });
  const updateWorkflowRun = vi.fn<WorkflowRunHandlerContext['updateWorkflowRun']>((id, patch) => {
    session = { ...session, messages: session.messages.map((message) => message.id === id && message.workflowRun
      ? { ...message, workflowRun: patch(message.workflowRun) } : message) };
  });
  const ctx: WorkflowRunHandlerContext = { lifetime, runId: 'workflow', runMsgId: 'run-message', sessionId: 'session', sessionTitle: 'Controlled', setSession,
    updateWorkflowRun, persistMessage: persist, closeWorkflowSub: close };
  return { ctx, persist, close, setSession, updateWorkflowRun, message: () => session.messages[0] };
}

it('a retained actual stale workflow handler cannot begin interrupt or reconciliation reads', async () => {
  const a = lease(), subject = workflow(a.lifetime), handlers = makeWorkflowRunHandlers(subject.ctx); a.retire();
  await handlers.onEvent?.(event('node.suspended', {}, 'gate'));
  await handlers.onEvent?.(event('interrupt.resolved', {}, 'gate'));
  await handlers.onEvent?.(event('run.completed'));
  expect(f.interrupts).not.toHaveBeenCalled(); expect(f.poll).not.toHaveBeenCalled();
  expect(subject.setSession).not.toHaveBeenCalled(); expect(subject.persist).not.toHaveBeenCalled(); expect(subject.close).not.toHaveBeenCalled();
});

it.each(['empty', 'reject'] as const)('held actual suspended interrupt %s cannot retry after retirement', async (outcome) => {
  const a = lease(), subject = workflow(a.lifetime), read = deferred<readonly OpenInterrupt[]>(); f.interrupts.mockReturnValueOnce(read.promise);
  const pending = makeWorkflowRunHandlers(subject.ctx).onEvent?.(event('node.suspended', {}, 'gate'));
  expect(f.interrupts).toHaveBeenCalledTimes(1); a.retire();
  if (outcome === 'empty') read.resolve([]); else read.reject(new Error('Closed interrupt read'));
  await pending; expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(1000); expect(f.interrupts).toHaveBeenCalledTimes(1);
  expect(subject.setSession).not.toHaveBeenCalled(); expect(subject.persist).not.toHaveBeenCalled();
});

it('retirement cancels the actual suspended retry wait before its deadline', async () => {
  const a = lease(), subject = workflow(a.lifetime); f.interrupts.mockResolvedValueOnce([]);
  const pending = makeWorkflowRunHandlers(subject.ctx).onEvent?.(event('node.suspended', {}, 'gate')); await flush();
  expect(vi.getTimerCount()).toBe(1); a.retire(); expect(vi.getTimerCount()).toBe(0); await pending;
  await vi.advanceTimersByTimeAsync(1000); expect(f.interrupts).toHaveBeenCalledTimes(1);
  expect(subject.persist).not.toHaveBeenCalled(); expect(subject.setSession).not.toHaveBeenCalled();
});

it('current actual suspended retry still shows and persists its gate', async () => {
  const current = lease(), subject = workflow(current.lifetime); f.interrupts.mockResolvedValueOnce([]);
  const pending = makeWorkflowRunHandlers(subject.ctx).onEvent?.(event('node.suspended', {}, 'gate')); await flush();
  await vi.advanceTimersByTimeAsync(250); await pending;
  expect(f.interrupts).toHaveBeenCalledTimes(2); expect(subject.message()?.activeInterrupts).toEqual([gate]);
  expect(subject.message()?.workflowRun?.interruptHistory).toEqual([{ interruptId: gate.interruptId, nodeId: 'gate', kind: gate.kind, openedAt: gate.createdAt }]);
  expect(subject.persist).toHaveBeenCalledWith('session', 'Controlled', expect.objectContaining({ activeInterrupts: [gate] }));
});

it('held actual reconciliation log cannot begin its later interrupt GET after retirement', async () => {
  const a = lease(), subject = workflow(a.lifetime), polled = deferred<{ events: RunEventDoc[]; isTerminal: boolean }>(); f.poll.mockReturnValueOnce(polled.promise);
  const pending = reconcileWorkflowRunFromLog(subject.ctx); a.retire();
  polled.resolve({ events: [event('node.completed', { outputs: { answer: 1 } }, 'node')], isTerminal: false }); await pending;
  expect(f.interrupts).not.toHaveBeenCalled(); expect(subject.updateWorkflowRun).not.toHaveBeenCalled();
  expect(subject.setSession).not.toHaveBeenCalled(); expect(subject.persist).not.toHaveBeenCalled();
});

it('held actual reconciliation interrupts cannot publish after retirement', async () => {
  const a = lease(), subject = workflow(a.lifetime), read = deferred<readonly OpenInterrupt[]>(); f.interrupts.mockReturnValueOnce(read.promise);
  const pending = reconcileWorkflowRunFromLog(subject.ctx); await flush();
  expect(f.interrupts).toHaveBeenCalledTimes(1); const before = subject.setSession.mock.calls.length;
  a.retire(); read.resolve([gate]); await pending;
  expect(subject.setSession).toHaveBeenCalledTimes(before); expect(subject.message()?.activeInterrupts).toBeUndefined();
  expect(subject.persist).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
});

it('current actual reconciliation still backfills missed nodes and its open gate', async () => {
  const current = lease(), subject = workflow(current.lifetime);
  f.poll.mockResolvedValueOnce({ events: [event('node.completed', { outputs: { answer: 1 } }, 'node')], isTerminal: false });
  expect(await reconcileWorkflowRunFromLog(subject.ctx)).toEqual({ terminal: null, polled: true });
  expect(subject.message()?.workflowRun?.completedNodeIds).toEqual(['node']);
  expect(subject.message()?.workflowRun?.nodeOutputs).toEqual({ node: { answer: 1 } });
  expect(subject.message()?.activeInterrupts).toEqual([gate]); expect(subject.close).not.toHaveBeenCalled();
});

it('a current terminal event closes its stream but keeps the core-owned final log backfill', async () => {
  const current = lease(), stream = lease(), subject = workflow(current.lifetime);
  subject.close.mockImplementation(() => stream.retire());
  const streamContext = { ...subject.ctx, lifetime: stream.lifetime };
  f.poll.mockResolvedValueOnce({ events: [event('node.completed', { outputs: { answer: 1 } }, 'node'), event('run.completed', { outputs: { final: true } })], isTerminal: true });
  f.interrupts.mockResolvedValueOnce([]);
  await makeWorkflowRunHandlers(streamContext, subject.ctx).onEvent?.(event('run.completed'));
  await flush();
  expect(stream.lifetime.isCurrent()).toBe(false); expect(current.lifetime.isCurrent()).toBe(true);
  expect(f.poll).toHaveBeenCalledTimes(1); expect(subject.message()?.workflowRun?.completedNodeIds).toEqual(['node']);
  expect(subject.message()?.workflowRun?.status).toBe('completed'); expect(subject.message()?.activeInterrupts).toEqual([]);
  expect(subject.persist).toHaveBeenCalled();
});
