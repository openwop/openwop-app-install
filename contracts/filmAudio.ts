/**
 * Deterministic audio analysis for films (issue #6681, ADR 1240): beats, tempo,
 * onsets, pauses and a per-video-frame loudness envelope, computed once from
 * decoded samples and stored as JSON, so scene renderers read them by frame
 * index and never touch audio themselves. `snapToBeat` aligns cuts to music.
 *
 * Shared by the browser and the backend (ADR 1240 D1). Decoding is separate:
 * the browser decodes any codec it plays with Web Audio
 * (`frontend/react/src/features/films/filmAudioDecode.ts`), and `decodeWav`
 * below reads WAV in pure TypeScript wherever no browser is available. This
 * file has no dependencies and no I/O.
 *
 * Contributed from DeckTalk (ADR-0101), where it renders films in production.
 * Port of parts of librosa 1.0.1 (https://github.com/librosa/librosa), ISC
 * licence, Copyright (c) 2013--2026, librosa development team (full text in
 * NOTICE). Ported: core/spectrum.py stft (centred, constant padding, periodic
 * Hann), filters.mel (Slaney), core/convert power_to_db / hz_to_mel /
 * mel_to_hz, onset.py onset_strength (mean aggregation, lag 1) and
 * onset_detect, util.peak_pick, feature/rhythm.py tempogram and tempo
 * (log-normal prior), beat.py beat_track (Ellis 2007 dynamic programme,
 * last-beat selection, backtrack and trim), feature/spectral.py rms,
 * effects.py _signal_to_frame_nonsilent and split.
 *
 * Results agree with librosa within tolerance, not bit for bit: librosa
 * computes in float32 with a different FFT summation order. DeckTalk's golden
 * comparisons against librosa use beat F-measure (±70 ms), tempo within 2 %
 * and RMS within 0.5 dB; the tests check behaviour on synthetic signals.
 */

export type Samples = ArrayLike<number>;

// ── FFT (iterative radix-2, in place) ───────────────────────────────────────
function fftInPlace(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]!; re[i] = re[j]!; re[j] = t;
      t = im[i]!; im[i] = im[j]!; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b]! * cr - im[b]! * ci, ti = re[b]! * ci + im[b]! * cr;
        re[b] = re[a]! - tr; im[b] = im[a]! - ti; re[a] = re[a]! + tr; im[a] = im[a]! + ti;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}
const isPow2 = (n: number): boolean => n > 0 && (n & (n - 1)) === 0;

/** Periodic Hann window (scipy get_window('hann', n, fftbins=True)), as librosa uses. */
export const hannPeriodic = (n: number): Float64Array =>
  Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n));

/** |STFT|² frames, centred with zero ("constant") padding. Returns bins × frames. */
export function powerSpectrogram(y: Samples, { nFft = 2048, hop = 512 } = {}): Float64Array[] {
  if (!isPow2(nFft)) throw new Error('nFft must be a power of two.');
  const pad = nFft >> 1, frames = 1 + Math.floor(y.length / hop), bins = nFft / 2 + 1, win = hannPeriodic(nFft);
  const S = Array.from({ length: bins }, () => new Float64Array(frames));
  const re = new Float64Array(nFft), im = new Float64Array(nFft);
  for (let f = 0; f < frames; f++) {
    const start = f * hop - pad;
    for (let i = 0; i < nFft; i++) { const k = start + i; re[i] = k >= 0 && k < y.length ? y[k]! * win[i]! : 0; im[i] = 0; }
    fftInPlace(re, im);
    for (let b = 0; b < bins; b++) S[b]![f] = re[b]! * re[b]! + im[b]! * im[b]!;
  }
  return S;
}

// ── Mel scale (Slaney, librosa htk=False) ───────────────────────────────────
const F_SP = 200 / 3, MIN_LOG_HZ = 1000, MIN_LOG_MEL = MIN_LOG_HZ / F_SP, LOGSTEP = Math.log(6.4) / 27;
export const hzToMel = (f: number): number => (f >= MIN_LOG_HZ ? MIN_LOG_MEL + Math.log(f / MIN_LOG_HZ) / LOGSTEP : f / F_SP);
export const melToHz = (m: number): number => (m >= MIN_LOG_MEL ? MIN_LOG_HZ * Math.exp(LOGSTEP * (m - MIN_LOG_MEL)) : F_SP * m);

/** Slaney-normalised triangular mel filters: nMels × (nFft/2+1). */
export function melFilterbank(sr: number, nFft: number, nMels = 128, fmin = 0, fmax = sr / 2): Float64Array[] {
  const bins = nFft / 2 + 1, fftFreqs = Float64Array.from({ length: bins }, (_, i) => (i * sr) / nFft);
  const mMin = hzToMel(fmin), mMax = hzToMel(fmax);
  const melF = Float64Array.from({ length: nMels + 2 }, (_, i) => melToHz(mMin + ((mMax - mMin) * i) / (nMels + 1)));
  return Array.from({ length: nMels }, (_, m) => {
    const w = new Float64Array(bins), lo = melF[m]!, c = melF[m + 1]!, hi = melF[m + 2]!, enorm = 2 / (hi - lo);
    for (let k = 0; k < bins; k++) {
      const lower = (fftFreqs[k]! - lo) / (c - lo), upper = (hi - fftFreqs[k]!) / (hi - c);
      w[k] = Math.max(0, Math.min(lower, upper)) * enorm;
    }
    return w;
  });
}

/** 10·log10(max(amin, S)) − 10·log10(ref), floored at max − topDb (librosa power_to_db). `topDb: null` skips the floor. */
export function powerToDb(values: Samples, { ref = 1, amin = 1e-10, topDb = 80 as number | null } = {}): Float64Array {
  const out = Float64Array.from(values, v => 10 * Math.log10(Math.max(amin, v)) - 10 * Math.log10(Math.max(amin, ref)));
  if (topDb != null) {
    let max = -Infinity;
    for (const v of out) if (v > max) max = v;
    for (let i = 0; i < out.length; i++) out[i] = Math.max(out[i]!, max - topDb);
  }
  return out;
}

// ── Onsets ──────────────────────────────────────────────────────────────────
/**
 * Spectral-flux onset strength per hop (librosa onset_strength defaults:
 * 128 mel bands, power_to_db with a global 80 dB floor, lag 1, mean over bands,
 * front-padded by lag + nFft/(2·hop) frames so index i is time i·hop/sr).
 */
export function onsetStrength(y: Samples, sr: number, { nFft = 2048, hop = 512, nMels = 128 } = {}): Float64Array {
  const S = powerSpectrogram(y, { nFft, hop }), fb = melFilterbank(sr, nFft, nMels), frames = S[0]!.length;
  const mel = new Float64Array(nMels * frames);
  for (let m = 0; m < nMels; m++) {
    const w = fb[m]!;
    for (let f = 0; f < frames; f++) {
      let s = 0;
      for (let b = 0; b < w.length; b++) if (w[b]!) s += w[b]! * S[b]![f]!;
      mel[m * frames + f] = s;
    }
  }
  const db = powerToDb(mel);
  const flux = new Float64Array(frames), padFrames = 1 + Math.floor(nFft / (2 * hop));
  for (let f = 1; f < frames; f++) {
    let s = 0;
    for (let m = 0; m < nMels; m++) s += Math.max(0, db[m * frames + f]! - db[m * frames + f - 1]!);
    const at = f - 1 + padFrames;
    if (at < frames) flux[at] = s / nMels;
  }
  return flux;
}

/** Greedy peak picking (librosa util.peak_pick). Returns frame indices. */
export function peakPick(x: Samples, preMax: number, postMax: number, preAvg: number, postAvg: number, delta: number, wait: number): number[] {
  const peaks: number[] = [];
  let last = -Infinity;
  for (let n = 0; n < x.length; n++) {
    let mx = -Infinity;
    for (let k = Math.max(0, n - preMax); k < Math.min(x.length, n + postMax); k++) if (x[k]! > mx) mx = x[k]!;
    if (x[n]! !== mx) continue;
    let sum = 0, cnt = 0;
    for (let k = Math.max(0, n - preAvg); k < Math.min(x.length, n + postAvg); k++) { sum += x[k]!; cnt++; }
    if (x[n]! < sum / cnt + delta) continue;
    if (n - last > wait) { peaks.push(n); last = n; }
  }
  return peaks;
}

/** Onset times in seconds (librosa onset_detect defaults: normalised envelope, delta 0.07, 30 ms wait). */
export function onsetTimes(env: Samples, sr: number, hop = 512): number[] {
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < env.length; i++) { const v = env[i]!; if (v < min) min = v; if (v > max) max = v; }
  if (!(max - min > 0)) return [];
  const x = Float64Array.from(env, v => (v - min) / (max - min)), fr = sr / hop;
  const frames = peakPick(x, Math.floor(0.03 * fr), 1, Math.floor(0.1 * fr), Math.floor(0.1 * fr) + 1, 0.07, Math.floor(0.03 * fr));
  return frames.map(f => (f * hop) / sr);
}

// ── Tempo ───────────────────────────────────────────────────────────────────
/**
 * Global tempo in BPM: mean autocorrelation tempogram (8 s Hann window, linear-ramp
 * centre padding, each frame normalised by its peak) weighted by a log-normal
 * prior around `startBpm` (librosa feature.tempo with std_bpm 1, max 320 BPM).
 */
export function estimateTempo(env: Samples, sr: number, { hop = 512, startBpm = 120, stdBpm = 1, acSize = 8, maxTempo = 320 } = {}): number {
  const win = Math.round((acSize * sr) / hop), half = win >> 1, n = env.length;
  if (!n) return 0;
  // np.pad(mode='linear_ramp', end_values=0): ramps from 0 to the edge value.
  const padded = new Float64Array(n + 2 * half);
  for (let i = 0; i < half; i++) { padded[i] = (env[0]! * i) / half; padded[n + 2 * half - 1 - i] = (env[n - 1]! * i) / half; }
  padded.set(Array.from(env), half);
  const w = hannPeriodic(win), size = 1 << Math.ceil(Math.log2(2 * win - 1)), acc = new Float64Array(win);
  const re = new Float64Array(size), im = new Float64Array(size);
  for (let t = 0; t < n; t++) {
    re.fill(0); im.fill(0);
    for (let i = 0; i < win; i++) re[i] = padded[t + i]! * w[i]!;
    fftInPlace(re, im);
    for (let i = 0; i < size; i++) { re[i] = re[i]! * re[i]! + im[i]! * im[i]!; im[i] = 0; }
    fftInPlace(re, im); // real, even spectrum: the forward transform equals size × the inverse
    let peak = 0;
    for (let l = 0; l < win; l++) peak = Math.max(peak, Math.abs(re[l]!));
    if (peak > 0) for (let l = 0; l < win; l++) acc[l] = acc[l]! + re[l]! / peak;
  }
  let best = -Infinity, bestLag = 0;
  for (let l = 1; l < win; l++) {
    const bpm = (60 * sr) / (hop * l);
    if (bpm >= maxTempo) continue;
    const score = Math.log1p(1e6 * (acc[l]! / n)) - 0.5 * ((Math.log2(bpm) - Math.log2(startBpm)) / stdBpm) ** 2;
    if (score > best) { best = score; bestLag = l; }
  }
  if (!bestLag) return 0;
  // Beyond librosa: refine the integer lag with a parabola through the
  // autocorrelation peak. At 43 frames/s, 120 BPM sits between lags 21 and 22
  // (123.0 and 117.5 BPM); a beat grid built on either drifts a full beat
  // within ~20 s of music.
  let lag = bestLag;
  if (bestLag > 1 && bestLag < win - 1) {
    const a = acc[bestLag - 1]!, b = acc[bestLag]!, c = acc[bestLag + 1]!, den = a - 2 * b + c;
    if (den < 0) { const off = (0.5 * (a - c)) / den; if (Math.abs(off) < 1) lag = bestLag + off; }
  }
  return (60 * sr) / (hop * lag);
}

// ── Beats (Ellis 2007, librosa beat_track) ──────────────────────────────────
/** Beat frame indices from an onset envelope at a given tempo. */
export function trackBeats(env: Samples, sr: number, { hop = 512, bpm = 0, tightness = 100, trim = true } = {}): number[] {
  const N = env.length;
  if (!N || !(bpm > 0)) return [];
  let mean = 0;
  for (let i = 0; i < N; i++) mean += env[i]!;
  mean /= N;
  let varSum = 0;
  for (let i = 0; i < N; i++) varSum += (env[i]! - mean) ** 2;
  const std = N > 1 ? Math.sqrt(varSum / (N - 1)) : 0;
  if (!(std > 0)) return [];
  const onsets = Float64Array.from(env, v => v / (std + Number.EPSILON));
  const fpb = Math.round(((sr / hop) * 60) / bpm);
  // Local score: onsets convolved ('same') with a Gaussian of width fpb/32.
  const K = 2 * fpb + 1, win = Float64Array.from({ length: K }, (_, k) => Math.exp(-0.5 * (((k - fpb) * 32) / fpb) ** 2));
  const local = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    let s = 0;
    for (let k = 0; k < K; k++) { const j = i + fpb - k; if (j >= 0 && j < N) s += win[k]! * onsets[j]!; }
    local[i] = s;
  }
  // Dynamic programme.
  let lmax = -Infinity;
  for (const v of local) if (v > lmax) lmax = v;
  const thresh = 0.01 * lmax, back = new Int32Array(N), cum = new Float64Array(N), logFpb = Math.log(fpb);
  let first = true;
  for (let i = 0; i < N; i++) {
    let bestScore = -Infinity, loc = -1;
    for (let l = i - Math.round(fpb / 2); l > Math.trunc(i - 2 * fpb - 1); l--) {
      if (l < 0) break;
      const score = cum[l]! - tightness * (Math.log(i - l) - logFpb) ** 2;
      if (score > bestScore) { bestScore = score; loc = l; }
    }
    cum[i] = loc >= 0 ? local[i]! + bestScore : local[i]!;
    if (first && local[i]! < thresh) back[i] = -1;
    else { back[i] = loc; first = false; }
  }
  // Last beat: the last local maximum of the cumulative score above half the median peak.
  const isMax = (i: number): boolean => cum[i]! > (i > 0 ? cum[i - 1]! : cum[i]!) && cum[i]! >= (i < N - 1 ? cum[i + 1]! : cum[i]!);
  const peaks: number[] = [];
  for (let i = 0; i < N; i++) if (isMax(i)) peaks.push(cum[i]!);
  peaks.sort((a, b) => a - b);
  const median = peaks.length
    ? (peaks.length % 2 ? peaks[(peaks.length - 1) / 2]! : (peaks[peaks.length / 2 - 1]! + peaks[peaks.length / 2]!) / 2)
    : 0;
  let tail = N - 1;
  for (let n = N - 1; n >= 0; n--) if (isMax(n) && cum[n]! >= 0.5 * median) { tail = n; break; }
  const beats = new Uint8Array(N);
  for (let n = tail; n >= 0; n = back[n]!) beats[n] = 1;
  // Trim weak leading and trailing beats.
  if (trim) {
    const idx: number[] = [];
    for (let i = 0; i < N; i++) if (beats[i]!) idx.push(i);
    const h = [0, 0.5, 1, 0.5, 0], vals = idx.map(i => local[i]!);
    let sq = 0;
    for (let i = 0; i < vals.length; i++) {
      let s = 0;
      for (let k = 0; k < 5; k++) { const j = i + 2 - k; if (j >= 0 && j < vals.length) s += h[k]! * vals[j]!; }
      sq += s * s;
    }
    const threshold = vals.length ? 0.5 * Math.sqrt(sq / vals.length) : 0;
    for (let n = 0; n < N && local[n]! <= threshold; n++) beats[n] = 0;
    for (let n = N - 1; n >= 0 && local[n]! <= threshold; n--) beats[n] = 0;
  }
  const out: number[] = [];
  for (let i = 0; i < N; i++) if (beats[i]!) out.push(i);
  return out;
}

// ── Energy and silence ─────────────────────────────────────────────────────
/** RMS per hop, centred with zero padding (librosa feature.rms). */
export function rms(y: Samples, { frameLength = 2048, hop = 512 } = {}): Float64Array {
  const pad = frameLength >> 1, frames = 1 + Math.floor(y.length / hop), out = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let s = 0;
    const start = f * hop - pad;
    for (let i = 0; i < frameLength; i++) { const k = start + i; if (k >= 0 && k < y.length) s += y[k]! * y[k]!; }
    out[f] = Math.sqrt(s / frameLength);
  }
  return out;
}

/**
 * Non-silent [startSeconds, endSeconds] intervals (librosa effects.split).
 * `refDb: 'max'` is librosa's default (relative to the loudest frame). For
 * narration prefer an absolute reference, e.g. refDb: -45 dBFS with topDb 0,
 * so a uniformly quiet take is not reported as entirely "loud".
 */
export function nonsilentIntervals(
  y: Samples,
  sr: number,
  { topDb = 60, refDb = 'max' as number | 'max', frameLength = 2048, hop = 512 } = {},
): Array<[number, number]> {
  const r = rms(y, { frameLength, hop }), power = Float64Array.from(r, v => v * v);
  let ref = 1;
  if (refDb === 'max') {
    ref = 0;
    for (const p of power) if (p > ref) ref = p;
    if (!ref) return [];
  } else ref = 10 ** (refDb / 10);
  const db = powerToDb(power, { ref, topDb: null });
  const loud = Array.from(db, v => v > -topDb);
  const out: Array<[number, number]> = [];
  let start = -1;
  for (let f = 0; f <= loud.length; f++) {
    if (f < loud.length && loud[f]!) { if (start < 0) start = f; }
    else if (start >= 0) { out.push([Math.min(y.length, start * hop) / sr, Math.min(y.length, f * hop) / sr]); start = -1; }
  }
  return out;
}

export interface FilmAudioPause { start: number; end: number; mid: number }

/** Gaps between non-silent intervals at least `minSeconds` long: natural places to cut or hold. */
export function pauses(intervals: ReadonlyArray<readonly [number, number]>, minSeconds = 0.25): FilmAudioPause[] {
  const out: FilmAudioPause[] = [];
  for (let i = 1; i < intervals.length; i++) {
    const start = intervals[i - 1]![1]!, end = intervals[i]![0]!;
    if (end - start >= minSeconds) out.push({ start, end, mid: (start + end) / 2 });
  }
  return out;
}

/**
 * One loudness value (0–1) per video frame, for audio-reactive visuals.
 * Each frame averages the window centred on its own time, so frame k reads
 * the sound heard at k/fps. Values map floorDb…0 dBFS onto 0…1.
 */
export function frameEnvelope(y: Samples, sr: number, fps = 30, floorDb = -60): Float64Array {
  const frames = Math.ceil((y.length / sr) * fps), half = Math.max(1, Math.round(sr / fps)), out = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    const c = Math.round((f * sr) / fps);
    let s = 0, n = 0;
    for (let k = Math.max(0, c - half); k < Math.min(y.length, c + half); k++) { s += y[k]! * y[k]!; n++; }
    const db = n ? 10 * Math.log10(Math.max(1e-10, s / n)) : floorDb;
    out[f] = Math.max(0, Math.min(1, (db - floorDb) / -floorDb));
  }
  return out;
}

/**
 * Snap `seconds` to the nearest beat within `tolerance` seconds; otherwise
 * return it unchanged. Narration timing always wins: callers move a cut only
 * where the scene has slack (a hold or pad), never by stretching speech.
 */
export function snapToBeat(seconds: number, beats: readonly number[], tolerance = 0.15): number {
  let best = seconds, dist = Infinity;
  for (const b of beats) { const d = Math.abs(b - seconds); if (d < dist) { dist = d; best = b; } }
  return dist <= tolerance ? best : seconds;
}

export interface FilmAudioAnalysis {
  version: 1;
  kind: 'music' | 'speech';
  sampleRate: number;
  fps: number;
  durationSeconds: number;
  /** One 0–1 loudness value per video frame. */
  envelope: number[];
  /** Music only. */
  tempo?: number;
  beats?: number[];
  onsets?: number[];
  /** Speech only: [start, end] seconds of each spoken stretch. */
  speech?: Array<[number, number]>;
  pauses?: FilmAudioPause[];
}

export interface AnalyzeAudioOptions {
  fps?: number;
  kind?: 'music' | 'speech';
  hop?: number;
  startBpm?: number;
  /** A known tempo; skips estimation. */
  bpmOverride?: number;
}

const round = (v: number, places = 3): number => Math.round(v * 10 ** places) / 10 ** places;

/**
 * Full analysis for one track. `kind` picks what is computed: a music bed gets
 * tempo and beats; narration gets pauses. Every number is rounded so the JSON
 * (and any hash of it in render provenance) is stable.
 */
export function analyzeAudio(y: Samples, sr: number, { fps = 30, kind = 'music', hop = 512, startBpm = 120, bpmOverride }: AnalyzeAudioOptions = {}): FilmAudioAnalysis {
  if (!(sr > 0) || !y || !y.length) throw new Error('Audio analysis needs decoded samples and a sample rate.');
  const out: FilmAudioAnalysis = {
    version: 1, kind, sampleRate: sr, fps, durationSeconds: round(y.length / sr),
    envelope: Array.from(frameEnvelope(y, sr, fps), v => round(v, 3)),
  };
  if (kind === 'music') {
    const env = onsetStrength(y, sr, { hop });
    const bpm = bpmOverride !== undefined && bpmOverride > 0 ? bpmOverride : estimateTempo(env, sr, { hop, startBpm });
    out.tempo = round(bpm, 2);
    out.beats = trackBeats(env, sr, { hop, bpm }).map(f => round((f * hop) / sr));
    out.onsets = onsetTimes(env, sr, hop).map(t => round(t));
  } else {
    const loud = nonsilentIntervals(y, sr, { topDb: 0, refDb: -45 });
    out.speech = loud.map(([a, b]) => [round(a), round(b)]);
    out.pauses = pauses(loud).map(p => ({ start: round(p.start), end: round(p.end), mid: round(p.mid) }));
  }
  return out;
}

// ── WAV decoding (pure, for runs without a browser) ─────────────────────────

/** Longest audio `decodeWav` and the browser decoder accept, in seconds (ADR 1240 D4). */
export const FILM_AUDIO_MAX_SECONDS = 600;

export interface DecodedAudio {
  /** Mono samples in −1…1 (channels averaged). */
  samples: Float32Array;
  sampleRate: number;
}

/** Why a WAV could not be decoded. `unsupported_codec` means "decode it elsewhere" (ADR 1240 D3). */
export type FilmAudioDecodeCode = 'not_wav' | 'unsupported_codec' | 'malformed' | 'too_long';

export class FilmAudioDecodeError extends Error {
  readonly code: FilmAudioDecodeCode;
  constructor(code: FilmAudioDecodeCode, message: string) {
    super(message);
    this.name = 'FilmAudioDecodeError';
    this.code = code;
  }
}

const WAVE_FORMAT_PCM = 1, WAVE_FORMAT_FLOAT = 3, WAVE_FORMAT_EXTENSIBLE = 0xfffe;

/**
 * Decode a RIFF/WAVE file to mono float samples: integer PCM at 8, 16, 24 or
 * 32 bits and IEEE float at 32 or 64 bits, including WAVE_FORMAT_EXTENSIBLE.
 * Anything else (MP3, AAC, Opus, A-law, ADPCM…) throws `unsupported_codec`, so
 * the caller can route the file to a decoder that reads it. Stops at
 * `maxSeconds` of audio rather than allocating without bound.
 */
export function decodeWav(bytes: Uint8Array, { maxSeconds = FILM_AUDIO_MAX_SECONDS } = {}): DecodedAudio {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number): string => String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);
  if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new FilmAudioDecodeError('not_wav', 'Not a RIFF/WAVE file.');
  let fmt: { format: number; channels: number; sampleRate: number; bits: number } | null = null;
  let data: { at: number; size: number } | null = null;
  for (let at = 12; at + 8 <= bytes.length;) {
    const id = tag(at), size = view.getUint32(at + 4, true), body = at + 8;
    if (id === 'fmt ') {
      if (size < 16 || body + size > bytes.length) throw new FilmAudioDecodeError('malformed', 'The fmt chunk is truncated.');
      let format = view.getUint16(body, true);
      const channels = view.getUint16(body + 2, true), sampleRate = view.getUint32(body + 4, true), bits = view.getUint16(body + 14, true);
      // WAVE_FORMAT_EXTENSIBLE carries the real format in the first two bytes of its sub-format GUID.
      if (format === WAVE_FORMAT_EXTENSIBLE && size >= 40) format = view.getUint16(body + 24, true);
      fmt = { format, channels, sampleRate, bits };
    } else if (id === 'data') {
      data = { at: body, size: Math.min(size, bytes.length - body) };
      break;
    }
    at = body + size + (size & 1); // chunks are padded to an even length
  }
  if (!fmt || !data) throw new FilmAudioDecodeError('malformed', 'The WAV file has no fmt or data chunk.');
  const { format, channels, sampleRate, bits } = fmt;
  const pcm = format === WAVE_FORMAT_PCM && [8, 16, 24, 32].includes(bits);
  const float = format === WAVE_FORMAT_FLOAT && (bits === 32 || bits === 64);
  if (!pcm && !float) throw new FilmAudioDecodeError('unsupported_codec', `WAV format ${format} at ${bits} bits is not plain PCM or float.`);
  if (!(channels > 0) || !(sampleRate > 0)) throw new FilmAudioDecodeError('malformed', 'The WAV file has no channels or no sample rate.');
  const width = bits / 8, frameBytes = width * channels;
  let frames = Math.floor(data.size / frameBytes);
  if (frames > maxSeconds * sampleRate) {
    throw new FilmAudioDecodeError('too_long', `The audio is longer than ${maxSeconds} s.`);
  }
  const read = (at: number): number => {
    if (float) return bits === 32 ? view.getFloat32(at, true) : view.getFloat64(at, true);
    if (bits === 8) return (view.getUint8(at) - 128) / 128; // 8-bit WAV is unsigned
    if (bits === 16) return view.getInt16(at, true) / 32768;
    if (bits === 24) {
      const v = view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getInt8(at + 2) << 16);
      return v / 8388608;
    }
    return view.getInt32(at, true) / 2147483648;
  };
  frames = Math.max(0, frames);
  const samples = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    const base = data.at + f * frameBytes;
    for (let c = 0; c < channels; c++) sum += read(base + c * width);
    samples[f] = sum / channels;
  }
  return { samples, sampleRate };
}
