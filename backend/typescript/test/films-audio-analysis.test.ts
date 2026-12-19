/**
 * Issue #6681 / ADR 1240: the films audio analysis (contracts/filmAudio.ts), a port of
 * librosa's beat, tempo, onset, RMS and silence-split algorithms.
 *
 * Every signal here is synthetic and seeded, so each test is deterministic:
 * click tracks with known click times, and tones separated by known gaps.
 * The tolerances are the ones DeckTalk uses against real librosa output
 * (beat F-measure at ±70 ms, tempo within 2 %).
 *
 * Sabotage witnesses: a wrong mel scale break (1000 Hz) reddens the round-trip
 * case; dropping the parabolic lag refinement or the log-normal prior moves
 * tempo past 2 % at 140 BPM; a beat DP that keeps only the first beat fails the
 * F-measure; dropping the absolute speech reference makes the narration case
 * report one interval; an envelope that reads the window ending at frame k
 * (not centred on it) shifts the loud/quiet boundary the envelope case reads;
 * an unrounded analysis fails the JSON-stability case. For decodeWav: reading
 * 8-bit as signed, 24-bit without sign extension, or ignoring the EXTENSIBLE
 * sub-format each reddens its own case, and skipping the odd-size pad byte
 * reddens the padded-chunk case.
 */
import { describe, expect, it } from 'vitest';
import {
  FilmAudioDecodeError,
  analyzeAudio,
  decodeWav,
  estimateTempo,
  frameEnvelope,
  hzToMel,
  melFilterbank,
  melToHz,
  nonsilentIntervals,
  onsetStrength,
  onsetTimes,
  pauses,
  powerToDb,
  snapToBeat,
  trackBeats,
} from '../../../contracts/filmAudio.js';

const SR = 22050;

/** Seeded PRNG (mulberry32), so the click noise is the same every run. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A click track: short decaying noise bursts every 60/bpm seconds. */
function clicks(bpm: number, seconds: number, offset = 0.25, seed = 7): { y: Float32Array; times: number[] } {
  const y = new Float32Array(Math.round(seconds * SR)), rnd = mulberry32(seed), period = 60 / bpm, times: number[] = [];
  for (let t = offset; t < seconds - 0.05; t += period) {
    times.push(t);
    const s = Math.round(t * SR);
    for (let i = 0; i < 0.03 * SR && s + i < y.length; i++) y[s + i] = (y[s + i] ?? 0) + (rnd() * 2 - 1) * Math.exp(-i / (0.004 * SR));
  }
  return { y, times };
}
const tone = (seconds: number, hz = 220, amp = 0.3): Float32Array =>
  Float32Array.from({ length: Math.round(seconds * SR) }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / SR));
const silence = (seconds: number): Float32Array => new Float32Array(Math.round(seconds * SR));
function concat(...parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

describe('films audio analysis (#6681)', () => {
  it('mel scale round-trips and the Slaney filterbank is shaped like librosa', () => {
    for (const hz of [0, 100, 999, 1000, 4000, 11025]) expect(Math.abs(melToHz(hzToMel(hz)) - hz)).toBeLessThan(1e-6);
    expect(Math.abs(hzToMel(1000) - 15)).toBeLessThan(1e-9);
    const fb = melFilterbank(SR, 2048, 128);
    expect(fb).toHaveLength(128);
    expect(fb[0]).toHaveLength(1025);
    expect(fb.every(row => row.every(v => v >= 0))).toBe(true);
    // Every filter above the lowest pair covers at least one FFT bin.
    expect(fb.slice(2).every(row => row.some(v => v > 0))).toBe(true);
  });

  it('power_to_db floors at max − 80 dB', () => {
    expect(Array.from(powerToDb([1, 1e-12, 0.01]), v => Math.round(v))).toEqual([0, -80, -20]);
  });

  for (const bpm of [90, 120, 140]) {
    it(`finds the tempo of a ${bpm} BPM click track within 2 % (or an octave of it)`, () => {
      const found = estimateTempo(onsetStrength(clicks(bpm, 12).y, SR), SR);
      const near = (v: number): boolean => Math.abs(v - bpm) / bpm < 0.02;
      expect(near(found) || near(found / 2) || near(found * 2), `found ${found}`).toBe(true);
    });
  }

  it('lands beats on the clicks (F-measure ≥ 0.9 at ±70 ms)', () => {
    const { y, times } = clicks(120, 12);
    const beats = trackBeats(onsetStrength(y, SR), SR, { bpm: 120 }).map(f => (f * 512) / SR);
    const used = new Set<number>();
    let hits = 0;
    for (const b of beats) {
      const i = times.findIndex((t, k) => !used.has(k) && Math.abs(t - b) <= 0.07);
      if (i >= 0) { used.add(i); hits++; }
    }
    const p = hits / beats.length, r = hits / times.length, f = (2 * p * r) / (p + r);
    expect(f, `F=${f.toFixed(3)} beats=${beats.length} clicks=${times.length}`).toBeGreaterThanOrEqual(0.9);
  });

  it('detects an onset at each click', () => {
    const { y, times } = clicks(100, 6);
    const on = onsetTimes(onsetStrength(y, SR), SR);
    for (const t of times.slice(1)) expect(on.some(o => Math.abs(o - t) < 0.07), `no onset near ${t}`).toBe(true);
  });

  it('gives no beats and no intervals for pure silence, without throwing', () => {
    const y = silence(3);
    expect(trackBeats(onsetStrength(y, SR), SR, { bpm: 120 })).toEqual([]);
    expect(nonsilentIntervals(y, SR)).toEqual([]);
    expect(onsetTimes(onsetStrength(y, SR), SR)).toEqual([]);
  });

  it('finds the narration pause between phrases and bridges a short breath', () => {
    const y = concat(tone(1), silence(0.6), tone(1.2), silence(0.1), tone(0.5));
    const loud = nonsilentIntervals(y, SR, { topDb: 0, refDb: -45 });
    // The 93 ms analysis window bridges the 0.1 s gap, as librosa's does.
    expect(loud).toHaveLength(2);
    const gaps = pauses(loud, 0.25);
    expect(gaps).toHaveLength(1);
    expect(Math.abs(gaps[0]!.mid - 1.3), `pause mid ${gaps[0]!.mid}`).toBeLessThan(0.08);
  });

  it('gives one envelope value per video frame that follows loudness', () => {
    const env = frameEnvelope(concat(silence(1), tone(1, 440, 0.8)), SR, 30);
    expect(env).toHaveLength(60);
    expect(env[10]).toBe(0);
    expect(env[50]).toBeGreaterThan(0.8);
  });

  it('snaps to a beat only within the tolerance', () => {
    expect(snapToBeat(1.04, [0.5, 1, 1.5])).toBe(1);
    expect(snapToBeat(1.3, [0.5, 1, 1.5])).toBe(1.3);
  });

  it('is deterministic and JSON-stable, and picks fields by kind', () => {
    const { y } = clicks(120, 8);
    const a = JSON.stringify(analyzeAudio(y, SR)), b = JSON.stringify(analyzeAudio(y, SR));
    expect(a).toBe(b);
    const music = JSON.parse(a);
    expect(music.kind).toBe('music');
    expect(music.envelope).toHaveLength(240);
    expect(music.beats.length).toBeGreaterThanOrEqual(12);
    expect(music.pauses).toBeUndefined();
    const speech = analyzeAudio(concat(tone(1), silence(0.5), tone(1)), SR, { kind: 'speech' });
    expect(speech.pauses).toHaveLength(1);
    expect(speech.tempo).toBeUndefined();
  });

  it('refuses empty input and a missing sample rate', () => {
    expect(() => analyzeAudio(new Float32Array(0), SR)).toThrow(/decoded samples/);
    expect(() => analyzeAudio(tone(0.1), 0)).toThrow(/sample rate/);
  });

  describe('decodeWav (ADR 1240 D3)', () => {
    /** Build a WAV file: one fmt chunk (optionally EXTENSIBLE), optional extra chunks, one data chunk. */
    function wav(opts: { format?: number; bits: number; channels?: number; rate?: number; frames: number[][]; extensible?: boolean; before?: Array<[string, number]> }): Uint8Array {
      const { format = 1, bits, channels = 1, rate = 8000, frames, extensible = false, before = [] } = opts;
      const width = bits / 8, dataSize = frames.length * channels * width, fmtSize = extensible ? 40 : 16;
      const extra = before.reduce((n, [, size]) => n + 8 + size + (size & 1), 0);
      const buf = new ArrayBuffer(12 + 8 + fmtSize + extra + 8 + dataSize), v = new DataView(buf), u = new Uint8Array(buf);
      const put = (at: number, s: string): void => { for (let i = 0; i < 4; i++) u[at + i] = s.charCodeAt(i); };
      put(0, 'RIFF'); v.setUint32(4, buf.byteLength - 8, true); put(8, 'WAVE');
      let at = 12;
      put(at, 'fmt '); v.setUint32(at + 4, fmtSize, true);
      v.setUint16(at + 8, extensible ? 0xfffe : format, true); v.setUint16(at + 10, channels, true);
      v.setUint32(at + 12, rate, true); v.setUint32(at + 16, rate * channels * width, true);
      v.setUint16(at + 20, channels * width, true); v.setUint16(at + 22, bits, true);
      if (extensible) { v.setUint16(at + 24, 22, true); v.setUint16(at + 32, format, true); }
      at += 8 + fmtSize;
      for (const [id, size] of before) { put(at, id); v.setUint32(at + 4, size, true); at += 8 + size + (size & 1); }
      put(at, 'data'); v.setUint32(at + 4, dataSize, true); at += 8;
      for (const frame of frames) for (let c = 0; c < channels; c++) {
        const x = frame[c] ?? 0;
        if (format === 3) { if (bits === 32) v.setFloat32(at, x, true); else v.setFloat64(at, x, true); }
        else if (bits === 8) v.setUint8(at, Math.round(x * 128 + 128));
        else if (bits === 16) v.setInt16(at, Math.round(x * 32767), true);
        else if (bits === 24) { const n = Math.round(x * 8388607); v.setUint8(at, n & 0xff); v.setUint8(at + 1, (n >> 8) & 0xff); v.setInt8(at + 2, n >> 16); }
        else v.setInt32(at, Math.round(x * 2147483647), true);
        at += width;
      }
      return u;
    }
    const near = (a: Float32Array, b: number[], tol: number): boolean => a.length === b.length && b.every((x, i) => Math.abs((a[i] ?? NaN) - x) <= tol);

    it.each([[8, 1 / 64], [16, 1e-4], [24, 1e-6], [32, 1e-8]])('reads %i-bit PCM, including negative values', (bits, tol) => {
      const d = decodeWav(wav({ bits, frames: [[0], [0.5], [-0.5], [-1 + 1 / 64]] }));
      expect(d.sampleRate).toBe(8000);
      expect(near(d.samples, [0, 0.5, -0.5, -1 + 1 / 64], tol), Array.from(d.samples).join(',')).toBe(true);
    });

    it('reads 32- and 64-bit float, averages channels to mono, and honours EXTENSIBLE', () => {
      expect(near(decodeWav(wav({ format: 3, bits: 32, frames: [[0.25], [-0.75]] })).samples, [0.25, -0.75], 1e-7)).toBe(true);
      expect(near(decodeWav(wav({ format: 3, bits: 64, frames: [[0.1]] })).samples, [0.1], 1e-7)).toBe(true);
      expect(near(decodeWav(wav({ bits: 16, channels: 2, frames: [[1, 0], [0.5, -0.5]] })).samples, [0.5, 0], 1e-4)).toBe(true);
      expect(near(decodeWav(wav({ format: 3, bits: 32, extensible: true, rate: 48000, frames: [[0.5]] })).samples, [0.5], 1e-7)).toBe(true);
    });

    it('skips other chunks, including an odd-sized one with its pad byte', () => {
      const d = decodeWav(wav({ bits: 16, frames: [[0.5]], before: [['LIST', 3], ['junk', 4]] }));
      expect(near(d.samples, [0.5], 1e-4)).toBe(true);
    });

    it('names why it cannot decode, so the caller can route the file elsewhere', () => {
      const code = (f: () => unknown): string => { try { f(); return 'none'; } catch (e) { return e instanceof FilmAudioDecodeError ? e.code : 'other'; } };
      expect(code(() => decodeWav(new TextEncoder().encode('ID3\u0004 an mp3 file')))).toBe('not_wav');
      expect(code(() => decodeWav(wav({ format: 85, bits: 16, frames: [[0]] })))).toBe('unsupported_codec'); // MPEG Layer 3 in WAV
      expect(code(() => decodeWav(wav({ format: 2, bits: 4, frames: [] })))).toBe('unsupported_codec'); // ADPCM
      expect(code(() => decodeWav(wav({ bits: 16, frames: [[0], [0], [0]] }), { maxSeconds: 2 / 8000 }))).toBe('too_long');
      const noData = wav({ bits: 16, frames: [] }).slice(0, 36);
      expect(code(() => decodeWav(noData))).toBe('malformed');
    });

    it('feeds the analysis end to end', () => {
      const SRW = 22050, seconds = 2;
      const frames = Array.from({ length: SRW * seconds }, (_, i) => [i < SRW ? 0.3 * Math.sin((2 * Math.PI * 220 * i) / SRW) : 0]);
      const d = decodeWav(wav({ bits: 16, rate: SRW, frames }));
      const a = analyzeAudio(d.samples, d.sampleRate, { kind: 'speech' });
      expect(a.durationSeconds).toBe(2);
      expect(a.speech).toHaveLength(1);
      expect(a.speech?.[0]?.[1]).toBeGreaterThan(0.95);
      expect(a.speech?.[0]?.[1]).toBeLessThan(1.1);
    });
  });
});

