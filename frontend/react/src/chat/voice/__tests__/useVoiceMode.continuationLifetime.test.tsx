/** ADR1149 UV-L1: actual walkie/board hook, controlled recorder and host seams.
 * Holds stop/commit/synthesis after real admission; no real audio/vendor calls.
 * Native execution0; positives are part of the prospective contract. */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../types.js';
import type { UseVoiceModeArgs } from '../useVoiceMode.js';
const f = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn(), cancel: vi.fn(), open: vi.fn(), end: vi.fn(), commit: vi.fn(), speak: vi.fn() }));
vi.mock('../../hooks/useAudioRecorder.js', () => ({
  useAudioRecorder: () => ({ isSupported: true, inputAnalyser: null, start: f.start, stop: f.stop, cancel: f.cancel }),
  recorderMimeType: () => 'audio/webm', blobToBase64: vi.fn(),
}));
vi.mock('../voiceClient.js', () => ({
  openVoiceSession: f.open, endVoiceSession: f.end, commitVoiceTurn: f.commit, speakReply: f.speak,
  appendVoiceAudio: vi.fn(), bargeIn: vi.fn(async () => {}), VoiceApiError: class extends Error {},
}));
import { useVoiceMode } from '../useVoiceMode.js';
const releaseGates: Array<() => void> = [];
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  releaseGates.push(() => reject(new Error('Owned fixture teardown')));
  return { promise, resolve };
}
const audios: AudioResource[] = [];
class AudioResource {
  onended: (() => void) | null = null; onerror: (() => void) | null = null;
  play = vi.fn(async () => {}); pause = vi.fn();
  constructor(readonly url: string) { audios.push(this); }
}
const turn = { finalText: 'Current transcript' }, speech = { audio: { url: '/closed/audio' } };
beforeEach(() => {
  for (const mock of Object.values(f)) mock.mockReset(); audios.length = 0;
  let serial = 0; f.open.mockImplementation(async () => ({ session: { sessionId: `voice-${++serial}` } }));
  f.start.mockResolvedValue(undefined); f.stop.mockResolvedValue(null); f.end.mockResolvedValue(undefined);
  f.commit.mockResolvedValue(turn); f.speak.mockResolvedValue(speech);
  vi.stubGlobal('Audio', AudioResource);
});
afterEach(async () => {
  cleanup(); await act(async () => { for (const release of releaseGates.splice(0)) release(); }); vi.unstubAllGlobals();
});
function setup(extra: Partial<UseVoiceModeArgs> = {}) {
  const onSend = vi.fn();
  const view = renderHook((props: Partial<UseVoiceModeArgs>) => useVoiceMode({ conversationId: 'A', onSend, isSending: false, lastAssistantText: null, ...props }), { initialProps: extra });
  return { ...view, onSend };
}
async function listen(result: ReturnType<typeof setup>['result']) {
  act(() => result.current.toggle()); await waitFor(() => expect(result.current.phase).toBe('listening'));
}
it.each(['stop', 'commit'] as const)('held %s cannot dispatch the next commit/send after unmount', async (boundary) => {
  const held = deferred<unknown>(); (boundary === 'stop' ? f.stop : f.commit).mockReturnValueOnce(held.promise);
  const view = setup(); await listen(view.result); act(() => view.result.current.toggle());
  await waitFor(() => expect(boundary === 'stop' ? f.stop : f.commit).toHaveBeenCalledTimes(1));
  view.unmount(); expect(f.end).toHaveBeenCalledExactlyOnceWith('voice-1');
  await act(async () => { held.resolve(boundary === 'stop' ? null : turn); });
  expect(view.onSend).not.toHaveBeenCalled(); expect(f.commit).toHaveBeenCalledTimes(boundary === 'stop' ? 0 : 1);
  expect(audios).toHaveLength(0); expect(f.speak).not.toHaveBeenCalled();
});
it('current recording stop/commit still submits its actual transcript once', async () => {
  const view = setup(); await listen(view.result); act(() => view.result.current.toggle());
  await waitFor(() => expect(view.onSend).toHaveBeenCalledExactlyOnceWith('Current transcript'));
  expect(f.commit).toHaveBeenCalledExactlyOnceWith('voice-1');
});
it('late A commit cannot send into or end the replacement B session', async () => {
  const held = deferred<typeof turn>(); f.commit.mockReturnValueOnce(held.promise);
  const view = setup(); await listen(view.result); act(() => view.result.current.toggle());
  await waitFor(() => expect(f.commit).toHaveBeenCalledTimes(1));
  view.rerender({ conversationId: 'B' }); await waitFor(() => expect(view.result.current.phase).toBe('idle'));
  await listen(view.result); expect(f.open).toHaveBeenCalledTimes(2);
  await act(async () => { held.resolve(turn); });
  expect(view.onSend).not.toHaveBeenCalled(); expect(view.result.current.phase).toBe('listening');
  expect(f.end.mock.calls).toEqual([['voice-1']]);
  act(() => view.result.current.toggle()); await waitFor(() => expect(view.onSend).toHaveBeenCalledTimes(1));
  expect(f.commit.mock.calls[1]).toEqual(['voice-2']);
});
it('held classic synthesis cannot acquire playback after removal; current synthesis still plays', async () => {
  const held = deferred<typeof speech>(); f.speak.mockReturnValueOnce(held.promise);
  const view = setup(); await listen(view.result); act(() => view.result.current.toggle());
  await waitFor(() => expect(view.onSend).toHaveBeenCalledTimes(1));
  view.rerender({ lastAssistantText: 'First reply' }); await waitFor(() => expect(f.speak).toHaveBeenCalledTimes(1)); view.unmount();
  await act(async () => { held.resolve(speech); }); expect(audios).toHaveLength(0);
  const current = setup(); await listen(current.result); act(() => current.result.current.toggle());
  await waitFor(() => expect(current.onSend).toHaveBeenCalledTimes(1)); current.rerender({ lastAssistantText: 'Current reply' });
  await waitFor(() => expect(audios[0]?.play).toHaveBeenCalledTimes(1)); current.unmount(); expect(audios[0]?.pause).toHaveBeenCalledTimes(1);
});
it('held board synthesis cannot play or drain another queued turn after unmount', async () => {
  const held = deferred<typeof speech>(); f.speak.mockReturnValueOnce(held.promise);
  const view = setup({ voiceAllTurns: true, messages: [] }); await listen(view.result);
  act(() => view.result.current.toggle()); await waitFor(() => expect(view.onSend).toHaveBeenCalledTimes(1));
  const messages: ChatMessage[] = ['first', 'second'].map((id) => ({ id, role: 'assistant', content: id, createdAt: '2026-11-20T00:00:00Z' }));
  view.rerender({ voiceAllTurns: true, messages }); await waitFor(() => expect(f.speak).toHaveBeenCalledTimes(1));
  view.unmount(); await act(async () => { held.resolve(speech); });
  expect(audios).toHaveLength(0); expect(f.speak).toHaveBeenCalledTimes(1);
});
it('current board floor plays attributed turns sequentially and teardown pauses the active turn', async () => {
  const view = setup({ voiceAllTurns: true, messages: [] }); await listen(view.result);
  act(() => view.result.current.toggle()); await waitFor(() => expect(view.onSend).toHaveBeenCalledTimes(1));
  const messages: ChatMessage[] = ['first', 'second'].map((id) => ({ id, role: 'assistant', agentId: id, content: id, createdAt: '2026-11-20T00:00:00Z' }));
  view.rerender({ voiceAllTurns: true, messages }); await waitFor(() => expect(audios[0]?.play).toHaveBeenCalledTimes(1));
  expect(f.speak).toHaveBeenCalledExactlyOnceWith('voice-1', 'first', 'first');
  act(() => audios[0]?.onended?.()); await waitFor(() => expect(audios[1]?.play).toHaveBeenCalledTimes(1));
  expect(f.speak.mock.calls[1]).toEqual(['voice-1', 'second', 'second']); view.unmount(); expect(audios[1]?.pause).toHaveBeenCalledTimes(1);
});
it('Skip retires held board synthesis while the next current queued turn still plays', async () => {
  const held = deferred<typeof speech>(); f.speak.mockReturnValueOnce(held.promise);
  const view = setup({ voiceAllTurns: true, messages: [] }); await listen(view.result);
  act(() => view.result.current.toggle()); await waitFor(() => expect(view.onSend).toHaveBeenCalledTimes(1));
  const messages: ChatMessage[] = ['retired', 'current'].map((id) => ({ id, role: 'assistant', content: id, createdAt: '2026-11-20T00:00:00Z' }));
  view.rerender({ voiceAllTurns: true, messages }); await waitFor(() => expect(f.speak).toHaveBeenCalledTimes(1));
  act(() => view.result.current.board?.onSkip());
  await act(async () => { held.resolve({ audio: { url: '/retired/audio' } }); });
  await waitFor(() => expect(audios[0]?.play).toHaveBeenCalledTimes(1));
  expect(audios).toHaveLength(1); expect(audios[0]?.url).toBe('/closed/audio');
  expect(f.speak.mock.calls.map((args) => args[1])).toEqual(['retired', 'current']);
});
