/**
 * ADR1149 / review3048: actual Gemini adapter, accumulator, player, bridge and
 * mounted realtime hook. All sockets/media/audio and HTTP are closed structural
 * substitutes; no microphone/network/vendor calls. Held decoding/transport and
 * distinct A/B resources expose post-Stop effects, not just callback state.
 */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerIdTokenRefresher, setCurrentIdToken } from '../../../client/config.js';
import { clearRequestCache } from '../../../client/requestCache.js';
import { startGeminiRealtime, type RealtimeCallbacks, type VoiceApprovalRequest } from '../realtimeClient.js';
import { useRealtimeVoice } from '../useRealtimeVoice.js';
import type { RealtimeSessionConfig } from '../voiceClient.js';

// Observe actual callback ownership without replacing adapter startup/cleanup.
vi.mock('../realtimeClient.js', async (original) => {
  const actual = await original<typeof import('../realtimeClient.js')>();
  return { ...actual, startGeminiRealtime: (...args: Parameters<typeof actual.startGeminiRealtime>) => {
    const required = args[2].onApprovalRequired;
    if (required) args[2].onApprovalRequired = (request) => { approvalRequests.push(request); return required(request); };
    adapterCallbacks.push(args[2]); return actual.startGeminiRealtime(...args);
  } };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const session: RealtimeSessionConfig = { provider: 'gemini-live', model: 'closed-model', token: 'closed-test-token',
  connect: { kind: 'websocket', url: 'wss://closed.test/never-connect' }, instructions: '', tools: [] };
const audio = { serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQACAA==' } }] },
  inputTranscription: { text: 'current user' }, outputTranscription: { text: 'current answer' } } };
const tools = { toolCall: { functionCalls: [{ id: 'tool-1', name: 'closed.read', args: {} }] } };
const sockets: ClosedSocket[] = [], contexts: ClosedContext[] = [], sources: ClosedNode[] = [], buffers: ClosedBuffer[] = [];
const tracks: Array<{ stop: ReturnType<typeof vi.fn> }> = [], worklets: ClosedWorklet[] = [];
const wire: Array<{ path: string; body: unknown }> = [];
const cleanupFailures = new Set<string>();
const adapterCallbacks: RealtimeCallbacks[] = [];
const approvalRequests: VoiceApprovalRequest[] = [];
const toolPlan: Array<{ status: number; body: object; gate?: Promise<void> }> = [];
let setupFailure: 'socket' | 'context' | 'source' | 'analyser' | 'connect' | null = null;
let toolGate: Promise<void> | undefined, toolOutcome: object, workletGate: Promise<void> | undefined, toolStatus = 200;
let secondSessionGate: Promise<void> | undefined, secondSessionDegraded: string[] | undefined, sessionMints = 0;
class ClosedSocket {
  readonly OPEN = 1; readyState = 1;
  onopen: (() => void) | null = null; onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null; onclose: ((event: { code: number; reason: string }) => void) | null = null;
  send = vi.fn((_text: string) => undefined);
  close = vi.fn(() => { this.readyState = 3; if (cleanupFailures.has('socket')) throw new Error('closed socket cleanup'); });
  constructor() { if (setupFailure === 'socket') throw new Error('closed socket setup'); sockets.push(this); }
  message(value: unknown): void { this.onmessage?.({ data: typeof value === 'string' || value instanceof Blob ? value : JSON.stringify(value) }); }
  remoteClose(code: number, reason = ''): void { this.readyState = 3; this.onclose?.({ code, reason }); }
}
class ClosedNode {
  fftSize = 0; gain = { value: 1 }; onaudioprocess: unknown = null;
  connect = vi.fn((_target?: unknown) => {
    if (setupFailure === 'connect' && this.kind === 'mic') throw new Error('closed graph connect');
  });
  disconnect = vi.fn(() => { if (cleanupFailures.has('node')) throw new Error('closed node cleanup'); });
  constructor(readonly kind: string) {}
}
class ClosedBuffer extends ClosedNode {
  buffer: unknown = null; onended: (() => void) | null = null;
  start = vi.fn((_at?: number) => undefined);
  stop = vi.fn(() => { if (cleanupFailures.has('buffer')) throw new Error('closed buffer cleanup'); });
  constructor() { super('buffer'); buffers.push(this); }
}
class ClosedContext {
  currentTime = 0; sampleRate = 48000; destination = new ClosedNode('destination');
  audioWorklet: { addModule: ReturnType<typeof vi.fn> } | undefined;
  resume = vi.fn(async () => undefined);
  close = vi.fn(async () => { if (cleanupFailures.has('context')) throw new Error('closed context cleanup'); });
  constructor() {
    if (setupFailure === 'context') throw new Error('closed context setup');
    if (workletGate) this.audioWorklet = { addModule: vi.fn(async () => { await workletGate; }) };
    contexts.push(this);
  }
  createMediaStreamSource(): ClosedNode {
    if (setupFailure === 'source') throw new Error('closed source setup');
    const node = new ClosedNode('mic'); sources.push(node); return node;
  }
  createAnalyser(): ClosedNode { if (setupFailure === 'analyser') throw new Error('closed analyser setup'); return new ClosedNode('analyser'); }
  createScriptProcessor(): ClosedNode { return new ClosedNode('processor'); }
  createGain(): ClosedNode { return new ClosedNode('sink'); }
  createBuffer(_channels: number, length: number, rate: number) { return { duration: length / rate, getChannelData: () => new Float32Array(length) }; }
  createBufferSource(): ClosedBuffer { return new ClosedBuffer(); }
}
class ClosedWorklet extends ClosedNode {
  port = { onmessage: null as ((event: { data: Float32Array }) => void) | null };
  constructor() { super('worklet'); worklets.push(this); }
}
class HeldBlob extends Blob {
  entered = vi.fn();
  constructor(private readonly decoded: Promise<string>) { super([]); }
  override text(): Promise<string> { this.entered(); return this.decoded; }
}
function socket(index = sockets.length - 1) { const value = sockets[index]; if (!value) throw new Error('Missing actual closed socket'); return value; }
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
async function open(id: string, supplied: RealtimeCallbacks = {}, check?: () => void) {
  const cb = { onStatus: vi.fn(), onError: vi.fn(), onRemoteEnded: vi.fn(), onTranscript: vi.fn(), ...supplied };
  const handle = await startGeminiRealtime(session, { sessionId: id, conversationId: 'owned' }, cb, check);
  const ws = socket(); ws.message({ setupComplete: {} });
  await waitFor(() => expect(cb.onStatus).toHaveBeenCalledWith('live'));
  return { handle, ws, cb };
}
function toolPosts() { return wire.filter((request) => request.path.endsWith('/voice/realtime/tool-call')); }
function toolResponses(ws: ClosedSocket) { return ws.send.mock.calls.filter(([text]) => text.includes('toolResponse')); }
async function mountCurrent(onTranscript?: (text: string, role: 'user' | 'assistant', turnId: string, final: boolean) => void) {
  const mounted = renderHook(() => useRealtimeVoice({ conversationId: 'owned', ...(onTranscript ? { onTranscript } : {}) }));
  const begin = mounted.result.current.toggle;
  act(() => begin()); await waitFor(() => expect(sockets).toHaveLength(1));
  await act(async () => { socket().message({ setupComplete: {} }); });
  await waitFor(() => expect(mounted.result.current.phase).toBe('live'));
  return { ...mounted, begin };
}
beforeEach(() => {
  cleanup(); clearRequestCache(); registerIdTokenRefresher(null); setCurrentIdToken(null);
  sockets.length = 0; contexts.length = 0; sources.length = 0; buffers.length = 0; tracks.length = 0; worklets.length = 0; wire.length = 0;
  adapterCallbacks.length = 0; approvalRequests.length = 0;
  toolPlan.length = 0; secondSessionGate = undefined; secondSessionDegraded = undefined; sessionMints = 0;
  setupFailure = null; toolGate = undefined; workletGate = undefined; toolOutcome = { status: 'ok', result: 'closed tool reply' }; toolStatus = 200; cleanupFailures.clear();
  vi.stubGlobal('WebSocket', ClosedSocket); vi.stubGlobal('AudioContext', ClosedContext); vi.stubGlobal('AudioWorkletNode', ClosedWorklet);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => {
    const track = { stop: vi.fn(() => { if (cleanupFailures.has('track')) throw new Error('closed track cleanup'); }) };
    tracks.push(track); return { getTracks: () => [track] };
  } } });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input), 'http://closed.test').pathname;
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : null; wire.push({ path, body });
    if (path.endsWith('/voice/realtime/capability')) return json({ provider: 'gemini-live' });
    if (path.endsWith('/voice/realtime/session')) {
      const ordinal = ++sessionMints;
      if (ordinal === 2 && secondSessionGate) await secondSessionGate;
      return json({ realtime: session, hostSessionId: 'host-current',
        ...(ordinal === 2 && secondSessionDegraded ? { degraded: secondSessionDegraded } : {}) });
    }
    if (path.endsWith('/voice/realtime/tool-call')) {
      const planned = toolPlan.shift(); await (planned?.gate ?? toolGate);
      return new Response(JSON.stringify(planned?.body ?? toolOutcome), { status: planned?.status ?? toolStatus, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected closed request ${path}`);
  }));
});
afterEach(() => {
  cleanup(); registerIdTokenRefresher(null); setCurrentIdToken(null); clearRequestCache(); vi.unstubAllGlobals();
});

describe('Gemini adapter closed lifetime', () => {
  it.each([{ name: 'audio', payload: audio }, { name: 'tool', payload: tools }])('drops held Blob $name after A Stop while B remains usable', async ({ payload }) => {
    const a = await open('A'), decode = deferred<string>(), blob = new HeldBlob(decode.promise);
    a.ws.message(blob); expect(blob.entered).toHaveBeenCalledTimes(1); a.handle.stop();
    expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(contexts[0]?.close).toHaveBeenCalledTimes(1);
    const b = await open('B'); b.ws.message(audio); b.ws.message(tools);
    await waitFor(() => expect(toolResponses(b.ws)).toHaveLength(1));
    expect(buffers).toHaveLength(1); expect(buffers[0]?.start).toHaveBeenCalledTimes(1);
    expect(b.cb.onTranscript).toHaveBeenCalledWith('current answer', 'assistant', 'B:a0', false);
    const allocated = contexts.length, calls = toolPosts().length, sendsA = a.ws.send.mock.calls.length;
    await act(async () => { decode.resolve(JSON.stringify(payload)); });
    expect(contexts).toHaveLength(allocated); expect(toolPosts()).toHaveLength(calls); expect(a.ws.send).toHaveBeenCalledTimes(sendsA);
    expect(a.cb.onTranscript).not.toHaveBeenCalled(); expect(b.cb.onRemoteEnded).not.toHaveBeenCalled(); expect(tracks[1]?.stop).not.toHaveBeenCalled();
    expect(buffers[0]?.stop).not.toHaveBeenCalled(); b.handle.stop(); expect(tracks[1]?.stop).toHaveBeenCalledTimes(1);
  });

  it('does not publish a held tool response or a new approval after Stop', async () => {
    const held = deferred<void>(); toolGate = held.promise; toolOutcome = { status: 'requires_approval', reason: 'closed sensitive tool' };
    const approval = vi.fn(async () => 'unexpected approval'); const a = await open('A', { onApprovalRequired: approval });
    a.ws.message(tools); await waitFor(() => expect(toolPosts()).toHaveLength(1)); a.handle.stop();
    await act(async () => { held.resolve(undefined); });
    expect(approval).not.toHaveBeenCalled(); expect(toolResponses(a.ws)).toHaveLength(0); expect(toolPosts()).toHaveLength(1);
    expect(tracks[0]?.stop).toHaveBeenCalledTimes(1);
  });

  it('releases the adapter on the existing host tool-revocation outcome before sending a response', async () => {
    toolStatus = 403; const a = await open('A'); a.ws.message(tools);
    await waitFor(() => expect(a.cb.onRemoteEnded).toHaveBeenCalledTimes(1));
    expect(toolPosts()).toHaveLength(1); expect(toolResponses(a.ws)).toHaveLength(0);
    expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(contexts[0]?.close).toHaveBeenCalledTimes(1);
    expect(a.cb.onStatus).toHaveBeenLastCalledWith('ended'); a.handle.stop(); expect(tracks[0]?.stop).toHaveBeenCalledTimes(1);
  });

  it('refuses the retained actual approval continuation after Stop without another host POST', async () => {
    toolOutcome = { status: 'requires_approval', reason: 'closed sensitive tool' };
    let request: VoiceApprovalRequest | undefined; const decision = deferred<string>();
    const a = await open('A', { onApprovalRequired: (value) => { request = value; return decision.promise; } });
    a.ws.message(tools); await waitFor(() => expect(request).toBeDefined()); a.handle.stop();
    if (!request) throw new Error('Actual bridge approval not reached');
    await expect(request.approve()).resolves.toBe('Not permitted: this voice call has ended.');
    decision.resolve(request.deny()); await act(async () => { await decision.promise; });
    expect(toolPosts()).toHaveLength(1); expect(toolResponses(a.ws)).toHaveLength(0);
  });

  it('rechecks each actual tool dispatch after synchronous auth-header work ends the call', async () => {
    const a = await open('A');
    setCurrentIdToken('e30.' + btoa(JSON.stringify({ exp: 1 })) + '.closed');
    const refresh = vi.fn(() => a.handle.stop()); registerIdTokenRefresher(refresh);
    await act(async () => { a.ws.message({ toolCall: { functionCalls: [...tools.toolCall.functionCalls, { id: 'tool-2', name: 'closed.second', args: {} }] } }); });
    expect(refresh).toHaveBeenCalledTimes(1); expect(toolPosts()).toHaveLength(0); expect(toolResponses(a.ws)).toHaveLength(0);
    expect(tracks[0]?.stop).toHaveBeenCalledTimes(1);
  });

  it('keeps admitted live messages independent of new-start admission and flushes the real accumulator through current hook Stop', async () => {
    let admitted = true; const transcript = vi.fn(), guard = () => admitted;
    const { result, rerender } = renderHook(({ check }) => useRealtimeVoice({ conversationId: 'owned', canStart: check, onTranscript: transcript }),
      { initialProps: { check: guard } });
    act(() => result.current.toggle()); await waitFor(() => expect(sockets).toHaveLength(1));
    await act(async () => { socket().message({ setupComplete: {} }); }); await waitFor(() => expect(result.current.phase).toBe('live'));
    admitted = false; rerender({ check: () => false });
    await act(async () => { socket().message(audio); socket().message(tools); });
    await waitFor(() => expect(toolResponses(socket())).toHaveLength(1));
    expect(buffers[0]?.start).toHaveBeenCalledTimes(1); expect(result.current.phase).toBe('live'); expect(tracks[0]?.stop).not.toHaveBeenCalled();
    expect(transcript).toHaveBeenCalledWith('current user', 'user', expect.stringMatching(/^host-current:u\d+$/), false);
    expect(transcript).toHaveBeenCalledWith('current answer', 'assistant', expect.stringMatching(/^host-current:a\d+$/), false);
    const userTurn = transcript.mock.calls.find((call) => call[1] === 'user')?.[2];
    const assistantTurn = transcript.mock.calls.find((call) => call[1] === 'assistant')?.[2];
    expect(transcript.mock.calls.filter((call) => call[3] === true)).toEqual([]);
    act(() => result.current.toggle());
    expect(transcript.mock.calls.filter((call) => call[3] === true)).toEqual([
      ['current user', 'user', userTurn, true], ['current answer', 'assistant', assistantTurn, true],
    ]);
    expect(result.current.phase).toBe('idle'); expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(buffers[0]?.stop).toHaveBeenCalledTimes(1);
  });

  it('retains the actual current terminal cause after hook cleanup and settles its real pending approval', async () => {
    toolOutcome = { status: 'requires_approval', reason: 'closed sensitive tool' };
    const { result } = renderHook(() => useRealtimeVoice({ conversationId: 'owned' }));
    act(() => result.current.toggle()); await waitFor(() => expect(sockets).toHaveLength(1));
    await act(async () => { socket().message({ setupComplete: {} }); }); await waitFor(() => expect(result.current.phase).toBe('live'));
    await act(async () => { socket().message(tools); }); await waitFor(() => expect(result.current.pendingApproval?.name).toBe('closed.read'));
    await act(async () => { socket().onerror?.(); });
    expect(result.current.phase).toBe('idle'); expect(result.current.error).toBe('Gemini Live connection error.');
    expect(result.current.pendingApproval).toBeNull(); expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(toolResponses(socket())).toHaveLength(0);
  });

  it('refuses A terminal callbacks after actual replacement B is live with its own approval', async () => {
    let replaceOnFinal = false, begin = () => {};
    const transcript = (_text: string, _role: 'user' | 'assistant', _id: string, final: boolean) => {
      if (final && replaceOnFinal) { replaceOnFinal = false; begin(); }
    };
    const { result } = renderHook(() => useRealtimeVoice({ conversationId: 'owned', onTranscript: transcript })); begin = result.current.toggle;
    act(() => begin()); await waitFor(() => expect(sockets).toHaveLength(1));
    await act(async () => { socket().message({ setupComplete: {} }); }); await waitFor(() => expect(result.current.phase).toBe('live'));
    const old = adapterCallbacks[0]; if (!old) throw new Error('A actual adapter callbacks not observed');
    act(() => socket().message(audio)); replaceOnFinal = true;
    // Real Stop/accumulator flush starts B before A's queued terminal-error setter.
    act(() => old.onRemoteEnded?.('Retired A terminal cause')); await waitFor(() => expect(sockets).toHaveLength(2));
    await act(async () => { socket().message({ setupComplete: {} }); }); await waitFor(() => expect(result.current.phase).toBe('live'));
    toolOutcome = { status: 'requires_approval', reason: 'B actual pending tool' };
    await act(async () => { socket().message(tools); }); await waitFor(() => expect(result.current.pendingApproval?.name).toBe('closed.read'));
    const pending = result.current.pendingApproval;
    act(() => { old.onRemoteEnded?.('Retired A terminal cause'); old.onStatus?.('error'); old.onError?.('Retired A queued error'); });
    expect(result.current.phase).toBe('live'); expect(result.current.error).toBeNull(); expect(result.current.pendingApproval).toBe(pending);
    expect(tracks[1]?.stop).not.toHaveBeenCalled(); act(() => result.current.toggle()); expect(tracks[1]?.stop).toHaveBeenCalledTimes(1);
  });

  it('does not revive A terminal error when a replacement starts and stops before its queued setter', async () => {
    let replaceOnFinal = false, begin = () => {}, stop = () => {};
    const transcript = (_text: string, _role: 'user' | 'assistant', _id: string, final: boolean) => {
      if (final && replaceOnFinal) { replaceOnFinal = false; begin(); stop(); }
    };
    const { result } = renderHook(() => useRealtimeVoice({ conversationId: 'owned', onTranscript: transcript })); begin = result.current.toggle;
    act(() => begin()); await waitFor(() => expect(sockets).toHaveLength(1));
    await act(async () => { socket().message({ setupComplete: {} }); }); await waitFor(() => expect(result.current.phase).toBe('live'));
    stop = result.current.toggle; act(() => socket().message(audio)); replaceOnFinal = true;
    const old = adapterCallbacks[0]; if (!old) throw new Error('A actual callbacks missing');
    await act(async () => { old.onRemoteEnded?.('Retired A terminal cause'); });
    expect(result.current.phase).toBe('idle'); expect(result.current.error).toBeNull(); expect(result.current.pendingApproval).toBeNull();
    expect(sockets).toHaveLength(1); expect(tracks[0]?.stop).toHaveBeenCalledTimes(1);
  });

  it.each([
    { boundary: 'socket', contexts: 0, sources: 0 }, { boundary: 'context', contexts: 0, sources: 0 },
    { boundary: 'source', contexts: 1, sources: 0 }, { boundary: 'analyser', contexts: 1, sources: 1 },
    { boundary: 'connect', contexts: 1, sources: 1 },
  ] as const)('releases all resources allocated before actual $boundary setup failure', async (expected) => {
    setupFailure = expected.boundary; const status = vi.fn(), error = vi.fn();
    await expect(startGeminiRealtime(session, { sessionId: 'A' }, { onStatus: status, onError: error })).rejects.toThrow('closed');
    expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(contexts).toHaveLength(expected.contexts); expect(sources).toHaveLength(expected.sources);
    expect(contexts.map((context) => context.close.mock.calls.length)).toEqual(Array(expected.contexts).fill(1));
    expect(sources.map((source) => source.disconnect.mock.calls.length)).toEqual(Array(expected.sources).fill(1));
    expect(sockets.map((ws) => ws.close.mock.calls.length)).toEqual(expected.boundary === 'socket' ? [] : [1]);
    expect(status).toHaveBeenLastCalledWith('error'); expect(status).not.toHaveBeenCalledWith('live'); expect(error).toHaveBeenCalledTimes(1);
  });

  it.each([{ code: 1000, status: 'ended', errors: 0 }, { code: 1006, status: 'error', errors: 1 }])('releases a real started socket on remote close $code and leaves B intact', async ({ code, status, errors }) => {
    const a = await open('A'); a.ws.message(audio); const staleClose = a.ws.onclose;
    a.ws.remoteClose(code, 'closed reason');
    expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(contexts.map((context) => context.close.mock.calls.length)).toEqual([1, 1]);
    expect(buffers[0]?.stop).toHaveBeenCalledTimes(1); expect(a.cb.onStatus).toHaveBeenLastCalledWith(status);
    expect(a.cb.onError).toHaveBeenCalledTimes(errors); expect(a.cb.onRemoteEnded).toHaveBeenCalledTimes(1);
    expect(a.cb.onTranscript).toHaveBeenCalledWith('current answer', 'assistant', 'A:a0', true);
    const b = await open('B'); staleClose?.({ code, reason: 'late duplicate' }); a.handle.stop();
    expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(tracks[1]?.stop).not.toHaveBeenCalled(); expect(b.cb.onStatus).toHaveBeenLastCalledWith('live');
    b.handle.stop();
  });

  it.each(['socket', 'server'] as const)('releases resources and reports the actual terminal %s error once', async (cause) => {
    const a = await open('A'); a.ws.message(audio);
    await act(async () => { if (cause === 'socket') a.ws.onerror?.(); else a.ws.message({ error: { code: 7, message: 'closed provider refused' } }); });
    expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(contexts.map((context) => context.close.mock.calls.length)).toEqual([1, 1]);
    expect(a.cb.onStatus).toHaveBeenLastCalledWith('error'); expect(a.cb.onError).toHaveBeenCalledTimes(1); expect(a.cb.onRemoteEnded).toHaveBeenCalledTimes(1);
    expect(a.cb.onError).toHaveBeenCalledWith(expect.stringContaining(cause === 'socket' ? 'connection error' : 'closed provider refused'));
    a.handle.stop(); expect(tracks[0]?.stop).toHaveBeenCalledTimes(1);
  });

  it('attempts every owned cleanup once even when other source/socket/context/track cleanup fails', async () => {
    const a = await open('A'); a.ws.message(audio); expect(contexts).toHaveLength(2);
    for (const name of ['node', 'buffer', 'socket', 'context', 'track']) cleanupFailures.add(name);
    await act(async () => { a.handle.stop(); a.handle.stop(); });
    expect(contexts.map((context) => context.close.mock.calls.length)).toEqual([1, 1]);
    expect(sources[0]?.disconnect).toHaveBeenCalledTimes(1); expect(buffers[0]?.stop).toHaveBeenCalledTimes(1);
    expect(a.ws.close).toHaveBeenCalledTimes(1); expect(tracks[0]?.stop).toHaveBeenCalledTimes(1);
  });

  it('does not construct capture or report live when a held actual worklet load returns after Stop', async () => {
    const held = deferred<void>(); workletGate = held.promise;
    const status = vi.fn(); const handle = await startGeminiRealtime(session, { sessionId: 'A' }, { onStatus: status });
    socket().message({ setupComplete: {} }); expect(contexts[0]?.audioWorklet?.addModule).toHaveBeenCalledTimes(1); handle.stop();
    await act(async () => { held.resolve(undefined); });
    expect(worklets).toHaveLength(0); expect(status).not.toHaveBeenCalledWith('live'); expect(tracks[0]?.stop).toHaveBeenCalledTimes(1);
  });

  it('does not schedule playback after its real analyser callback synchronously stops the same adapter', async () => {
    let stopOnOutput = false; let stop = () => {};
    const a = await open('A', { onAudioGraph: (graph) => { if (stopOnOutput && graph.output) stop(); } }); stop = a.handle.stop; stopOnOutput = true;
    a.ws.message(audio);
    expect(contexts).toHaveLength(2); expect(contexts.map((context) => context.close.mock.calls.length)).toEqual([1, 1]);
    expect(buffers).toHaveLength(0); expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(a.cb.onTranscript).not.toHaveBeenCalled();
  });

  it.each([401, 403])('ends the actual hook and all allocated resources on initial tool HTTP%s', async (status) => {
    toolPlan.push({ status, body: { error: 'closed host revocation' } });
    const { result } = await mountCurrent(), ws = socket();
    const callbacks = adapterCallbacks[0]; if (!callbacks?.onRemoteEnded) throw new Error('Actual terminal callback missing');
    const terminal = vi.spyOn(callbacks, 'onRemoteEnded');
    act(() => { ws.message(audio); ws.message(tools); });
    await waitFor(() => expect(terminal).toHaveBeenCalledTimes(1));
    expect(toolPosts()).toHaveLength(1); expect(toolPosts()[0]?.body).not.toHaveProperty('userApproved');
    expect(toolResponses(ws)).toHaveLength(0); expect(result.current.phase).toBe('idle'); expect(result.current.pendingApproval).toBeNull();
    expect(contexts.map((context) => context.close.mock.calls.length)).toEqual([1, 1]);
    expect(buffers[0]?.stop).toHaveBeenCalledTimes(1); expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(ws.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: 'ok', outcome: { status: 'ok', result: 'approved current result' }, text: 'approved current result' },
    { label: 'denied', outcome: { status: 'denied', reason: 'closed policy refusal' }, text: 'Not permitted: closed policy refusal' },
  ])('keeps an approved HTTP200 $label response nonterminal and sends its honest result', async ({ outcome, text }) => {
    const held = deferred<void>(); toolPlan.push(
      { status: 200, body: { status: 'requires_approval', reason: 'closed sensitive tool' } },
      { status: 200, body: outcome, gate: held.promise },
    );
    const { result } = await mountCurrent(), ws = socket();
    const callbacks = adapterCallbacks[0]; if (!callbacks?.onRemoteEnded) throw new Error('Actual terminal callback missing');
    const terminal = vi.spyOn(callbacks, 'onRemoteEnded');
    act(() => { ws.message(audio); ws.message(tools); });
    await waitFor(() => expect(result.current.pendingApproval?.name).toBe('closed.read'));
    const approve = result.current.resolvePendingApproval; act(() => approve(true));
    await waitFor(() => expect(toolPosts()).toHaveLength(2)); expect(toolPosts()[1]?.body).toMatchObject({ userApproved: true });
    expect(toolResponses(ws)).toHaveLength(0); expect(tracks[0]?.stop).not.toHaveBeenCalled();
    await act(async () => { held.resolve(undefined); }); await waitFor(() => expect(toolResponses(ws)).toHaveLength(1));
    expect(toolResponses(ws)[0]?.[0]).toContain(text); expect(result.current.phase).toBe('live'); expect(result.current.pendingApproval).toBeNull();
    expect(terminal).not.toHaveBeenCalled(); expect(contexts.map((context) => context.close.mock.calls.length)).toEqual([0, 0]);
    act(() => approve(true)); expect(toolPosts()).toHaveLength(2);
    act(() => result.current.toggle()); expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(ws.close).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403])('ends the actual approved retry on HTTP%s before a socket response or third POST', async (status) => {
    const held = deferred<void>(); toolPlan.push(
      { status: 200, body: { status: 'requires_approval', reason: 'closed sensitive tool' } },
      { status, body: { error: 'closed host revocation' }, gate: held.promise },
    );
    const { result } = await mountCurrent(), ws = socket();
    const callbacks = adapterCallbacks[0]; if (!callbacks?.onRemoteEnded) throw new Error('Actual terminal callback missing');
    const terminal = vi.spyOn(callbacks, 'onRemoteEnded');
    act(() => { ws.message(audio); ws.message(tools); });
    await waitFor(() => expect(result.current.pendingApproval?.name).toBe('closed.read'));
    expect(toolPosts()).toHaveLength(1); expect(toolPosts()[0]?.body).not.toHaveProperty('userApproved');
    const approve = result.current.resolvePendingApproval; act(() => approve(true));
    await waitFor(() => expect(toolPosts()).toHaveLength(2)); expect(toolPosts()[1]?.body).toMatchObject({ userApproved: true });
    expect(result.current.phase).toBe('live'); expect(tracks[0]?.stop).not.toHaveBeenCalled();
    await act(async () => { held.resolve(undefined); }); await waitFor(() => expect(terminal).toHaveBeenCalledTimes(1));
    expect(result.current.phase).toBe('idle'); expect(result.current.pendingApproval).toBeNull(); expect(toolResponses(ws)).toHaveLength(0);
    expect(contexts.map((context) => context.close.mock.calls.length)).toEqual([1, 1]); expect(buffers[0]?.stop).toHaveBeenCalledTimes(1);
    expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(ws.close).toHaveBeenCalledTimes(1);
    act(() => approve(true)); expect(toolPosts()).toHaveLength(2); expect(terminal).toHaveBeenCalledTimes(1);
  });

  it('keeps reentrant B connecting throughout its actual held session response, then preserves its live graph/context', async () => {
    let startNext = false, begin = () => {};
    const transcript = vi.fn((_text: string, _role: 'user' | 'assistant', _id: string, final: boolean) => {
      if (final && startNext) { startNext = false; begin(); }
    });
    const mounted = await mountCurrent(transcript); begin = mounted.begin; const { result } = mounted;
    act(() => socket().message(audio));
    expect(transcript).toHaveBeenCalledWith('current user', 'user', expect.stringMatching(/^host-current:u\d+$/), false);
    const userTurn = transcript.mock.calls.find((call) => call[1] === 'user')?.[2];
    const held = deferred<void>(); secondSessionGate = held.promise; secondSessionDegraded = ['B-context']; startNext = true;
    act(() => result.current.toggle());
    await waitFor(() => expect(wire.filter((request) => request.path.endsWith('/voice/realtime/session'))).toHaveLength(2));
    expect(result.current.phase).toBe('connecting'); expect(result.current.audioGraph).toBeNull(); expect(result.current.degraded).toEqual([]);
    expect(result.current.error).toBeNull(); expect(result.current.pendingApproval).toBeNull(); expect(sockets).toHaveLength(1);
    expect(transcript).toHaveBeenCalledWith('current user', 'user', userTurn, true);
    expect(contexts.map((context) => context.close.mock.calls.length)).toEqual([1, 1]); expect(tracks[0]?.stop).toHaveBeenCalledTimes(1);
    await act(async () => { held.resolve(undefined); }); await waitFor(() => expect(sockets).toHaveLength(2));
    expect(result.current.phase).toBe('connecting'); expect(result.current.audioGraph).toMatchObject({ input: expect.anything() }); expect(result.current.degraded).toEqual(['B-context']);
    await act(async () => { socket().message({ setupComplete: {} }); }); await waitFor(() => expect(result.current.phase).toBe('live'));
    expect(tracks[1]?.stop).not.toHaveBeenCalled(); expect(result.current.degraded).toEqual(['B-context']);
    act(() => result.current.toggle()); expect(tracks[1]?.stop).toHaveBeenCalledTimes(1); expect(tracks[0]?.stop).toHaveBeenCalledTimes(1);
  });

  it('keeps B start-Stop retirement after A flush while B session preparation is actually held', async () => {
    let startNext = false, begin = () => {};
    const transcript = (_text: string, _role: 'user' | 'assistant', _id: string, final: boolean) => {
      if (final && startNext) { startNext = false; begin(); }
    };
    const mounted = await mountCurrent(transcript); begin = mounted.begin; const { result } = mounted;
    act(() => socket().message(audio)); const held = deferred<void>(); secondSessionGate = held.promise; startNext = true;
    act(() => result.current.toggle());
    await waitFor(() => expect(wire.filter((request) => request.path.endsWith('/voice/realtime/session'))).toHaveLength(2));
    expect(result.current.phase).toBe('connecting'); act(() => result.current.toggle()); expect(result.current.phase).toBe('idle');
    await act(async () => { held.resolve(undefined); });
    expect(sockets).toHaveLength(1); expect(tracks).toHaveLength(1); expect(tracks[0]?.stop).toHaveBeenCalledTimes(1);
    expect(result.current.phase).toBe('idle'); expect(result.current.error).toBeNull(); expect(result.current.audioGraph).toBeNull(); expect(result.current.degraded).toEqual([]);
  });

  it('removes the real retired A approval while its final flush starts B with an actual held session request', async () => {
    let startNext = false, begin = () => {};
    const transcript = vi.fn((_text: string, _role: 'user' | 'assistant', _id: string, final: boolean) => {
      if (final && startNext) { startNext = false; begin(); }
    });
    toolOutcome = { status: 'requires_approval', reason: 'A committed approval' };
    const mounted = await mountCurrent(transcript); begin = mounted.begin; const { result } = mounted, a = socket();
    await act(async () => { a.message(tools); });
    await waitFor(() => expect(result.current.pendingApproval).toEqual({ name: 'closed.read', reason: 'A committed approval' }));
    const pendingA = result.current.pendingApproval, approveA = result.current.resolvePendingApproval;
    expect(pendingA).not.toBeNull(); expect(approvalRequests).toHaveLength(1); expect(toolPosts()).toHaveLength(1);
    const held = deferred<void>(); secondSessionGate = held.promise;
    // The real audio graph update queues work before Stop queues its A-card removal.
    act(() => { a.message(audio); startNext = true; result.current.toggle(); });
    await waitFor(() => expect(wire.filter((request) => request.path.endsWith('/voice/realtime/session'))).toHaveLength(2));
    expect(sockets).toHaveLength(1); expect(result.current.phase).toBe('connecting'); expect(result.current.pendingApproval).toBeNull();
    expect(result.current.audioGraph).toBeNull(); expect(result.current.degraded).toEqual([]); expect(result.current.error).toBeNull();
    expect(transcript).toHaveBeenCalledWith('current user', 'user', expect.stringMatching(/^host-current:u\d+$/), true);
    expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(contexts.map((context) => context.close.mock.calls.length)).toEqual([1, 1]);
    expect(toolResponses(a)).toHaveLength(0); act(() => approveA(true)); expect(toolPosts()).toHaveLength(1);
    await act(async () => { held.resolve(undefined); }); await waitFor(() => expect(sockets).toHaveLength(2));
    await act(async () => { socket().message({ setupComplete: {} }); }); await waitFor(() => expect(result.current.phase).toBe('live'));
    expect(result.current.pendingApproval).toBeNull(); expect(tracks[1]?.stop).not.toHaveBeenCalled();
    act(() => result.current.toggle()); expect(tracks[1]?.stop).toHaveBeenCalledTimes(1);
  });

  it('preserves a real newer B approval queued before the same A retirement batch commits', async () => {
    let startNext = false, begin = () => {};
    const transcript = (_text: string, _role: 'user' | 'assistant', _id: string, final: boolean) => {
      if (final && startNext) { startNext = false; begin(); }
    };
    toolOutcome = { status: 'requires_approval', reason: 'A committed approval' };
    const mounted = await mountCurrent(transcript); begin = mounted.begin; const { result } = mounted, a = socket();
    await act(async () => { a.message(tools); });
    await waitFor(() => expect(result.current.pendingApproval).toEqual({ name: 'closed.read', reason: 'A committed approval' }));
    const pendingA = result.current.pendingApproval; expect(pendingA).not.toBeNull(); expect(approvalRequests).toHaveLength(1);
    const held = deferred<void>(); secondSessionGate = held.promise;
    await act(async () => {
      a.message(audio); startNext = true; result.current.toggle();
      await waitFor(() => expect(wire.filter((request) => request.path.endsWith('/voice/realtime/session'))).toHaveLength(2));
      expect(sockets).toHaveLength(1); held.resolve(undefined);
      await waitFor(() => expect(sockets).toHaveLength(2));
      const b = socket(); b.message({ setupComplete: {} });
      toolOutcome = { status: 'requires_approval', reason: 'B queued approval' }; b.message(tools);
      await waitFor(() => expect(approvalRequests).toHaveLength(2));
      expect(approvalRequests[1]).toMatchObject({ name: 'closed.read', reason: 'B queued approval' });
      expect(toolPosts()).toHaveLength(2); expect(tracks[1]?.stop).not.toHaveBeenCalled();
      // Positive batch admission: neither A removal nor the actual B callback has committed yet.
      expect(result.current.pendingApproval).toBe(pendingA);
    });
    await waitFor(() => expect(result.current.phase).toBe('live'));
    expect(result.current.pendingApproval).toEqual({ name: 'closed.read', reason: 'B queued approval' });
    const pendingB = result.current.pendingApproval; expect(pendingB).not.toBe(pendingA);
    const old = adapterCallbacks[0]; if (!old) throw new Error('A actual adapter callbacks missing');
    act(() => { old.onRemoteEnded?.('Retired A terminal cause'); old.onStatus?.('error'); });
    expect(result.current.pendingApproval).toBe(pendingB); expect(result.current.phase).toBe('live'); expect(result.current.error).toBeNull();
    expect(toolResponses(a)).toHaveLength(0); expect(toolResponses(socket())).toHaveLength(0); expect(tracks[0]?.stop).toHaveBeenCalledTimes(1);
    act(() => result.current.resolvePendingApproval(false));
    await waitFor(() => expect(toolResponses(socket())).toHaveLength(1));
    expect(toolPosts()).toHaveLength(2); expect(toolResponses(socket())[0]?.[0]).toContain('B queued approval');
    expect(result.current.pendingApproval).toBeNull(); expect(result.current.phase).toBe('live'); expect(tracks[1]?.stop).not.toHaveBeenCalled();
    act(() => result.current.toggle()); expect(tracks[1]?.stop).toHaveBeenCalledTimes(1);
  });
});
