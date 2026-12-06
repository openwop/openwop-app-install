import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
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
    const sub = { close: closeSpy };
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
import { createRun, cancelRun, pollEvents } from '../../../client/runsClient.js';
import { getWorkflowRunInputs } from '../../../workflows/workflowsClient.js';
import { stageSlashInputs, takeStagedSlashInputs } from '../../lib/slashInputs.js';
import { getActiveConfig } from '../../../byok/lib/byokClient.js';
import { listOpenInterrupts, resolveByRun } from '../../../client/interruptsClient.js';
import { createChatSession, appendChatMessage, listChatSessionMessagesPage, updateChatMessage, getSessionFeedback } from '../../../client/chatSessionsClient.js';

const CONFIG: BYOKActiveConfig = { provider: 'demo', model: 'demo-model', credentialRef: 'managed:demo' };

let seq = 0;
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
  vi.mocked(appendChatMessage).mockClear();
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
        payload: { conversationId: 'c', turnIndex: 1, code: 'internal_error', message: 'Agent tool turn failed: Provider 5xx. (google/gemini-3.8-flash)' },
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
    expect(result.current.isSending).toBe(false);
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
    const firstError = evt('openwop-app.ai.message-error', { conversationId: 'c', turnIndex: 1, code: 'internal_error', message: 'budget-analyst failed' });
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
      turns: [{ messageId: 'c:4:agent', role: 'agent', turnIndex: 4, from: 'decision-steward', content: 'steward reply', ts: 0 }],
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
    expect(fetchTurnsMock).toHaveBeenCalledWith('conv-run-1', 2);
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
