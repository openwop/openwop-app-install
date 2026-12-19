/**
 * ADR1149 / review 3038: mounted walkie hook, the existing real recorder,
 * real session client and real chunk encoding. The HTTP transport is closed;
 * MediaRecorder/microphone/audio contexts are structural substitutes only.
 * Distinct session IDs and streams make stale cleanup observable against B.
 */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setCurrentIdToken } from '../../../client/config.js';
import { useVoiceMode } from '../useVoiceMode.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
interface ClosedMic { name: string; getTracks: () => Array<{ stop: ReturnType<typeof vi.fn> }> }
function microphone(name: string) {
  const stop = vi.fn(); const stream: ClosedMic = { name, getTracks: () => [{ stop }] };
  return { stream, stop };
}
class FakeRecorder {
  static isTypeSupported(): boolean { return true; }
  state = 'inactive';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null; onerror: unknown = null;
  constructor(readonly stream: ClosedMic) { recorders.push(this); }
  start(): void { this.state = 'recording'; }
  stop(): void { this.state = 'inactive'; queueMicrotask(() => this.onstop?.()); }
  emit(blob: Blob): void { this.ondataavailable?.({ data: blob }); }
}
class FakeContext {
  createAnalyser() { return { fftSize: 0 }; }
  createMediaStreamSource() { return { connect: () => undefined }; }
  async close(): Promise<void> { /* structural analyser cleanup */ }
}
const recorders: FakeRecorder[] = [], unknown: string[] = [];
const wire: Array<{ method: string; path: string; body: unknown }> = [];
const microphones = [microphone('A'), microphone('B')];
let sessions = 0, permissionCalls = 0;
let firstAck: Promise<void> | undefined, firstPermission: Promise<ClosedMic> | undefined, permissionError: Error | null = null;
function deleted(id: string): number { return wire.filter((request) => request.method === 'DELETE' && request.path.endsWith(`/voice/session/${id}`)).length; }
function starts(): number { return wire.filter((request) => request.method === 'POST' && request.path.endsWith('/voice/session')).length; }
function useSubject(canStart?: () => boolean) {
  return useVoiceMode({ conversationId: 'owned', onSend: vi.fn(), isSending: false, lastAssistantText: null,
    ...(canStart ? { canStart } : {}) });
}
beforeEach(() => {
  cleanup(); setCurrentIdToken(null); recorders.length = 0; wire.length = 0; unknown.length = 0;
  sessions = 0; permissionCalls = 0; firstAck = undefined; firstPermission = undefined; permissionError = null;
  microphones[0] = microphone('A'); microphones[1] = microphone('B');
  vi.stubGlobal('MediaRecorder', FakeRecorder); vi.stubGlobal('AudioContext', FakeContext);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => {
    const index = permissionCalls++;
    if (permissionError) throw permissionError;
    if (index === 0 && firstPermission) return firstPermission;
    const mic = microphones[index]; if (!mic) throw new Error(`Unexpected closed microphone ${index}`); return mic.stream;
  } } });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input), 'http://closed.test').pathname, method = init.method ?? 'GET';
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : null; wire.push({ method, path, body });
    if (method === 'POST' && path.endsWith('/voice/session')) {
      const id = ++sessions; if (id === 1) await firstAck;
      return Response.json({ session: { sessionId: `voice-${id}`, status: 'open', streamRef: `closed-${id}`, turns: 0 },
        transport: { kind: 'http-chunked', appendPath: '/closed/audio', commitPath: '/closed/commit' } });
    }
    if (method === 'DELETE' && /\/voice\/session\/voice-\d+$/.test(path)) return new Response(null, { status: 204 });
    if (method === 'POST' && /\/voice\/session\/voice-\d+\/audio$/.test(path)) return Response.json({ bytes: 4 });
    unknown.push(`${method} ${path}`); throw new Error(`Unexpected closed request ${method} ${path}`);
  }));
});
afterEach(() => {
  cleanup();
  try { expect(unknown).toEqual([]); }
  finally { setCurrentIdToken(null); vi.unstubAllGlobals(); }
});

describe('walkie pending-start resource ownership', () => {
  it('closes a late real session ACK after unmount even when the optional admission callback was omitted', async () => {
    const ack = deferred<void>(); firstAck = ack.promise;
    const { result, unmount } = renderHook(() => useSubject());
    act(() => result.current.toggle()); await waitFor(() => expect(starts()).toBe(1));
    expect(result.current.active).toBe(true); unmount();
    await act(async () => { ack.resolve(undefined); });
    await waitFor(() => expect(deleted('voice-1')).toBe(1));
    expect(permissionCalls).toBe(0); expect(recorders).toHaveLength(0);
  });

  it('closes retired A after its held ACK without replacing or stopping the current B session', async () => {
    const ack = deferred<void>(); firstAck = ack.promise;
    microphones[0] = microphone('B'); // A never reaches microphone acquisition.
    let admittedA = true; const guardA = () => admittedA, guardB = () => true;
    const { result, rerender, unmount } = renderHook(({ guard }) => useSubject(guard), { initialProps: { guard: guardA } });
    act(() => result.current.toggle()); await waitFor(() => expect(starts()).toBe(1));
    admittedA = false; rerender({ guard: guardB }); act(() => result.current.toggle());
    await waitFor(() => expect(result.current.phase).toBe('listening')); expect(starts()).toBe(2);
    const replacement = recorders[0]; if (!replacement) throw new Error('B did not acquire the actual recorder');
    expect(replacement.stream.name).toBe('B');
    await act(async () => { ack.resolve(undefined); });
    await waitFor(() => expect(deleted('voice-1')).toBe(1));
    expect(deleted('voice-2')).toBe(0); expect(result.current.phase).toBe('listening'); expect(result.current.active).toBe(true);
    expect(replacement.state).toBe('recording'); expect(microphones[0]?.stop).not.toHaveBeenCalled();
    act(() => replacement.emit(new Blob(['B audio'], { type: 'audio/webm' })));
    await waitFor(() => expect(wire.some((request) => request.path.endsWith('/voice/session/voice-2/audio'))).toBe(true));
    expect(wire.find((request) => request.path.endsWith('/voice/session/voice-2/audio'))?.body).toEqual({ audioChunk: 'QiBhdWRpbw==' });
    expect(wire.some((request) => request.path.endsWith('/voice/session/voice-1/audio'))).toBe(false);
    unmount(); expect(deleted('voice-2')).toBe(1); expect(microphones[0]?.stop).toHaveBeenCalledTimes(1);
  });

  it('releases only a retired A microphone returned after B has begun recording with its own stream', async () => {
    const permission = deferred<ClosedMic>(); firstPermission = permission.promise;
    let admittedA = true; const guardA = () => admittedA, guardB = () => true;
    const { result, rerender, unmount } = renderHook(({ guard }) => useSubject(guard), { initialProps: { guard: guardA } });
    act(() => result.current.toggle()); await waitFor(() => expect(permissionCalls).toBe(1));
    admittedA = false; rerender({ guard: guardB }); act(() => result.current.toggle());
    await waitFor(() => expect(result.current.phase).toBe('listening'));
    expect(starts()).toBe(2); expect(permissionCalls).toBe(2); expect(deleted('voice-1')).toBe(1);
    const current = recorders[0]; if (!current) throw new Error('B actual recorder missing');
    expect(current.stream.name).toBe('B');
    const oldMic = microphones[0]; if (!oldMic) throw new Error('A fixture stream missing');
    await act(async () => { permission.resolve(oldMic.stream); });
    expect(oldMic.stop).toHaveBeenCalledTimes(1); expect(microphones[1]?.stop).not.toHaveBeenCalled();
    expect(recorders).toHaveLength(1); expect(current.state).toBe('recording'); expect(result.current.phase).toBe('listening');
    expect(result.current.error).toBeNull(); expect(deleted('voice-1')).toBe(1); expect(deleted('voice-2')).toBe(0);
    act(() => current.emit(new Blob(['Still B'], { type: 'audio/webm' })));
    await waitFor(() => expect(wire.some((request) => request.path.endsWith('/voice/session/voice-2/audio'))).toBe(true));
    expect(wire.find((request) => request.path.endsWith('/voice/session/voice-2/audio'))?.body).toEqual({ audioChunk: 'U3RpbGwgQg==' });
    unmount(); expect(microphones[1]?.stop).toHaveBeenCalledTimes(1); expect(deleted('voice-2')).toBe(1);
  });

  it('retains explicit Stop during a held open and closes its late ACK without acquiring media', async () => {
    const ack = deferred<void>(); firstAck = ack.promise;
    const { result } = renderHook(() => useSubject());
    act(() => result.current.toggle()); await waitFor(() => expect(starts()).toBe(1));
    expect(result.current.active).toBe(true); act(() => result.current.toggle()); expect(result.current.active).toBe(false);
    await act(async () => { ack.resolve(undefined); });
    await waitFor(() => expect(deleted('voice-1')).toBe(1));
    expect(permissionCalls).toBe(0); expect(result.current.phase).toBe('idle'); expect(result.current.error).toBeNull();
  });

  it('completes the matching held ACK and preserves an admitted recording after new-start admission changes', async () => {
    const ack = deferred<void>(); firstAck = ack.promise;
    let admitted = true; const guard = () => admitted;
    const { result, rerender, unmount } = renderHook(({ check }) => useSubject(check), { initialProps: { check: guard } });
    act(() => result.current.toggle()); await waitFor(() => expect(starts()).toBe(1));
    expect(permissionCalls).toBe(0); await act(async () => { ack.resolve(undefined); });
    await waitFor(() => expect(result.current.phase).toBe('listening'));
    admitted = false; rerender({ check: () => false });
    expect(result.current.active).toBe(true); expect(recorders[0]?.state).toBe('recording'); expect(microphones[0]?.stop).not.toHaveBeenCalled();
    unmount(); expect(microphones[0]?.stop).toHaveBeenCalledTimes(1); expect(deleted('voice-1')).toBe(1);
  });

  it('closes the current host session honestly when the actual recorder permission request rejects', async () => {
    permissionError = new Error('closed permission refused');
    const { result } = renderHook(() => useSubject()); act(() => result.current.toggle());
    await waitFor(() => expect(result.current.active).toBe(false));
    expect(starts()).toBe(1); expect(permissionCalls).toBe(1); expect(deleted('voice-1')).toBe(1);
    expect(result.current.phase).toBe('idle'); expect(result.current.error).toBe('closed permission refused'); expect(recorders).toHaveLength(0);
  });
});
