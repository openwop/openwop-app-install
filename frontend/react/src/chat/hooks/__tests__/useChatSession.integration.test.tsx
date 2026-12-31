import { StrictMode, useEffect, useRef } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { WopError, type RunEventDoc } from '@openwop/openwop';
import type { BYOKActiveConfig } from '../../../byok/lib/useBYOKConfig.js';

/**
 * Integration harness for useChatSession's run lifecycle (frontend
 * enterprise-review chat decomposition). It mocks the dispatch + SSE clients
 * (createRun / subscribeToRun / write-through), drives RunEventDoc events
 * through the captured onEvent, and asserts on the resulting session state.
 *
 * This is the prerequisite that makes the SSE `runSubscription` safe to extract
 * later: the send → subscribe → stream → finalize / cancel path is now pinned
 * by tests before any refactor touches it.
 */

// --- captured SSE handler + dispatch mocks -------------------------------
interface SubOpts {
  onEvent: (ev: RunEventDoc) => void | Promise<void>;
  onTimeout?: (kind: 'idle' | 'absolute') => void;
  onError?: (err: Event) => void;
}
interface Captured extends SubOpts { runId: string; sub: { close: () => void } }
let captured: Captured | null = null;
let subscribeCount = 0;
const closeSpy = vi.fn();

vi.mock('../../../client/streamsClient.js', () => ({
  subscribeToRun: (runId: string, opts: SubOpts) => {
    subscribeCount += 1;
    // Distinct object per call so the hook's identity guard (only the live
    // registration self-heals) can tell re-subscriptions apart.
    const sub = { close: vi.fn(() => closeSpy()) };
    captured = {
      runId, onEvent: opts.onEvent, sub,
      ...(opts.onTimeout ? { onTimeout: opts.onTimeout } : {}),
      ...(opts.onError ? { onError: opts.onError } : {}),
    };
    return sub;
  },
}));
vi.mock('../../../client/runsClient.js', () => ({
  createRun: vi.fn(() => Promise.resolve({ runId: 'run-1', status: 'running', eventsUrl: '/v1/runs/run-1/events' })),
  cancelRun: vi.fn(() => Promise.resolve()),
  getRun: vi.fn(() => Promise.resolve({ status: 'running' })),
  // The reconcile backfill (workflowRunSubscription) re-polls the log on
  // interrupt.resolved / run.completed. Empty log → a no-op union.
  pollEvents: vi.fn(() => Promise.resolve({ events: [], runId: 'run-1', lastSequence: seq, status: 'running', isTerminal: true })),
  getSdkClient: vi.fn(),
}));
// ADR 0712 — the mention lane reads the declared run inputs and, for a declared
// credentialRef, the chat's durable BYOK binding. Default: the contract read FAILS
// (the degrade path every other test here has always exercised).
vi.mock('../../../workflows/workflowsClient.js', async (orig) => ({
  ...(await orig<typeof import('../../../workflows/workflowsClient.js')>()),
  getWorkflowRunInputs: vi.fn(() => Promise.reject(new Error('no stored definition'))),
}));
vi.mock('../../../byok/lib/byokClient.js', async (orig) => ({
  ...(await orig<typeof import('../../../byok/lib/byokClient.js')>()),
  getActiveConfig: vi.fn(),
}));
// ADR 0764 (CHATWF-1) — the server copy of a builder workflow + the register seam,
// so a `wf_` mention with NO local copy can be driven and the (absent) register
// observed. Default: the server has nothing.
const { loadWorkflowMock, registerWorkflowMock, fetchRegisteredWorkflowMock } = vi.hoisted(() => ({
  loadWorkflowMock: vi.fn(() => Promise.resolve(null as unknown)),
  registerWorkflowMock: vi.fn(() => Promise.resolve()),
  fetchRegisteredWorkflowMock: vi.fn(() => Promise.resolve(null)),
}));
vi.mock('../../../builder/persistence/backendStore.js', async (orig) => ({
  ...(await orig<typeof import('../../../builder/persistence/backendStore.js')>()),
  loadWorkflow: loadWorkflowMock,
}));
vi.mock('../../../builder/persistence/registerClient.js', async (orig) => ({
  ...(await orig<typeof import('../../../builder/persistence/registerClient.js')>()),
  registerWorkflow: registerWorkflowMock,
  fetchRegisteredWorkflow: fetchRegisteredWorkflowMock,
}));
vi.mock('../../../client/interruptsClient.js', () => ({
  listOpenInterrupts: vi.fn(() => Promise.resolve([])),
  resolveByRun: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../../client/chatSessionsClient.js', () => ({
  createChatSession: vi.fn(() => Promise.resolve()),
  appendChatMessage: vi.fn(() => Promise.resolve()),
  listChatSessionMessages: vi.fn(() => Promise.resolve([])),
  listChatSessionMessagesPage: vi.fn(() => Promise.resolve({ messages: [], nextCursor: null })),
  setConversationRun: vi.fn(() => Promise.resolve()),
  updateChatMessage: vi.fn(() => Promise.resolve()),
  getSessionFeedback: vi.fn(() => Promise.resolve({})),
}));

// ADR 0067 Phase 6: the conversation transport is the SOLE chat path. Stub the
// network seam (open / exchange / tail) but keep the real pure mappers
// (turnsToBubbles, streamDeltaFromEvent, …) so the hook's wire-reconstruction is
// exercised, not mocked away.
// `vi.hoisted` so the factory below (hoisted above imports) can reference these
// eagerly as property values — a plain `const` would not be initialized yet.
type Transport = typeof import('../../conversationTransport.js');
const { openConversationSessionMock, sendConversationTurnMock, fetchTurnsMock } = vi.hoisted(() => ({
  openConversationSessionMock: vi.fn<Transport['openConversationSession']>(() => Promise.resolve({ runId: 'conv-run-1', nodeId: 'gate' })),
  sendConversationTurnMock: vi.fn<Transport['sendConversationTurn']>(() => Promise.resolve({ turns: [], lastSeq: 1 })),
  fetchTurnsMock: vi.fn<Transport['fetchTurns']>(() => Promise.resolve({ turns: [], lastSeq: 0 })),
}));
vi.mock('../../conversationTransport.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../conversationTransport.js')>();
  return {
    ...actual,
    openConversationSession: openConversationSessionMock,
    sendConversationTurn: sendConversationTurnMock,
    fetchTurns: fetchTurnsMock,
  };
});

import { useChatSession } from '../useChatSession.js';
import { fireAuthChanged } from '../../../client/config.js';
import { createRun, cancelRun, pollEvents } from '../../../client/runsClient.js';
import { getWorkflowRunInputs } from '../../../workflows/workflowsClient.js';
import { stageSlashInputs, takeStagedSlashInputs } from '../../lib/slashInputs.js';
import { getActiveConfig } from '../../../byok/lib/byokClient.js';
import { listOpenInterrupts, resolveByRun } from '../../../client/interruptsClient.js';
import { createChatSession, appendChatMessage, listChatSessionMessagesPage, updateChatMessage, getSessionFeedback, setConversationRun } from '../../../client/chatSessionsClient.js';
// appendChatMessage's options are { signal, check } (ADR 0327) or a bare check (ADR 1149): read the signal only from the object form.
const appendSignal = (o: Parameters<typeof appendChatMessage>[2]): AbortSignal | undefined => (typeof o === 'object' ? o.signal : undefined);

const CONFIG: BYOKActiveConfig = { provider: 'demo', model: 'demo-model', credentialRef: 'managed:demo' };

let seq = 0;
/** One stored event of a conversation run. */
const logged = (sequence: number, type: string, payload: Record<string, unknown>): RunEventDoc => ({
  eventId: `e-${sequence}`, runId: 'conv-run-1', nodeId: 'gate', type, payload, sequence, timestamp: '2026-01-01T00:00:00Z', schemaVersion: 3,
}) as RunEventDoc;
/** Answer `pollEvents` from `log`, at most 100 events a read whatever was asked: short
 *  logs then still take several reads. */
const serveLog = (log: readonly RunEventDoc[]): void => {
  vi.mocked(pollEvents).mockImplementation(async (runId, after = 0) => ({
    runId, events: log.filter((e) => e.sequence > after).slice(0, 100), lastSequence: log[log.length - 1]?.sequence ?? -1, status: 'waiting-input', isTerminal: false,
  }));
};
/** ADR 1149 — chat client calls carry an optional trailing work-retirement check;
 *  assert the leading arguments exactly, then pin that trailing slot's shape on every
 *  matching call: absent, a bare check function, or (appendChatMessage, ADR 0327)
 *  `{ signal?, check? }` with check a function and signal an AbortSignal when present. */
function expectCalledWithPrefix(fn: { mock: { calls: unknown[][] } }, ...args: unknown[]) {
  expect(fn.mock.calls.map(call => call.slice(0, args.length))).toContainEqual(args);
  const leads = (call: unknown[]) => { try { expect(call.slice(0, args.length)).toEqual(args); return true; } catch { return false; } };
  for (const call of fn.mock.calls.filter(leads)) {
    const rest = call.slice(args.length);
    expect(rest.length, 'at most one trailing slot after the leading arguments').toBeLessThanOrEqual(1);
    const slot = rest[0];
    if (slot === undefined || typeof slot === 'function') continue;
    expect(slot, 'trailing slot is a check function, absent, or an options object').toBeTypeOf('object');
    const { check, signal } = slot as { check?: unknown; signal?: unknown };
    expect(check === undefined || typeof check === 'function', 'options.check is a function when present').toBe(true);
    expect(signal === undefined || signal instanceof AbortSignal, 'options.signal is an AbortSignal when present').toBe(true);
  }
}

function evt(type: string, payload: unknown): RunEventDoc {
  seq += 1;
  return { eventId: `e${seq}`, runId: 'run-1', type, payload, timestamp: '2026-01-01T00:00:00Z', sequence: seq, schemaVersion: 3 };
}

beforeEach(() => {
  localStorage.clear();
  captured = null;
  subscribeCount = 0;
  seq = 0;
  closeSpy.mockClear();
  // Order independence (verified under --sequence.shuffle): mockClear keeps any
  // unconsumed `mockResolvedValueOnce` queued by an earlier case, which then
  // answers a LATER case's call. Reset every per-case-overridden mock to its
  // default instead, and drain any staged slash inputs.
  takeStagedSlashInputs('');
  vi.mocked(pollEvents).mockReset();
  vi.mocked(pollEvents).mockResolvedValue({ events: [], runId: 'run-1', lastSequence: seq, status: 'running', isTerminal: true });
  vi.mocked(createRun).mockReset();
  vi.mocked(createRun).mockResolvedValue({ runId: 'run-1', status: 'running', eventsUrl: '/v1/runs/run-1/events' });
  vi.mocked(cancelRun).mockReset();
  vi.mocked(cancelRun).mockResolvedValue(undefined);
  vi.mocked(getWorkflowRunInputs).mockReset();
  vi.mocked(getWorkflowRunInputs).mockRejectedValue(new Error('no stored definition'));
  vi.mocked(getActiveConfig).mockReset();
  vi.mocked(listOpenInterrupts).mockReset();
  vi.mocked(listOpenInterrupts).mockResolvedValue([]);
  vi.mocked(listChatSessionMessagesPage).mockReset();
  vi.mocked(listChatSessionMessagesPage).mockResolvedValue({ messages: [], nextCursor: null });
  vi.mocked(getSessionFeedback).mockReset();
  vi.mocked(getSessionFeedback).mockResolvedValue({});
  vi.mocked(updateChatMessage).mockReset();
  vi.mocked(updateChatMessage).mockResolvedValue(undefined);
  loadWorkflowMock.mockReset();
  loadWorkflowMock.mockResolvedValue(null);
  registerWorkflowMock.mockClear();
  fetchRegisteredWorkflowMock.mockClear();
  openConversationSessionMock.mockReset();
  openConversationSessionMock.mockResolvedValue({ runId: 'conv-run-1', nodeId: 'gate' });
  sendConversationTurnMock.mockReset();
  // Default = a realistic SYNCHRONOUS exchange: the reply's authoritative agent
  // turn is on the wire. The hook now classifies sync-vs-async by the presence of
  // a new agent turn (not `lastSeq > cursor`), so an exchange MUST carry its agent
  // turn to take the synchronous reconcile path; an empty-turns result is the
  // async-ack case and waits for the SSE settle signal.
  sendConversationTurnMock.mockResolvedValue({
    turns: [
      { messageId: 'c:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'hi', ts: 0 },
      { messageId: 'c:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'ok', ts: 0 },
    ],
    lastSeq: 2,
  });
  fetchTurnsMock.mockReset();
  fetchTurnsMock.mockResolvedValue({ turns: [], lastSeq: 0 });
  vi.mocked(createChatSession).mockClear();
  vi.mocked(appendChatMessage).mockReset();
  vi.mocked(setConversationRun).mockReset();
  vi.mocked(setConversationRun).mockResolvedValue(undefined);
});

describe('useChatSession conversation send lifecycle (integration)', () => {
  // ADR 0067 Phase 6: send() is the conversation primitive only. The per-turn
  // `openwop-app.chat.turn` send + SSE lifecycle was retired; its hook-level
  // coverage is replaced by these conversation-path tests. (The createRun + SSE
  // run machinery is still pinned by the `workflow_run lifecycle` block below,
  // which the unchanged @mention path exercises.)
  it('send() opens a conversation lazily and exchanges the turn', async () => {
    // Each exchange must carry its authoritative agent turn (with a DISTINCT
    // messageId per send) so both stay on the synchronous reconcile path — an
    // exchange with no new agent turn triggers the async settle-wait, which has no
    // stream signal in this harness.
    sendConversationTurnMock
      .mockResolvedValueOnce({ turns: [
        { messageId: 'c:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'hello', ts: 0 },
        { messageId: 'c:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'hi', ts: 0 },
      ], lastSeq: 2 })
      .mockResolvedValueOnce({ turns: [
        { messageId: 'c:3:user', role: 'user', turnIndex: 3, from: 'user', content: 'again', ts: 0 },
        { messageId: 'c:4:agent', role: 'agent', turnIndex: 4, from: 'assistant', content: 'sure', ts: 0 },
      ], lastSeq: 4 });
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.send('hello', CONFIG); });

    // Lazy-opened ONE conversation run, persisted its id, and exchanged once.
    expect(openConversationSessionMock).toHaveBeenCalledOnce();
    expect(sendConversationTurnMock).toHaveBeenCalledOnce();
    expect(result.current.session.conversationRunId).toBe('conv-run-1');
    expect(result.current.isSending).toBe(false);

    // A SECOND send reuses the open run (no re-open).
    await act(async () => { await result.current.send('again', CONFIG); });
    expect(openConversationSessionMock).toHaveBeenCalledOnce();
    expect(sendConversationTurnMock).toHaveBeenCalledTimes(2);
  });

  // ADR 1001 R12 — the exchange claim answers an in-flight duplicate (a double
  // send or retry under the same exchangeKey) with 409 `conflict`. The run is
  // alive, so the binding must survive and the next send reuses the run; only a
  // run-terminal code (here `interrupt_already_resolved`) drops it.
  it('a 409 openwop-app.conflict on send KEEPS the conversation run; a dead-run 409 drops it (R12)', async () => {
    sendConversationTurnMock.mockRejectedValueOnce(new WopError(409, '', { error: 'openwop-app.conflict', message: 'an exchange with this key is already in progress' }, undefined));
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.send('hello', CONFIG); });
    expect(result.current.session.conversationRunId, 'the live run stays bound').toBe('conv-run-1');
    await act(async () => { await result.current.send('again', CONFIG); });
    expect(openConversationSessionMock, 'the next send reuses the run, no re-open').toHaveBeenCalledOnce();

    sendConversationTurnMock.mockRejectedValueOnce(new WopError(409, '', { error: 'interrupt_already_resolved', message: 'conversation run is completed; the gate is closed' }, undefined));
    await act(async () => { await result.current.send('third', CONFIG); });
    expect(result.current.session.conversationRunId, 'a dead run is dropped').toBeUndefined();
  });

  // R12 defense in depth: with no wire code, the message regex is the fallback.
  // A 409 is a refusal against a live run, so even a codeless 409 whose message
  // says "resolved" keeps the binding; a codeless non-409 still tears down.
  it('a CODELESS 409 whose message says "resolved" keeps the conversation run; a codeless 410 drops it (R12)', async () => {
    // An older server's envelope with a message and no `error` code, as parsed off the wire.
    const codeless = (message: string) => JSON.parse(JSON.stringify({ message }));
    sendConversationTurnMock.mockRejectedValueOnce(new WopError(409, '', codeless('interrupt already resolved'), undefined));
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.send('hello', CONFIG); });
    expect(result.current.session.conversationRunId, 'a codeless 409 never tears down').toBe('conv-run-1');

    sendConversationTurnMock.mockRejectedValueOnce(new WopError(410, '', codeless('interrupt gone'), undefined));
    await act(async () => { await result.current.send('again', CONFIG); });
    expect(result.current.session.conversationRunId, 'the codeless fallback still fires off a 409').toBeUndefined();
  });

  it('rebuilds the thread from the wire turns the exchange returns', async () => {
    sendConversationTurnMock.mockResolvedValueOnce({
      turns: [
        { messageId: 'c:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'hi', ts: 0 },
        { messageId: 'c:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'hello back', ts: 0 },
      ],
      lastSeq: 2,
    });
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.send('hi', CONFIG); });

    const msgs = result.current.session.messages;
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(msgs.find((m) => m.role === 'assistant')?.content).toBe('hello back');
    expect(result.current.isSending).toBe(false);
  });

  it('an async exchange whose event stream FAILS still settles by polling (SSE cap 429 — no hang on "Thinking…")', async () => {
    // Async ack: the POST carries no agent turn, so the hook waits on the settle
    // signal. The stream then errors (prod 2026-10-09: every run SSE 429'd at the
    // per-tenant cap), so the signal can only arrive through the poll fallback.
    // Without it this send waits ASYNC_SETTLE_TIMEOUT_MS (180 s) and the test times out.
    sendConversationTurnMock.mockResolvedValueOnce({
      turns: [{ messageId: 'c:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'hi', ts: 0 }],
      lastSeq: 1,
    });
    vi.mocked(pollEvents).mockResolvedValue({
      events: [{ eventId: 'e-poll-3', runId: 'conv-run-1', type: 'conversation.exchanged', payload: { turn: { role: 'agent' } }, timestamp: '2026-01-01T00:00:00Z', sequence: 3, schemaVersion: 3 }],
      runId: 'conv-run-1', lastSequence: 3, status: 'running', isTerminal: false,
    });
    fetchTurnsMock.mockResolvedValueOnce({
      turns: [
        { messageId: 'c:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'hi', ts: 0 },
        { messageId: 'c:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'polled reply', ts: 0 },
      ],
      lastSeq: 3,
    });
    const { result } = renderHook(() => useChatSession());
    await act(async () => {
      const sending = result.current.send('hi', CONFIG);
      await vi.waitFor(() => expect(captured?.runId).toBe('conv-run-1'));
      captured!.onError?.(new Event('error'));
      await sending;
    });
    expect(vi.mocked(pollEvents)).toHaveBeenCalledWith('conv-run-1', 0);
    expect(result.current.session.messages.find((m) => m.role === 'assistant')?.content).toBe('polled reply');
    expect(result.current.isSending).toBe(false);
  });

  it('ISS-066 (casavoga #887): a stream that ends on its idle timer still settles the turn, with the typed error', async () => {
    // MEASURED casavoga prod 148d022cf1, run ca0ae3e3: Google took ~54 s to answer 503,
    // so 58 s passed between two run events. The stream's 30 s idle timer ended it
    // with no error, nothing polled, and "Thinking..." ran the 180 s settle wait into
    // "The reply timed out", although the server had logged the typed error at once.
    // Red without the onTimeout fallback: this send waits the full 180 s.
    sendConversationTurnMock.mockResolvedValueOnce({
      turns: [{ messageId: 'c:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'hi', ts: 0 }],
      lastSeq: 1,
    });
    vi.mocked(pollEvents).mockResolvedValue({
      events: [{
        eventId: 'e-poll-6', runId: 'conv-run-1', type: 'openwop-app.ai.message-error',
        payload: { conversationId: 'c', turnIndex: 1, code: 'internal_error', message: 'Agent tool turn failed: Provider 5xx. (google/gemini-3.8-flash)', modelsCalled: ['google/gemini-3.8-flash'] },
        timestamp: '2026-01-01T00:00:00Z', sequence: 6, schemaVersion: 3,
      }],
      runId: 'conv-run-1', lastSequence: 6, status: 'waiting-input', isTerminal: false,
    });
    const { result } = renderHook(() => useChatSession());
    await act(async () => {
      const sending = result.current.send('hi', CONFIG);
      await vi.waitFor(() => expect(captured?.runId).toBe('conv-run-1'));
      captured!.onTimeout?.('idle');
      await sending;
    });
    expect(vi.mocked(pollEvents)).toHaveBeenCalledWith('conv-run-1', 0);
    const err = result.current.session.messages.find((m) => m.meta?.error);
    expect(err?.meta?.error?.code).toBe('internal_error');
    expect(err?.meta?.error?.message).toContain('Provider 5xx');
    expect(err?.meta?.error?.modelsCalled).toEqual(['google/gemini-3.8-flash']);
    expect(result.current.isSending).toBe(false);
  });

  // ADR 1238 D4 — prod 2026-12-09: a turn whose stream stayed open but never
  // delivered a terminal event. At the settle timeout the hook now reads the
  // run's events once and shows the typed failure it finds (here the server's
  // deadline), with its reason, instead of a generic timeout.
  it('ADR 1238: at the settle timeout the run events are read once and the typed deadline failure is shown', async () => {
    vi.useFakeTimers();
    try {
      sendConversationTurnMock.mockResolvedValueOnce({
        turns: [{ messageId: 'c:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'hi', ts: 0 }],
        lastSeq: 1,
      });
      vi.mocked(pollEvents).mockResolvedValue({
        events: [{
          eventId: 'e-deadline', runId: 'conv-run-1', type: 'openwop-app.ai.message-error',
          payload: { conversationId: 'c', turnIndex: 1, code: 'internal_error', message: 'The reply did not finish within 170 s.', reason: 'turn_deadline_exceeded' },
          timestamp: '2026-01-01T00:00:00Z', sequence: 7, schemaVersion: 3,
        }],
        runId: 'conv-run-1', lastSequence: 7, status: 'waiting-input', isTerminal: false,
      });
      const { result } = renderHook(() => useChatSession());
      await act(async () => {
        const sending = result.current.send('hi', CONFIG);
        await vi.waitFor(() => expect(captured?.runId).toBe('conv-run-1'));
        expect(vi.mocked(pollEvents)).not.toHaveBeenCalled(); // stream alive: no fallback poll yet
        await vi.advanceTimersByTimeAsync(180_000);
        await sending;
      });
      expect(vi.mocked(pollEvents)).toHaveBeenCalledWith('conv-run-1', 0, 1000);
      const err = result.current.session.messages.find((m) => m.meta?.error);
      expect(err?.meta?.error).toMatchObject({ code: 'internal_error', reason: 'turn_deadline_exceeded' });
      expect(result.current.isSending).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('ADR 1238: at the settle timeout a failure past the first page of the turn\'s events is still found', async () => {
    vi.useFakeTimers();
    try {
      sendConversationTurnMock.mockResolvedValueOnce({ turns: [], lastSeq: 0 });
      serveLog([
        ...Array.from({ length: 119 }, (_, i) => logged(i + 1, 'output.chunk', { chunk: 'x' })),
        logged(120, 'openwop-app.ai.message-error', { turnIndex: 1, code: 'internal_error', message: 'the late failure', reason: 'turn_deadline_exceeded' }),
      ]);
      const { result } = renderHook(() => useChatSession());
      await act(async () => {
        const sending = result.current.send('hi', CONFIG);
        await vi.advanceTimersByTimeAsync(181_000);
        await sending;
      });
      expect(result.current.session.messages.find((m) => m.meta?.error)?.meta?.error?.message).toBe('the late failure');
    } finally { vi.useRealTimers(); }
  });

  it('ADR 1238: at the settle timeout a failure already read is shown even when a later page fails', async () => {
    vi.useFakeTimers();
    try {
      sendConversationTurnMock.mockResolvedValueOnce({ turns: [], lastSeq: 0 });
      vi.mocked(pollEvents)
        .mockResolvedValueOnce({
          runId: 'conv-run-1', events: [logged(5, 'openwop-app.ai.message-error', { turnIndex: 1, code: 'internal_error', message: 'the read failure' })], lastSequence: 200, status: 'waiting-input', isTerminal: false,
        })
        .mockRejectedValue(new Error('network'));
      const { result } = renderHook(() => useChatSession());
      await act(async () => {
        const sending = result.current.send('hi', CONFIG);
        await vi.advanceTimersByTimeAsync(181_000);
        await sending;
      });
      expect(pollEvents).toHaveBeenCalledTimes(2);
      expect(result.current.session.messages.find((m) => m.meta?.error)?.meta?.error?.message).toBe('the read failure');
    } finally { vi.useRealTimers(); }
  });

  it('ADR 1238: a timeout with no event on the log is a TYPED reply_timed_out error', async () => {
    vi.useFakeTimers();
    try {
      sendConversationTurnMock.mockResolvedValueOnce({
        turns: [{ messageId: 'c:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'hi', ts: 0 }],
        lastSeq: 1,
      });
      fetchTurnsMock.mockResolvedValueOnce({ turns: [], lastSeq: 0 });
      const { result } = renderHook(() => useChatSession());
      await act(async () => {
        const sending = result.current.send('hi', CONFIG);
        await vi.waitFor(() => expect(captured?.runId).toBe('conv-run-1'));
        await vi.advanceTimersByTimeAsync(180_000);
        await sending;
      });
      const err = result.current.session.messages.find((m) => m.meta?.error);
      expect(err?.meta?.error?.code).toBe('reply_timed_out');
      expect(result.current.isSending).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  // ADR 1238 D5 — Stop used to do nothing during a chat turn (the hook returned
  // early: no workflow run id), so "Thinking…" could only be waited out.
  it('ADR 1238: Stop during an async chat turn ends the wait and marks the reply stopped', async () => {
    sendConversationTurnMock.mockResolvedValueOnce({
      turns: [{ messageId: 'c:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'hi', ts: 0 }],
      lastSeq: 1,
    });
    const { result } = renderHook(() => useChatSession());
    await act(async () => {
      const sending = result.current.send('hi', CONFIG);
      await vi.waitFor(() => expect(captured?.runId).toBe('conv-run-1'));
      await vi.waitFor(() => expect(sendConversationTurnMock).toHaveBeenCalledTimes(1));
      await result.current.cancel();
      await sending;
    });
    const stoppedMsg = result.current.session.messages.find((m) => m.role === 'assistant');
    expect(stoppedMsg?.meta?.error?.code).toBe('cancelled');
    expect(stoppedMsg?.isStreaming).toBe(false);
    expect(result.current.isSending).toBe(false);
    // Stop ends the CLIENT wait; it never cancels the long-lived conversation run.
    expect(vi.mocked(cancelRun)).not.toHaveBeenCalled();
  });

  it('persists conversation turns to the durable store so a later open restores them (blank-history regression)', async () => {
    // Without this the conversation primitive lived only in the run event log +
    // localStorage; reopening a past chat from the rail (loadSessionFromBackend,
    // which reads the chat-message store) showed BLANK history.
    sendConversationTurnMock.mockResolvedValueOnce({
      turns: [
        { messageId: 'c:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'hi', ts: 0 },
        { messageId: 'c:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'hello back', ts: 0 },
      ],
      lastSeq: 2,
    });
    const { result } = renderHook(() => useChatSession());
    await act(async () => {
      await result.current.send('hi', CONFIG);
      // The persist runs in a detached async loop (sequential createSession +
      // appends); drain the macrotask queue so both writes land before asserting.
      await new Promise((r) => setTimeout(r, 0));
    });

    // Both turns are written to the durable store with a colon-sanitized id
    // (the wire `c:1:user` fails the store's `/^[A-Za-z0-9_-]{1,64}$/` pattern).
    const appended = vi.mocked(appendChatMessage).mock.calls.map((c) => c[1]);
    expect(appended.map((a) => a.messageId)).toEqual(['c_1_user', 'c_2_agent']);
    expect(appended.map((a) => a.role)).toEqual(['user', 'assistant']);
    // Unified id scheme: the LIVE message ids are the SAME canonical (sanitized)
    // ids as the persisted rows — not the wire `c:1:user` form — so feedback /
    // regenerate / reopen all key on one value (no per-path id duality, no flip).
    expect(result.current.session.messages.map((m) => m.id)).toEqual(['c_1_user', 'c_2_agent']);
  });

  it('refreshNewestMessages MERGES without teardown: streaming rows untouched, order preserved, new rows appended (GRADE-D1)', async () => {
    const { result } = renderHook(() => useChatSession());
    // Seed a live thread: one settled + one STREAMING bubble (a typed turn in flight).
    await act(async () => {
      result.current.upsertTranscriptTurn('settled turn', 'user', 's1:u0', true);
      result.current.upsertTranscriptTurn('still streaming', 'assistant', 's1:a0', false);
      await new Promise((r) => setTimeout(r, 0));
    });
    const sessionId = result.current.session.id;
    const before = result.current.session.messages.map((m) => m.id);
    // The store returns the settled row + a NEW server-persisted voice turn.
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({
      messages: [
        { sessionId: sessionId, meta: null, messageId: 'voice-tx_s1_u0', role: 'user', content: JSON.stringify({ role: 'user', content: 'settled turn' }), createdAt: '2026-01-01T00:00:01Z' },
        { sessionId: sessionId, meta: null, messageId: 'srv-new-1', role: 'assistant', content: JSON.stringify({ role: 'assistant', content: 'server-side voice reply' }), createdAt: '2026-01-01T00:00:02Z' },
        // The STORE already holds a (stale) settled copy of the streaming bubble's id:
        // only the isStreaming guard keeps it from overwriting the live text.
        { sessionId: sessionId, meta: null, messageId: 'voice-tx_s1_a0', role: 'assistant', content: JSON.stringify({ role: 'assistant', content: 'stale server copy' }), createdAt: '2026-01-01T00:00:01Z' },
      ],
      nextCursor: null,
    });
    await act(async () => { await result.current.refreshNewestMessages(sessionId); });
    const after = result.current.session.messages;
    // Existing order preserved; the new row APPENDED (never re-sorted/removed).
    expect(after.map((m) => m.id).slice(0, before.length)).toEqual(before);
    expect(after.map((m) => m.id)).toContain('srv-new-1');
    // The streaming bubble is untouched (still streaming, content intact).
    const streaming = after.find((m) => m.id.includes('s1_a0'));
    expect(streaming?.isStreaming).toBe(true);
    expect(streaming?.content).toBe('still streaming');
  });

  it('refreshNewestMessages adopts LIVE lifecycle + reactions (ADR 0327 P2 slice — channel frames ride the merge, not a reload)', async () => {
    const { result } = renderHook(() => useChatSession());
    await act(async () => {
      result.current.upsertTranscriptTurn('will be tombstoned', 'user', 'ch1:u0', true);
      await new Promise((r) => setTimeout(r, 0));
    });
    const sessionId = result.current.session.id;
    const rowId = result.current.session.messages[0]!.id;
    // The server row comes back tombstoned + reacted (an edit/delete/reaction
    // frame triggered this refresh) — the merge must adopt both facets.
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({
      messages: [
        {
          sessionId: sessionId, messageId: rowId, role: 'user',
          content: JSON.stringify({ role: 'user', content: 'will be tombstoned' }),
          createdAt: '2026-01-01T00:00:01Z',
          meta: JSON.stringify({ deletedAt: '2026-01-01T00:00:05Z', deletedBy: 'user:mod' }),
          reactions: [{ emoji: '👍', count: 2, mine: false }],
        },
      ],
      nextCursor: null,
    });
    await act(async () => { await result.current.refreshNewestMessages(sessionId); });
    const row = result.current.session.messages.find((m) => m.id === rowId);
    expect(row?.meta?.deletedAt).toBe('2026-01-01T00:00:05Z');
    expect(row?.reactions?.[0]?.count).toBe(2);
  });

  it('refreshNewestMessages cursor-walks to a lifecycle target OLDER than the newest page; walked rows never append (GC-CHAT-2)', async () => {
    const { result } = renderHook(() => useChatSession());
    // Seed an on-screen thread containing the OLD row the lifecycle frame targets.
    await act(async () => {
      result.current.upsertTranscriptTurn('ancient message', 'user', 'old1:u0', true);
      result.current.upsertTranscriptTurn('recent message', 'user', 'new1:u0', true);
      await new Promise((r) => setTimeout(r, 0));
    });
    const sessionId = result.current.session.id;
    const oldId = result.current.session.messages[0]!.id;
    const newId = result.current.session.messages[1]!.id;
    // Page 1 (newest) does NOT contain the target — it offers a cursor.
    vi.mocked(listChatSessionMessagesPage)
      .mockResolvedValueOnce({
        messages: [
          { sessionId: sessionId, meta: null, messageId: newId, role: 'user', content: JSON.stringify({ role: 'user', content: 'recent message' }), createdAt: '2026-01-01T00:01:00Z' },
        ],
        nextCursor: '2026-01-01T00:00:01Z~cursor-1',
      })
      // Page 2 (walked) carries the tombstoned target + an off-screen row that
      // must NOT be appended (it belongs to pagination, not the feed tail).
      .mockResolvedValueOnce({
        messages: [
          { sessionId: sessionId, meta: null, messageId: 'offscreen-old', role: 'user', content: JSON.stringify({ role: 'user', content: 'never loaded' }), createdAt: '2026-01-01T00:00:00Z' },
          { sessionId: sessionId, messageId: oldId, role: 'user', content: JSON.stringify({ role: 'user', content: 'ancient message' }), createdAt: '2026-01-01T00:00:01Z', meta: JSON.stringify({ deletedAt: '2026-01-01T00:02:00Z' }) },
        ],
        nextCursor: null,
      });
    await act(async () => { await result.current.refreshNewestMessages(sessionId, [oldId]); });
    const msgs = result.current.session.messages;
    // The old on-screen row adopted the tombstone from the WALKED page…
    expect(msgs.find((m) => m.id === oldId)?.meta?.deletedAt).toBe('2026-01-01T00:02:00Z');
    // …the second page WAS requested with the cursor…
    expect(vi.mocked(listChatSessionMessagesPage).mock.calls.some(([, o]) => (o as { before?: string }).before === '2026-01-01T00:00:01Z~cursor-1')).toBe(true);
    // …and the off-screen walked row did NOT append to the feed.
    expect(msgs.some((m) => m.id === 'offscreen-old')).toBe(false);
  });

  it('upsertTranscriptTurn: streams interim in-memory, persists only the SETTLED turn (survives reload)', async () => {
    const { result } = renderHook(() => useChatSession());

    // Interim fragments (final=false) stream into ONE in-memory bubble, no BE write.
    await act(async () => {
      result.current.upsertTranscriptTurn('hel', 'user', 'sess-1:u0', false);
      result.current.upsertTranscriptTurn('hello', 'user', 'sess-1:u0', false);
      await new Promise((r) => setTimeout(r, 0));
    });
    const live = result.current.session.messages.filter((m) => m.id.startsWith('voice-tx'));
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ id: 'voice-tx_sess-1_u0', role: 'user', content: 'hello', isStreaming: true });
    expect(vi.mocked(appendChatMessage)).not.toHaveBeenCalled();

    // The final turn settles the bubble AND writes through to the durable store, using
    // the SAME canonical (colon-sanitized) id so a reload lines up on one row.
    await act(async () => {
      result.current.upsertTranscriptTurn('hello there', 'user', 'sess-1:u0', true);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(result.current.session.messages.find((m) => m.id === 'voice-tx_sess-1_u0'))
      .toMatchObject({ content: 'hello there', isStreaming: false });
    const voiceAppends = vi.mocked(appendChatMessage).mock.calls.filter((c) => c[1].messageId === 'voice-tx_sess-1_u0');
    expect(voiceAppends).toHaveLength(1);
    expect(voiceAppends[0]?.[1].role).toBe('user');
    expect(JSON.parse(voiceAppends[0]?.[1].meta ?? '{}')).toMatchObject({ source: 'voice-realtime' });
  });

  it('switching conversations resets the run + accumulator (no cross-chat contamination)', async () => {
    const { result } = renderHook(() => useChatSession());
    // Chat A: opens conv-run-1 and accumulates A's turns.
    sendConversationTurnMock.mockResolvedValueOnce({ turns: [
      { messageId: 'a:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'A-prompt', ts: 0 },
      { messageId: 'a:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'A-reply', ts: 0 },
    ], lastSeq: 2 });
    await act(async () => { await result.current.send('A-prompt', CONFIG); });
    expect(openConversationSessionMock).toHaveBeenCalledTimes(1);

    // Switch to a different saved conversation (its own backend history).
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({
      messages: [{ sessionId: 'session-B', meta: null, messageId: 'b_old', role: 'user', content: JSON.stringify({ role: 'user', content: 'B-history', createdAt: '2026-01-01T00:00:00Z' }), createdAt: '2026-01-01T00:00:00Z' }],
      nextCursor: null,
    });
    await act(async () => { await result.current.loadSessionFromBackend('session-B'); });
    expect(result.current.session.messages.map((m) => m.content)).toEqual(['B-history']);

    // Sending in B must open a FRESH run (the prior run ref was dropped) and must
    // NOT merge into A's stale accumulator — otherwise 'A-reply' would leak in.
    sendConversationTurnMock.mockResolvedValueOnce({ turns: [
      { messageId: 'b:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'B-prompt', ts: 0 },
      { messageId: 'b:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'B-reply', ts: 0 },
    ], lastSeq: 2 });
    await act(async () => { await result.current.send('B-prompt', CONFIG); });
    expect(openConversationSessionMock).toHaveBeenCalledTimes(2); // fresh run for B
    const contents = result.current.session.messages.map((m) => (typeof m.content === 'string' ? m.content : ''));
    expect(contents).toContain('B-reply');
    expect(contents).not.toContain('A-reply'); // no contamination from A's accumulator
  });

  it('recovers from a stale-session 404 by opening a fresh chat (no raw error surfaced)', async () => {
    const { result } = renderHook(() => useChatSession());
    const before = result.current.session.id;
    // The conversation is scoped to a tenant the caller no longer matches (rotated
    // anon session / workspace switch / identity change), so the client surfaces
    // `not_found: chat_session "…" not found.`. The user must NOT be dead-ended on it.
    vi.mocked(listChatSessionMessagesPage).mockRejectedValueOnce(
      new Error('not_found: chat_session "stale-1" not found.'),
    );
    await act(async () => { await result.current.loadSessionFromBackend('stale-1'); });
    expect(result.current.error).toBeNull(); // recovered, not surfaced
    expect(result.current.session.messages).toEqual([]); // a fresh empty chat
    expect(result.current.session.id).not.toBe('stale-1'); // not the dead id
    expect(result.current.session.id).not.toBe(before);

    // A non-404 load error is still surfaced (transient — the user should know).
    vi.mocked(listChatSessionMessagesPage).mockRejectedValueOnce(new Error('http_error: HTTP 500'));
    await act(async () => { await result.current.loadSessionFromBackend('sess-Z'); });
    expect(result.current.error).toBe('http_error: HTTP 500');
  });

  it('restores the server-side conversationRunId on load and reuses the run on continue', async () => {
    const { result } = renderHook(() => useChatSession());
    // The reopened chat reports its backing conversation run id.
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({
      messages: [{ sessionId: 'sess-X', meta: null, messageId: 'm1', role: 'user', content: JSON.stringify({ role: 'user', content: 'earlier', createdAt: '2026-01-01T00:00:00Z' }), createdAt: '2026-01-01T00:00:00Z' }],
      nextCursor: null,
      conversationRunId: 'conv-run-restored',
    });
    await act(async () => { await result.current.loadSessionFromBackend('sess-X'); });
    expect(result.current.session.conversationRunId).toBe('conv-run-restored');

    // Continuing the reopened chat REUSES the restored run (hydrates from it) —
    // it must NOT open a fresh run (which would orphan the old + lose context).
    sendConversationTurnMock.mockResolvedValueOnce({ turns: [
      { messageId: 'x:3:user', role: 'user', turnIndex: 3, from: 'user', content: 'more', ts: 0 },
      { messageId: 'x:4:agent', role: 'agent', turnIndex: 4, from: 'assistant', content: 'continued', ts: 0 },
    ], lastSeq: 4 });
    await act(async () => { await result.current.send('more', CONFIG); });
    expect(openConversationSessionMock).not.toHaveBeenCalled();
    expect(result.current.session.messages.find((m) => m.role === 'assistant')?.content).toBe('continued');
    // No id-flip on reopen+send: every id is the canonical (colon-free) scheme,
    // never the raw wire `x:4:agent` form — so feedback/regenerate stay stable.
    expect(result.current.session.messages.every((m) => !m.id.includes(':'))).toBe(true);
  });

  it('a reopened chat with more than 100 events does not take an older failure as the answer to the next message', async () => {
    // The events route returns a limited number per read. With only the first page read, the
    // cursor stopped at 100 and the stream's replay of event 130 settled the new turn.
    const { fetchTurns } = await vi.importActual<Transport>('../../conversationTransport.js');
    fetchTurnsMock.mockImplementation(fetchTurns);
    const said = (turnIndex: number, role: 'user' | 'agent', content: string) => ({ turn: { messageId: `x:${turnIndex}:${role}`, role, turnIndex, from: role === 'user' ? 'user' : 'assistant', content, ts: 0 } });
    const oldFailure = logged(130, 'openwop-app.ai.message-error', { turnIndex: 3, code: 'internal_error', message: 'an older failure' });
    const log = [
      logged(1, 'conversation.exchanged', said(1, 'user', 'earlier')),
      logged(2, 'conversation.exchanged', said(2, 'agent', 'earlier reply')),
      ...Array.from({ length: 127 }, (_, i) => logged(i + 3, 'output.chunk', { chunk: 'x' })),
      oldFailure,
      ...Array.from({ length: 20 }, (_, i) => logged(i + 131, 'output.chunk', { chunk: 'x' })),
    ];
    serveLog(log);
    const { result } = renderHook(() => useChatSession());
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({
      messages: [{ sessionId: 'sess-long', meta: null, messageId: 'm1', role: 'user', content: JSON.stringify({ role: 'user', content: 'earlier', createdAt: '2026-01-01T00:00:00Z' }), createdAt: '2026-01-01T00:00:00Z' }],
      nextCursor: null,
      conversationRunId: 'conv-run-long',
    });
    await act(async () => { await result.current.loadSessionFromBackend('sess-long'); });

    sendConversationTurnMock.mockResolvedValueOnce({ turns: [], lastSeq: 150 });
    await act(async () => {
      const sending = result.current.send('more', CONFIG);
      await vi.waitFor(() => expect(captured?.runId).toBe('conv-run-long'));
      await captured!.onEvent(oldFailure); // the stream replays the run from its start
      log.push(logged(151, 'conversation.exchanged', said(5, 'user', 'more')), logged(152, 'conversation.exchanged', said(6, 'agent', 'the new reply')));
      await captured!.onEvent(log[log.length - 1]!);
      await sending;
    });
    expect(result.current.session.messages.filter((m) => m.meta?.error)).toEqual([]);
    expect(result.current.session.messages.some((m) => m.role === 'assistant' && m.content === 'the new reply')).toBe(true);
  });

  /** A chat opened again from the rail: its thread is on screen, its run not read yet. */
  const reopened = async () => {
    const view = renderHook(() => useChatSession());
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({
      messages: [{ sessionId: 'sess-again', meta: null, messageId: 'm1', role: 'user', content: JSON.stringify({ role: 'user', content: 'earlier', createdAt: '2026-01-01T00:00:00Z' }), createdAt: '2026-01-01T00:00:00Z' }],
      nextCursor: null,
      conversationRunId: 'conv-run-again',
    });
    await act(async () => { await view.result.current.loadSessionFromBackend('sess-again'); });
    return view.result;
  };

  it('a reopened chat whose first read fails part way sends nothing, says so, and reads again on the next try', async () => {
    const { fetchTurns } = await vi.importActual<Transport>('../../conversationTransport.js');
    fetchTurnsMock.mockImplementation(fetchTurns);
    serveLog(Array.from({ length: 350 }, (_, i) => logged(i + 1, 'output.chunk', { chunk: 'x' })));
    const serve = vi.mocked(pollEvents).getMockImplementation()!;
    let broken = true;
    vi.mocked(pollEvents).mockImplementation(async (runId, after = 0) => {
      if (broken && after === 200) throw new Error('page 3 failed');
      return serve(runId, after);
    });
    const result = await reopened();

    await act(async () => { await result.current.send('more', CONFIG); });
    expect(sendConversationTurnMock).not.toHaveBeenCalled();
    expect(captured, 'no stream opened').toBeNull();
    expect(result.current.session.messages.filter((m) => m.meta?.error).map((m) => m.meta?.error?.message)).toContain('page 3 failed');
    expect(result.current.session.messages.some((m) => m.role === 'user' && m.content === 'more')).toBe(true);
    expect(result.current.isSending).toBe(false);

    broken = false;
    vi.mocked(pollEvents).mockClear();
    await act(async () => { await result.current.send('more', CONFIG); });
    expect(vi.mocked(pollEvents).mock.calls.map(([, after]) => after)).toEqual([0, 100, 200, 300]);
    expect(sendConversationTurnMock).toHaveBeenCalledTimes(1);
    expect(sendConversationTurnMock.mock.calls[0]?.[0]).toBe('conv-run-again');
    expect(sendConversationTurnMock.mock.calls[0]?.[3], 'the cursor is at the end of the log').toBe(350);
    expect(openConversationSessionMock).not.toHaveBeenCalled();
  });

  it('Stop during the first read of a reopened chat ends the turn at once and sends nothing', async () => {
    const result = await reopened();
    fetchTurnsMock.mockImplementationOnce(() => new Promise(() => {})); // a read that never ends
    await act(async () => {
      const sending = result.current.send('more', CONFIG);
      await vi.waitFor(() => expect(fetchTurnsMock).toHaveBeenCalledTimes(1));
      await result.current.cancel();
      await sending;
    });
    expect(fetchTurnsMock.mock.calls[0]?.[2]?.isCurrent(), 'the read stops at its next page').toBe(false);
    expect(sendConversationTurnMock).not.toHaveBeenCalled();
    expect(result.current.session.messages.find((m) => m.role === 'assistant')?.meta?.error?.code).toBe('cancelled');
    expect(result.current.isSending).toBe(false);

    await act(async () => { await result.current.send('more', CONFIG); });
    expect(fetchTurnsMock, 'the next send reads again').toHaveBeenCalledTimes(2);
    expect(sendConversationTurnMock).toHaveBeenCalledTimes(1);
  });

  it('Stop while a new chat is still opening sends nothing', async () => {
    let opened!: (v: { runId: string; nodeId: string }) => void;
    openConversationSessionMock.mockReturnValueOnce(new Promise((res) => { opened = res; }));
    const { result } = renderHook(() => useChatSession());
    await act(async () => {
      const sending = result.current.send('hi', CONFIG);
      await vi.waitFor(() => expect(openConversationSessionMock).toHaveBeenCalledTimes(1));
      await result.current.cancel();
      opened({ runId: 'conv-run-1', nodeId: 'gate' });
      await sending;
    });
    expect(sendConversationTurnMock).not.toHaveBeenCalled();
    expect(result.current.session.messages.find((m) => m.role === 'assistant')?.meta?.error?.code).toBe('cancelled');
  });

  it('regenerate ("Try again") re-sends the prior prompt as a fresh APPENDED exchange (not a slice/replace)', async () => {
    sendConversationTurnMock
      .mockResolvedValueOnce({ turns: [
        { messageId: 'r:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'q', ts: 0 },
        { messageId: 'r:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'first answer', ts: 0 },
      ], lastSeq: 2 })
      .mockResolvedValueOnce({ turns: [
        { messageId: 'r:3:user', role: 'user', turnIndex: 3, from: 'user', content: 'q', ts: 0 },
        { messageId: 'r:4:agent', role: 'agent', turnIndex: 4, from: 'assistant', content: 'second answer', ts: 0 },
      ], lastSeq: 4 });
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.send('q', CONFIG); });
    const assistantId = result.current.session.messages.find((m) => m.role === 'assistant')!.id;

    await act(async () => { await result.current.regenerate(assistantId, CONFIG); });
    expect(sendConversationTurnMock).toHaveBeenCalledTimes(2); // re-sent
    // …with the PRIOR user prompt, not some other text.
    expect(sendConversationTurnMock.mock.calls[1]![2].content).toBe('q');
    const contents = result.current.session.messages.map((m) => m.content);
    // Append, not replace: the original answer is PRESERVED alongside the retry.
    expect(contents).toContain('first answer');
    expect(contents).toContain('second answer');
  });

  it('restores the caller feedback onto messages on reopen (ADR 0102 Phase 3)', async () => {
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({
      messages: [{ sessionId: 'sess-fb', meta: null, messageId: 'a1', role: 'assistant', content: JSON.stringify({ role: 'assistant', content: 'hi', createdAt: '2026-01-01T00:00:00Z' }), createdAt: '2026-01-01T00:00:00Z' }],
      nextCursor: null,
    });
    vi.mocked(getSessionFeedback).mockResolvedValueOnce({ a1: 'up' });
    const { result } = renderHook(() => useChatSession());
    await act(async () => {
      await result.current.loadSessionFromBackend('sess-fb');
      await new Promise((r) => setTimeout(r, 0)); // let the feedback merge land
    });
    // The 👍 set in a prior session is re-displayed on the restored message.
    expect(result.current.session.messages.find((m) => m.id === 'a1')?.feedback).toBe('positive');
  });

  it('async exchange (post-ack) settles on the SSE agent signal, then tails the wire (ADR 0079 Phase 3)', async () => {
    // A non-advancing lastSeq means the POST acked before the reply was emitted
    // (it rides the SSE past the CDN ceiling). The hook waits for the stream's
    // `conversation.exchanged`(role:agent) settle signal, then refetches + merges.
    sendConversationTurnMock.mockResolvedValueOnce({ turns: [], lastSeq: 0 });
    fetchTurnsMock.mockResolvedValueOnce({
      turns: [{ messageId: 'c:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'async reply', ts: 0 }],
      lastSeq: 2,
    });
    const { result } = renderHook(() => useChatSession());
    await act(async () => {
      const p = result.current.send('hi', CONFIG);
      // Let the open + exchange microtasks flush so the run SSE is subscribed.
      for (let i = 0; i < 30 && !captured; i += 1) await Promise.resolve();
      await captured!.onEvent(evt('conversation.exchanged', { turn: { role: 'agent' } }));
      await p;
    });

    expect(result.current.session.messages.find((m) => m.role === 'assistant')?.content).toBe('async reply');
    expect(result.current.isSending).toBe(false);
  });

  it(`ISS-021 (casavoga): a second agent's reply is not settled by the first agent's replayed error`, async () => {
    // One chat: the first exchange fails async (a message-error on the stream). The
    // errored exchange leaves the turn cursor where it was, and the next exchange's
    // stream replays from it, so the SAME error arrived first and settled the second
    // exchange: the reply under the second question was the first agent's failure.
    // Red without the per-run consumed-error floor in useTurnTransport.
    sendConversationTurnMock.mockResolvedValueOnce({ turns: [], lastSeq: 0 });
    const { result } = renderHook(() => useChatSession());
    // Real conversation identity (run `conv-run-1`, gate node `gate`), as the server emits it.
    const firstError = { eventId: 'iss021-first-error', runId: 'conv-run-1', nodeId: 'gate', type: 'openwop-app.ai.message-error', sequence: 1, timestamp: '2026-01-01T00:00:00Z', schemaVersion: 3, payload: { conversationId: 'conv-run-1:gate:0', turnIndex: 1, code: 'internal_error', message: 'budget-analyst failed' } } as RunEventDoc;
    await act(async () => {
      const p = result.current.send('@budget-analyst question', CONFIG);
      for (let i = 0; i < 30 && !captured; i += 1) await Promise.resolve();
      await captured!.onEvent(firstError);
      await p;
    });
    expect(result.current.session.messages.filter((m) => m.meta?.error)).toHaveLength(1);

    captured = null;
    sendConversationTurnMock.mockResolvedValueOnce({ turns: [], lastSeq: 0 });
    fetchTurnsMock.mockResolvedValueOnce({
      // The server records the second question as a user turn before the agent's reply.
      turns: [
        { messageId: 'conv-run-1:gate:0:3:user', role: 'user', turnIndex: 3, from: 'user', content: '@decision-steward question', ts: 0 },
        { messageId: 'conv-run-1:gate:0:4:agent', role: 'agent', turnIndex: 4, from: 'decision-steward', content: 'steward reply', ts: 0 },
      ],
      lastSeq: 4,
    });
    await act(async () => {
      const p = result.current.send('@decision-steward question', CONFIG);
      for (let i = 0; i < 30 && !captured; i += 1) await Promise.resolve();
      await captured!.onEvent(firstError); // the stream replays from the unchanged cursor
      await captured!.onEvent(evt('conversation.exchanged', { turn: { role: 'agent' } }));
      await p;
    });
    const msgs = result.current.session.messages;
    const second = msgs.findIndex((m) => m.role === 'user' && m.content === '@decision-steward question');
    const after = second >= 0 ? msgs.slice(second + 1) : msgs;
    expect(after.filter((m) => m.meta?.error)).toEqual([]);
    expect(msgs.some((m) => m.role === 'assistant' && m.content === 'steward reply')).toBe(true);
  });

  // ADR 1003 D5 — the window's omitted-turn count, carried by its host event,
  // is stamped on THIS exchange's reply. Sabotage: dropping the stamp in
  // `mergeConversationTurns` (or not reading the event) reds it.
  it('a context-budgeted event stamps meta.contextOmittedTurns on the reply (ADR 1003 D5)', async () => {
    sendConversationTurnMock.mockResolvedValueOnce({ turns: [], lastSeq: 0 });
    fetchTurnsMock.mockResolvedValueOnce({
      turns: [{ messageId: 'c:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'windowed reply', ts: 0 }],
      lastSeq: 2,
    });
    const { result } = renderHook(() => useChatSession());
    await act(async () => {
      const p = result.current.send('hi', CONFIG);
      for (let i = 0; i < 30 && !captured; i += 1) await Promise.resolve();
      await captured!.onEvent(evt('openwop-app.conversation.context-budgeted', { conversationId: 'c', omittedTurns: 6 }));
      await captured!.onEvent(evt('conversation.exchanged', { turn: { role: 'agent' } }));
      await p;
    });
    const reply = result.current.session.messages.find((m) => m.role === 'assistant');
    expect(reply?.content).toBe('windowed reply');
    expect(reply?.meta?.contextOmittedTurns).toBe(6);
  });

  it('a provider-wait event marks the waiting bubble, and the settled reply does not carry it (issue 7729)', async () => {
    sendConversationTurnMock.mockResolvedValueOnce({ turns: [], lastSeq: 0 });
    fetchTurnsMock.mockResolvedValueOnce({
      turns: [{ messageId: 'c:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'late reply', ts: 0 }],
      lastSeq: 2,
    });
    const { result } = renderHook(() => useChatSession());
    let p: Promise<unknown> = Promise.resolve();
    const before = Date.now();
    await act(async () => {
      p = result.current.send('hi', CONFIG);
      for (let i = 0; i < 30 && !captured; i += 1) await Promise.resolve();
      await captured!.onEvent(evt('openwop-app.conversation.provider-wait', { conversationId: 'c', waitMs: 30_000 }));
    });
    const waiting = result.current.session.messages.filter((m) => m.meta?.providerWaitUntil !== undefined);
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ role: 'assistant', isStreaming: true });
    expect(waiting[0]!.meta!.providerWaitUntil! - before).toBeGreaterThanOrEqual(30_000);
    await act(async () => { await captured!.onEvent(evt('conversation.exchanged', { turn: { role: 'agent' } })); await p; });
    const reply = result.current.session.messages.find((m) => m.role === 'assistant');
    expect(reply?.content).toBe('late reply');
    expect(result.current.session.messages.some((m) => m.meta?.providerWaitUntil !== undefined)).toBe(false);
  });

  it('a model-served event stamps the provider-reported model on the reply', async () => {
    sendConversationTurnMock.mockResolvedValueOnce({ turns: [], lastSeq: 0 });
    fetchTurnsMock.mockResolvedValueOnce({
      turns: [{ messageId: 'c:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'served reply', ts: 0 }],
      lastSeq: 2,
    });
    const { result } = renderHook(() => useChatSession());
    await act(async () => {
      const p = result.current.send('hi', CONFIG);
      for (let i = 0; i < 30 && !captured; i += 1) await Promise.resolve();
      await captured!.onEvent(evt('openwop-app.conversation.model-served', { conversationId: 'c', provider: 'google', model: 'a', servedModel: 'b' }));
      await captured!.onEvent(evt('conversation.exchanged', { turn: { role: 'agent' } }));
      await p;
    });
    const reply = result.current.session.messages.find((m) => m.role === 'assistant');
    expect(reply?.content).toBe('served reply');
    expect(reply?.meta?.servedModel).toEqual({ requested: 'a', reported: 'b' });
  });

  it('async exchange whose chunks ALREADY advanced the seq is not mis-read as a dropped sync turn (board-cadence regression)', async () => {
    // Regression for the board-of-advisors persistence bug: under the async
    // exchange path the POST acks before the reply, but transient
    // `output.chunk` deltas have already bumped lastSeq PAST the cursor. The
    // old `lastSeq > cursor` heuristic mis-read that as a completed sync turn,
    // merged an EMPTY turn set, and advanced the cursor past the chunks — silently
    // dropping the advisor's reply. The fix keys on a real new agent turn, so this
    // must still settle on the SSE signal and tail the authoritative reply.
    sendConversationTurnMock.mockResolvedValueOnce({ turns: [], lastSeq: 7 });
    fetchTurnsMock.mockResolvedValueOnce({
      turns: [{ messageId: 'c:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'advisor reply', ts: 0 }],
      lastSeq: 9,
    });
    const { result } = renderHook(() => useChatSession());
    await act(async () => {
      const p = result.current.send('what is our top priority?', CONFIG);
      for (let i = 0; i < 30 && !captured; i += 1) await Promise.resolve();
      await captured!.onEvent(evt('conversation.exchanged', { turn: { role: 'agent' } }));
      await p;
    });

    expect(result.current.session.messages.find((m) => m.role === 'assistant')?.content).toBe('advisor reply');
    expect(result.current.isSending).toBe(false);
  });

  it.each(['empty', 'user-only', 'prior-reply', 'batched-progress'])('preserves the second submitted user when a newer%s tail lacks its fresh canonical reply', async variant => {
    const { result } = renderHook(() => useChatSession({ persist: false }));
    await act(async () => { await result.current.send('hi', CONFIG); });
    expect(result.current.session.messages.map(m => m.content)).toEqual(['hi', 'ok']);
    sendConversationTurnMock.mockResolvedValueOnce({ turns: [], lastSeq: 7 });
    const turns: Awaited<ReturnType<Transport['fetchTurns']>>['turns'] = variant === 'user-only'
      ? [{ messageId: 'c:3:user', role: 'user', turnIndex: 3, from: 'user', content: 'Finish the journey proposal without running it', ts: 0 }]
      : variant === 'prior-reply' ? [{ messageId: 'c:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'ok', ts: 0 }] : [];
    fetchTurnsMock.mockResolvedValueOnce({ turns, lastSeq: 9 });
    let pending: Promise<void>;
    await act(async () => {
      pending = result.current.send('Finish the journey proposal without running it', CONFIG);
      await vi.waitFor(() => expect(sendConversationTurnMock).toHaveBeenCalledTimes(2));
    });
    expect(result.current.session.messages.some(m => m.role === 'user' && m.content === 'Finish the journey proposal without running it')).toBe(true);
    if (variant !== 'batched-progress') {
      await act(async () => {
        await captured!.onEvent({ ...evt('agent.toolCalled', { toolName: 'catalog.draft', callId: 'second-search', agentId: 'architect' }), sequence: 8 });
      });
      expect(result.current.session.messages.some(m => m.agentEvents?.toolCalls.some(c => c.callId === 'second-search'))).toBe(true);
    }
    await act(async () => {
      if (variant === 'batched-progress') captured!.onEvent({ ...evt('agent.toolCalled', { toolName: 'catalog.draft', callId: 'second-search', agentId: 'architect' }), sequence: 8 });
      // A terminal signal can precede read-side canonical visibility. The tail
      // advanced through progress events, but does not yet contain this pair.
      await captured!.onEvent({ ...evt('conversation.exchanged', { turn: { role: 'agent' } }), sequence: 9 });
      await pending!;
    });
    expect(fetchTurnsMock).toHaveBeenCalledWith('conv-run-1', 2, expect.objectContaining({ isCurrent: expect.any(Function), own: expect.any(Function) }));
    expect(result.current.session.messages.some(m => m.role === 'user' && m.content === 'Finish the journey proposal without running it'), 'a newer empty tail must not erase the submitted user').toBe(true);
    expect(result.current.session.messages.some(m => m.content === 'ok')).toBe(true);
    expect(result.current.session.messages.some(m => m.meta?.error?.message)).toBe(true);
    expect(result.current.session.messages.some(m => m.agentEvents?.toolCalls.some(c => c.callId === 'second-search'))).toBe(true);
    expect(result.current.isSending).toBe(false);
  });

  it('reconciles a fresh agent-only second reply without losing the prior canonical pair', async () => {
    const { result } = renderHook(() => useChatSession({ persist: false }));
    await act(async () => { await result.current.send('hi', CONFIG); });
    sendConversationTurnMock.mockResolvedValueOnce({ turns: [], lastSeq: 7 });
    fetchTurnsMock.mockResolvedValueOnce({ turns: [{ messageId: 'c:4:agent', role: 'agent', turnIndex: 4, from: 'assistant', content: 'new canonical reply', ts: 0 }], lastSeq: 9 });
    await act(async () => {
      const sending = result.current.send('second question', CONFIG);
      await vi.waitFor(() => expect(sendConversationTurnMock).toHaveBeenCalledTimes(2));
      await captured!.onEvent({ ...evt('agent.toolCalled', { toolName: 'catalog.draft', callId: 'second-search', agentId: 'architect' }), sequence: 8 });
      await captured!.onEvent({ ...evt('conversation.exchanged', { turn: { role: 'agent' } }), sequence: 9 });
      await sending;
    });
    expect(result.current.session.messages.map(m => m.content)).toEqual(['hi', 'ok', 'new canonical reply']);
    expect(result.current.session.messages.some(m => m.meta?.error)).toBe(false);
    expect(result.current.isSending).toBe(false);
  });

  it('a failed exchange keeps the user message and appends a classified error bubble', async () => {
    sendConversationTurnMock.mockRejectedValueOnce(
      Object.assign(new Error('no key'), { code: 'credential_unavailable' }),
    );
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.send('hi', CONFIG); });

    const msgs = result.current.session.messages;
    // The optimistic user turn survives; the dangling "thinking" bubble is
    // replaced by an error bubble carrying the wire code (ErrorCard classifies it).
    expect(msgs.some((m) => m.role === 'user' && m.content === 'hi')).toBe(true);
    const err = msgs.find((m) => m.role === 'assistant');
    expect(err?.meta?.error?.code).toBe('credential_unavailable');
    expect(result.current.isSending).toBe(false);
  });

  // ADR 1017 side fix — the tool cards a turn collected while streaming land on the
  // optimistic "thinking" bubble, which the merge REPLACES with the wire turn. Before,
  // every settled reply lost every tool card it had shown, for every agent and tool.
  // Red if the carry-over is dropped, or if the cards go to the wrong agent turn.
  it('a settled reply keeps the turn\'s tool cards, through later rebuilds too', async () => {
    let resolveSend: (v: Awaited<ReturnType<Transport['sendConversationTurn']>>) => void = () => undefined;
    sendConversationTurnMock.mockImplementationOnce(() => new Promise((r) => { resolveSend = r; }));
    const { result } = renderHook(() => useChatSession());
    let sending: Promise<void> = Promise.resolve();
    await act(async () => { sending = result.current.send('draw the flow', CONFIG); await new Promise((r) => setTimeout(r, 0)); });
    const RENDER = 'openwop:interactive-artifacts.render';
    const ev = (type: string, sequence: number, payload: unknown): RunEventDoc =>
      ({ eventId: `t${sequence}`, runId: 'conv-run-1', type, payload, timestamp: '2026-10-31T00:00:00Z', sequence, schemaVersion: 3 });
    await act(async () => {
      await captured!.onEvent(ev('agent.toolCalled', 50, { toolName: RENDER, callId: 'call-1', agentId: 'viz' }));
      await captured!.onEvent(ev('agent.toolReturned', 51, { toolName: RENDER, callId: 'call-1', status: 'ok', agentId: 'viz' }));
    });
    const wireReplyId = 'conv-run-1:gate:0:2:agent';
    const first = [
      { messageId: 'conv-run-1:gate:0:1:user', role: 'user' as const, turnIndex: 1, from: 'user', content: 'draw the flow', ts: 0 },
      { messageId: wireReplyId, role: 'agent' as const, turnIndex: 2, from: 'assistant', content: 'Here is the flow.', ts: 0 },
      // A run the same turn's tool ignited: an AGENT turn too, sorting after the reply.
      // The tool cards must not land on it.
      { messageId: 'conv-run-1:gate:0:3:agent', role: 'agent' as const, turnIndex: 3, from: 'assistant', content: { kind: 'workflow_run', runId: 'run-9', agentId: 'viz' }, ts: 0 },
    ];
    await act(async () => {
      resolveSend({ turns: first, lastSeq: 52 });
      await sending;
    });
    const replyOf = () => result.current.session.messages.find((m) => m.role === 'assistant' && m.content === 'Here is the flow.');
    expect(replyOf()?.agentEvents?.toolCalls.map((c) => [c.toolName, Boolean(c.finishedAt)])).toEqual([[RENDER, true]]);
    // ADR 1017 D2 — the reply carries its turnRef: the conversation run plus the RAW wire
    // message id, which is what the server's chat-turn artifact filter matches.
    expect(replyOf()?.turnRef).toEqual({ conversationRunId: 'conv-run-1', turnMessageId: wireReplyId });

    // The NEXT exchange rebuilds every message from the wire again; the earlier reply
    // keeps its cards (they used to vanish on every rebuild).
    sendConversationTurnMock.mockResolvedValueOnce({ turns: [
      ...first,
      { messageId: 'conv-run-1:gate:0:4:user', role: 'user', turnIndex: 4, from: 'user', content: 'thanks', ts: 0 },
      { messageId: 'conv-run-1:gate:0:5:agent', role: 'agent', turnIndex: 5, from: 'assistant', content: 'Any time.', ts: 0 },
    ], lastSeq: 60 });
    await act(async () => { await result.current.send('thanks', CONFIG); });
    expect(replyOf()?.agentEvents?.toolCalls.map((c) => c.toolName)).toEqual([RENDER]);
    const later = result.current.session.messages.find((m) => m.content === 'Any time.');
    expect(later?.agentEvents).toBeUndefined();
  });

  // ADR 1017 side fix — on REOPEN the durable row restores the reply's tool cards (the
  // store keeps the whole message), and the next exchange's wire rebuild must not drop
  // them again.
  it('a reopened chat keeps a reply\'s tool cards through the next wire rebuild', async () => {
    const RENDER = 'openwop:interactive-artifacts.render';
    const wireReplyId = 'r:gate:0:2:agent';
    const { conversationMessageId } = await import('../chatSession/lib.js');
    const stored = {
      role: 'assistant', content: 'Here is the flow.', createdAt: '2026-10-31T00:00:00Z',
      turnRef: { conversationRunId: 'conv-run-1', turnMessageId: wireReplyId },
      agentEvents: { toolCalls: [{ callId: 'c1', toolName: RENDER, agentId: 'viz', startedAt: '2026-10-31T00:00:00Z', finishedAt: '2026-10-31T00:00:01Z' }], handoffs: [], decisions: [] },
    };
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({
      messages: [{ sessionId: 'sess-viz', meta: null, messageId: conversationMessageId(wireReplyId), role: 'assistant', content: JSON.stringify(stored), createdAt: '2026-10-31T00:00:00Z' }],
      nextCursor: null,
    });
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.loadSessionFromBackend('sess-viz'); });
    const replyOf = () => result.current.session.messages.find((m) => m.content === 'Here is the flow.');
    expect(replyOf()?.agentEvents?.toolCalls.map((c) => c.toolName)).toEqual([RENDER]);

    sendConversationTurnMock.mockResolvedValueOnce({ turns: [
      { messageId: 'r:gate:0:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'draw the flow', ts: 0 },
      { messageId: wireReplyId, role: 'agent', turnIndex: 2, from: 'assistant', content: 'Here is the flow.', ts: 0 },
      { messageId: 'r:gate:0:3:user', role: 'user', turnIndex: 3, from: 'user', content: 'thanks', ts: 0 },
      { messageId: 'r:gate:0:4:agent', role: 'agent', turnIndex: 4, from: 'assistant', content: 'Any time.', ts: 0 },
    ], lastSeq: 4 });
    await act(async () => { await result.current.send('thanks', CONFIG); });
    expect(replyOf()?.agentEvents?.toolCalls.map((c) => c.toolName)).toEqual([RENDER]);
    expect(replyOf()?.turnRef?.turnMessageId).toBe(wireReplyId); // ADR 1017 D2
  });
});

const MENTION = {
  displayName: 'Uppercase', slug: 'uppercase', description: 'Uppercase the text',
  toolName: 'uppercase', workflowId: 'openwop-app.uppercase',
};

describe('useChatSession workflow_run lifecycle (integration)', () => {
  const wfRun = (result: { current: { session: { messages: Array<{ role: string; id: string; workflowRun?: unknown }> } } }) =>
    result.current.session.messages.find((m) => m.role === 'workflow_run');

  it('runWorkflowMention creates a workflow_run bubble, dispatches, and subscribes', async () => {
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.runWorkflowMention(MENTION, 'hi there'); });

    const run = wfRun(result) as { workflowRun?: { status?: string; runId?: string } } | undefined;
    expect(run).toBeTruthy();
    expect(run?.workflowRun?.status).toBe('running');
    expect(run?.workflowRun?.runId).toBe('run-1');
    expect(vi.mocked(createRun)).toHaveBeenCalledOnce();
    expect(captured?.runId).toBe('run-1');
  });

  it('ADR 0712 — a declared credentialRef left unset runs on the chat\'s valid BYOK key, via configurable only', async () => {
    vi.mocked(getWorkflowRunInputs).mockResolvedValueOnce([
      { name: 'topic', type: 'string', required: true },
      { name: 'example_factory_a2ec352bceed_credentialRef', type: 'string', required: false },
    ]);
    vi.mocked(getActiveConfig).mockResolvedValueOnce({
      config: { provider: 'google', model: 'gemini-3.5-flash-lite', credentialRef: 'byok:google' }, valid: true, anonymous: false,
    });
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.runWorkflowMention(MENTION, 'watercolor'); });
    const req = vi.mocked(createRun).mock.calls[0]![0];
    expect(req.configurable).toEqual({ version: 1, ai: { credentialRef: 'byok:google' } });
    // Never as the node input: the explicit rung does not check the provider.
    expect(req.inputs).toMatchObject({ topic: 'watercolor' });
    expect(Object.keys(req.inputs ?? {}).filter((k) => k.endsWith('credentialRef'))).toEqual([]);
  });

  it('ADR 0712 — an invalid or managed chat binding sends no run credential', async () => {
    for (const env of [
      { config: { provider: 'google', model: 'm', credentialRef: 'byok:google' }, valid: false, anonymous: false },
      { config: { provider: 'openwop', model: 'm', credentialRef: 'managed:openwop-free' }, valid: true, anonymous: false },
    ]) {
      vi.mocked(createRun).mockClear();
      vi.mocked(getWorkflowRunInputs).mockResolvedValueOnce([
        { name: 'topic', type: 'string', required: true },
        { name: 'credentialRef', type: 'string', required: false },
      ]);
      vi.mocked(getActiveConfig).mockResolvedValueOnce(env);
      const { result, unmount } = renderHook(() => useChatSession());
      await act(async () => { await result.current.runWorkflowMention(MENTION, 'x'); });
      expect(vi.mocked(createRun)).toHaveBeenCalledOnce(); // the run DID start (positive control)
      expect(vi.mocked(createRun).mock.calls[0]![0].configurable).toBeUndefined();
      unmount();
    }
  });

  it('ADR 0768 B2 — staged form inputs let a TWO-required workflow start from chat', async () => {
    vi.mocked(getWorkflowRunInputs).mockResolvedValueOnce([
      { name: 'topic', type: 'string', required: true },
      { name: 'audience', type: 'string', required: true },
    ]);
    stageSlashInputs('uppercase', { topic: 'tides', audience: 'kids' });
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.runWorkflowMention(MENTION); });
    expect(vi.mocked(createRun)).toHaveBeenCalledOnce();
    expect(vi.mocked(createRun).mock.calls[0]![0].inputs).toMatchObject({ topic: 'tides', audience: 'kids' });
  });

  it('ADR 0768 B2 — without the staged form the same workflow is refused in-thread (CHAT-MENTION-1)', async () => {
    vi.mocked(createRun).mockClear();
    vi.mocked(getWorkflowRunInputs).mockResolvedValueOnce([
      { name: 'topic', type: 'string', required: true },
      { name: 'audience', type: 'string', required: true },
    ]);
    stageSlashInputs('some-other-workflow', { topic: 'tides', audience: 'kids' });
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.runWorkflowMention(MENTION, 'tides'); });
    expect(vi.mocked(createRun)).not.toHaveBeenCalled();
    // …and the refusal is SAID in the thread, naming the missing fields.
    const refusal = result.current.session.messages.find((m) => m.role === 'system');
    expect(refusal?.content).toContain('Workflow "Uppercase" needs Topic, Audience before it can run.');
  });

  it('ADR 0768 B2 — a form value wins over trailing text for the single required input', async () => {
    vi.mocked(createRun).mockClear();
    vi.mocked(getWorkflowRunInputs).mockResolvedValueOnce([
      { name: 'topic', type: 'string', required: true },
      { name: 'tone', type: 'string', required: false },
    ]);
    stageSlashInputs('uppercase', { topic: 'from-form', tone: 'dry' });
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.runWorkflowMention(MENTION, 'from-text'); });
    expect(vi.mocked(createRun).mock.calls[0]![0].inputs).toMatchObject({ topic: 'from-form', tone: 'dry' });
  });

  it('node.started/completed update the workflow_run progress', async () => {
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.runWorkflowMention(MENTION); });

    await act(async () => {
      await captured!.onEvent(evt('node.started', { nodeId: 'upper_0' }));
    });
    let run = wfRun(result) as { workflowRun?: { runningNodeIds?: string[]; currentNodeName?: string; completedNodeIds?: string[] } };
    expect(run.workflowRun?.runningNodeIds).toContain('upper_0');

    await act(async () => {
      await captured!.onEvent(evt('node.completed', { nodeId: 'upper_0', outputs: { text: 'HI' } }));
    });
    run = wfRun(result) as { workflowRun?: { completedNodeIds?: string[]; runningNodeIds?: string[] } };
    expect(run.workflowRun?.completedNodeIds).toContain('upper_0');
    expect(run.workflowRun?.runningNodeIds ?? []).not.toContain('upper_0');
  });

  it('run.completed marks the workflow_run completed and closes its subscription', async () => {
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.runWorkflowMention(MENTION); });
    await act(async () => { await captured!.onEvent(evt('run.completed', { output: { text: 'HI' } })); });

    const run = wfRun(result) as { workflowRun?: { status?: string } };
    expect(run.workflowRun?.status).toBe('completed');
    expect(closeSpy).toHaveBeenCalled();
  });

  it('persists the workflow_run message at dispatch AND on HITL suspend (survives reopen)', async () => {
    vi.mocked(appendChatMessage).mockClear();
    vi.mocked(updateChatMessage).mockClear();
    const { result } = renderHook(() => useChatSession());
    await act(async () => {
      await result.current.runWorkflowMention(MENTION);
      await new Promise((r) => setTimeout(r, 0)); // let the dispatch upsert land
    });
    // Dispatch persisted the running snapshot (append), not just the user prompt —
    // so even a mid-run reopen has the card.
    expect(vi.mocked(appendChatMessage).mock.calls.some((c) => c[1].role === 'workflow_run')).toBe(true);

    // The run suspends at a HITL gate with an open interrupt.
    vi.mocked(listOpenInterrupts).mockResolvedValueOnce([
      { interruptId: 'i1', nodeId: 'gate_1', kind: 'approval', data: null, createdAt: '2026-01-01T00:00:00Z' },
    ]);
    await act(async () => {
      await captured!.onEvent(evt('node.suspended', { nodeId: 'gate_1' }));
      await new Promise((r) => setTimeout(r, 0));
    });
    // The SUSPENDED snapshot is durably re-saved WITH the HITL interrupt, so
    // reopening restores the card + the gate, not just the prompt (the reported
    // bug). Assert the gate reached the store, regardless of append-vs-update path
    // (in production a re-append 409s and the upsert falls back to PUT; the mock
    // append resolves, so either path carries the same content).
    const persistedContents = [
      ...vi.mocked(appendChatMessage).mock.calls.map((c) => c[1].content),
      ...vi.mocked(updateChatMessage).mock.calls.map((c) => c[2].content),
    ];
    expect(persistedContents.some((c) => c?.includes('gate_1'))).toBe(true);
  });

  it('re-subscribes (live) to a non-terminal workflow_run when a chat is reopened from the rail', async () => {
    const { result } = renderHook(() => useChatSession());
    const before = subscribeCount;
    // Reopen a saved chat whose persisted thread holds a SUSPENDED workflow_run.
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({
      messages: [{
        sessionId: 'sess-wf', meta: null, messageId: 'wf_x', role: 'workflow_run', createdAt: '2026-01-01T00:00:00Z',
        content: JSON.stringify({
          role: 'workflow_run', content: '/x', createdAt: '2026-01-01T00:00:00Z',
          workflowRun: { slug: 'x', runId: 'run-9', status: 'running', completedNodeIds: [], failedNodeIds: [], nodeOutputs: {}, nodeNames: {}, totalNodes: 1, startedAt: '2026-01-01T00:00:00Z' },
        }),
      }],
      nextCursor: null,
    });
    await act(async () => {
      await result.current.loadSessionFromBackend('sess-wf');
      await new Promise((r) => setTimeout(r, 0)); // let reconcile + re-subscribe fire
    });
    // The reopened run re-attached to live streaming — not frozen at the snapshot.
    expect(subscribeCount).toBeGreaterThan(before);
    expect(captured?.runId).toBe('run-9');
  });

  it('run.completed backfills node.completed events the live stream skipped', async () => {
    // Regression: a HITL run whose stream dropped/reconnected across a
    // suspend would freeze the step list at its pre-suspend snapshot even
    // after the run finished. The terminal reconcile re-polls the now-
    // complete log and union-merges the missed completions back in.
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.runWorkflowMention(MENTION); });

    // Live stream delivered upper_0 but never delivered gate_1 (gap).
    await act(async () => {
      await captured!.onEvent(evt('node.completed', { nodeId: 'upper_0', outputs: { text: 'HI' } }));
    });

    // Authoritative log carries BOTH nodes.
    vi.mocked(pollEvents).mockResolvedValueOnce({
      runId: 'run-1', lastSequence: seq, status: 'running', isTerminal: true,
      events: [
        evt('node.completed', { nodeId: 'upper_0', outputs: { text: 'HI' } }),
        evt('node.completed', { nodeId: 'gate_1', outputs: { action: 'approve' } }),
        evt('run.completed', { output: {} }),
      ],
    });

    await act(async () => { await captured!.onEvent(evt('run.completed', { output: {} })); });
    // Let the fire-and-forget reconcile (poll → union-merge) settle.
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    const run = wfRun(result) as { workflowRun?: { status?: string; completedNodeIds?: string[] } };
    expect(run.workflowRun?.status).toBe('completed');
    expect(run.workflowRun?.completedNodeIds).toContain('upper_0');
    // Backfilled from the log even though the stream never delivered it.
    expect(run.workflowRun?.completedNodeIds).toContain('gate_1');
  });

  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('a timeout on a still-live run reconciles from the log and re-subscribes (self-heal)', async () => {
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.runWorkflowMention(MENTION); });
    expect(subscribeCount).toBe(1);
    const firstSub = captured!.sub;

    // The stream idled out during a HITL suspend; meanwhile a node completed.
    // The log is the only place that knows (no SSE event will arrive).
    vi.mocked(pollEvents).mockResolvedValueOnce({
      runId: 'run-1', lastSequence: seq, status: 'running', isTerminal: false,
      events: [evt('node.completed', { nodeId: 'gate_1', outputs: { action: 'approve' } })],
    });

    await act(async () => { captured!.onTimeout?.('idle'); await flush(); });

    const run = wfRun(result) as { workflowRun?: { status?: string; completedNodeIds?: string[] } };
    expect(run.workflowRun?.completedNodeIds).toContain('gate_1'); // backfilled
    expect(run.workflowRun?.status).toBe('running');              // not terminal
    expect(subscribeCount).toBe(2);                                // re-subscribed
    expect(captured!.sub).not.toBe(firstSub);                      // a fresh stream
  });

  it('a timeout after the run already ended finalizes from the log without re-subscribing', async () => {
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.runWorkflowMention(MENTION); });
    expect(subscribeCount).toBe(1);

    // Stream died during a suspend; the run actually completed while it was gone.
    vi.mocked(pollEvents).mockResolvedValueOnce({
      runId: 'run-1', lastSequence: seq, status: 'running', isTerminal: true,
      events: [
        evt('node.completed', { nodeId: 'gate_1', outputs: {} }),
        evt('run.completed', { output: {} }),
      ],
    });

    await act(async () => { captured!.onTimeout?.('absolute'); await flush(); });

    const run = wfRun(result) as { workflowRun?: { status?: string; completedNodeIds?: string[] } };
    expect(run.workflowRun?.status).toBe('completed');        // finalized from log
    expect(run.workflowRun?.completedNodeIds).toContain('gate_1');
    expect(closeSpy).toHaveBeenCalled();                      // sub closed
    expect(subscribeCount).toBe(1);                           // did NOT re-subscribe
  });

  it('self-heal stops re-subscribing once the backend is repeatedly unreachable', async () => {
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.runWorkflowMention(MENTION); });
    // Every reconcile poll fails → backend unreachable (run gone / outage).
    vi.mocked(pollEvents).mockRejectedValue(new Error('network'));

    // Fire more timeouts than the failure budget; each targets the currently
    // registered sub (captured is overwritten on every re-subscribe).
    for (let i = 0; i < 10; i++) {
      await act(async () => { captured!.onTimeout?.('idle'); await flush(); });
    }
    // 1 initial + at most MAX_HEAL_FAILURES (5) heals, then it gives up.
    expect(subscribeCount).toBe(6);
    const run = result.current.session.messages.find((m) => m.role === 'workflow_run') as { workflowRun?: { status?: string; streamLost?: boolean } } | undefined;
    expect(run).toBeTruthy();
    // ADR 0764 (CHATWF-6) — giving up is SAID, not left as a "running" forever.
    expect(run?.workflowRun?.streamLost).toBe(true);
  });

  it('reset() tears down the run subscription so a self-heal cannot re-subscribe after leaving', async () => {
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.runWorkflowMention(MENTION); });
    expect(subscribeCount).toBe(1);
    const orphan = captured!;

    // Leave the session.
    await act(async () => { result.current.reset(); });
    expect(closeSpy).toHaveBeenCalled(); // the run sub was closed

    // A timeout that fires on the now-orphaned sub must NOT re-subscribe — the
    // identity guard sees its registry entry was cleared on reset.
    vi.mocked(pollEvents).mockResolvedValueOnce({
      runId: 'run-1', lastSequence: seq, status: 'running', isTerminal: false,
      events: [evt('node.completed', { nodeId: 'late_1', outputs: {} })],
    });
    await act(async () => { orphan.onTimeout?.('idle'); await flush(); });
    expect(subscribeCount).toBe(1); // no resurrection
  });

  it('cancelWorkflowRun cancels the run; run.cancelled flips status', async () => {
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.runWorkflowMention(MENTION); });
    const id = (wfRun(result) as { id: string }).id;

    await act(async () => { await result.current.cancelWorkflowRun(id); });
    expect(vi.mocked(cancelRun)).toHaveBeenCalledWith('run-1', expect.any(String));

    await act(async () => { await captured!.onEvent(evt('run.cancelled', {})); });
    const run = wfRun(result) as { workflowRun?: { status?: string } };
    expect(run.workflowRun?.status).toBe('cancelled');
  });

  // CC-GATE-4 (prod 2026-11-16, run 7ec4505e): the refusal banner read "Could not
  // resolve interrupt: You requested this step, …". The server's reason is plain
  // language; the banner must not wrap it in internal jargon.
  it('CC-GATE-4 — a refused decision shows the server reason without "interrupt" jargon', async () => {
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.runWorkflowMention(MENTION); await new Promise((r) => setTimeout(r, 0)); });
    vi.mocked(listOpenInterrupts).mockResolvedValueOnce([
      { interruptId: 'i-gate', nodeId: 'kernel-approve', kind: 'approval', data: null, createdAt: '2026-01-01T00:00:00Z' },
    ]);
    await act(async () => { await captured!.onEvent(evt('node.suspended', { nodeId: 'kernel-approve' })); await new Promise((r) => setTimeout(r, 0)); });
    const id = (wfRun(result) as { id: string }).id;
    const reason = 'You requested this step, so someone else has to approve it.';
    vi.mocked(resolveByRun).mockRejectedValueOnce(new Error(reason));
    await act(async () => { await result.current.resolveInterrupt(id, { action: 'approve' }, 'kernel-approve'); });
    expect(result.current.error).toContain(reason);
    expect(result.current.error ?? '').not.toMatch(/interrupt/i);
  });

  // CC-CHAT-6 (prod 2026-11-16, run 0a4c0701): a run cancelled while a step waited
  // kept that wait in `activeInterrupts`, and the saved copy brought "Needs you"
  // and "Waiting — continues on its own" back after a reload.
  for (const terminal of ['run.cancelled', 'run.completed', 'run.failed'] as const) {
    it(`CC-CHAT-6 — ${terminal} clears the open interrupts, in state AND in the saved message`, async () => {
      const { result } = renderHook(() => useChatSession());
      await act(async () => { await result.current.runWorkflowMention(MENTION); await new Promise((r) => setTimeout(r, 0)); });
      vi.mocked(listOpenInterrupts).mockResolvedValueOnce([
        { interruptId: 'i-wait', nodeId: 'channel-dispatch', kind: 'external-event', data: null, createdAt: '2026-01-01T00:00:00Z' },
      ]);
      await act(async () => { await captured!.onEvent(evt('node.suspended', { nodeId: 'channel-dispatch' })); await new Promise((r) => setTimeout(r, 0)); });
      expect((wfRun(result) as { activeInterrupts?: unknown[] }).activeInterrupts?.length).toBe(1);

      vi.mocked(appendChatMessage).mockClear();
      vi.mocked(updateChatMessage).mockClear();
      await act(async () => {
        await captured!.onEvent(evt(terminal, terminal === 'run.failed' ? { error: { code: 'x', message: 'boom' } } : terminal === 'run.completed' ? { outputs: {} } : {}));
        await new Promise((r) => setTimeout(r, 0));
      });
      const run = wfRun(result) as { activeInterrupts?: unknown[]; workflowRun?: { status?: string } };
      expect(run.workflowRun?.status).toBe(terminal.slice(4));
      expect(run.activeInterrupts ?? []).toEqual([]);
      const saved = [
        ...vi.mocked(appendChatMessage).mock.calls.map((c) => c[1].content),
        ...vi.mocked(updateChatMessage).mock.calls.map((c) => c[2].content),
      ].filter((c): c is string => typeof c === 'string' && c.includes('"workflowRun"'));
      expect(saved.length).toBeGreaterThan(0);
      // The LAST save is the terminal snapshot: terminal status, nothing open. (The
      // decision history keeps the wait, on purpose.)
      const last = JSON.parse(saved[saved.length - 1]!) as { activeInterrupts?: unknown[]; workflowRun?: { status?: string } };
      expect(last.workflowRun?.status).toBe(terminal.slice(4));
      expect(last.activeInterrupts ?? []).toEqual([]);
    });
  }

  it('ADR 0764 (CHATWF-6) — a FAILED cancel does not mark the run failed or stop its updates', async () => {
    const { result } = renderHook(() => useChatSession());
    await act(async () => { await result.current.runWorkflowMention(MENTION); });
    const id = (wfRun(result) as { id: string }).id;
    closeSpy.mockClear();
    vi.mocked(cancelRun).mockRejectedValueOnce(new Error('503 upstream'));

    await act(async () => { await result.current.cancelWorkflowRun(id); });
    const run = wfRun(result) as { workflowRun?: { status?: string; cancelError?: string; error?: unknown } };
    expect(run.workflowRun?.status).toBe('running');
    expect(run.workflowRun?.error).toBeUndefined();
    expect(run.workflowRun?.cancelError).toContain('503 upstream');
    expect(closeSpy).not.toHaveBeenCalled(); // still subscribed — the run may still be running

    // …and the run's real outcome still lands.
    await act(async () => { await captured!.onEvent(evt('run.completed', { outputs: {} })); });
    expect((wfRun(result) as { workflowRun?: { status?: string } }).workflowRun?.status).toBe('completed');
  });

  it('ADR 0764 (CHATWF-1) — a server-owned builder workflow with NO local copy runs (never refused as "deleted", never re-registered)', async () => {
    loadWorkflowMock.mockResolvedValueOnce({ id: 'wf_remote1', name: 'Remote', version: '1.0.0', nodes: [{ id: 'n1', kind: 'noop', name: 'Start', position: { x: 0, y: 0 }, config: {} }], edges: [], createdAt: '', updatedAt: '' });
    registerWorkflowMock.mockClear();
    const { result } = renderHook(() => useChatSession());
    const remote = { ...MENTION, displayName: 'Remote', slug: 'remote', workflowId: 'wf_remote1' };
    await act(async () => { await result.current.runWorkflowMention(remote); });
    expect(vi.mocked(createRun)).toHaveBeenCalledWith(expect.objectContaining({ workflowId: 'wf_remote1' }), expect.anything());
    expect(registerWorkflowMock).not.toHaveBeenCalled();
    expect(result.current.session.messages.some((m) => m.role === 'system')).toBe(false);
  });

  it('ADR 0764 (CHATWF-1) — a builder workflow neither local, nor on the server, nor listed is still refused as deleted', async () => {
    const { result } = renderHook(() => useChatSession());
    const gone = { ...MENTION, displayName: 'Gone', slug: 'gone', workflowId: 'wf_gone1' };
    await act(async () => { await result.current.runWorkflowMention(gone); });
    expect(vi.mocked(createRun)).not.toHaveBeenCalled();
    expect(result.current.session.messages.find((m) => m.role === 'system')?.content)
      .toBe('Workflow "Gone" was deleted. Pick another from the dashboard or remove the mention.');
  });
});

describe('useChatSession ephemeral mode (ADR 0073 — the builder embed)', () => {
  it('persist:false writes NO backend session/messages and NO main-chat localStorage key', async () => {
    localStorage.clear();
    vi.mocked(createChatSession).mockClear();
    vi.mocked(appendChatMessage).mockClear();
    openConversationSessionMock.mockClear();
    const { result } = renderHook(() => useChatSession({ persist: false }));
    await act(async () => { await result.current.send('author me a workflow', CONFIG); });
    // No server-side session record / message append → never appears in the
    // user's conversations rail; the live conversation still dispatched.
    expect(vi.mocked(createChatSession)).not.toHaveBeenCalled();
    expect(vi.mocked(appendChatMessage)).not.toHaveBeenCalled();
    expect(openConversationSessionMock).toHaveBeenCalledOnce();
    // No write to the shared main-chat session key → can't clobber the user's chat.
    expect(localStorage.getItem('openwop-app.chat.session')).toBeNull();
  });
});


// Failure retention uses the real mounted session/persistence/codec owners. Only
// the existing low-level HTTP/SSE boundary is controlled, never the owner itself.
describe('private failed-attempt optional save lifecycle', () => {
  afterEach(() => vi.useRealTimers());
  const savedId = 'fa_' + 'a'.repeat(56);
  function failNextAsyncTurn() {
    sendConversationTurnMock.mockImplementationOnce(async () => {
      if (!captured) throw new Error('real transport did not subscribe');
      await captured.onEvent({ eventId: 'failure-1', runId: 'conv-run-1', nodeId: 'gate', type: 'openwop-app.ai.message-error', sequence: 1, timestamp: '2026-11-09T00:00:00.000Z', schemaVersion: 3, payload: { conversationId: 'conv-run-1:gate:0', turnIndex: 1, code: 'internal_error', message: 'safe classified failure', modelsCalled: ['google/a', 'google/b'] } });
      return { turns: [], lastSeq: 0 };
    });
  }
  it('adopts only the normalized row and restores it through the actual reload codec', async () => {
    failNextAsyncTurn();
    vi.mocked(appendChatMessage).mockImplementation(async (sessionId, message) => ({ sessionId, messageId: savedId, role: 'user', content: message.content, meta: message.meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' }));
    const first = renderHook(() => useChatSession({ persist: true }));
    await act(async () => { await first.result.current.send('Private synthetic failed text', CONFIG); });
    const stored = first.result.current.session.messages.find(m => m.id === savedId);
    expect(stored?.content).toBe('Private synthetic failed text');
    expect(stored?.meta?.failedAttempt?.eventId).toBe('failure-1');
    // The saved row's card is rebuilt from fixed copy; the models stay named while it is on screen.
    expect(stored?.meta?.error?.modelsCalled).toEqual(['google/a', 'google/b']);
    expect(first.result.current.session.messages).toHaveLength(1);
    expect(first.result.current.isSending).toBe(false);
    const sid = first.result.current.session.id;
    const posted = vi.mocked(appendChatMessage).mock.calls[0]?.[1];
    if (!posted) throw new Error('no failed presentation POST');
    const opensBeforeReopen = openConversationSessionMock.mock.calls.length;
    const sendsBeforeReopen = sendConversationTurnMock.mock.calls.length;
    const appendsBeforeReopen = vi.mocked(appendChatMessage).mock.calls.length;
    const readsBeforeReopen = vi.mocked(listChatSessionMessagesPage).mock.calls.length;
    first.unmount();
    vi.mocked(listChatSessionMessagesPage).mockResolvedValue({ messages: [{ sessionId: sid, messageId: savedId, role: 'user', content: posted.content, meta: posted.meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' }], nextCursor: null });
    const reopened = renderHook(() => useChatSession({ persist: true, sessionId: sid }));
    // RTL waits outside act so the asynchronous mount hydration can commit.
    await waitFor(() => {
      expect(reopened.result.current.isHydrating).toBe(false);
      expect(reopened.result.current.session.messages.find(m => m.id === savedId)?.meta?.error?.code).toBe('internal_error');
    });
    expect(reopened.result.current.session.messages.find(m => m.id === savedId)?.meta?.error?.code).toBe('internal_error');
    expect(vi.mocked(listChatSessionMessagesPage).mock.calls.slice(readsBeforeReopen)).toEqual([[sid, { limit: 50 }]]);
    expect(reopened.result.current.session.id).toBe(sid);
    expect(reopened.result.current.session.messages).toHaveLength(1);
    expect(reopened.result.current.session.messages[0]).toMatchObject({
      id: savedId, role: 'user', content: 'Private synthetic failed text', createdAt: '2026-11-09T00:00:00.000Z',
      meta: { kind: 'failed-conversation-attempt', failedAttempt: { v: 1, runId: 'conv-run-1', nodeId: 'gate', eventId: 'failure-1', sequence: 1, startSeq: 0, turnIndex: 1, code: 'internal_error' } },
    });
    expect(openConversationSessionMock).toHaveBeenCalledTimes(opensBeforeReopen);
    expect(sendConversationTurnMock).toHaveBeenCalledTimes(sendsBeforeReopen);
    expect(appendChatMessage).toHaveBeenCalledTimes(appendsBeforeReopen);
    reopened.unmount();
  });
  it('retains a detached agent failure as one normalized row across actual reload without promoting it into the next turn', async () => {
    const mainSlot = JSON.stringify({ id: 'untouched-main-chat', messages: [] });
    localStorage.setItem('openwop-app.chat.session', mainSlot);
    const participants = ['agent:host:guide'];
    failNextAsyncTurn();
    vi.mocked(appendChatMessage).mockImplementationOnce(async (sessionId, message) => ({ sessionId, messageId: savedId, role: 'user', content: message.content, meta: message.meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' }));
    const first = renderHook(() => useChatSession({ persist: true, detached: true, participants }));
    const sid = first.result.current.session.id;
    expect(sid).not.toBe('untouched-main-chat');
    await act(async () => { await first.result.current.send('Detached captured failure words', CONFIG); });
    expectCalledWithPrefix(vi.mocked(createChatSession), expect.objectContaining({ sessionId: sid, participants }));
    expectCalledWithPrefix(vi.mocked(setConversationRun), sid, 'conv-run-1');
    expect(appendChatMessage).toHaveBeenCalledTimes(1);
    expect(first.result.current.session.messages).toHaveLength(1);
    expect(first.result.current.session.messages[0]).toMatchObject({ id: savedId, content: 'Detached captured failure words', meta: { error: { code: 'internal_error' }, failedAttempt: { eventId: 'failure-1' } } });
    const posted = vi.mocked(appendChatMessage).mock.calls[0]?.[1];
    if (!posted) throw new Error('missing detached failed presentation');
    expect(JSON.parse(posted.meta ?? '{}').kind).toBe('failed-conversation-attempt');
    const before = { opens: openConversationSessionMock.mock.calls.length, sends: sendConversationTurnMock.mock.calls.length, appends: vi.mocked(appendChatMessage).mock.calls.length, reads: vi.mocked(listChatSessionMessagesPage).mock.calls.length };
    first.unmount();
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [{ sessionId: sid, messageId: savedId, role: 'user', content: posted.content, meta: posted.meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' }], nextCursor: null, conversationRunId: 'conv-run-1' });
    const reopened = renderHook(() => useChatSession({ persist: true, detached: true, participants, sessionId: sid }));
    await waitFor(() => {
      expect(reopened.result.current.isHydrating).toBe(false);
      expect(reopened.result.current.session.messages[0]?.meta?.error?.code).toBe('internal_error');
    });
    expect(reopened.result.current.session.id).toBe(sid);
    expect(reopened.result.current.session.messages).toHaveLength(1);
    expect(reopened.result.current.session.messages[0]).toMatchObject({ id: savedId, role: 'user', content: 'Detached captured failure words', meta: { kind: 'failed-conversation-attempt', failedAttempt: { v: 1, runId: 'conv-run-1', nodeId: 'gate', eventId: 'failure-1', sequence: 1, startSeq: 0, turnIndex: 1, code: 'internal_error' } } });
    expect(vi.mocked(listChatSessionMessagesPage).mock.calls.slice(before.reads)).toEqual([[sid, { limit: 50 }]]);
    expect(openConversationSessionMock).toHaveBeenCalledTimes(before.opens);
    expect(sendConversationTurnMock).toHaveBeenCalledTimes(before.sends);
    expect(appendChatMessage).toHaveBeenCalledTimes(before.appends);
    await act(async () => { await reopened.result.current.send('A distinct current question', CONFIG); });
    expect(sendConversationTurnMock).toHaveBeenCalledTimes(before.sends + 1);
    expect(sendConversationTurnMock.mock.lastCall?.[2]).toEqual(expect.objectContaining({ content: 'A distinct current question' }));
    expect(JSON.stringify(sendConversationTurnMock.mock.lastCall?.[2])).not.toContain('Detached captured failure words');
    expect(sendConversationTurnMock.mock.lastCall?.[3]).toBe(0);
    expect(reopened.result.current.session.messages.filter(message => message.id === savedId)).toHaveLength(1);
    expect(localStorage.getItem('openwop-app.chat.session')).toBe(mainSlot);
    reopened.unmount();
  });

  it.each(['auth', 'load'] as const)('retires a detached agent held failure save on %s without releasing a current session operation', async retirement => {
    const mainSlot = JSON.stringify({ id: 'untouched-main-chat', messages: [] });
    localStorage.setItem('openwop-app.chat.session', mainSlot);
    const participants = ['agent:host:guide'];
    failNextAsyncTurn();
    let resolveOld: (row: Awaited<ReturnType<typeof appendChatMessage>>) => void = () => undefined;
    vi.mocked(appendChatMessage).mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    const mounted = renderHook(() => useChatSession({ persist: true, detached: true, participants }));
    const oldSID = mounted.result.current.session.id;
    let oldSending = Promise.resolve();
    act(() => { oldSending = mounted.result.current.send('Detached obsolete failure words', CONFIG); });
    await waitFor(() => expect(appendChatMessage).toHaveBeenCalledTimes(1));
    const oldCall = vi.mocked(appendChatMessage).mock.calls[0];
    if (!oldCall) throw new Error('missing detached held append');
    expect(oldCall[0]).toBe(oldSID);
    expect(appendSignal(oldCall[2])?.aborted).toBe(false);
    if (retirement === 'auth') {
      act(() => { fireAuthChanged(); });
      expect(appendSignal(oldCall[2])?.aborted).toBe(true);
    }
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [], nextCursor: 'current-detached-older' });
    await act(async () => { await mounted.result.current.loadSessionFromBackend('current-detached-session'); });
    let resolveCurrent: (result: Awaited<ReturnType<Transport['sendConversationTurn']>>) => void = () => undefined;
    sendConversationTurnMock.mockImplementationOnce(() => new Promise(resolve => { resolveCurrent = resolve; }));
    let currentSending = Promise.resolve();
    act(() => { currentSending = mounted.result.current.send('Current detached manual question', CONFIG); });
    await waitFor(() => expect(sendConversationTurnMock).toHaveBeenCalledTimes(2));
    expect(mounted.result.current.isSending).toBe(true);
    await act(async () => {
      resolveOld({ sessionId: oldSID, messageId: savedId, role: 'user', content: oldCall[1].content, meta: oldCall[1].meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' });
      await oldSending;
    });
    expect(appendSignal(oldCall[2])?.aborted).toBe(true);
    expect(mounted.result.current.session.id).toBe('current-detached-session');
    expect(mounted.result.current.isSending).toBe(true);
    expect(mounted.result.current.hasOlderMessages).toBe(true);
    expect(mounted.result.current.isLoadingEarlier).toBe(false);
    expect(mounted.result.current.session.messages.some(message => message.id === savedId || message.content === 'Detached obsolete failure words')).toBe(false);
    expect(appendChatMessage).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveCurrent({ turns: [{ messageId: 'current:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'Current detached manual question', ts: 0 }, { messageId: 'current:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'Current detached answer', ts: 0 }], lastSeq: 2 });
      await currentSending;
    });
    expect(mounted.result.current.isSending).toBe(false);
    expect(mounted.result.current.session.messages.some(message => message.content === 'Current detached answer')).toBe(true);
    expect(mounted.result.current.hasOlderMessages).toBe(true);
    await act(async () => { await mounted.result.current.loadEarlierMessages(); });
    expect(vi.mocked(listChatSessionMessagesPage).mock.lastCall).toEqual(['current-detached-session', { limit: 50, before: 'current-detached-older' }]);
    expect(localStorage.getItem('openwop-app.chat.session')).toBe(mainSlot);
    mounted.unmount();
  });

  it('releases sending and stream cleanup when continuity never acknowledges, without a failure POST', async () => {
    vi.useFakeTimers(); failNextAsyncTurn();
    vi.mocked(setConversationRun).mockImplementationOnce(() => new Promise(() => undefined));
    const mounted = renderHook(() => useChatSession({ persist: true }));
    let sending = Promise.resolve();
    await act(async () => { sending = mounted.result.current.send('Recoverable bind-timeout text', CONFIG); await vi.waitFor(() => expect(setConversationRun).toHaveBeenCalledTimes(1)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); await sending; });
    expect(mounted.result.current.isSending).toBe(false);
    expect(appendChatMessage).not.toHaveBeenCalled();
    expect(mounted.result.current.session.messages.some(m => m.content === 'Recoverable bind-timeout text' && m.meta?.kind === 'failed-attempt-unsaved')).toBe(true);
    expect(closeSpy).toHaveBeenCalled(); mounted.unmount();
  });
  it('aborts an unacknowledged append at its deadline and does not adopt a late save', async () => {
    vi.useFakeTimers(); failNextAsyncTurn();
    let resolveAppend: (row: Awaited<ReturnType<typeof appendChatMessage>>) => void = () => undefined;
    vi.mocked(appendChatMessage).mockImplementationOnce(() => new Promise(resolve => { resolveAppend = resolve; }));
    const mounted = renderHook(() => useChatSession({ persist: true }));
    let sending = Promise.resolve();
    await act(async () => { sending = mounted.result.current.send('Recoverable append-timeout text', CONFIG); await vi.waitFor(() => expect(appendChatMessage).toHaveBeenCalledTimes(1)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); await sending; });
    expect(mounted.result.current.isSending).toBe(false);
    expect(appendSignal(vi.mocked(appendChatMessage).mock.calls[0]?.[2])?.aborted).toBe(true);
    const call = vi.mocked(appendChatMessage).mock.calls[0];
    if (!call) throw new Error('no optional append');
    await act(async () => { resolveAppend({ sessionId: call[0], messageId: savedId, role: 'user', content: call[1].content, meta: call[1].meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' }); await Promise.resolve(); });
    expect(mounted.result.current.session.messages.some(m => m.id === savedId)).toBe(false);
    expect(mounted.result.current.session.messages.some(m => m.content === 'Recoverable append-timeout text')).toBe(true);
    mounted.unmount();
  });
  it('retains an unconfirmed captured prompt through the next successful canonical merge', async () => {
    failNextAsyncTurn(); vi.mocked(appendChatMessage).mockRejectedValueOnce(new Error('acknowledgement unavailable'));
    const mounted = renderHook(() => useChatSession({ persist: true }));
    await act(async () => { await mounted.result.current.send('Copyable unsuccessful prompt', CONFIG); });
    await act(async () => { await mounted.result.current.send('next canonical question', CONFIG); });
    expect(mounted.result.current.session.messages.some(m => m.content === 'Copyable unsuccessful prompt')).toBe(true);
    expect(mounted.result.current.session.messages.some(m => m.content === 'ok')).toBe(true);
    expect(mounted.result.current.isSending).toBe(false); mounted.unmount();
  });
  it('aborts an owned pending save on auth change and refuses its eventual acknowledgement', async () => {
    failNextAsyncTurn();
    let resolveAppend: (row: Awaited<ReturnType<typeof appendChatMessage>>) => void = () => undefined;
    vi.mocked(appendChatMessage).mockImplementationOnce(() => new Promise(resolve => { resolveAppend = resolve; }));
    const mounted = renderHook(() => useChatSession({ persist: true }));
    let sending = Promise.resolve();
    await act(async () => {
      sending = mounted.result.current.send('Old-owner captured prompt', CONFIG);
      await vi.waitFor(() => expect(appendChatMessage).toHaveBeenCalledTimes(1));
    });
    const call = vi.mocked(appendChatMessage).mock.calls[0];
    if (!call) throw new Error('no owned append');
    await act(async () => { fireAuthChanged(); await sending; });
    expect(appendSignal(call[2])?.aborted).toBe(true);
    await act(async () => { resolveAppend({ sessionId: call[0], messageId: savedId, role: 'user', content: call[1].content, meta: call[1].meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' }); await Promise.resolve(); });
    expect(mounted.result.current.session.messages.some(m => m.id === savedId)).toBe(false);
    expect(mounted.result.current.isSending).toBe(false); mounted.unmount();
  });
  it('never starts the optional failure POST after an owner change while binding', async () => {
    failNextAsyncTurn();
    let resolveBind: () => void = () => undefined;
    vi.mocked(setConversationRun).mockImplementationOnce(() => new Promise(resolve => { resolveBind = resolve; }));
    const mounted = renderHook(() => useChatSession({ persist: true }));
    let sending = Promise.resolve();
    await act(async () => {
      sending = mounted.result.current.send('Old-owner bind prompt', CONFIG);
      await vi.waitFor(() => expect(setConversationRun).toHaveBeenCalledTimes(1));
    });
    await act(async () => { fireAuthChanged(); resolveBind(); await sending; });
    expect(appendChatMessage).not.toHaveBeenCalled();
    expect(mounted.result.current.isSending).toBe(false); mounted.unmount();
  });

  it('preserves a queued deletion when a pending canonical exchange merges in the same React batch', async () => {
    failNextAsyncTurn();
    vi.mocked(appendChatMessage).mockImplementationOnce(async (sessionId, message) => ({ sessionId, messageId: savedId, role: 'user', content: message.content, meta: message.meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' }));
    const mounted = renderHook(() => useChatSession({ persist: true }));
    await act(async () => { await mounted.result.current.send('Text that is subsequently deleted', CONFIG); });
    const sid = mounted.result.current.session.id;
    const saved = mounted.result.current.session.messages.find(m => m.id === savedId);
    expect(saved?.meta?.failedAttempt?.eventId).toBe('failure-1');
    let resolveExchange: (result: Awaited<ReturnType<Transport['sendConversationTurn']>>) => void = () => undefined;
    sendConversationTurnMock.mockImplementationOnce(() => new Promise(resolve => { resolveExchange = resolve; }));
    let sending = Promise.resolve();
    await act(async () => {
      sending = mounted.result.current.send('Later successful question', CONFIG);
      await vi.waitFor(() => expect(sendConversationTurnMock).toHaveBeenCalledTimes(2));
    });
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [{ sessionId: sid, messageId: savedId, role: 'user', content: '{"deleted":true}', meta: JSON.stringify({ kind: 'failed-conversation-attempt', failedAttempt: saved?.meta?.failedAttempt, deletedAt: '2026-11-09T00:01:00.000Z' }), createdAt: '2026-11-09T00:00:00.000Z' }], nextCursor: null });
    await act(async () => {
      await mounted.result.current.refreshNewestMessages(sid, [savedId]);
      resolveExchange({ turns: [{ messageId: 'success:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'Later successful question', ts: 0 }, { messageId: 'success:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'Later successful reply', ts: 0 }], lastSeq: 3 });
      await sending;
    });
    const deleted = mounted.result.current.session.messages.filter(m => m.id === savedId);
    expect(deleted).toHaveLength(1);
    expect(deleted[0]?.meta?.deletedAt).toBe('2026-11-09T00:01:00.000Z');
    expect(deleted[0]?.content).toBe('');
    expect(mounted.result.current.session.messages.some(m => m.content === 'Text that is subsequently deleted')).toBe(false);
    expect(mounted.result.current.session.messages.some(m => m.content === 'Later successful reply')).toBe(true);
    mounted.unmount();
  });

  it('never opts an ephemeral failed turn into session or failure-row persistence', async () => {
    failNextAsyncTurn();
    const mounted = renderHook(() => useChatSession({ persist: false }));
    await act(async () => { await mounted.result.current.send('Ephemeral captured text', CONFIG); });
    expect(createChatSession).not.toHaveBeenCalled();
    expect(setConversationRun).not.toHaveBeenCalled();
    expect(appendChatMessage).not.toHaveBeenCalled();
    expect(mounted.result.current.session.messages.some(m => m.content === 'Ephemeral captured text')).toBe(true);
    expect(mounted.result.current.isSending).toBe(false); mounted.unmount();
  });
  it('does not manufacture durable evidence for a synchronous exchange error', async () => {
    sendConversationTurnMock.mockRejectedValueOnce(Object.assign(new Error('request failed before an event was observed'), { code: 'internal_error' }));
    const mounted = renderHook(() => useChatSession({ persist: true }));
    await act(async () => { await mounted.result.current.send('No-event captured text', CONFIG); });
    expect(appendChatMessage).not.toHaveBeenCalled();
    expect(mounted.result.current.session.messages.some(m => m.content === 'No-event captured text' && m.meta?.kind === 'failed-attempt-unsaved')).toBe(true);
    expect(mounted.result.current.isSending).toBe(false); mounted.unmount();
  });

  it('does not let an old deferred save release the busy state of a new session send', async () => {
    failNextAsyncTurn();
    let resolveAppend: (row: Awaited<ReturnType<typeof appendChatMessage>>) => void = () => undefined;
    vi.mocked(appendChatMessage).mockImplementationOnce(() => new Promise(resolve => { resolveAppend = resolve; }));
    const mounted = renderHook(() => useChatSession({ persist: true }));
    let oldSending = Promise.resolve();
    await act(async () => {
      oldSending = mounted.result.current.send('Old-session failed prompt', CONFIG);
      await vi.waitFor(() => expect(appendChatMessage).toHaveBeenCalledTimes(1));
    });
    const oldCall = vi.mocked(appendChatMessage).mock.calls[0];
    if (!oldCall) throw new Error('missing old pending append');
    await act(async () => { await mounted.result.current.loadSessionFromBackend('new-owned-session'); });
    let resolveNew: (result: Awaited<ReturnType<Transport['sendConversationTurn']>>) => void = () => undefined;
    sendConversationTurnMock.mockImplementationOnce(() => new Promise(resolve => { resolveNew = resolve; }));
    let newSending = Promise.resolve();
    await act(async () => {
      newSending = mounted.result.current.send('New-session pending question', CONFIG);
      await vi.waitFor(() => expect(sendConversationTurnMock).toHaveBeenCalledTimes(2));
    });
    expect(mounted.result.current.isSending).toBe(true);
    await act(async () => {
      resolveAppend({ sessionId: oldCall[0], messageId: savedId, role: 'user', content: oldCall[1].content, meta: oldCall[1].meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' });
      await oldSending;
    });
    expect(mounted.result.current.session.id).toBe('new-owned-session');
    expect(mounted.result.current.isSending).toBe(true);
    expect(mounted.result.current.session.messages.some(m => m.id === savedId)).toBe(false);
    await act(async () => {
      resolveNew({ turns: [{ messageId: 'new:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'New-session pending question', ts: 0 }, { messageId: 'new:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'New-session answer', ts: 0 }], lastSeq: 2 });
      await newSending;
    });
    expect(mounted.result.current.isSending).toBe(false);
    expect(mounted.result.current.session.messages.some(m => m.content === 'New-session answer')).toBe(true);
    mounted.unmount();
  });

  it('retries the normalized user presentation with its own captured text exactly once', async () => {
    failNextAsyncTurn();
    vi.mocked(appendChatMessage).mockImplementationOnce(async (sessionId, message) => ({ sessionId, messageId: savedId, role: 'user', content: message.content, meta: message.meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' }));
    const mounted = renderHook(() => useChatSession({ persist: true }));
    await act(async () => { await mounted.result.current.send('Exact captured retry words', CONFIG); });
    await act(async () => { await mounted.result.current.regenerate(savedId, CONFIG); });
    expect(sendConversationTurnMock).toHaveBeenCalledTimes(2);
    expect(sendConversationTurnMock.mock.calls[1]?.[2].content).toBe('Exact captured retry words');
    expect(mounted.result.current.isSending).toBe(false); mounted.unmount();
  });
  it('does not dispatch a retry for a deleted normalized presentation', async () => {
    failNextAsyncTurn();
    vi.mocked(appendChatMessage).mockImplementationOnce(async (sessionId, message) => ({ sessionId, messageId: savedId, role: 'user', content: message.content, meta: message.meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' }));
    const mounted = renderHook(() => useChatSession({ persist: true }));
    await act(async () => { await mounted.result.current.send('Deleted retry words', CONFIG); });
    const sid = mounted.result.current.session.id;
    const saved = mounted.result.current.session.messages.find(m => m.id === savedId);
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [{ sessionId: sid, messageId: savedId, role: 'user', content: '{"deleted":true}', meta: JSON.stringify({ kind: 'failed-conversation-attempt', failedAttempt: saved?.meta?.failedAttempt, deletedAt: '2026-11-09T00:01:00.000Z' }), createdAt: '2026-11-09T00:00:00.000Z' }], nextCursor: null });
    await act(async () => { await mounted.result.current.refreshNewestMessages(sid, [savedId]); });
    await act(async () => { await mounted.result.current.regenerate(savedId, CONFIG); });
    expect(sendConversationTurnMock).toHaveBeenCalledTimes(1);
    expect(mounted.result.current.session.messages.find(m => m.id === savedId)?.content).toBe(''); mounted.unmount();
  });

  it('retires the same-session conversation send on auth rotation without keeping a permanent thinking target', async () => {
    let resolveExchange: (result: Awaited<ReturnType<Transport['sendConversationTurn']>>) => void = () => undefined;
    sendConversationTurnMock.mockImplementationOnce(() => new Promise(resolve => { resolveExchange = resolve; }));
    const mounted = renderHook(() => useChatSession({ persist: true }));
    const sid = mounted.result.current.session.id;
    let sending = Promise.resolve();
    await act(async () => {
      sending = mounted.result.current.send('Same-session pre-rotation prompt', CONFIG);
      await vi.waitFor(() => expect(sendConversationTurnMock).toHaveBeenCalledTimes(1));
    });
    expect(mounted.result.current.isSending).toBe(true);
    expect(mounted.result.current.session.messages.some(m => m.isStreaming)).toBe(true);
    await act(async () => { fireAuthChanged(); });
    expect(mounted.result.current.session.id).toBe(sid);
    expect(mounted.result.current.isSending).toBe(false);
    expect(mounted.result.current.session.messages.some(m => m.isStreaming)).toBe(false);
    expect(closeSpy).toHaveBeenCalled();
    await act(async () => {
      resolveExchange({ turns: [{ messageId: 'obsolete:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'Same-session pre-rotation prompt', ts: 0 }, { messageId: 'obsolete:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'Obsolete response must not be adopted', ts: 0 }], lastSeq: 2 });
      await sending;
    });
    expect(mounted.result.current.isSending).toBe(false);
    expect(mounted.result.current.session.messages.some(m => m.content === 'Obsolete response must not be adopted')).toBe(false);
    expect(sendConversationTurnMock).toHaveBeenCalledTimes(1);
    expect(appendChatMessage).not.toHaveBeenCalled(); mounted.unmount();
  });

  it('does not flush a pre-invalidation buffered token tail into the next conversation target', async () => {
    vi.useFakeTimers();
    let resolveOld: (result: Awaited<ReturnType<Transport['sendConversationTurn']>>) => void = () => undefined;
    let resolveNew: (result: Awaited<ReturnType<Transport['sendConversationTurn']>>) => void = () => undefined;
    sendConversationTurnMock.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    const mounted = renderHook(() => useChatSession({ persist: true }));
    let oldSending = Promise.resolve();
    await act(async () => {
      oldSending = mounted.result.current.send('Old buffered request', CONFIG);
      await vi.waitFor(() => expect(sendConversationTurnMock).toHaveBeenCalledTimes(1));
    });
    if (!captured) throw new Error('no old actual transport subscription');
    await act(async () => {
      await captured!.onEvent({ eventId: 'old-buffer', runId: 'conv-run-1', nodeId: 'gate', type: 'output.chunk', sequence: 1, timestamp: '2026-11-09T00:00:00.000Z', schemaVersion: 3, payload: { chunk: 'Obsolete buffered tail' } });
      fireAuthChanged();
    });
    sendConversationTurnMock.mockImplementationOnce(() => new Promise(resolve => { resolveNew = resolve; }));
    let newSending = Promise.resolve();
    await act(async () => {
      newSending = mounted.result.current.send('New target question', CONFIG);
      await vi.waitFor(() => expect(sendConversationTurnMock).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(mounted.result.current.isSending).toBe(true);
    expect(mounted.result.current.session.messages.some(m => m.isStreaming && typeof m.content === 'string' && m.content.includes('Obsolete buffered tail'))).toBe(false);
    await act(async () => { resolveOld({ turns: [], lastSeq: 0 }); await oldSending; });
    expect(mounted.result.current.isSending).toBe(true);
    await act(async () => {
      resolveNew({ turns: [{ messageId: 'next:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'New target question', ts: 0 }, { messageId: 'next:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'New target reply', ts: 0 }], lastSeq: 2 });
      await newSending;
    });
    expect(mounted.result.current.session.messages.some(m => m.content === 'New target reply')).toBe(true);
    expect(mounted.result.current.session.messages.some(m => typeof m.content === 'string' && m.content.includes('Obsolete buffered tail'))).toBe(false);
    mounted.unmount();
  });

  it('retires only the old conversation stream while leaving a newer workflow subscription and card usable', async () => {
    failNextAsyncTurn();
    let resolveAppend: (row: Awaited<ReturnType<typeof appendChatMessage>>) => void = () => undefined;
    vi.mocked(appendChatMessage).mockImplementationOnce(() => new Promise(resolve => { resolveAppend = resolve; }));
    const mounted = renderHook(() => useChatSession({ persist: true }));
    let oldSending = Promise.resolve();
    await act(async () => {
      oldSending = mounted.result.current.send('Old conversation save', CONFIG);
      await vi.waitFor(() => expect(appendChatMessage).toHaveBeenCalledTimes(1));
    });
    const oldSubscription = captured;
    const oldCall = vi.mocked(appendChatMessage).mock.calls[0];
    if (!oldSubscription || !oldCall) throw new Error('missing old owned operation');
    await act(async () => { await mounted.result.current.runWorkflowMention(MENTION, 'independent workflow input'); });
    const workflowSubscription = captured;
    if (!workflowSubscription || workflowSubscription === oldSubscription) throw new Error('no new workflow subscription');
    expect(workflowSubscription.runId).toBe('run-1');
    await act(async () => { fireAuthChanged(); await oldSending; });
    expect(oldSubscription.sub.close).toHaveBeenCalled();
    expect(workflowSubscription.sub.close).not.toHaveBeenCalled();
    await act(async () => {
      resolveAppend({ sessionId: oldCall[0], messageId: savedId, role: 'user', content: oldCall[1].content, meta: oldCall[1].meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' });
      await workflowSubscription.onEvent(evt('run.completed', {}));
    });
    expect(mounted.result.current.session.messages.find(m => m.workflowRun?.runId === 'run-1')?.workflowRun?.status).toBe('completed');
    expect(workflowSubscription.sub.close).toHaveBeenCalled();
    expect(mounted.result.current.session.messages.some(m => m.id === savedId)).toBe(false); mounted.unmount();
  });

  it('cancels a held A frame on load-B/send-B and does not let old cleanup cancel the newer B frame', async () => {
    const originalRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
    const originalCancel = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame');
    const frames = new Map<number, FrameRequestCallback>(); let nextFrame = 0;
    Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, writable: true, value: (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame; } });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', { configurable: true, writable: true, value: (frame: number) => { frames.delete(frame); } });
    let resolveA: (result: Awaited<ReturnType<Transport['sendConversationTurn']>>) => void = () => undefined;
    let resolveB: (result: Awaited<ReturnType<Transport['sendConversationTurn']>>) => void = () => undefined;
    sendConversationTurnMock.mockImplementationOnce(() => new Promise(resolve => { resolveA = resolve; }));
    const mounted = renderHook(() => useChatSession({ persist: true }));
    try {
      let sendingA = Promise.resolve();
      await act(async () => { sendingA = mounted.result.current.send('Session A request', CONFIG); await vi.waitFor(() => expect(sendConversationTurnMock).toHaveBeenCalledTimes(1)); });
      const subscriptionA = captured; if (!subscriptionA) throw new Error('missing A subscription');
      await act(async () => { await subscriptionA.onEvent({ eventId: 'a-chunk', runId: 'conv-run-1', nodeId: 'gate', type: 'output.chunk', sequence: 1, timestamp: '2026-11-09T00:00:00.000Z', schemaVersion: 3, payload: { chunk: 'Old A buffered tail' } }); });
      expect(frames.size).toBe(1); // Prove the real batcher has not flushed A.
      await act(async () => { await mounted.result.current.loadSessionFromBackend('session-b'); });
      sendConversationTurnMock.mockImplementationOnce(() => new Promise(resolve => { resolveB = resolve; }));
      let sendingB = Promise.resolve();
      await act(async () => { sendingB = mounted.result.current.send('Session B request', CONFIG); await vi.waitFor(() => expect(sendConversationTurnMock).toHaveBeenCalledTimes(2)); });
      expect(frames.size).toBe(0);
      const subscriptionB = captured; if (!subscriptionB || subscriptionB === subscriptionA) throw new Error('missing B subscription');
      await act(async () => { await subscriptionB.onEvent({ eventId: 'b-chunk', runId: 'conv-run-1', nodeId: 'gate', type: 'output.chunk', sequence: 1, timestamp: '2026-11-09T00:00:01.000Z', schemaVersion: 3, payload: { chunk: 'Current B tail' } }); });
      expect(frames.size).toBe(1);
      await act(async () => { resolveA({ turns: [], lastSeq: 0 }); await sendingA; });
      expect(frames.size).toBe(1); expect(mounted.result.current.isSending).toBe(true);
      await act(async () => { for (const [id, callback] of [...frames]) { frames.delete(id); callback(0); } });
      expect(mounted.result.current.session.messages.some(m => m.isStreaming && m.content === 'Current B tail')).toBe(true);
      expect(mounted.result.current.session.messages.some(m => typeof m.content === 'string' && m.content.includes('Old A buffered tail'))).toBe(false);
      await act(async () => { resolveB({ turns: [{ messageId: 'b:1:user', role: 'user', turnIndex: 1, from: 'user', content: 'Session B request', ts: 0 }, { messageId: 'b:2:agent', role: 'agent', turnIndex: 2, from: 'assistant', content: 'B canonical answer', ts: 0 }], lastSeq: 2 }); await sendingB; });
      expect(mounted.result.current.isSending).toBe(false);
    } finally {
      mounted.unmount();
      if (originalRaf) Object.defineProperty(globalThis, 'requestAnimationFrame', originalRaf); else Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
      if (originalCancel) Object.defineProperty(globalThis, 'cancelAnimationFrame', originalCancel); else Reflect.deleteProperty(globalThis, 'cancelAnimationFrame');
    }
  });

  it('reconciles timeout then committed GET once and stays deduplicated through later canonical success', async () => {
    vi.useFakeTimers(); failNextAsyncTurn();
    let acknowledgeLate: (row: Awaited<ReturnType<typeof appendChatMessage>>) => void = () => undefined;
    vi.mocked(appendChatMessage).mockImplementationOnce(() => new Promise(resolve => { acknowledgeLate = resolve; }));
    const mounted = renderHook(() => useChatSession({ persist: true })); let sending = Promise.resolve();
    await act(async () => { sending = mounted.result.current.send('Late committed exact text', CONFIG); await vi.waitFor(() => expect(appendChatMessage).toHaveBeenCalledTimes(1)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); await sending; });
    expect(mounted.result.current.session.messages).toHaveLength(2);
    const call = vi.mocked(appendChatMessage).mock.calls[0]; if (!call) throw new Error('no timed-out append');
    const row = { sessionId: call[0], messageId: savedId, role: 'user' as const, content: call[1].content, meta: call[1].meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' };
    vi.mocked(listChatSessionMessagesPage).mockResolvedValue({ messages: [row], nextCursor: null });
    await act(async () => { await mounted.result.current.refreshNewestMessages(call[0]); });
    expect(mounted.result.current.session.messages.map(m => m.id)).toEqual([savedId]);
    expect(mounted.result.current.session.messages[0]?.content).toBe('Late committed exact text');
    await act(async () => { acknowledgeLate({ ...row, content: JSON.stringify({ role: 'user', content: 'Late response must not replace read text', createdAt: '2026-11-09T00:00:00.000Z' }) }); await Promise.resolve(); });
    expect(mounted.result.current.session.messages[0]?.content).toBe('Late committed exact text');
    await act(async () => { await mounted.result.current.refreshNewestMessages(call[0]); });
    expect(mounted.result.current.session.messages.map(m => m.id)).toEqual([savedId]);
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [{ ...row, content: '{"deleted":true}', meta: JSON.stringify({ ...JSON.parse(row.meta ?? '{}'), deletedAt: '2026-11-09T00:01:00.000Z' }) }], nextCursor: null });
    await act(async () => { await mounted.result.current.refreshNewestMessages(call[0]); });
    await act(async () => { await mounted.result.current.send('Next canonical request', CONFIG); });
    expect(mounted.result.current.session.messages.filter(m => m.id === savedId)).toHaveLength(1);
    expect(mounted.result.current.session.messages.find(m => m.id === savedId)?.content).toBe('');
    expect(mounted.result.current.session.messages.find(m => m.id === savedId)?.meta?.deletedAt).toBe('2026-11-09T00:01:00.000Z');
    expect(mounted.result.current.session.messages.some(m => m.meta?.kind === 'failed-attempt-unsaved')).toBe(false);
    expect(mounted.result.current.session.messages.some(m => m.content === 'ok')).toBe(true); mounted.unmount();
  });
  it('uses a fresh GET after a lost append response without adopting that POST as acknowledged', async () => {
    failNextAsyncTurn(); vi.mocked(appendChatMessage).mockRejectedValueOnce(new Error('response lost after possible commit'));
    const mounted = renderHook(() => useChatSession({ persist: true }));
    await act(async () => { await mounted.result.current.send('Lost response exact text', CONFIG); });
    expect(mounted.result.current.session.messages).toHaveLength(2);
    const call = vi.mocked(appendChatMessage).mock.calls[0]; if (!call) throw new Error('no attempted append');
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [{ sessionId: call[0], messageId: savedId, role: 'user', content: call[1].content, meta: call[1].meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' }], nextCursor: null });
    await act(async () => { await mounted.result.current.refreshNewestMessages(call[0]); });
    expect(mounted.result.current.session.messages.map(m => m.id)).toEqual([savedId]);
    expect(appendChatMessage).toHaveBeenCalledTimes(1); mounted.unmount();
  });
  it.each(['Other browser captured text', '<<redacted:synthetic>>'])('leaves conflicting or redacted late-read text unconfirmed: %s', async normalizedText => {
      failNextAsyncTurn(); vi.mocked(appendChatMessage).mockRejectedValueOnce(new Error('unknown acknowledgement'));
      const mounted = renderHook(() => useChatSession({ persist: true }));
      await act(async () => { await mounted.result.current.send('Original local captured text', CONFIG); });
      const call = vi.mocked(appendChatMessage).mock.calls[0]; if (!call) throw new Error('no attempted append');
      vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [{ sessionId: call[0], messageId: savedId, role: 'user', content: JSON.stringify({ role: 'user', content: normalizedText, createdAt: '2026-11-09T00:00:00.000Z' }), meta: call[1].meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' }], nextCursor: null });
      await act(async () => { await mounted.result.current.refreshNewestMessages(call[0]); });
      expect(mounted.result.current.session.messages.some(m => m.content === 'Original local captured text' && m.meta?.kind === 'failed-attempt-unsaved')).toBe(true);
      expect(mounted.result.current.session.messages.find(m => m.id === savedId)?.content).toBe(normalizedText);
      expect(mounted.result.current.session.messages).toHaveLength(3); mounted.unmount();
  });
  it('keeps a first-read tombstone blank while leaving unproven local correspondence explicitly unconfirmed', async () => {
    failNextAsyncTurn(); vi.mocked(appendChatMessage).mockRejectedValueOnce(new Error('unknown acknowledgement'));
    const mounted = renderHook(() => useChatSession({ persist: true }));
    await act(async () => { await mounted.result.current.send('Ambiguous local words', CONFIG); });
    const call = vi.mocked(appendChatMessage).mock.calls[0]; if (!call) throw new Error('no attempted append');
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [{ sessionId: call[0], messageId: savedId, role: 'user', content: '{"deleted":true}', meta: JSON.stringify({ ...JSON.parse(call[1].meta ?? '{}'), deletedAt: '2026-11-09T00:01:00.000Z' }), createdAt: '2026-11-09T00:00:00.000Z' }], nextCursor: null });
    await act(async () => { await mounted.result.current.refreshNewestMessages(call[0]); });
    expect(mounted.result.current.session.messages.find(m => m.id === savedId)?.content).toBe('');
    expect(mounted.result.current.session.messages.find(m => m.id === savedId)?.meta?.error).toBeUndefined();
    expect(mounted.result.current.session.messages.some(m => m.content === 'Ambiguous local words' && m.meta?.kind === 'failed-attempt-unsaved')).toBe(true); mounted.unmount();
  });
  it('discards an auth-obsolete exact read rather than consuming the current local recovery pair', async () => {
    failNextAsyncTurn(); vi.mocked(appendChatMessage).mockRejectedValueOnce(new Error('unknown acknowledgement'));
    const mounted = renderHook(() => useChatSession({ persist: true }));
    await act(async () => { await mounted.result.current.send('Auth-owned recovery words', CONFIG); });
    const call = vi.mocked(appendChatMessage).mock.calls[0]; if (!call) throw new Error('no attempted append');
    let resolveRead: (page: Awaited<ReturnType<typeof listChatSessionMessagesPage>>) => void = () => undefined;
    vi.mocked(listChatSessionMessagesPage).mockImplementationOnce(() => new Promise(resolve => { resolveRead = resolve; }));
    let reading = Promise.resolve();
    await act(async () => { reading = mounted.result.current.refreshNewestMessages(call[0]); });
    await act(async () => { fireAuthChanged(); resolveRead({ messages: [{ sessionId: call[0], messageId: savedId, role: 'user', content: call[1].content, meta: call[1].meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' }], nextCursor: null }); await reading; });
    expect(mounted.result.current.session.messages.some(m => m.id === savedId)).toBe(false);
    expect(mounted.result.current.session.messages.some(m => m.content === 'Auth-owned recovery words')).toBe(true); mounted.unmount();
  });
  it('rejects a same-SID ABA refresh after intervening session loads', async () => {
    const mounted = renderHook(() => useChatSession({ persist: true })); const sid = mounted.result.current.session.id;
    let resolveOld: (page: Awaited<ReturnType<typeof listChatSessionMessagesPage>>) => void = () => undefined;
    vi.mocked(listChatSessionMessagesPage).mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    let reading = Promise.resolve(); await act(async () => { reading = mounted.result.current.refreshNewestMessages(sid); });
    await act(async () => { await mounted.result.current.loadSessionFromBackend('other-session'); await mounted.result.current.loadSessionFromBackend(sid); });
    await act(async () => { resolveOld({ messages: [{ sessionId: sid, messageId: 'stale-read', role: 'user', content: 'obsolete A read', meta: null, createdAt: '2026-11-09T00:00:00.000Z' }], nextCursor: null }); await reading; });
    expect(mounted.result.current.session.id).toBe(sid);
    expect(mounted.result.current.session.messages.some(m => m.id === 'stale-read')).toBe(false); mounted.unmount();
  });
  it('does not let an old older-page completion replace a new loader cursor or loading state', async () => {
    const mounted = renderHook(() => useChatSession({ persist: true }));
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [], nextCursor: 'cursor-a' });
    await act(async () => { await mounted.result.current.loadSessionFromBackend('session-a'); });
    let resolveA: (page: Awaited<ReturnType<typeof listChatSessionMessagesPage>>) => void = () => undefined;
    let resolveB: (page: Awaited<ReturnType<typeof listChatSessionMessagesPage>>) => void = () => undefined;
    vi.mocked(listChatSessionMessagesPage).mockImplementationOnce(() => new Promise(resolve => { resolveA = resolve; }));
    let readingA = Promise.resolve(); await act(async () => { readingA = mounted.result.current.loadEarlierMessages(); });
    expect(mounted.result.current.isLoadingEarlier).toBe(true);
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [], nextCursor: 'cursor-b' });
    await act(async () => { await mounted.result.current.loadSessionFromBackend('session-b'); });
    expect(mounted.result.current.isLoadingEarlier).toBe(false);
    vi.mocked(listChatSessionMessagesPage).mockImplementationOnce(() => new Promise(resolve => { resolveB = resolve; }));
    let readingB = Promise.resolve(); await act(async () => { readingB = mounted.result.current.loadEarlierMessages(); });
    expect(vi.mocked(listChatSessionMessagesPage).mock.lastCall?.[1].before).toBe('cursor-b');
    await act(async () => { resolveA({ messages: [{ sessionId: 'session-a', messageId: 'stale-a', role: 'user', content: 'stale page', meta: null, createdAt: '2026-11-09T00:00:00.000Z' }], nextCursor: 'bad-stale-cursor' }); await readingA; });
    expect(mounted.result.current.isLoadingEarlier).toBe(true); expect(mounted.result.current.hasOlderMessages).toBe(true);
    expect(mounted.result.current.session.messages.some(m => m.id === 'stale-a')).toBe(false);
    await act(async () => { resolveB({ messages: [], nextCursor: null }); await readingB; });
    expect(mounted.result.current.isLoadingEarlier).toBe(false); expect(mounted.result.current.hasOlderMessages).toBe(false); mounted.unmount();
  });

  it('reconciles an exact older-page proof at the local pair anchor without changing ordinary row order', async () => {
    const mounted = renderHook(() => useChatSession({ persist: true }));
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [{ sessionId: 'private-older', messageId: 'ordinary-before', role: 'user', content: 'Ordinary retained words', meta: null, createdAt: '2026-11-08T00:00:00.000Z' }], nextCursor: 'older-proof' });
    await act(async () => { await mounted.result.current.loadSessionFromBackend('private-older'); });
    failNextAsyncTurn(); vi.mocked(appendChatMessage).mockRejectedValueOnce(new Error('unknown acknowledgement'));
    await act(async () => { await mounted.result.current.send('Older-page exact text', CONFIG); });
    const call = vi.mocked(appendChatMessage).mock.calls[0]; if (!call) throw new Error('missing attempted failed append');
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [{ sessionId: call[0], messageId: savedId, role: 'user', content: call[1].content, meta: call[1].meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' }], nextCursor: null });
    await act(async () => { await mounted.result.current.loadEarlierMessages(); });
    expect(mounted.result.current.session.messages.map(m => m.id)).toEqual(['ordinary-before', savedId]);
    expect(mounted.result.current.hasOlderMessages).toBe(false); expect(mounted.result.current.isLoadingEarlier).toBe(false); mounted.unmount();
  });
  it('retires an auth-obsolete older read without applying its late error or clearing a newer loader', async () => {
    const mounted = renderHook(() => useChatSession({ persist: true }));
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [], nextCursor: 'same-cursor' });
    await act(async () => { await mounted.result.current.loadSessionFromBackend('same-session'); });
    let rejectOld: (reason: Error) => void = () => undefined;
    vi.mocked(listChatSessionMessagesPage).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }));
    let readingOld = Promise.resolve(); await act(async () => { readingOld = mounted.result.current.loadEarlierMessages(); });
    expect(mounted.result.current.isLoadingEarlier).toBe(true);
    await act(async () => { fireAuthChanged(); });
    expect(mounted.result.current.isLoadingEarlier).toBe(false);
    let resolveNew: (page: Awaited<ReturnType<typeof listChatSessionMessagesPage>>) => void = () => undefined;
    vi.mocked(listChatSessionMessagesPage).mockImplementationOnce(() => new Promise(resolve => { resolveNew = resolve; }));
    let readingNew = Promise.resolve(); await act(async () => { readingNew = mounted.result.current.loadEarlierMessages(); });
    await act(async () => { rejectOld(new Error('obsolete error must not surface')); await readingOld; });
    expect(mounted.result.current.error).toBeNull(); expect(mounted.result.current.isLoadingEarlier).toBe(true);
    await act(async () => { resolveNew({ messages: [], nextCursor: null }); await readingNew; });
    expect(mounted.result.current.isLoadingEarlier).toBe(false); mounted.unmount();
  });
  it('does not consume a pair from a normalized row claiming another session in the read response', async () => {
    failNextAsyncTurn(); vi.mocked(appendChatMessage).mockRejectedValueOnce(new Error('unknown acknowledgement'));
    const mounted = renderHook(() => useChatSession({ persist: true }));
    await act(async () => { await mounted.result.current.send('Own-session captured text', CONFIG); });
    const call = vi.mocked(appendChatMessage).mock.calls[0]; if (!call) throw new Error('missing attempted failed append');
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [{ sessionId: 'other-session', messageId: savedId, role: 'user', content: call[1].content, meta: call[1].meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' }], nextCursor: null });
    await act(async () => { await mounted.result.current.refreshNewestMessages(call[0]); });
    expect(mounted.result.current.session.messages.some(m => m.id === savedId)).toBe(false);
    expect(mounted.result.current.session.messages.some(m => m.content === 'Own-session captured text' && m.meta?.kind === 'failed-attempt-unsaved')).toBe(true); mounted.unmount();
  });

  it.each(['A-first', 'B-first'])('keeps two independently current older lifecycle refreshes in %s completion order', async completionOrder => {
    const sid = 'concurrent-lifecycle';
    const row = (messageId: string, content: string, meta: string | null = null) => ({ sessionId: sid, messageId, role: 'user' as const, content, meta, createdAt: '2026-11-09T00:00:00.000Z' });
    const mounted = renderHook(() => useChatSession({ persist: true }));
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [row('old-a', 'A before edit'), row('old-b', 'B before edit')], nextCursor: 'initial-older' });
    await act(async () => { await mounted.result.current.loadSessionFromBackend(sid); });
    const subscriptionsBefore = subscribeCount;
    const closesBefore = closeSpy.mock.calls.length;
    let resolveA: (page: Awaited<ReturnType<typeof listChatSessionMessagesPage>>) => void = () => undefined;
    let resolveB: (page: Awaited<ReturnType<typeof listChatSessionMessagesPage>>) => void = () => undefined;
    let newestReads = 0;
    vi.mocked(listChatSessionMessagesPage).mockImplementation((_sessionId, options) => {
      if (!options.before) {
        newestReads++;
        return Promise.resolve({ messages: [row('newest', 'Unrelated newest row')], nextCursor: newestReads === 1 ? 'cursor-a' : 'cursor-b' });
      }
      if (options.before === 'cursor-a') return new Promise(resolve => { resolveA = resolve; });
      if (options.before === 'cursor-b') return new Promise(resolve => { resolveB = resolve; });
      return Promise.reject(new Error('Unexpected lifecycle cursor'));
    });
    let refreshA = Promise.resolve(), refreshB = Promise.resolve();
    await act(async () => {
      refreshA = mounted.result.current.refreshNewestMessages(sid, ['old-a']);
      await vi.waitFor(() => expect(listChatSessionMessagesPage).toHaveBeenCalledWith(sid, expect.objectContaining({ before: 'cursor-a' })));
      refreshB = mounted.result.current.refreshNewestMessages(sid, ['old-b']);
      await vi.waitFor(() => expect(listChatSessionMessagesPage).toHaveBeenCalledWith(sid, expect.objectContaining({ before: 'cursor-b' })));
    });
    const finishA = async () => { resolveA({ messages: [row('old-a', 'A after edit', JSON.stringify({ editedAt: '2026-11-09T00:01:00.000Z' }))], nextCursor: null }); await refreshA; };
    const finishB = async () => { resolveB({ messages: [row('old-b', 'B after edit', JSON.stringify({ editedAt: '2026-11-09T00:02:00.000Z' }))], nextCursor: null }); await refreshB; };
    await act(async () => { if (completionOrder === 'A-first') { await finishA(); await finishB(); } else { await finishB(); await finishA(); } });
    expect(mounted.result.current.session.messages.find(m => m.id === 'old-a')?.content).toBe('A after edit');
    expect(mounted.result.current.session.messages.find(m => m.id === 'old-b')?.content).toBe('B after edit');
    expect(mounted.result.current.session.messages.find(m => m.id === 'old-a')?.meta?.editedAt).toBe('2026-11-09T00:01:00.000Z');
    expect(mounted.result.current.session.messages.find(m => m.id === 'old-b')?.meta?.editedAt).toBe('2026-11-09T00:02:00.000Z');
    expect(mounted.result.current.session.messages.filter(m => m.id === 'newest')).toHaveLength(1);
    expect(mounted.result.current.hasOlderMessages).toBe(true); expect(mounted.result.current.isLoadingEarlier).toBe(false);
    expect(subscribeCount).toBe(subscriptionsBefore); expect(closeSpy.mock.calls.length).toBe(closesBefore); mounted.unmount();
  });

  it.each([false, true])('keeps deleted failed state blank after a delayed live refresh with local pair %s', withPair => {
    // The pending GET starts while the live row exists, then returns after a newer deletion.
    return (async () => {
      failNextAsyncTurn(); vi.mocked(appendChatMessage).mockRejectedValueOnce(new Error('unknown acknowledgement'));
      const mounted = renderHook(() => useChatSession({ persist: true }));
      await act(async () => { await mounted.result.current.send('Deleted captured text', CONFIG); });
      const call = vi.mocked(appendChatMessage).mock.calls[0]; if (!call) throw new Error('missing failed append');
      const live = { sessionId: call[0], messageId: savedId, role: 'user' as const, content: call[1].content, meta: call[1].meta ?? null, createdAt: '2026-11-09T00:00:00.000Z' };
      if (!withPair) {
        vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [live], nextCursor: null });
        await act(async () => { await mounted.result.current.refreshNewestMessages(call[0]); });
        expect(mounted.result.current.session.messages.map(m => m.id)).toEqual([savedId]);
      }
      let finishLive: (page: Awaited<ReturnType<typeof listChatSessionMessagesPage>>) => void = () => undefined;
      vi.mocked(listChatSessionMessagesPage).mockImplementationOnce(() => new Promise(resolve => { finishLive = resolve; }));
      let delayed = Promise.resolve(); await act(async () => { delayed = mounted.result.current.refreshNewestMessages(call[0]); });
      vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [{ ...live, content: '{"deleted":true}', meta: JSON.stringify({ ...JSON.parse(live.meta ?? '{}'), deletedAt: '2026-11-09T00:01:00.000Z' }) }], nextCursor: null });
      await act(async () => { await mounted.result.current.refreshNewestMessages(call[0]); });
      expect(mounted.result.current.session.messages.find(m => m.id === savedId)?.content).toBe('');
      if (withPair) expect(mounted.result.current.session.messages.filter(m => m.meta?.kind === 'failed-attempt-unsaved')).toHaveLength(2);
      await act(async () => { finishLive({ messages: [live], nextCursor: null }); await delayed; });
      const deleted = mounted.result.current.session.messages.find(m => m.id === savedId);
      expect(mounted.result.current.session.messages.map(m => m.id)).toEqual([savedId]);
      expect(deleted?.content).toBe(''); expect(deleted?.meta?.kind).toBe('failed-attempt-tombstone');
      expect(deleted?.meta?.deletedAt).toBe('2026-11-09T00:01:00.000Z');
      expect(deleted?.meta?.error).toBeUndefined(); expect(deleted?.meta?.failedAttempt).toBeUndefined(); expect(deleted?.meta?.failedAttemptHistory).toBeUndefined(); expect(deleted?.meta?.failedAttemptDraft).toBeUndefined();
      expect(deleted?.meta?.failedAttemptOrder).toEqual({ runId: 'conv-run-1', turnIndex: 1, sequence: 1 });
      await act(async () => { await mounted.result.current.send('Later canonical request', CONFIG); });
      expect(mounted.result.current.session.messages.find(m => m.id === savedId)?.content).toBe('');
      expect(mounted.result.current.session.messages.filter(m => m.id === savedId)).toHaveLength(1); mounted.unmount();
    })();
  });

  it('keeps a current failed tombstone blank when older pagination returns its former live row', async () => {
    const sid = 'deleted-pagination';
    const live = { sessionId: sid, messageId: savedId, role: 'user' as const, content: JSON.stringify({ role: 'user', content: 'Deleted older text', createdAt: '2026-11-09T00:00:00.000Z' }), meta: JSON.stringify({ kind: 'failed-conversation-attempt', failedAttempt: { v: 1, runId: 'conv-run-1', nodeId: 'gate', eventId: 'failure-1', sequence: 1, startSeq: 0, turnIndex: 1, code: 'internal_error' } }), createdAt: '2026-11-09T00:00:00.000Z' };
    const mounted = renderHook(() => useChatSession({ persist: true }));
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [live], nextCursor: 'older-live' });
    await act(async () => { await mounted.result.current.loadSessionFromBackend(sid); });
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [{ ...live, content: '{"deleted":true}', meta: JSON.stringify({ ...JSON.parse(live.meta), deletedAt: '2026-11-09T00:01:00.000Z' }) }], nextCursor: null });
    await act(async () => { await mounted.result.current.refreshNewestMessages(sid); });
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [live], nextCursor: null });
    await act(async () => { await mounted.result.current.loadEarlierMessages(); });
    expect(mounted.result.current.session.messages.map(m => m.id)).toEqual([savedId]);
    const deleted = mounted.result.current.session.messages[0];
    expect(deleted?.content).toBe(''); expect(deleted?.meta?.error).toBeUndefined(); expect(deleted?.meta?.failedAttempt).toBeUndefined();
    expect(deleted?.meta?.kind).toBe('failed-attempt-tombstone'); expect(deleted?.meta?.deletedAt).toBe('2026-11-09T00:01:00.000Z');
    expect(mounted.result.current.hasOlderMessages).toBe(false); expect(mounted.result.current.isLoadingEarlier).toBe(false); mounted.unmount();
  });

});

// These are real-hook lifecycle controls. The deferred values sit only at the
// existing client/transport seams; no hook owner/ref/cleanup is patched by a test.
describe('same-props and real replay ownership of the mounted chat session', () => {
  type Page = Awaited<ReturnType<typeof listChatSessionMessagesPage>>;
  type SavedRow = Awaited<ReturnType<typeof appendChatMessage>>;
  type Exchange = Awaited<ReturnType<Transport['sendConversationTurn']>>;
  const normalizedId = 'fa_' + 'b'.repeat(56);
  const at = '2026-11-09T00:00:00.000Z';
  function held<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
  }
  function plainRow(sid: string, id: string, text: string): Page['messages'][number] {
    return { sessionId: sid, messageId: id, role: 'user', content: JSON.stringify({ role: 'user', content: text, createdAt: at }), meta: null, createdAt: at };
  }
  function acknowledged(call: Parameters<typeof appendChatMessage>): SavedRow {
    return { sessionId: call[0], messageId: normalizedId, role: 'user', content: call[1].content, meta: call[1].meta ?? null, createdAt: at };
  }
  function answer(text: string, reply: string, prefix: string): Exchange {
    return { turns: [
      { messageId: prefix + ':user', role: 'user', turnIndex: 1, from: 'user', content: text, ts: 0 },
      { messageId: prefix + ':agent', role: 'agent', turnIndex: 2, from: 'assistant', content: reply, ts: 0 },
    ], lastSeq: 2 };
  }
  function expectManualTurnWrites(sid: string, prefix: string, text: string, reply: string) {
    expectCalledWithPrefix(vi.mocked(appendChatMessage), sid, expect.objectContaining({
      messageId: prefix + '_user', role: 'user', content: expect.stringContaining(JSON.stringify(text)),
    }));
    expectCalledWithPrefix(vi.mocked(appendChatMessage), sid, expect.objectContaining({
      messageId: prefix + '_agent', role: 'assistant', content: expect.stringContaining(JSON.stringify(reply)),
    }));
  }
  function failNextOwnedTurn() {
    sendConversationTurnMock.mockImplementationOnce(async () => {
      if (!captured) throw new Error('no real run subscription for failed-turn fixture');
      await captured.onEvent({ eventId: 'lifecycle-failure', runId: 'conv-run-1', nodeId: 'gate', type: 'openwop-app.ai.message-error', sequence: 1, timestamp: at, schemaVersion: 3, payload: { conversationId: 'conv-run-1:gate:0', turnIndex: 1, code: 'internal_error', message: 'safe lifecycle failure' } });
      return { turns: [], lastSeq: 0 };
    });
  }

  it('G1 admits a held same-props refresh once at its recovery anchor without stealing the older cursor or a newer answer', async () => {
    const sid = 'same-props-read';
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [], nextCursor: 'initial-older' });
    const mounted = renderHook(({ participants }) => useChatSession({ persist: true, sessionId: sid, participants }), { initialProps: { participants: ['agent:host:guide'] } });
    await waitFor(() => expect(mounted.result.current.isHydrating).toBe(false));
    failNextOwnedTurn();
    vi.mocked(appendChatMessage).mockRejectedValueOnce(new Error('optional acknowledgement unknown'));
    await act(async () => { await mounted.result.current.send('Same-props captured failure', CONFIG); });
    const call = vi.mocked(appendChatMessage).mock.calls[0];
    if (!call) throw new Error('no actual optional failed-row append');
    const reading = held<Page>();
    vi.mocked(listChatSessionMessagesPage).mockImplementationOnce(() => reading.promise);
    let refreshed = Promise.resolve();
    act(() => { refreshed = mounted.result.current.refreshNewestMessages(sid); });
    await waitFor(() => expect(listChatSessionMessagesPage).toHaveBeenCalledTimes(2));
    mounted.rerender({ participants: ['agent:host:guide'] });
    sendConversationTurnMock.mockResolvedValueOnce(answer('A distinct current request', 'A newer current answer', 'g1-current'));
    await act(async () => { await mounted.result.current.send('A distinct current request', CONFIG); });
    await act(async () => { reading.resolve({ messages: [acknowledged(call)], nextCursor: 'refresh-must-not-own-cursor' }); await refreshed; });
    expect(mounted.result.current.session.messages.filter(message => message.id === normalizedId)).toHaveLength(1);
    expect(mounted.result.current.session.messages.map(message => message.content)).toEqual(['Same-props captured failure', 'A distinct current request', 'A newer current answer']);
    expect(mounted.result.current.session.messages.some(message => message.meta?.kind === 'failed-attempt-unsaved')).toBe(false);
    expect(mounted.result.current.hasOlderMessages).toBe(true);
    expect(mounted.result.current.isSending).toBe(false);
    expect(appendChatMessage).toHaveBeenCalledTimes(3);
    expect(vi.mocked(appendChatMessage).mock.calls.filter(args => args[1].messageId === call[1].messageId)).toHaveLength(1);
    expectManualTurnWrites(sid, 'g1-current', 'A distinct current request', 'A newer current answer');
    expect(updateChatMessage).not.toHaveBeenCalled();
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [], nextCursor: null });
    await act(async () => { await mounted.result.current.loadEarlierMessages(); });
    expect(vi.mocked(listChatSessionMessagesPage).mock.lastCall).toEqual([sid, { limit: 50, before: 'initial-older' }]);
    expect(mounted.result.current.isLoadingEarlier).toBe(false);
    mounted.unmount();
  });

  it('G2 keeps a real held failed-save acknowledgement current across an equal-props rerender and permits a distinct manual answer', async () => {
    const pending = held<SavedRow>();
    failNextOwnedTurn();
    vi.mocked(appendChatMessage).mockImplementationOnce(() => pending.promise);
    const mounted = renderHook(({ participants }) => useChatSession({ persist: true, detached: true, participants }), { initialProps: { participants: ['agent:host:guide'] } });
    const sid = mounted.result.current.session.id;
    let sending = Promise.resolve();
    act(() => { sending = mounted.result.current.send('Same-props pending save', CONFIG); });
    await waitFor(() => expect(appendChatMessage).toHaveBeenCalledTimes(1));
    const call = vi.mocked(appendChatMessage).mock.calls[0];
    if (!call) throw new Error('missing held real append');
    expect(appendSignal(call[2])?.aborted).toBe(false);
    mounted.rerender({ participants: ['agent:host:guide'] });
    expect(appendSignal(call[2])?.aborted).toBe(false);
    await act(async () => { pending.resolve(acknowledged(call)); await sending; });
    expect(mounted.result.current.session.id).toBe(sid);
    expect(mounted.result.current.session.messages).toHaveLength(1);
    expect(mounted.result.current.session.messages[0]).toMatchObject({ id: normalizedId, content: 'Same-props pending save', meta: { error: { code: 'internal_error' } } });
    expect(mounted.result.current.isSending).toBe(false);
    sendConversationTurnMock.mockResolvedValueOnce(answer('New manual request', 'New manual answer', 'g2-current'));
    await act(async () => { await mounted.result.current.send('New manual request', CONFIG); });
    expect(mounted.result.current.session.messages.filter(message => message.id === normalizedId)).toHaveLength(1);
    expect(mounted.result.current.session.messages.some(message => message.content === 'New manual answer')).toBe(true);
    expect(JSON.stringify(sendConversationTurnMock.mock.lastCall?.[2])).not.toContain('Same-props pending save');
    expect(sendConversationTurnMock).toHaveBeenCalledTimes(2);
    expect(appendChatMessage).toHaveBeenCalledTimes(3);
    expect(vi.mocked(appendChatMessage).mock.calls.filter(args => args[1].messageId === call[1].messageId)).toHaveLength(1);
    expectManualTurnWrites(sid, 'g2-current', 'New manual request', 'New manual answer');
    expect(updateChatMessage).not.toHaveBeenCalled();
    expect(mounted.result.current.isSending).toBe(false);
    mounted.unmount();
  });

  it('G3 retires a held save on a public same-SID load before any newer send can mask the load-generation fence', async () => {
    const sid = 'same-sid-save-owner';
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [], nextCursor: null });
    const mounted = renderHook(() => useChatSession({ persist: true, sessionId: sid }));
    await waitFor(() => expect(mounted.result.current.isHydrating).toBe(false));
    failNextOwnedTurn();
    const pending = held<SavedRow>();
    vi.mocked(appendChatMessage).mockImplementationOnce(() => pending.promise);
    let sending = Promise.resolve();
    act(() => { sending = mounted.result.current.send('Before same-SID reload', CONFIG); });
    await waitFor(() => expect(appendChatMessage).toHaveBeenCalledTimes(1));
    const call = vi.mocked(appendChatMessage).mock.calls[0];
    if (!call) throw new Error('missing same-SID held append');
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [plainRow(sid, 'current-loaded', 'Current loaded row')], nextCursor: 'same-sid-older', conversationRunId: 'conv-run-1' });
    await act(async () => { await mounted.result.current.loadSessionFromBackend(sid); });
    expect(sendConversationTurnMock).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve(acknowledged(call)); await sending; });
    expect(mounted.result.current.session.id).toBe(sid);
    expect(mounted.result.current.session.conversationRunId).toBe('conv-run-1');
    expect(mounted.result.current.session.messages.map(message => message.content)).toEqual(['Current loaded row']);
    expect(mounted.result.current.session.messages.some(message => message.id === normalizedId)).toBe(false);
    expect(mounted.result.current.hasOlderMessages).toBe(true);
    expect(mounted.result.current.isSending).toBe(false);
    sendConversationTurnMock.mockResolvedValueOnce(answer('After same-SID reload', 'Fresh same-SID answer', 'g3-current'));
    await act(async () => { await mounted.result.current.send('After same-SID reload', CONFIG); });
    expect(mounted.result.current.session.messages.some(message => message.content === 'Fresh same-SID answer')).toBe(true);
    expect(appendChatMessage).toHaveBeenCalledTimes(3);
    expect(vi.mocked(appendChatMessage).mock.calls.filter(args => args[1].messageId === call[1].messageId)).toHaveLength(1);
    expectManualTurnWrites(sid, 'g3-current', 'After same-SID reload', 'Fresh same-SID answer');
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [], nextCursor: null });
    await act(async () => { await mounted.result.current.loadEarlierMessages(); });
    expect(vi.mocked(listChatSessionMessagesPage).mock.lastCall).toEqual([sid, { limit: 50, before: 'same-sid-older' }]);
    mounted.unmount();
  });

  it('G4 refuses the first parent-effect read after real StrictMode cleanup and admits a fresh read after re-setup', async () => {
    const retired = held<Page>();
    const current = held<Page>();
    vi.mocked(listChatSessionMessagesPage).mockImplementationOnce(() => retired.promise).mockImplementationOnce(() => current.promise);
    let setups = 0;
    let cleanups = 0;
    let firstRead = Promise.resolve();
    const mounted = renderHook(() => {
      const chat = useChatSession({ persist: false });
      const { refreshNewestMessages, session: { id: sessionId } } = chat;
      const started = useRef(false);
      useEffect(() => {
        setups += 1;
        if (!started.current) {
          started.current = true;
          firstRead = refreshNewestMessages(sessionId);
        }
        return () => { cleanups += 1; };
      }, [refreshNewestMessages, sessionId]);
      return chat;
    }, { wrapper: ({ children }) => <StrictMode>{children}</StrictMode> });
    await waitFor(() => expect(listChatSessionMessagesPage).toHaveBeenCalledTimes(1));
    expect(setups).toBe(2);
    expect(cleanups).toBe(1);
    const first = firstRead;
    const sid = mounted.result.current.session.id;
    let secondRead = Promise.resolve();
    act(() => { secondRead = mounted.result.current.refreshNewestMessages(sid); });
    await waitFor(() => expect(listChatSessionMessagesPage).toHaveBeenCalledTimes(2));
    await act(async () => { retired.resolve({ messages: [plainRow(sid, 'replayed-obsolete', 'Retired replay row')], nextCursor: null }); await first; });
    expect(mounted.result.current.session.messages.some(message => message.content === 'Retired replay row')).toBe(false);
    await act(async () => { current.resolve({ messages: [plainRow(sid, 'replayed-current', 'Current replay row')], nextCursor: null }); await secondRead; });
    expect(mounted.result.current.session.messages.map(message => message.content)).toEqual(['Current replay row']);
    expect(mounted.result.current.session.id).toBe(sid);
    expect(createChatSession).not.toHaveBeenCalled();
    expect(appendChatMessage).not.toHaveBeenCalled();
    expect(sendConversationTurnMock).not.toHaveBeenCalled();
    mounted.unmount();
    expect(cleanups).toBe(2);
  });

  it('G5 completes one StrictMode backend hydration and leaves manual send, refresh and the real older cursor usable', async () => {
    const sid = 'strict-initial-hydration';
    const hydration = held<Page>();
    // ADR 1149: StrictMode's setup/cleanup retires the first mount read and the remount
    // restarts it, so two reads of the same held page are issued and only one applies.
    vi.mocked(listChatSessionMessagesPage).mockImplementationOnce(() => hydration.promise).mockImplementationOnce(() => hydration.promise);
    const mounted = renderHook(() => useChatSession({ persist: true, sessionId: sid }), { wrapper: ({ children }) => <StrictMode>{children}</StrictMode> });
    await waitFor(() => expect(listChatSessionMessagesPage).toHaveBeenCalledTimes(2));
    expect(mounted.result.current.isHydrating).toBe(true);
    await act(async () => { hydration.resolve({ messages: [plainRow(sid, 'strict-baseline', 'Strict baseline')], nextCursor: 'strict-older', conversationRunId: 'conv-run-1' }); });
    await waitFor(() => expect(mounted.result.current.isHydrating).toBe(false));
    expect(mounted.result.current.session.messages.map(message => message.content)).toEqual(['Strict baseline']);
    expect(listChatSessionMessagesPage).toHaveBeenCalledTimes(2);
    expect(appendChatMessage).not.toHaveBeenCalled();
    sendConversationTurnMock.mockResolvedValueOnce(answer('Strict current request', 'Strict current answer', 'g5-current'));
    await act(async () => { await mounted.result.current.send('Strict current request', CONFIG); });
    expect(mounted.result.current.isSending).toBe(false);
    expect(mounted.result.current.session.messages.some(message => message.content === 'Strict current answer')).toBe(true);
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [plainRow(sid, 'strict-refreshed', 'Strict refreshed row')], nextCursor: 'refresh-not-pagination' });
    await act(async () => { await mounted.result.current.refreshNewestMessages(sid); });
    expect(mounted.result.current.session.messages.some(message => message.content === 'Strict refreshed row')).toBe(true);
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [plainRow(sid, 'strict-old', 'Strict older row')], nextCursor: null });
    await act(async () => { await mounted.result.current.loadEarlierMessages(); });
    expect(vi.mocked(listChatSessionMessagesPage).mock.lastCall).toEqual([sid, { limit: 50, before: 'strict-older' }]);
    expect(mounted.result.current.session.messages[0]?.content).toBe('Strict older row');
    expect(mounted.result.current.hasOlderMessages).toBe(false);
    expect(mounted.result.current.isLoadingEarlier).toBe(false);
    expect(appendChatMessage).toHaveBeenCalledTimes(2);
    expectManualTurnWrites(sid, 'g5-current', 'Strict current request', 'Strict current answer');
    mounted.unmount();
  });

  it('G6 aborts a real unmounted held save and never lets its ACK retire a fresh same-props StrictMode operation', async () => {
    const sid = 'unmount-remount-same-props';
    const options = { persist: true, sessionId: sid, participants: ['agent:host:guide'] };
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [], nextCursor: null });
    const first = renderHook(() => useChatSession(options));
    await waitFor(() => expect(first.result.current.isHydrating).toBe(false));
    failNextOwnedTurn();
    const pending = held<SavedRow>();
    vi.mocked(appendChatMessage).mockImplementationOnce(() => pending.promise);
    let oldSend = Promise.resolve();
    act(() => { oldSend = first.result.current.send('Unmounted failure text', CONFIG); });
    await waitFor(() => expect(appendChatMessage).toHaveBeenCalledTimes(1));
    const call = vi.mocked(appendChatMessage).mock.calls[0];
    if (!call) throw new Error('missing real append before unmount');
    first.unmount();
    expect(appendSignal(call[2])?.aborted).toBe(true);
    // ADR 1149: the StrictMode remount retires and restarts the mount read; both get the fresh baseline.
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [plainRow(sid, 'fresh-baseline', 'Fresh mount baseline')], nextCursor: 'fresh-mount-older', conversationRunId: 'conv-run-1' });
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [plainRow(sid, 'fresh-baseline', 'Fresh mount baseline')], nextCursor: 'fresh-mount-older', conversationRunId: 'conv-run-1' });
    const second = renderHook(() => useChatSession(options), { wrapper: ({ children }) => <StrictMode>{children}</StrictMode> });
    await waitFor(() => expect(second.result.current.isHydrating).toBe(false));
    const current = held<Exchange>();
    sendConversationTurnMock.mockImplementationOnce(() => current.promise);
    let currentSend = Promise.resolve();
    act(() => { currentSend = second.result.current.send('Fresh mount question', CONFIG); });
    await waitFor(() => expect(sendConversationTurnMock).toHaveBeenCalledTimes(2));
    expect(second.result.current.isSending).toBe(true);
    await act(async () => { pending.resolve(acknowledged(call)); await oldSend; });
    expect(second.result.current.isSending).toBe(true);
    expect(second.result.current.session.messages.some(message => message.id === normalizedId || message.content === 'Unmounted failure text')).toBe(false);
    expect(second.result.current.hasOlderMessages).toBe(true);
    await act(async () => { current.resolve(answer('Fresh mount question', 'Fresh mount answer', 'g6-current')); await currentSend; });
    expect(second.result.current.isSending).toBe(false);
    expect(second.result.current.session.messages.some(message => message.content === 'Fresh mount answer')).toBe(true);
    expect(appendChatMessage).toHaveBeenCalledTimes(3);
    expect(vi.mocked(appendChatMessage).mock.calls.filter(args => args[1].messageId === call[1].messageId)).toHaveLength(1);
    expectManualTurnWrites(sid, 'g6-current', 'Fresh mount question', 'Fresh mount answer');
    expect(updateChatMessage).not.toHaveBeenCalled();
    second.unmount();
  });

  it('C1 ignores an obsolete same-SID 404 after a newer load and current answer instead of re-keying or creating a session', async () => {
    const sid = 'obsolete-404-same-sid';
    const changed = vi.fn();
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [], nextCursor: null });
    const mounted = renderHook(() => useChatSession({ persist: true, sessionId: sid, onSessionIdChange: changed }));
    await waitFor(() => expect(mounted.result.current.isHydrating).toBe(false));
    const obsolete = held<Page>();
    vi.mocked(listChatSessionMessagesPage).mockImplementationOnce(() => obsolete.promise);
    let oldLoad = Promise.resolve();
    act(() => { oldLoad = mounted.result.current.loadSessionFromBackend(sid); });
    await waitFor(() => expect(listChatSessionMessagesPage).toHaveBeenCalledTimes(2));
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [plainRow(sid, 'current-load', 'Newer loaded row')], nextCursor: 'current-404-older', conversationRunId: 'conv-run-1' });
    await act(async () => { await mounted.result.current.loadSessionFromBackend(sid); });
    sendConversationTurnMock.mockResolvedValueOnce(answer('Current after overlapping loads', 'Current preserved answer', 'c1-current'));
    await act(async () => { await mounted.result.current.send('Current after overlapping loads', CONFIG); });
    expect(appendChatMessage).toHaveBeenCalledTimes(2);
    const currentSession = JSON.stringify(mounted.result.current.session);
    const creates = vi.mocked(createChatSession).mock.calls.length;
    await act(async () => { obsolete.reject(new Error('not_found: chat_session "obsolete-404-same-sid" not found.')); await oldLoad; });
    expect(mounted.result.current.session.id).toBe(sid);
    expect(JSON.stringify(mounted.result.current.session)).toBe(currentSession);
    expect(mounted.result.current.session.messages.some(message => message.content === 'Current preserved answer')).toBe(true);
    expect(mounted.result.current.error).toBeNull();
    expect(mounted.result.current.isSending).toBe(false);
    expect(mounted.result.current.hasOlderMessages).toBe(true);
    expect(changed).not.toHaveBeenCalled();
    expect(createChatSession).toHaveBeenCalledTimes(creates);
    expect(appendChatMessage).toHaveBeenCalledTimes(2);
    expectManualTurnWrites(sid, 'c1-current', 'Current after overlapping loads', 'Current preserved answer');
    expect(updateChatMessage).not.toHaveBeenCalled();
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [], nextCursor: null });
    await act(async () => { await mounted.result.current.loadEarlierMessages(); });
    expect(vi.mocked(listChatSessionMessagesPage).mock.lastCall).toEqual([sid, { limit: 50, before: 'current-404-older' }]);
    mounted.unmount();
  });

  it('C1 control preserves ordinary current 404 recovery with one fresh session and one re-key callback', async () => {
    const sid = 'current-404-control';
    const changed = vi.fn();
    vi.mocked(listChatSessionMessagesPage).mockRejectedValueOnce(new Error('not_found: chat_session "current-404-control" not found.'));
    const mounted = renderHook(() => useChatSession({ persist: true, sessionId: sid, onSessionIdChange: changed }));
    await waitFor(() => { expect(mounted.result.current.isHydrating).toBe(false); expect(changed).toHaveBeenCalledTimes(1); });
    const fresh = mounted.result.current.session.id;
    expect(fresh).not.toBe(sid);
    expect(changed).toHaveBeenCalledWith(fresh, 'not_found'); // ADR 1149: the re-key names its reason
    expect(createChatSession).toHaveBeenCalledTimes(1);
    expectCalledWithPrefix(vi.mocked(createChatSession), expect.objectContaining({ sessionId: fresh }));
    expect(listChatSessionMessagesPage).toHaveBeenCalledTimes(1);
    expect(mounted.result.current.session.messages).toEqual([]);
    expect(mounted.result.current.hasOlderMessages).toBe(false);
    expect(mounted.result.current.error).toBeNull();
    expect(mounted.result.current.isSending).toBe(false);
    expect(openConversationSessionMock).not.toHaveBeenCalled();
    expect(sendConversationTurnMock).not.toHaveBeenCalled();
    expect(appendChatMessage).not.toHaveBeenCalled();
    mounted.unmount();
  });

  it.each(['auth', 'load'])('C2 retires the original public send intent queued behind mount hydration on %s and permits only a fresh manual request', async retirement => {
    const sid = 'queued-intent-' + retirement;
    const hydration = held<Page>();
    vi.mocked(listChatSessionMessagesPage).mockImplementationOnce(() => hydration.promise);
    const mounted = renderHook(() => useChatSession({ persist: true, sessionId: sid }));
    await waitFor(() => expect(listChatSessionMessagesPage).toHaveBeenCalledTimes(1));
    let queued = Promise.resolve();
    act(() => { queued = mounted.result.current.send('Retired queued user intent', CONFIG); });
    expect(openConversationSessionMock).not.toHaveBeenCalled();
    expect(sendConversationTurnMock).not.toHaveBeenCalled();
    if (retirement === 'auth') {
      act(() => { fireAuthChanged(); });
    } else {
      vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce({ messages: [plainRow(sid, 'newer-mount-view', 'Newer current view')], nextCursor: 'queued-current-older', conversationRunId: 'conv-run-1' });
      await act(async () => { await mounted.result.current.loadSessionFromBackend(sid); });
    }
    await act(async () => { hydration.resolve({ messages: [], nextCursor: null, conversationRunId: 'conv-run-1' }); await queued; });
    await waitFor(() => expect(mounted.result.current.isHydrating).toBe(false));
    expect(sendConversationTurnMock).not.toHaveBeenCalled();
    expect(openConversationSessionMock).not.toHaveBeenCalled();
    expect(appendChatMessage).not.toHaveBeenCalled();
    expect(mounted.result.current.session.messages.some(message => message.content === 'Retired queued user intent')).toBe(false);
    expect(mounted.result.current.isSending).toBe(false);
    sendConversationTurnMock.mockResolvedValueOnce(answer('Fresh explicit user intent', 'Fresh explicit answer', 'c2-' + retirement));
    await act(async () => { await mounted.result.current.send('Fresh explicit user intent', CONFIG); });
    expect(sendConversationTurnMock).toHaveBeenCalledTimes(1);
    expect(sendConversationTurnMock.mock.lastCall?.[2]).toEqual(expect.objectContaining({ content: 'Fresh explicit user intent' }));
    expect(JSON.stringify(sendConversationTurnMock.mock.lastCall?.[2])).not.toContain('Retired queued user intent');
    expect(mounted.result.current.session.messages.some(message => message.content === 'Fresh explicit answer')).toBe(true);
    expect(mounted.result.current.isSending).toBe(false);
    expect(appendChatMessage).toHaveBeenCalledTimes(2);
    expectManualTurnWrites(sid, 'c2-' + retirement, 'Fresh explicit user intent', 'Fresh explicit answer');
    mounted.unmount();
  });
});

// Public-entry ownership boundaries. All held values are real low-level client
// requests; the test never patches a hook ref, cleanup or ownership generation.
describe('public chat load feedback and hydration waiter boundaries', () => {
  type Page = Awaited<ReturnType<typeof listChatSessionMessagesPage>>;
  type Ratings = Awaited<ReturnType<typeof getSessionFeedback>>;
  type Exchange = Awaited<ReturnType<Transport['sendConversationTurn']>>;
  const at = '2026-11-09T00:00:00.000Z';
  function held<T>() {
    let resolve!: (value: T) => void; let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }
  function page(sid: string, id: string, text: string, role: 'user' | 'assistant' = 'user'): Page {
    return { messages: [{ sessionId: sid, messageId: id, role, content: JSON.stringify({ role, content: text, createdAt: at }), meta: null, createdAt: at }], nextCursor: 'owned-older', conversationRunId: 'conv-run-1' };
  }
  function answer(text: string, reply: string, prefix: string, offset = 0): Exchange {
    return { turns: [
      { messageId: prefix + ':user', role: 'user', turnIndex: offset + 1, from: 'user', content: text, ts: 0 },
      { messageId: prefix + ':agent', role: 'agent', turnIndex: offset + 2, from: 'assistant', content: reply, ts: 0 },
    ], lastSeq: offset + 2 };
  }
  function ownedCache(): readonly (readonly [string, string | null])[] {
    return Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)] as const);
  }

  it.each([
    ['auth', 'success'], ['auth', 'error'], ['auth', 'not-found'],
    ['reset', 'success'], ['reset', 'error'], ['reset', 'not-found'],
    ['unmount', 'success'], ['unmount', 'not-found'],
  ] as const)('L1 refuses a late public load after %s on %s without cache callback or backend effects and preserves a current manual send', async (transition, completion) => {
    const sid = 'public-load-' + transition + '-' + completion;
    const lateSid = sid + '-retired'; const changed = vi.fn();
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce(page(sid, 'baseline-row', 'Current baseline'));
    const mounted = renderHook(() => useChatSession({ persist: true, sessionId: sid, onSessionIdChange: changed }));
    let current = mounted; let oldLoad = Promise.resolve(); const delayed = held<Page>(); let entered = false;
    try {
      await waitFor(() => expect(mounted.result.current.isHydrating).toBe(false));
      vi.mocked(listChatSessionMessagesPage).mockImplementationOnce(() => { entered = true; return delayed.promise; });
      act(() => { oldLoad = mounted.result.current.loadSessionFromBackend(lateSid); });
      await waitFor(() => expect(entered).toBe(true));
      expect(listChatSessionMessagesPage).toHaveBeenLastCalledWith(lateSid, { limit: 50 });
      if (transition === 'auth') act(() => { fireAuthChanged(); });
      else if (transition === 'reset') act(() => { mounted.result.current.reset(); });
      else {
        mounted.unmount();
        // A real fresh instance plus public cache/backend/callback observations
        // make this meaningful even though the old React result is now frozen.
        vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce(page(sid, 'fresh-instance-row', 'Fresh mounted baseline'));
        current = renderHook(() => useChatSession({ persist: true, detached: true, sessionId: sid }));
        await waitFor(() => expect(current.result.current.isHydrating).toBe(false));
      }
      const state = JSON.stringify(current.result.current.session);
      const cache = ownedCache(); const callbacks = changed.mock.calls.length;
      const creates = vi.mocked(createChatSession).mock.calls.length;
      const ratings = vi.mocked(getSessionFeedback).mock.calls.length;
      if (completion === 'success') {
        await act(async () => { delayed.resolve(page(lateSid, 'obsolete-row', 'Retired private load')); await oldLoad; });
      } else {
        await act(async () => { delayed.reject(new Error(completion === 'not-found' ? 'not_found: chat_session "retired-public-load" not found.' : 'retired-public-load-error')); await oldLoad; });
      }
      expect(JSON.stringify(current.result.current.session)).toBe(state);
      expect(current.result.current.error).toBeNull();
      expect(current.result.current.isSending).toBe(false);
      expect(ownedCache()).toEqual(cache);
      expect(changed).toHaveBeenCalledTimes(callbacks);
      expect(createChatSession).toHaveBeenCalledTimes(creates);
      expect(getSessionFeedback).toHaveBeenCalledTimes(ratings);
      expect(appendChatMessage).not.toHaveBeenCalled();
      expect(updateChatMessage).not.toHaveBeenCalled();
      sendConversationTurnMock.mockResolvedValueOnce(answer('Fresh explicit request', 'Fresh explicit reply', 'public-' + transition + '-' + completion));
      await act(async () => { await current.result.current.send('Fresh explicit request', CONFIG); });
      expect(sendConversationTurnMock).toHaveBeenCalledTimes(1);
      expect(sendConversationTurnMock.mock.lastCall?.[2]).toEqual(expect.objectContaining({ content: 'Fresh explicit request' }));
      expect(current.result.current.session.messages.some(message => message.content === 'Fresh explicit reply')).toBe(true);
      expect(current.result.current.isSending).toBe(false);
      expect(appendChatMessage).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => { delayed.resolve(page(lateSid, 'cleanup-row', 'Owned cleanup only')); await oldLoad; });
      current.unmount();
    }
  });

  it('L1 cache control refuses an unmounted public load success from overwriting the owned singleton cache', async () => {
    const sid = 'unmounted-singleton-current'; const retiredSid = 'unmounted-singleton-retired';
    const mounted = renderHook(() => useChatSession({ persist: true }));
    const delayed = held<Page>(); let entered = false; let loading = Promise.resolve(); let unmounted = false;
    try {
      vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce(page(sid, 'singleton-current', 'Owned singleton current row'));
      await act(async () => { await mounted.result.current.loadSessionFromBackend(sid); });
      vi.mocked(listChatSessionMessagesPage).mockImplementationOnce(() => { entered = true; return delayed.promise; });
      act(() => { loading = mounted.result.current.loadSessionFromBackend(retiredSid); });
      await waitFor(() => expect(entered).toBe(true));
      mounted.unmount(); unmounted = true;
      const cache = ownedCache(); const creates = vi.mocked(createChatSession).mock.calls.length;
      const ratings = vi.mocked(getSessionFeedback).mock.calls.length;
      expect(cache.some(([, value]) => value?.includes('Owned singleton current row'))).toBe(true);
      await act(async () => { delayed.resolve(page(retiredSid, 'retired-singleton-row', 'Retired singleton private row')); await loading; });
      expect(ownedCache()).toEqual(cache);
      expect(createChatSession).toHaveBeenCalledTimes(creates);
      expect(getSessionFeedback).toHaveBeenCalledTimes(ratings);
      expect(appendChatMessage).not.toHaveBeenCalled();
      expect(updateChatMessage).not.toHaveBeenCalled();
    } finally {
      await act(async () => { delayed.resolve(page(retiredSid, 'singleton-cleanup', 'Owned singleton cleanup')); await loading; });
      if (!unmounted) mounted.unmount();
    }
  });

  it.each(['auth', 'newer-load', 'reset-and-return'] as const)('L2 refuses delayed same-SID feedback after %s while a fresh current rating remains usable', async transition => {
    const sid = 'feedback-same-sid-' + transition; const messageId = 'shared-feedback-row';
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce(page(sid, messageId, 'Initial reply', 'assistant'));
    const mounted = renderHook(() => useChatSession({ persist: true, detached: true, sessionId: sid }));
    const delayed = held<Ratings>(); let entered = false;
    try {
      await waitFor(() => expect(mounted.result.current.isHydrating).toBe(false));
      vi.mocked(getSessionFeedback).mockImplementationOnce(() => { entered = true; return delayed.promise; });
      vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce(page(sid, messageId, 'Before retirement', 'assistant'));
      await act(async () => { await mounted.result.current.loadSessionFromBackend(sid); });
      await waitFor(() => expect(entered).toBe(true));
      if (transition === 'auth') {
        act(() => { fireAuthChanged(); });
        // No newer load may mask the auth fence by changing loadEpoch.
        const authState = JSON.stringify(mounted.result.current.session);
        const authCache = ownedCache();
        expect(mounted.result.current.session.messages.find(message => message.id === messageId)?.feedback).toBeUndefined();
        await act(async () => { delayed.resolve({ [messageId]: 'up' }); await delayed.promise; });
        expect(JSON.stringify(mounted.result.current.session)).toBe(authState);
        expect(mounted.result.current.session.messages.find(message => message.id === messageId)?.feedback).toBeUndefined();
        expect(ownedCache()).toEqual(authCache);
        expect(mounted.result.current.error).toBeNull();
        expect(appendChatMessage).not.toHaveBeenCalled();
        expect(updateChatMessage).not.toHaveBeenCalled();
      }
      if (transition === 'reset-and-return') act(() => { mounted.result.current.reset(); });
      vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce(page(sid, messageId, 'Current reply with current rating', 'assistant'));
      vi.mocked(getSessionFeedback).mockResolvedValueOnce({ [messageId]: 'down' });
      await act(async () => { await mounted.result.current.loadSessionFromBackend(sid); });
      await waitFor(() => expect(mounted.result.current.session.messages.find(message => message.id === messageId)?.feedback).toBe('negative'));
      const current = JSON.stringify(mounted.result.current.session); const cache = ownedCache();
      await act(async () => { delayed.resolve({ [messageId]: 'up' }); await delayed.promise; });
      expect(JSON.stringify(mounted.result.current.session)).toBe(current);
      expect(mounted.result.current.session.messages.find(message => message.id === messageId)?.feedback).toBe('negative');
      expect(ownedCache()).toEqual(cache);
      expect(mounted.result.current.error).toBeNull();
      expect(appendChatMessage).not.toHaveBeenCalled();
      expect(updateChatMessage).not.toHaveBeenCalled();
    } finally {
      await act(async () => { delayed.resolve({}); await delayed.promise; });
      mounted.unmount();
    }
  });

  it('L2 control adopts genuine current delayed feedback without losing the current message or older cursor', async () => {
    const sid = 'feedback-current-control'; const messageId = 'current-feedback-row';
    const delayed = held<Ratings>(); let entered = false;
    vi.mocked(getSessionFeedback).mockImplementationOnce(() => { entered = true; return delayed.promise; });
    vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce(page(sid, messageId, 'Current assistant reply', 'assistant'));
    const mounted = renderHook(() => useChatSession({ persist: true, detached: true, sessionId: sid }));
    try {
      await waitFor(() => expect(entered).toBe(true));
      expect(mounted.result.current.session.messages.find(message => message.id === messageId)?.feedback).toBeUndefined();
      await act(async () => { delayed.resolve({ [messageId]: 'down' }); await delayed.promise; });
      await waitFor(() => expect(mounted.result.current.session.messages.find(message => message.id === messageId)?.feedback).toBe('negative'));
      expect(mounted.result.current.session.messages.find(message => message.id === messageId)?.content).toBe('Current assistant reply');
      expect(mounted.result.current.session.id).toBe(sid);
      expect(mounted.result.current.hasOlderMessages).toBe(true);
      expect(appendChatMessage).not.toHaveBeenCalled();
      expect(updateChatMessage).not.toHaveBeenCalled();
    } finally {
      await act(async () => { delayed.resolve({}); await delayed.promise; });
      mounted.unmount();
    }
  });

  it('L3 permits a fresh manual send after a newer public load completes while original mount hydration remains held', async () => {
    const sid = 'newer-load-manual-progress'; const hydration = held<Page>(); let entered = false; let originalSettled = false;
    vi.mocked(listChatSessionMessagesPage).mockImplementationOnce(() => { entered = true; return hydration.promise.then(value => { originalSettled = true; return value; }); });
    const mounted = renderHook(() => useChatSession({ persist: true, detached: true, sessionId: sid }));
    let sending = Promise.resolve();
    try {
      await waitFor(() => expect(entered).toBe(true));
      vi.mocked(listChatSessionMessagesPage).mockResolvedValueOnce(page(sid, 'new-view', 'Newly loaded current view'));
      await act(async () => { await mounted.result.current.loadSessionFromBackend(sid); });
      expect(mounted.result.current.session.messages.map(message => message.content)).toEqual(['Newly loaded current view']);
      sendConversationTurnMock.mockResolvedValueOnce(answer('Current after newer load', 'Current answer without original hydration', 'newer-progress'));
      act(() => { sending = mounted.result.current.send('Current after newer load', CONFIG); });
      await waitFor(() => expect(sendConversationTurnMock).toHaveBeenCalledTimes(1));
      expect(originalSettled).toBe(false);
      await act(async () => { await sending; });
      expect(mounted.result.current.session.messages.some(message => message.content === 'Current answer without original hydration')).toBe(true);
      expect(mounted.result.current.isSending).toBe(false);
      expect(mounted.result.current.isHydrating).toBe(false);
      expect(appendChatMessage).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => { hydration.resolve(page(sid, 'original-late', 'Original retired hydration')); await hydration.promise; await sending; });
      mounted.unmount();
    }
  });

  it('L4 admits only the first simultaneous hydration waiter and permits a distinct fresh manual second intent', async () => {
    const sid = 'simultaneous-hydration-intents'; const hydration = held<Page>(); const firstReply = held<Exchange>();
    let readEntered = false; let exchangeEntered = false; let secondSettled = false;
    vi.mocked(listChatSessionMessagesPage).mockImplementationOnce(() => { readEntered = true; return hydration.promise; });
    sendConversationTurnMock.mockImplementationOnce(() => { exchangeEntered = true; return firstReply.promise; });
    const mounted = renderHook(() => useChatSession({ persist: true, detached: true, sessionId: sid }));
    let first = Promise.resolve(); let second = Promise.resolve();
    try {
      await waitFor(() => expect(readEntered).toBe(true));
      act(() => {
        first = mounted.result.current.send('First admitted intent', CONFIG);
        second = mounted.result.current.send('Second simultaneous intent', CONFIG).then(() => { secondSettled = true; });
      });
      expect(sendConversationTurnMock).not.toHaveBeenCalled();
      await act(async () => { hydration.resolve(page(sid, 'queued-baseline', 'Current queue baseline')); await hydration.promise; });
      await waitFor(() => { expect(exchangeEntered).toBe(true); expect(secondSettled).toBe(true); });
      expect(sendConversationTurnMock).toHaveBeenCalledTimes(1);
      expect(sendConversationTurnMock.mock.calls[0]?.[2]).toEqual(expect.objectContaining({ content: 'First admitted intent' }));
      expect(mounted.result.current.isSending).toBe(true);
      expect(mounted.result.current.session.messages.some(message => message.content === 'Second simultaneous intent')).toBe(false);
      await act(async () => { firstReply.resolve(answer('First admitted intent', 'First admitted answer', 'queue-first')); await first; await second; });
      expect(mounted.result.current.isSending).toBe(false);
      sendConversationTurnMock.mockResolvedValueOnce(answer('Fresh second intent', 'Fresh second answer', 'queue-second', 2));
      await act(async () => { await mounted.result.current.send('Fresh second intent', CONFIG); });
      expect(sendConversationTurnMock).toHaveBeenCalledTimes(2);
      expect(sendConversationTurnMock.mock.calls[1]?.[2]).toEqual(expect.objectContaining({ content: 'Fresh second intent' }));
      expect(mounted.result.current.session.messages.some(message => message.content === 'First admitted answer')).toBe(true);
      expect(mounted.result.current.session.messages.some(message => message.content === 'Fresh second answer')).toBe(true);
      expect(mounted.result.current.isSending).toBe(false);
      expect(appendChatMessage).toHaveBeenCalledTimes(4);
    } finally {
      await act(async () => { hydration.resolve(page(sid, 'queue-cleanup', 'Owned queue cleanup')); firstReply.resolve(answer('First admitted intent', 'First admitted answer', 'queue-first')); await first; await second; });
      mounted.unmount();
    }
  });
});
