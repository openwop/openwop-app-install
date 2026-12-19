/**
 * Audio recorder for multi-modal chat input.
 *
 * Captures mic audio via MediaRecorder, exposes the recorded blob +
 * duration on stop. Caller bundles into a ContentPart and sends it as
 * part of the next chat message — bypassing the Web Speech API entirely
 * (which fails when `*.googleapis.com` is blocked).
 *
 * Works in any browser that supports MediaRecorder + getUserMedia
 * (i.e., everything modern except Safari < 14). No external service
 * is required for capture itself; transcription happens on the model
 * server-side when the audio part lands in the chat turn.
 *
 * Format note: Chrome produces `audio/webm;codecs=opus` by default,
 * Firefox `audio/ogg;codecs=opus`, Safari `audio/mp4`. We probe
 * MediaRecorder.isTypeSupported for the best provider-compatible
 * format. Gemini accepts ogg/opus + webm/opus + mp4; we go with
 * webm/opus on Chromium, falling back to whatever the browser does.
 */

import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import i18n from '../../i18n/index.js';

export interface RecordedAudio {
  blob: Blob;
  mimeType: string;
  durationSeconds: number;
}

/** Options for `start`. Default = record-to-blob (existing behavior). Passing `onChunk`
 *  + a `timeslice` switches on STREAMING mode (ADR 0138 voice mode): the recorder emits a
 *  chunk every `timeslice` ms so the caller can stream the utterance live, while `stop()`
 *  still returns the full blob. One mic abstraction — no second MediaRecorder. */
export interface StartRecordingOpts {
  onChunk?: (chunk: Blob) => void;
  timeslice?: number;
  /** Optional pending-start lifetime; ordinary clip callers omit both fields. */
  owner?: object;
  assertCurrent?: () => void;
}

export interface UseAudioRecorderResult {
  isSupported: boolean;
  isRecording: boolean;
  /** Last error from getUserMedia or MediaRecorder. */
  error: string | null;
  /** Start a new recording. Resolves once the mic stream is live. */
  start: (opts?: StartRecordingOpts) => Promise<void>;
  /** Stop the in-flight recording. Resolves with the captured audio. */
  stop: () => Promise<RecordedAudio | null>;
  /** Abort + discard any in-flight recording. */
  cancel: (owner?: object) => void;
  /** RT-8 (clip variant) — analysis-only mic tap for the recording waveform; null when
   *  not recording or where AudioContext is unavailable (recording itself unaffected). */
  inputAnalyser: AnalyserNode | null;
}

/** The MIME type this host's recorder will capture — exported so a streaming caller can
 *  open its host session with the matching `mimeType`. */
export function recorderMimeType(): string {
  return pickMimeType();
}

function pickMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return 'audio/webm';
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return 'audio/webm';
}

export function useAudioRecorder(): UseAudioRecorderResult {
  const isSupported =
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices !== 'undefined' &&
    typeof MediaRecorder !== 'undefined';

  const [isRecording, setIsRecording] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inputAnalyser, setInputAnalyser] = useState<AnalyserNode | null>(null);
  type Life = { alive: boolean };
  type Start = { life: Life; owner: object | undefined; retired: boolean; assertCurrent: (() => void) | undefined };
  type Recording = { request: Start; recorder: MediaRecorder; release(): void; resolve: ((audio: RecordedAudio | null) => void) | null };
  const lifeRef = useRef<Life | null>(null);
  const startRef = useRef<Start | null>(null);
  const recordingRef = useRef<Recording | null>(null);
  const current = useCallback((request: Start): boolean => {
    const owns = (): boolean => request.life.alive && lifeRef.current === request.life
      && startRef.current === request && !request.retired;
    if (!owns()) return false;
    try { request.assertCurrent?.(); } catch { return false; }
    return owns(); // Caller admission may synchronously replace/cancel the request.
  }, []);
  const cancel = useCallback((owner?: object) => {
    const request = startRef.current;
    if (owner !== undefined && request?.owner !== owner) return;
    if (request) request.retired = true;
    startRef.current = null; // Retire pending permission before releasing callbacks.
    const recording = recordingRef.current;
    recordingRef.current = null;
    if (recording) {
      recording.release();
      recording.resolve?.(null); recording.resolve = null;
      try { if (recording.recorder.state !== 'inactive') recording.recorder.stop(); } catch { /* already stopped */ }
    }
    if (lifeRef.current?.alive) { setInputAnalyser(null); setIsRecording(false); }
  }, []);
  useLayoutEffect(() => {
    const life = { alive: true }; lifeRef.current = life;
    return () => { life.alive = false; if (lifeRef.current === life) cancel(); };
  }, [cancel]);

  const start = useCallback(async (opts?: StartRecordingOpts) => {
    const life = lifeRef.current;
    if (!life?.alive || !isSupported || recordingRef.current) return;
    opts?.assertCurrent?.();
    if (!life.alive || lifeRef.current !== life) return;
    if (startRef.current && current(startRef.current)) return;
    const request: Start = { life, owner: opts?.owner, retired: false, assertCurrent: opts?.assertCurrent };
    startRef.current = request;
    setError(null);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (!current(request)) return;
      startRef.current = null;
      const reason = err instanceof Error ? err.message : String(err);
      setError(i18n.t('chat:micAccessDenied', { reason }));
      if (opts?.assertCurrent) throw err;
      return;
    }
    let released = false;
    let analysis: AudioContext | null = null;
    const release = (): void => {
      if (released) return;
      released = true;
      for (const track of stream.getTracks()) { try { track.stop(); } catch { /* release every owned track */ } }
      try { if (analysis) void analysis.close().catch(() => {}); } catch { /* already closed */ }
    };
    if (!current(request)) {
      release();
      if (opts?.assertCurrent) throw new Error('voice_start_retired');
      return;
    }
    const mimeType = pickMimeType();
    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(stream, { mimeType });
    } catch (err) {
      release();
      if (!current(request)) return;
      startRef.current = null;
      setError(err instanceof Error ? err.message : String(err));
      if (opts?.assertCurrent) throw err;
      return;
    }
    const chunks: BlobPart[] = [];
    const startedAt = Date.now();
    const recording: Recording = { request, recorder: rec, release, resolve: null };
    rec.ondataavailable = (e) => {
      if (recordingRef.current !== recording || !current(request)) return;
      if (e.data && e.data.size > 0) {
        chunks.push(e.data);
        opts?.onChunk?.(e.data); // STREAMING mode — emit each chunk live
      }
    };
    rec.onstop = () => {
      release();
      if (recordingRef.current !== recording) return;
      const admitted = current(request);
      const blob = new Blob(chunks, { type: mimeType });
      const durationSeconds = Math.max(0.1, (Date.now() - startedAt) / 1000);
      recordingRef.current = null;
      if (startRef.current === request) startRef.current = null;
      if (admitted) { setInputAnalyser(null); setIsRecording(false); }
      recording.resolve?.(admitted ? { blob, mimeType, durationSeconds } : null);
      recording.resolve = null;
    };
    rec.onerror = (e) => {
      if (recordingRef.current !== recording || !current(request)) return;
      const reason = (e as ErrorEvent).message ?? i18n.t('chat:unknownRecorderError');
      setError(reason);
    };
    if (!current(request)) { release(); return; }
    recordingRef.current = recording;
    // Streaming mode emits a chunk every `timeslice` ms (default 250ms); record-to-blob
    // mode (no onChunk) emits one chunk on stop.
    try {
      if (opts?.onChunk) rec.start(opts.timeslice ?? 250);
      else rec.start();
    } catch (error) {
      release();
      if (recordingRef.current === recording) { recordingRef.current = null; startRef.current = null; }
      if (life.alive && lifeRef.current === life) setError(error instanceof Error ? error.message : String(error));
      if (opts?.assertCurrent) throw error;
      return;
    }
    // RT-8 (clip variant) — analysis-only tap for the recording waveform. Guarded:
    // where AudioContext is unavailable (jsdom, exotic embeds) there is simply no
    // waveform; the recording itself is unaffected.
    try {
      const ctx = new AudioContext(); analysis = ctx;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      ctx.createMediaStreamSource(stream).connect(analyser);
      if (current(request)) setInputAnalyser(analyser);
    } catch { /* no analyser → no waveform */ }
    if (current(request)) setIsRecording(true);
    else if (recordingRef.current === recording) cancel(request.owner);
  }, [isSupported, current, cancel]);

  const stop = useCallback(async () => {
    const recording = recordingRef.current;
    if (!recording || recording.recorder.state === 'inactive') return null;
    return new Promise<RecordedAudio | null>((resolve) => {
      recording.resolve = resolve;
      recording.recorder.stop();
    });
  }, []);

  return { isSupported, isRecording, error, start, stop, cancel, inputAnalyser };
}

/**
 * Re-exported from `client/blobToBase64.ts`, which is the real home.
 *
 * That module's docblock already claimed "The hook re-exports it" — it did not.
 * The hook carried its own copy, and `features/{profiles,media}` still imported
 * THIS path, so the entry-chunk split that module was created to perform had
 * silently regressed. Keeping the named export here so the chat call sites and
 * the two suites that `vi.mock` this module are unaffected.
 */
export { blobToBase64 } from '../../client/blobToBase64.js';
