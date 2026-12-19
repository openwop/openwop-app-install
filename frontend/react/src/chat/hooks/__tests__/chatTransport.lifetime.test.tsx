/** ADR1149 UV-L4: actual core + persistence + both outer transport hooks.
 * Conversation composite helpers and lower HTTP/SSE clients are controlled here;
 * chatHelpers.lifetime separately covers actual nested helpers. Native0. */
import { StrictMode, useCallback, useLayoutEffect, type ReactNode, type SetStateAction } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SubscribeOptions } from '../../../client/streamsClient.js';
import type { BYOKActiveConfig } from '../../../byok/lib/useBYOKConfig.js';
import type { UseChatSessionOpts, OwnedDraftSession } from '../chatSession/core.js';
import type { ChatSession } from '../../types.js';
import type { RunEventDoc } from '@openwop/openwop';
const f = vi.hoisted(() => ({ open: vi.fn(), exchange: vi.fn(), create: vi.fn(), append: vi.fn(), update: vi.fn(), bind: vi.fn(), createRun: vi.fn(), poll: vi.fn(), inputs: vi.fn(), list: vi.fn(), feedback: vi.fn(), history: vi.fn(), interrupts: vi.fn() }));
vi.mock('../../../platform/useStorageSubject.js', () => ({ useStorageSubject: () => ({ status: 'user', subject: 'lifetime-test' }) }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({ useFeatureAccess: () => makeFeatureAccess({ enabled: false, status: 'off' }) }));
vi.mock('../../conversationTransport.js', async (original) => ({
  ...(await original<typeof import('../../conversationTransport.js')>()),
  openConversationSession: f.open, sendConversationTurn: f.exchange,
  fetchTurns: vi.fn(async () => ({ turns: [], lastSeq: 0 })), closeConversationSession: vi.fn(async () => {}),
}));
const subscriptions: Array<{ close: ReturnType<typeof vi.fn>; options: SubscribeOptions }> = [];
vi.mock('../../../client/streamsClient.js', () => ({ subscribeToRun: (_id: string, options: SubscribeOptions) => {
  const close = vi.fn(); subscriptions.push({ close, options }); return { close };
} }));
vi.mock('../../../client/runsClient.js', () => ({ createRun: f.createRun, pollEvents: f.poll, getRun: vi.fn(async () => ({ status: 'running' })), cancelRun: vi.fn(async () => {}), getSdkClient: vi.fn() }));
vi.mock('../../../workflows/workflowsClient.js', () => ({ getWorkflowRunInputs: f.inputs }));
vi.mock('../../../client/interruptsClient.js', () => ({ listOpenInterrupts: f.interrupts, resolveByRun: vi.fn() }));
vi.mock('../../../client/chatSessionsClient.js', () => ({
  createChatSession: f.create, appendChatMessage: f.append, updateChatMessage: f.update,
  setConversationRun: f.bind, listChatSessionMessagesPage: f.list, getSessionFeedback: f.feedback,
  getChatSession: vi.fn(async (id: string) => ({ sessionId: id, tenantId: 'w1', type: 'agent', messageCount: 0, title: 'Owned', createdAt: '2026-11-20', updatedAt: '2026-11-20', participants: [{ subjectRef: 'user:1', role: 'owner', addedAt: '2026-11-20' }] })),
}));
import { useChatSessionCore } from '../chatSession/core.js';
import { useSessionPersistence } from '../chatSession/useSessionPersistence.js';
import { useTurnTransport } from '../chatSession/useTurnTransport.js';
import { useWorkflowRunMentions } from '../chatSession/useWorkflowRunMentions.js';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
function useSubject(opts: UseChatSessionOpts) {
  const core = useChatSessionCore(opts), persistence = useSessionPersistence(core);
  const workflows = useWorkflowRunMentions(core, persistence), turns = useTurnTransport(core, persistence);
  return { core, persistence, ...turns, ...workflows };
}
/** Observe only when React actually executes a workflow updater, after the real
 * core's lease check. This delegates to the actual React setter, never a fake
 * synchronous updater, and leaves all persistence/mention owners intact. */
function useObservedWorkflows(applied: () => void) {
  const core = useChatSessionCore({ detached: true }), persistence = useSessionPersistence(core);
  const setCoreSession = core.setSession;
  const setSession = useCallback((update: SetStateAction<ChatSession>): void => {
    setCoreSession((state) => {
      applied();
      return typeof update === 'function' ? update(state) : update;
    });
  }, [setCoreSession, applied]);
  const workflows = useWorkflowRunMentions({ ...core, setSession }, persistence);
  return { core, persistence, ...workflows };
}
const releaseGates: Array<() => void> = [];
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  releaseGates.push(() => reject(new Error('Owned fixture teardown')));
  return { promise, resolve };
}
const config: BYOKActiveConfig = { provider: 'demo', model: 'demo-model', credentialRef: 'managed:demo' };
const mention = { workflowId: 'openwop-app.uppercase', slug: 'uppercase', displayName: 'Uppercase', description: 'Closed fixture', toolName: 'uppercase' };
const closedFetch = vi.fn();
beforeEach(() => {
  localStorage.clear(); subscriptions.length = 0;
  for (const mock of Object.values(f)) mock.mockReset();
  f.open.mockResolvedValue({ runId: 'run-current', nodeId: 'gate' });
  f.exchange.mockResolvedValue({ turns: [{ role: 'agent', from: 'assistant', messageId: 'reply', content: 'Current reply', turnIndex: 1, ts: 0 }], lastSeq: 1 });
  f.create.mockResolvedValue({}); f.append.mockResolvedValue({}); f.update.mockResolvedValue(undefined); f.bind.mockResolvedValue(undefined);
  f.createRun.mockResolvedValue({ runId: 'workflow-current' }); f.inputs.mockResolvedValue([]);
  f.poll.mockResolvedValue({ events: [], isTerminal: false }); f.list.mockResolvedValue({ messages: [], nextCursor: null }); f.feedback.mockResolvedValue({});
  f.interrupts.mockResolvedValue([]);
  closedFetch.mockReset().mockRejectedValue(new Error('Unadmitted HTTP in lifetime fixture')); vi.stubGlobal('fetch', closedFetch);
});
afterEach(async () => {
  cleanup();
  await act(async () => { for (const release of releaseGates.splice(0)) release(); });
  try { expect(closedFetch).not.toHaveBeenCalled(); } finally { vi.unstubAllGlobals(); }
});
function options(kind: 'ordinary' | 'embedded' | 'owned'): UseChatSessionOpts {
  if (kind === 'ordinary') return { persist: false };
  if (kind === 'embedded') return { persist: true, detached: true };
  const owner = {};
  const draftAgentSession: OwnedDraftSession = { owner, sessionId: 'owned', workspaceId: 'w1', clientOrgId: null,
    admissionKey: {}, admitted: true, retired: false, isCurrent: () => true, onHistoryLoadOutcome: f.history };
  return { sessionId: 'owned', draftAgentSession };
}
it.each(['ordinary', 'embedded', 'owned'] as const)('%s pending open cannot attach SSE, submit exchange or bind after unmount', async (kind) => {
  const held = deferred<{ runId: string; nodeId: string }>(); f.open.mockReturnValueOnce(held.promise);
  const opts = options(kind), view = renderHook(() => useSubject(opts));
  if (kind === 'owned') {
    await waitFor(() => expect(view.result.current.core.isHydrating).toBe(false));
    expect(f.history).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'ready', rawHistoryEmpty: true }));
  }
  let send!: Promise<void>; act(() => { send = view.result.current.send('Held prompt', config); });
  await waitFor(() => expect(f.open).toHaveBeenCalledTimes(1)); view.unmount();
  await act(async () => { held.resolve({ runId: 'retired-open', nodeId: 'gate' }); await send; });
  expect(subscriptions).toHaveLength(0); expect(f.exchange).not.toHaveBeenCalled(); expect(f.bind).not.toHaveBeenCalled();
});
it('closes active conversation SSE immediately while exchange is held and prevents fallback polling after removal', async () => {
  const held = deferred<unknown>(); f.exchange.mockReturnValueOnce(held.promise);
  const view = renderHook(() => useSubject({ persist: false })); let send!: Promise<void>;
  act(() => { send = view.result.current.send('Streaming prompt', config); });
  await waitFor(() => expect(f.exchange).toHaveBeenCalledTimes(1)); expect(subscriptions).toHaveLength(1);
  const stream = subscriptions[0]; if (!stream) throw new Error('Actual subscribed stream missing'); view.unmount();
  expect(stream.close).toHaveBeenCalledTimes(1); // Before resolving exchange.
  act(() => stream.options.onError?.(new Event('error'))); expect(f.poll).not.toHaveBeenCalled();
  await act(async () => { held.resolve({ turns: [], lastSeq: 0 }); await send; });
  expect(f.poll).not.toHaveBeenCalled(); expect(f.append).not.toHaveBeenCalled(); expect(subscriptions).toHaveLength(1);
});
it('current ordinary exchange still dispatches, streams and completes normally', async () => {
  const view = renderHook(() => useSubject({ persist: false }));
  await act(async () => { await view.result.current.send('Current prompt', config); });
  expect(f.open).toHaveBeenCalledTimes(1); expect(f.exchange).toHaveBeenCalledTimes(1);
  expect(subscriptions).toHaveLength(1); expect(subscriptions[0]?.close).toHaveBeenCalledTimes(1);
  expect(view.result.current.core.isSending).toBe(false);
  expect(view.result.current.core.session.messages.some((message) => message.role === 'assistant' && message.content === 'Current reply')).toBe(true);
});
it('retired owned A exchange cannot close B stream or clear B sending state when it settles late', async () => {
  const a = deferred<unknown>(), b = deferred<unknown>(); f.exchange.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
  const view = renderHook(({ opts }) => useSubject(opts), { initialProps: { opts: options('owned') } });
  await waitFor(() => expect(f.history).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'ready' })));
  let first!: Promise<void>; act(() => { first = view.result.current.send('A prompt', config); });
  await waitFor(() => expect(f.exchange).toHaveBeenCalledTimes(1));
  view.rerender({ opts: options('owned') });
  await waitFor(() => expect(f.history.mock.calls.filter(([row]) => row.status === 'ready')).toHaveLength(2));
  expect(subscriptions[0]?.close).toHaveBeenCalledTimes(1);
  let second!: Promise<void>; act(() => { second = view.result.current.send('B prompt', config); });
  await waitFor(() => expect(f.exchange).toHaveBeenCalledTimes(2));
  await act(async () => { a.resolve({ turns: [], lastSeq: 0 }); await first; });
  expect(subscriptions[1]?.close).not.toHaveBeenCalled(); expect(view.result.current.core.isSending).toBe(true);
  const reply = { turns: [{ role: 'agent', from: 'assistant', messageId: 'b-reply', content: 'B reply', turnIndex: 1, ts: 0 }], lastSeq: 1 };
  await act(async () => { b.resolve(reply); await second; });
  expect(subscriptions[1]?.close).toHaveBeenCalledTimes(1);
  expect(view.result.current.core.session.messages.some((message) => message.content === 'B reply')).toBe(true);
});
it('a held workflow create cannot persist or attach its self-healing stream after unmount', async () => {
  const held = deferred<{ runId: string }>(); f.createRun.mockReturnValueOnce(held.promise);
  const view = renderHook(() => useSubject({ persist: false })); let run!: Promise<void>;
  act(() => { run = view.result.current.runWorkflowMention(mention); });
  await waitFor(() => expect(f.createRun).toHaveBeenCalledTimes(1)); view.unmount();
  await act(async () => { held.resolve({ runId: 'retired-workflow' }); await run; });
  expect(subscriptions).toHaveLength(0); expect(f.append).not.toHaveBeenCalled(); expect(f.update).not.toHaveBeenCalled();
});
it('current workflow follows once and unmount closes the owned stream', async () => {
  const view = renderHook(() => useSubject({ persist: false }));
  await act(async () => { await view.result.current.runWorkflowMention(mention); });
  expect(f.createRun).toHaveBeenCalledTimes(1); expect(subscriptions).toHaveLength(1);
  view.unmount(); expect(subscriptions[0]?.close).toHaveBeenCalled();
});
it('a held workflow rehydration cannot reopen a stream or persist after root removal', async () => {
  const view = renderHook(() => useSubject({ persist: false }));
  await act(async () => { await view.result.current.runWorkflowMention(mention); });
  const saved = view.result.current.core.session;
  expect(saved.messages.some((message) => message.workflowRun?.runId === 'workflow-current')).toBe(true);
  act(() => view.result.current.core.closeAllWorkflowSubs());
  const held = deferred<{ events: never[]; isTerminal: boolean }>(); f.poll.mockReturnValueOnce(held.promise);
  act(() => view.result.current.rehydrateWorkflowRuns(saved));
  await waitFor(() => expect(f.poll).toHaveBeenCalledTimes(1)); view.unmount();
  await act(async () => { held.resolve({ events: [], isTerminal: false }); });
  expect(subscriptions).toHaveLength(1); expect(f.append).not.toHaveBeenCalled(); expect(f.update).not.toHaveBeenCalled();
});
it('unmount clears both async-settlement and SSE-fallback timers before their deadlines', async () => {
  vi.useFakeTimers();
  try {
    f.exchange.mockResolvedValueOnce({ turns: [], lastSeq: 0 });
    const view = renderHook(() => useSubject({ persist: false })); let send!: Promise<void>;
    await act(async () => { send = view.result.current.send('Async reply', config); await Promise.resolve(); await Promise.resolve(); });
    expect(f.exchange).toHaveBeenCalledTimes(1);
    const stream = subscriptions[0]; if (!stream) throw new Error('Actual async stream missing');
    act(() => stream.options.onError?.(new Event('error')));
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(2);
    view.unmount(); expect(vi.getTimerCount()).toBe(0); expect(stream.close).toHaveBeenCalledTimes(1);
    await act(async () => { await send; }); expect(f.poll).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
it('message persistence held at session creation never appends after unmount; current persistence still appends', async () => {
  const held = deferred<object>(); f.create.mockReturnValueOnce(held.promise);
  const view = renderHook(() => useSubject({ detached: true }));
  const message = { id: 'persisted', role: 'user' as const, content: 'Preserve me', createdAt: '2026-11-20' };
  const pending = view.result.current.persistence.persistMessage(view.result.current.core.session.id, 'Held', message);
  expect(f.create).toHaveBeenCalledTimes(1); view.unmount();
  await act(async () => { held.resolve({}); await pending; }); expect(f.append).not.toHaveBeenCalled();
  const current = renderHook(() => useSubject({ detached: true }));
  await act(async () => { await current.result.current.persistence.persistMessage(current.result.current.core.session.id, 'Current', message); });
  expect(f.append).toHaveBeenCalledTimes(1);
});

it('current session transition releases pagination admission while late A cannot clear an active B page', async () => {
  type Page = Awaited<ReturnType<typeof import('../../../client/chatSessionsClient.js').listChatSessionMessagesPage>>;
  const a = deferred<Page>(), b = deferred<Page>();
  const view = renderHook(() => useSubject({ persist: false }));
  f.list.mockResolvedValueOnce({ messages: [], nextCursor: 'a-cursor' });
  await act(async () => { await view.result.current.persistence.loadSessionFromBackend('A'); });
  f.list.mockReturnValueOnce(a.promise);
  let pageA!: Promise<void>; act(() => { pageA = view.result.current.persistence.loadEarlierMessages(); });
  expect(view.result.current.core.isLoadingEarlier).toBe(true);
  f.list.mockResolvedValueOnce({ messages: [], nextCursor: 'b-cursor' });
  await act(async () => { await view.result.current.persistence.loadSessionFromBackend('B'); });
  expect(view.result.current.core.session.id).toBe('B');
  expect(view.result.current.core.isLoadingEarlier).toBe(false);
  f.list.mockReturnValueOnce(b.promise);
  let pageB!: Promise<void>; act(() => { pageB = view.result.current.persistence.loadEarlierMessages(); });
  expect(f.list).toHaveBeenLastCalledWith('B', { limit: 50, before: 'b-cursor' });
  expect(view.result.current.core.isLoadingEarlier).toBe(true);
  await act(async () => { a.resolve({ messages: [], nextCursor: null }); await pageA; });
  expect(view.result.current.core.session.id).toBe('B');
  expect(view.result.current.core.isLoadingEarlier).toBe(true);
  expect(view.result.current.core.hasOlderMessages).toBe(true);
  await act(async () => { b.resolve({ messages: [], nextCursor: 'b-next' }); await pageB; });
  expect(view.result.current.core.isLoadingEarlier).toBe(false);
  f.list.mockResolvedValueOnce({ messages: [], nextCursor: null });
  await act(async () => { await view.result.current.persistence.loadEarlierMessages(); });
  expect(f.list).toHaveBeenLastCalledWith('B', { limit: 50, before: 'b-next' });
  expect(view.result.current.core.hasOlderMessages).toBe(false);
});

it('StrictMode retires its replayed core lease and the renewed lease still sends and owns cleanup', async () => {
  const captures: Array<ReturnType<ReturnType<typeof useChatSessionCore>['captureLifetime']>> = [];
  const releases = [vi.fn(), vi.fn()];
  const view = renderHook(() => {
    const subject = useSubject({ persist: false });
    const { captureLifetime } = subject.core;
    useLayoutEffect(() => {
      const lifetime = captureLifetime();
      const release = releases[captures.length];
      if (!release) throw new Error('Unexpected core mount generation');
      captures.push(lifetime); lifetime.own(release);
    }, [captureLifetime]);
    return subject;
  }, { wrapper: ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode> });
  expect(captures).toHaveLength(2);
  expect(captures[0]?.isCurrent()).toBe(false);
  expect(captures[1]?.isCurrent()).toBe(true);
  expect(releases[0]).toHaveBeenCalledTimes(1); expect(releases[1]).not.toHaveBeenCalled();
  await act(async () => { await view.result.current.send('Renewed current prompt', config); });
  expect(f.exchange).toHaveBeenCalledTimes(1);
  expect(view.result.current.core.session.messages.some((message) => message.content === 'Current reply')).toBe(true);
  view.unmount(); expect(releases[1]).toHaveBeenCalledTimes(1);
  expect(captures[1]?.isCurrent()).toBe(false);
});

it('current workflow heals once and a replaced stream cannot restart retained interrupt work', async () => {
  const view = renderHook(() => useSubject({ persist: false }));
  await act(async () => { await view.result.current.runWorkflowMention(mention); });
  const old = subscriptions[0]; if (!old) throw new Error('Current workflow stream missing');
  act(() => old.options.onTimeout?.('idle'));
  await waitFor(() => expect(subscriptions).toHaveLength(2));
  expect(old.close).toHaveBeenCalledTimes(1); expect(f.poll).toHaveBeenCalledTimes(1);
  expect(f.interrupts).toHaveBeenCalledTimes(1);
  await act(async () => { await old.options.onEvent?.({ eventId: 'retained-event', runId: 'workflow-current', sequence: 1, schemaVersion: 3, timestamp: '2026-11-20T00:00:00Z', type: 'node.suspended', payload: {}, nodeId: 'gate' }); });
  expect(f.interrupts).toHaveBeenCalledTimes(1);
  expect(subscriptions[1]?.close).not.toHaveBeenCalled();
  view.unmount(); expect(subscriptions[1]?.close).toHaveBeenCalledTimes(1);
});

it('closing a current workflow subscription retires its actual retry wait while the core remains current', async () => {
  vi.useFakeTimers();
  try {
    const view = renderHook(() => useSubject({ persist: false }));
    await act(async () => { await view.result.current.runWorkflowMention(mention); });
    const stream = subscriptions[0]; if (!stream) throw new Error('Current workflow stream missing');
    let retry: void | Promise<void> = undefined;
    await act(async () => { retry = stream.options.onEvent?.({ eventId: 'suspend', runId: 'workflow-current', sequence: 1, schemaVersion: 3, timestamp: '2026-11-20T00:00:00Z', type: 'node.suspended', payload: {}, nodeId: 'gate' }); await Promise.resolve(); });
    expect(vi.getTimerCount()).toBe(1);
    act(() => view.result.current.core.closeAllWorkflowSubs());
    expect(vi.getTimerCount()).toBe(0); expect(view.result.current.core.captureLifetime().isCurrent()).toBe(true);
    await act(async () => { await retry; });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(f.interrupts).toHaveBeenCalledTimes(1);
    expect(stream.close).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

const terminalCases = [
  { type: 'run.failed', payload: { error: { code: 'controlled_failure', message: 'Controlled current failure' } },
    expected: { status: 'failed', error: { code: 'controlled_failure', message: 'Controlled current failure' } }, polls: 0 },
  { type: 'run.cancelled', payload: {}, expected: { status: 'cancelled' }, polls: 0 },
  { type: 'run.completed', payload: { outputs: { result: 'Current complete' } },
    expected: { status: 'completed', outputs: { result: 'Current complete' } }, polls: 1 },
] as const;
const terminalEvent = (type: string, payload: unknown): RunEventDoc => ({ eventId: 'terminal-event', runId: 'workflow-current',
  sequence: 1, schemaVersion: 3, timestamp: '2026-11-20T00:00:00Z', type, payload });

function expectAppendedWorkflowPair(session: ChatSession) {
  expect(session.messages).toHaveLength(2);
  const user = session.messages.find((row) => row.role === 'user');
  const workflow = session.messages.find((row) => row.role === 'workflow_run' && row.workflowRun?.runId === 'workflow-current');
  if (!user || !workflow) throw new Error('Actual user/workflow pair was not established');
  expect(user.id).not.toBe(workflow.id);
  expect(f.append).toHaveBeenCalledTimes(2);
  expect(f.append).toHaveBeenCalledWith(session.id, expect.objectContaining({ messageId: user.id, role: 'user', content: expect.any(String) }), expect.any(Function));
  expect(f.append).toHaveBeenCalledWith(session.id, expect.objectContaining({ messageId: workflow.id, role: 'workflow_run', content: expect.any(String) }), expect.any(Function));
  return workflow;
}

async function mountedObservedWorkflow(applied: () => void) {
  const view = renderHook(() => useObservedWorkflows(applied));
  await act(async () => { await view.result.current.runWorkflowMention(mention); });
  await waitFor(() => { expectAppendedWorkflowPair(view.result.current.core.session); });
  const message = expectAppendedWorkflowPair(view.result.current.core.session);
  const stream = subscriptions[0];
  if (!stream) throw new Error('Actual current workflow stream was not established');
  act(() => view.result.current.core.setSession((state) => ({ ...state, messages: state.messages.map((row) => row.id === message.id
    ? { ...row, activeInterrupts: [{ interruptId: 'current-gate', nodeId: 'gate', kind: 'approval', data: {}, createdAt: '2026-11-20T00:00:00Z' }] }
    : row) })));
  expect(view.result.current.core.session.messages.find((row) => row.id === message.id)?.activeInterrupts).toHaveLength(1);
  return { view, messageId: message.id, sessionId: view.result.current.core.session.id, stream };
}

it.each(terminalCases)('queued current $type persists after its own stream closes even when final polling fails', async (terminal) => {
  const applied = vi.fn(), { view, messageId, sessionId, stream } = await mountedObservedWorkflow(applied);
  applied.mockClear(); f.append.mockClear(); f.update.mockClear();
  f.poll.mockRejectedValue(new Error('Controlled final poll failure'));
  let eventWork: void | Promise<void> = undefined;
  act(() => {
    // The first real setter makes subsequent workflow updaters queue in this
    // batch. The observer below proves none ran before the stream closed.
    view.result.current.core.setSession((state) => ({ ...state, title: 'Queued current terminal' }));
    eventWork = stream.options.onEvent?.(terminalEvent(terminal.type, terminal.payload));
    expect(stream.close).toHaveBeenCalledTimes(1);
    expect(applied).not.toHaveBeenCalled();
    expect(f.update).not.toHaveBeenCalled();
  });
  await act(async () => { await eventWork; });
  await waitFor(() => expect(f.update).toHaveBeenCalledTimes(1));
  expect(applied).toHaveBeenCalled();
  expect(view.result.current.core.captureLifetime().isCurrent()).toBe(true);
  expect(f.update).toHaveBeenCalledWith(sessionId, messageId, expect.objectContaining({ content: expect.any(String) }), expect.any(Function));
  const durable = JSON.parse(f.update.mock.calls[0]?.[2]?.content ?? 'null');
  expect(durable).toEqual(expect.objectContaining({ activeInterrupts: [], workflowRun: expect.objectContaining(terminal.expected) }));
  expect(view.result.current.core.session.messages.find((row) => row.id === messageId))
    .toEqual(expect.objectContaining({ activeInterrupts: [], workflowRun: expect.objectContaining(terminal.expected) }));
  expect(f.append).not.toHaveBeenCalled(); expect(f.poll).toHaveBeenCalledTimes(terminal.polls);
  expect(f.interrupts).not.toHaveBeenCalled(); expect(stream.close).toHaveBeenCalledTimes(1);
});

it.each(terminalCases)('core retirement before queued $type drains refuses its save and retained A cannot affect current B', async (terminal) => {
  const applied = vi.fn(), { view, messageId, sessionId, stream } = await mountedObservedWorkflow(applied);
  const capturedA = view.result.current.core.captureLifetime();
  applied.mockClear(); f.append.mockClear(); f.update.mockClear();
  f.poll.mockRejectedValue(new Error('Controlled final poll failure'));
  let eventWork: void | Promise<void> = undefined;
  act(() => {
    view.result.current.core.setSession((state) => ({ ...state, title: 'Queued retired terminal' }));
    eventWork = stream.options.onEvent?.(terminalEvent(terminal.type, terminal.payload));
    expect(stream.close).toHaveBeenCalledTimes(1); expect(applied).not.toHaveBeenCalled();
    // The actual session transition retires the core epoch before React drains
    // the old terminal and snapshot updaters. No production reset seam is added.
    view.result.current.persistence.reset();
    expect(capturedA.isCurrent()).toBe(false);
  });
  await act(async () => { await eventWork; });
  expect(applied).not.toHaveBeenCalled(); expect(f.update).not.toHaveBeenCalled(); expect(f.append).not.toHaveBeenCalled();
  expect(view.result.current.core.session.id).not.toBe(sessionId);
  expect(view.result.current.core.session.messages).toEqual([]);
  await act(async () => { await view.result.current.runWorkflowMention(mention); });
  await waitFor(() => { expectAppendedWorkflowPair(view.result.current.core.session); });
  const bMessage = expectAppendedWorkflowPair(view.result.current.core.session);
  const bStream = subscriptions[1], bSessionId = view.result.current.core.session.id;
  if (!bStream) throw new Error('Renewed current B workflow stream missing');
  expect(bSessionId).not.toBe(sessionId); expect(bMessage.id).not.toBe(messageId);
  expect(view.result.current.core.captureLifetime().isCurrent()).toBe(true);
  applied.mockClear(); f.create.mockClear(); f.append.mockClear(); f.update.mockClear();
  await act(async () => {
    await stream.options.onEvent?.(terminalEvent(terminal.type, terminal.payload));
    await stream.options.onEvent?.(terminalEvent('node.suspended', { nodeId: 'gate' }));
  });
  expect(applied).not.toHaveBeenCalled(); expect(f.create).not.toHaveBeenCalled(); expect(f.append).not.toHaveBeenCalled(); expect(f.update).not.toHaveBeenCalled();
  expect(f.poll).toHaveBeenCalledTimes(terminal.polls); expect(f.interrupts).not.toHaveBeenCalled();
  expect(stream.close).toHaveBeenCalledTimes(1); expect(bStream.close).not.toHaveBeenCalled();
  expect(view.result.current.core.session.id).toBe(bSessionId);
  expect(view.result.current.core.session.messages.some((row) => row.workflowRun?.runId === 'workflow-current' && row.workflowRun.status === 'running')).toBe(true);
  view.unmount(); expect(bStream.close).toHaveBeenCalledTimes(1);
});
