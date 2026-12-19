/** ADR1149 UV-L2: actual shared recorder, including no-options clip callers.
 * Structural browser resources only; no permission prompt/network/vendor call.
 * Source candidate: native executions0. */
import { StrictMode, type ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAudioRecorder, type RecordedAudio } from '../useAudioRecorder.js';

const releaseGates: Array<() => void> = [];
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  releaseGates.push(() => reject(new Error('Owned fixture teardown')));
  return { promise, resolve };
}
const recorders: Recorder[] = [];
class Recorder {
  static isTypeSupported() { return true; }
  state = 'inactive'; ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null; onerror: ((event: Event) => void) | null = null;
  start = vi.fn(() => { this.state = 'recording'; });
  stop = vi.fn(() => { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob(['clip']) }); this.onstop?.(); });
  constructor() { recorders.push(this); }
}
function mic() { const stop = vi.fn(); const stream = { getTracks: () => [{ stop }] }; return { stop, stream }; }
const getUserMedia = vi.fn();
beforeEach(() => {
  recorders.length = 0; getUserMedia.mockReset();
  vi.stubGlobal('MediaRecorder', Recorder);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal('AudioContext', class {
    close = vi.fn(async () => {}); createAnalyser() { return { fftSize: 0 }; }
    createMediaStreamSource() { return { connect() {} }; }
  });
});
afterEach(async () => {
  cleanup(); await act(async () => { for (const release of releaseGates.splice(0)) release(); }); vi.unstubAllGlobals();
});

it('releases a no-options clip permission result after unmount before constructing any recorder', async () => {
  const held = deferred<ReturnType<typeof mic>['stream']>(), acquired = mic(); getUserMedia.mockReturnValue(held.promise);
  const { result, unmount } = renderHook(() => useAudioRecorder());
  let pending!: Promise<void>; act(() => { pending = result.current.start(); });
  expect(getUserMedia).toHaveBeenCalledTimes(1); unmount();
  await act(async () => { held.resolve(acquired.stream); await pending; });
  expect(acquired.stop).toHaveBeenCalledTimes(1); expect(recorders).toHaveLength(0);
});

it('cancel retires plain pending A; its late stream cannot replace or stop current B', async () => {
  const held = deferred<ReturnType<typeof mic>['stream']>(), a = mic(), b = mic();
  getUserMedia.mockReturnValueOnce(held.promise).mockResolvedValueOnce(b.stream);
  const { result } = renderHook(() => useAudioRecorder());
  let pending!: Promise<void>; act(() => { pending = result.current.start(); result.current.cancel(); });
  await act(async () => { await result.current.start(); });
  expect(result.current.isRecording).toBe(true); expect(recorders).toHaveLength(1);
  await act(async () => { held.resolve(a.stream); await pending; });
  expect(a.stop).toHaveBeenCalledTimes(1); expect(b.stop).not.toHaveBeenCalled();
  expect(recorders[0]?.state).toBe('recording'); expect(result.current.isRecording).toBe(true);
  const output: { clip?: RecordedAudio | null } = {};
  await act(async () => { output.clip = await result.current.stop(); });
  expect(output.clip?.blob.size).toBe(4); expect(b.stop).toHaveBeenCalledTimes(1);
});

it('a scoped stale cancel cannot retire a replacement pending permission', async () => {
  const a = {}, b = {}, first = deferred<ReturnType<typeof mic>['stream']>(), late = mic(), current = mic();
  getUserMedia.mockReturnValueOnce(first.promise).mockResolvedValueOnce(current.stream);
  const { result } = renderHook(() => useAudioRecorder());
  let pending!: Promise<void>; act(() => { pending = result.current.start({ owner: a }); result.current.cancel(a); });
  await act(async () => { await result.current.start({ owner: b }); });
  act(() => result.current.cancel(a));
  await act(async () => { first.resolve(late.stream); await pending; });
  expect(late.stop).toHaveBeenCalledTimes(1); expect(current.stop).not.toHaveBeenCalled();
  expect(result.current.isRecording).toBe(true);
});

it('StrictMode rearms ordinary current clip capture, stop output and exact owned cleanup', async () => {
  const current = mic(); getUserMedia.mockResolvedValue(current.stream);
  const wrapper = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>;
  const { result, unmount } = renderHook(() => useAudioRecorder(), { wrapper });
  await act(async () => { await result.current.start(); });
  expect(recorders[0]?.start).toHaveBeenCalledTimes(1); expect(result.current.isRecording).toBe(true);
  const output: { clip?: RecordedAudio | null } = {};
  await act(async () => { output.clip = await result.current.stop(); });
  expect(output.clip?.blob.size).toBe(4); expect(result.current.isRecording).toBe(false);
  expect(current.stop).toHaveBeenCalledTimes(1); unmount(); expect(current.stop).toHaveBeenCalledTimes(1);
});
