/**
 * ADR1149 / independent review 3038: actual realtime hook, client, host request
 * and resource cleanup. Hold only the completed adapter's handoff to expose a
 * stale handle independently of its lower-level admission checks. Browser APIs
 * are structural substitutes and every HTTP request is closed transport.
 */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearRequestCache } from '../../../client/requestCache.js';
import { setCurrentIdToken } from '../../../client/config.js';
import { useRealtimeVoice } from '../useRealtimeVoice.js';
import { startOpenAiRealtime, type RealtimeCallbacks, type RealtimeHandle, type VoiceApprovalRequest } from '../realtimeClient.js';

vi.mock('../realtimeClient.js', async (original) => {
  const actual = await original<typeof import('../realtimeClient.js')>();
  return { ...actual, startOpenAiRealtime: async (...args: Parameters<typeof actual.startOpenAiRealtime>) => {
    const gate = handoffs.shift();
    const handle = await actual.startOpenAiRealtime(...args);
    const flush = flushOnStop;
    const observed: RealtimeHandle = { stop: () => {
      if (flush) args[1].onTranscript?.('Final current words', 'user', 'current-final', true);
      handle.stop();
    } };
    prepared.push({ callbacks: args[1], handle: observed });
    await gate;
    return observed;
  } };
});

const releaseGates: Array<() => void> = [];
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  releaseGates.push(resolve);
  return { promise, resolve };
}
const handoffs: Array<Promise<void>> = [];
const prepared: Array<{ callbacks: RealtimeCallbacks; handle: RealtimeHandle }> = [];
const peers: FakePeer[] = [], contexts: FakeContext[] = [];
const tracks: Array<{ stop: ReturnType<typeof vi.fn> }> = [];
const requests: string[] = [];
let flushOnStop = false, permissionError: Error | null = null, remoteError: Error | null = null;
let hostGate: Promise<void> | undefined, remoteGate: Promise<void> | undefined, permissionGate: Promise<void> | undefined;
let remoteEntered = 0;
class FakePeer {
  connectionState = 'connected'; ontrack: unknown = null; onconnectionstatechange: (() => void) | null = null;
  close = vi.fn(() => { this.connectionState = 'closed'; });
  constructor() { peers.push(this); }
  addTrack(): void { /* structural audio leg */ }
  async createOffer() { return { sdp: 'v=0' }; }
  async setLocalDescription(): Promise<void> { /* structural offer preparation */ }
  async setRemoteDescription(): Promise<void> { remoteEntered += 1; await remoteGate; if (remoteError) throw remoteError; }
}
class FakeContext {
  close = vi.fn(async () => undefined);
  constructor() { contexts.push(this); }
  createAnalyser() { return { fftSize: 0 }; }
  createMediaStreamSource() { return { connect: () => undefined }; }
}
function entry(index: number) {
  const value = prepared[index]; if (!value) throw new Error(`Missing completed adapter ${index}`); return value;
}
function approval(name: string): VoiceApprovalRequest {
  return { name, approve: vi.fn(async () => `approved:${name}`), deny: vi.fn(() => `denied:${name}`) };
}
beforeEach(() => {
  cleanup(); clearRequestCache(); setCurrentIdToken(null);
  handoffs.length = 0; prepared.length = 0; peers.length = 0; contexts.length = 0; tracks.length = 0; requests.length = 0;
  flushOnStop = false; permissionError = null; remoteError = null;
  hostGate = undefined; remoteGate = undefined; permissionGate = undefined; remoteEntered = 0;
  vi.stubGlobal('RTCPeerConnection', FakePeer); vi.stubGlobal('AudioContext', FakeContext);
  vi.stubGlobal('Audio', class { autoplay = false; srcObject: unknown = null; pause() { /* structural playback release */ } });
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => {
    if (permissionError) throw permissionError;
    const track = { stop: vi.fn() }; tracks.push(track); await permissionGate; return { getTracks: () => [track] };
  } } });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input), 'http://closed.test').pathname; requests.push(`${init.method ?? 'GET'} ${path}`);
    if (path.endsWith('/voice/realtime/capability')) return Response.json({ provider: 'openai-realtime' });
    if (init.method === 'POST' && path.endsWith('/voice/realtime/openai/connect')) { await hostGate; return Response.json({ sessionId: 'closed', sdp: 'v=0' }); }
    throw new Error(`Unexpected closed request ${path}`);
  }));
});
afterEach(async () => {
  cleanup(); await act(async () => { for (const release of releaseGates.splice(0)) release(); });
  clearRequestCache(); setCurrentIdToken(null); vi.unstubAllGlobals();
});

describe('pending realtime handle ownership', () => {
  it.each(['host', 'remote description'] as const)('unmount releases already-acquired resources while %s remains held', async (boundary) => {
    const held = deferred(); if (boundary === 'host') hostGate = held.promise; else remoteGate = held.promise;
    const view = renderHook(() => useRealtimeVoice({ conversationId: 'owned' }));
    act(() => view.result.current.toggle());
    await waitFor(() => expect(requests.filter((request) => request.includes('/openai/connect'))).toHaveLength(1));
    if (boundary === 'remote description') await waitFor(() => expect(remoteEntered).toBe(1));
    expect(tracks[0]?.stop).not.toHaveBeenCalled(); expect(prepared).toHaveLength(0);
    view.unmount(); // These assertions precede release: eventual disposal is insufficient.
    expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(peers[0]?.close).toHaveBeenCalledTimes(1);
    expect(contexts[0]?.close).toHaveBeenCalledTimes(1);
    await act(async () => { held.resolve(); });
    expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(peers[0]?.close).toHaveBeenCalledTimes(1);
    expect(prepared).toHaveLength(0); expect(remoteEntered).toBe(boundary === 'host' ? 0 : 1);
  });

  it('pending permission cancellation closes early resources and releases the late mic without host dispatch', async () => {
    const held = deferred(); permissionGate = held.promise;
    const view = renderHook(() => useRealtimeVoice({ conversationId: 'owned' })); act(() => view.result.current.toggle());
    await waitFor(() => expect(tracks).toHaveLength(1)); view.unmount();
    expect(peers[0]?.close).toHaveBeenCalledTimes(1); expect(contexts[0]?.close).toHaveBeenCalledTimes(1);
    await act(async () => { held.resolve(); });
    expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(prepared).toHaveLength(0);
    expect(requests.filter((request) => request.includes('/openai/connect'))).toHaveLength(0);
  });

  it('rechecks captured admission before publishing an actual handle already prepared by the adapter', async () => {
    const held = deferred(); handoffs.push(held.promise);
    let admitted = true; const guard = () => admitted;
    const { result, rerender } = renderHook(({ check }) => useRealtimeVoice({ conversationId: 'owned', canStart: check }),
      { initialProps: { check: guard } });
    act(() => result.current.toggle()); await waitFor(() => expect(prepared).toHaveLength(1));
    admitted = false; rerender({ check: () => false });
    expect(result.current.phase).toBe('idle'); expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); // Cancellation releases prepared resources before handoff settles.
    await act(async () => { held.resolve(); });
    expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(peers[0]?.close).toHaveBeenCalledTimes(1);
    expect(result.current.phase).toBe('idle'); expect(result.current.error).toBeNull();
    expect(result.current.audioGraph).toBeNull(); expect(result.current.degraded).toEqual([]);
  });

  it('disposes a late actual handle without ending the live replacement, and fences every old callback', async () => {
    const held = deferred(); handoffs.push(held.promise);
    const transcript = vi.fn();
    const { result, unmount } = renderHook(() => useRealtimeVoice({ conversationId: 'owned', onTranscript: transcript }));
    act(() => result.current.toggle()); await waitFor(() => expect(prepared).toHaveLength(1));
    const oldApproval = approval('old-pending-tool'); let oldDecision: Promise<string> | undefined;
    act(() => { oldDecision = entry(0).callbacks.onApprovalRequired?.(oldApproval); });
    const resolveOld = result.current.resolvePendingApproval;
    act(() => result.current.toggle()); // Stop A while its completed handle is still in handoff.
    await expect(oldDecision).resolves.toBe('denied:old-pending-tool');
    expect(result.current.phase).toBe('idle'); expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); // Cancellation releases prepared resources before handoff settles.
    act(() => result.current.toggle()); await waitFor(() => expect(prepared).toHaveLength(2));
    await waitFor(() => expect(result.current.phase).toBe('live'));
    const graph = { input: null, output: null }, currentApproval = approval('current-tool');
    let decision: Promise<string> | undefined;
    act(() => {
      entry(1).callbacks.onAudioGraph?.(graph); entry(1).callbacks.onDegraded?.(['current-context']);
      decision = entry(1).callbacks.onApprovalRequired?.(currentApproval);
    });
    const resolveCurrent = result.current.resolvePendingApproval;
    act(() => resolveOld(true));
    expect(oldApproval.approve).not.toHaveBeenCalled(); expect(currentApproval.approve).not.toHaveBeenCalled();
    expect(result.current.pendingApproval?.name).toBe('current-tool');
    await act(async () => { held.resolve(); });
    expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(peers[0]?.close).toHaveBeenCalledTimes(1);
    expect(tracks[1]?.stop).not.toHaveBeenCalled(); expect(result.current.phase).toBe('live');
    const staleApproval = approval('retired-tool'); let refusal: Promise<string> | undefined;
    act(() => {
      const stale = entry(0).callbacks;
      stale.onStatus?.('ended'); stale.onError?.('retired-error'); stale.onAudioGraph?.({ input: null, output: null });
      stale.onDegraded?.(['retired-context']); stale.onTranscript?.('Retired words', 'user', 'retired', true);
      stale.onRemoteEnded?.(); refusal = stale.onApprovalRequired?.(staleApproval);
    });
    await expect(refusal).resolves.toBe('denied:retired-tool');
    expect(staleApproval.approve).not.toHaveBeenCalled(); expect(staleApproval.deny).toHaveBeenCalledTimes(1);
    expect(result.current.phase).toBe('live'); expect(result.current.error).toBeNull(); expect(result.current.audioGraph).toBe(graph);
    expect(result.current.degraded).toEqual(['current-context']); expect(result.current.pendingApproval?.name).toBe('current-tool');
    expect(transcript).not.toHaveBeenCalled(); expect(tracks[1]?.stop).not.toHaveBeenCalled();
    act(() => resolveCurrent(false)); await expect(decision).resolves.toBe('denied:current-tool');
    act(() => result.current.toggle()); // The replacement's Stop still reaches its own handle.
    expect(result.current.phase).toBe('idle'); expect(tracks[1]?.stop).toHaveBeenCalledTimes(1);
    unmount(); expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(tracks[1]?.stop).toHaveBeenCalledTimes(1);
    expect(requests.filter((request) => request.includes('/openai/connect'))).toHaveLength(2);
  });

  it('publishes a matching held handle and retains the admitted active call and its final Stop transcript', async () => {
    const held = deferred(); handoffs.push(held.promise); flushOnStop = true;
    let admitted = true; const canStart = () => admitted, transcript = vi.fn();
    const { result, rerender } = renderHook(({ check }) => useRealtimeVoice({ conversationId: 'owned', canStart: check, onTranscript: transcript }),
      { initialProps: { check: canStart } });
    act(() => result.current.toggle()); await waitFor(() => expect(prepared).toHaveLength(1));
    await act(async () => { held.resolve(); });
    await waitFor(() => expect(result.current.phase).toBe('live'));
    admitted = false; rerender({ check: () => false });
    expect(result.current.phase).toBe('live'); expect(tracks[0]?.stop).not.toHaveBeenCalled();
    act(() => result.current.toggle());
    expect(tracks[0]?.stop).toHaveBeenCalledTimes(1); expect(result.current.phase).toBe('idle');
    expect(transcript).toHaveBeenCalledExactlyOnceWith('Final current words', 'user', 'current-final', true);
  });

  it.each(['permission', 'remote description'] as const)('releases every allocated OpenAI resource on ordinary %s rejection', async (boundary) => {
    const failure = new Error(`closed ${boundary} rejected`);
    if (boundary === 'permission') permissionError = failure; else remoteError = failure;
    const status = vi.fn(), error = vi.fn();
    await expect(startOpenAiRealtime({ sessionId: 'owned' }, { onStatus: status, onError: error })).rejects.toBe(failure);
    expect(peers).toHaveLength(1); expect(contexts).toHaveLength(1);
    expect(peers[0]?.close).toHaveBeenCalledTimes(1); expect(contexts[0]?.close).toHaveBeenCalledTimes(1);
    expect(tracks).toHaveLength(boundary === 'permission' ? 0 : 1);
    if (boundary === 'remote description') expect(tracks[0]?.stop).toHaveBeenCalledTimes(1);
    expect(status).not.toHaveBeenCalledWith('live'); expect(error).toHaveBeenCalledExactlyOnceWith(failure.message);
    expect(prepared).toHaveLength(0);
  });
});
