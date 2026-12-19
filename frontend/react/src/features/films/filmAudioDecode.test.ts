/**
 * Issue #6681 / ADR 1240 D2: the browser decode path for film audio analysis.
 * jsdom has no Web Audio, so a fake decoder stands in for OfflineAudioContext.
 * Sabotage: summing channels without dividing reddens the mono case; returning
 * an empty buffer on a decode failure (instead of throwing) reddens the
 * unsupported case; dropping the WAV-first branch reddens the "never calls the
 * browser for WAV" case.
 */
import { describe, expect, it, vi } from 'vitest';
import { FilmAudioDecodeError } from '../../../../../contracts/filmAudio.js';
import { FILM_AUDIO_ANALYSIS_RATE, analyzeFilmAudio, decodeFilmAudio, type AudioDecoderFactory } from './filmAudioDecode.js';

function fakeDecoder(channels: number[][], sampleRate = FILM_AUDIO_ANALYSIS_RATE): { factory: AudioDecoderFactory; calls: number[] } {
  const calls: number[] = [];
  const factory: AudioDecoderFactory = (rate) => {
    calls.push(rate);
    return {
      decodeAudioData: async () => ({
        numberOfChannels: channels.length,
        length: channels[0]?.length ?? 0,
        sampleRate,
        getChannelData: (c: number) => Float32Array.from(channels[c] ?? []),
      }),
    };
  };
  return { factory, calls };
}

/** A minimal 16-bit mono WAV. */
function wav16(samples: number[], rate = 8000): Uint8Array {
  const buf = new ArrayBuffer(44 + samples.length * 2), v = new DataView(buf), u = new Uint8Array(buf);
  const put = (at: number, s: string): void => { for (let i = 0; i < 4; i++) u[at + i] = s.charCodeAt(i); };
  put(0, 'RIFF'); v.setUint32(4, buf.byteLength - 8, true); put(8, 'WAVE');
  put(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  put(36, 'data'); v.setUint32(40, samples.length * 2, true);
  samples.forEach((x, i) => v.setInt16(44 + i * 2, Math.round(x * 32767), true));
  return u;
}

const mp3ish = new TextEncoder().encode('ID3\u0004 not a wav');

describe('decodeFilmAudio', () => {
  it('reads WAV with the pure decoder and never calls the browser', async () => {
    const { factory, calls } = fakeDecoder([[9]]);
    const d = await decodeFilmAudio(wav16([0.5, -0.5]), { decoder: factory });
    expect(calls).toEqual([]);
    expect(d.sampleRate).toBe(8000);
    expect(Array.from(d.samples).map((x) => Math.round(x * 100) / 100)).toEqual([0.5, -0.5]);
  });

  it('hands other formats to the browser at the analysis rate and averages channels to mono', async () => {
    const { factory, calls } = fakeDecoder([[1, 0.5], [0, -0.5]]);
    const d = await decodeFilmAudio(mp3ish, { decoder: factory });
    expect(calls).toEqual([FILM_AUDIO_ANALYSIS_RATE]);
    expect(Array.from(d.samples)).toEqual([0.5, 0]);
  });

  it('gives a typed error, never empty audio, when the browser cannot decode', async () => {
    const failing: AudioDecoderFactory = () => ({ decodeAudioData: () => Promise.reject(new Error('EncodingError')) });
    await expect(decodeFilmAudio(mp3ish, { decoder: failing })).rejects.toMatchObject({ code: 'unsupported_codec' });
    await expect(decodeFilmAudio(mp3ish, { decoder: null })).rejects.toBeInstanceOf(FilmAudioDecodeError);
  });

  it('refuses audio longer than the limit on both paths', async () => {
    await expect(decodeFilmAudio(wav16([0, 0, 0]), { maxSeconds: 2 / 8000 })).rejects.toMatchObject({ code: 'too_long' });
    const { factory } = fakeDecoder([[0, 0, 0]]);
    await expect(decodeFilmAudio(mp3ish, { decoder: factory, maxSeconds: 2 / FILM_AUDIO_ANALYSIS_RATE })).rejects.toMatchObject({ code: 'too_long' });
  });

  it('keeps a malformed WAV an error instead of retrying it in the browser', async () => {
    const decodeAudioData = vi.fn();
    const truncated = wav16([0]).slice(0, 36);
    await expect(decodeFilmAudio(truncated, { decoder: () => ({ decodeAudioData }) })).rejects.toMatchObject({ code: 'malformed' });
    expect(decodeAudioData).not.toHaveBeenCalled();
  });
});

describe('analyzeFilmAudio', () => {
  it('decodes and analyses in one step', async () => {
    const SR = FILM_AUDIO_ANALYSIS_RATE;
    const tone = Array.from({ length: SR }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 220 * i) / SR));
    const { factory } = fakeDecoder([[...tone, ...new Array<number>(SR).fill(0)]]);
    const a = await analyzeFilmAudio(mp3ish, { decoder: factory, kind: 'speech', fps: 30 });
    expect(a.durationSeconds).toBe(2);
    expect(a.speech).toHaveLength(1);
    expect(a.envelope).toHaveLength(60);
  });
});
