/**
 * Browser-side audio decoding for film analysis (issue #6681, ADR 1240 D2).
 *
 * The browser already decodes every codec it can play (MP3, AAC, Opus, WAV…),
 * so the film editor decodes a track here and runs the shared analysis in
 * `contracts/filmAudio.ts`. No server work, no new dependency. Decoding runs
 * through an OfflineAudioContext at the analysis rate, so the browser does the
 * resampling, and channels are averaged to mono like `decodeWav`.
 *
 * WAV is tried first with the pure decoder, so a WAV track gives the same
 * samples here and on the backend. If the browser cannot decode a file, the
 * error says so: there is no silent empty result.
 */
import {
  FILM_AUDIO_MAX_SECONDS,
  FilmAudioDecodeError,
  analyzeAudio,
  decodeWav,
  type AnalyzeAudioOptions,
  type DecodedAudio,
  type FilmAudioAnalysis,
} from '../../../../../contracts/filmAudio.js';

/** The rate the analysis expects (librosa's default, and DeckTalk's). */
export const FILM_AUDIO_ANALYSIS_RATE = 22050;

/** The part of OfflineAudioContext this module uses, so tests can inject one. */
export interface AudioDecoderContext {
  decodeAudioData(data: ArrayBuffer): Promise<{ numberOfChannels: number; length: number; sampleRate: number; getChannelData(channel: number): Float32Array }>;
}
export type AudioDecoderFactory = (sampleRate: number) => AudioDecoderContext;

const browserDecoder: AudioDecoderFactory | null =
  typeof globalThis.OfflineAudioContext === 'function'
    ? (sampleRate) => new globalThis.OfflineAudioContext(1, 1, sampleRate)
    : null;

/**
 * Decode an audio file to mono samples. Tries the pure WAV decoder first, then
 * the browser's own decoder. Throws `FilmAudioDecodeError`: `unsupported_codec`
 * when neither can read the file, `too_long` past `maxSeconds`.
 */
export async function decodeFilmAudio(
  bytes: Uint8Array,
  { maxSeconds = FILM_AUDIO_MAX_SECONDS, decoder = browserDecoder }: { maxSeconds?: number; decoder?: AudioDecoderFactory | null } = {},
): Promise<DecodedAudio> {
  try {
    return decodeWav(bytes, { maxSeconds });
  } catch (e) {
    // A WAV that is too long, or malformed, stays an error. Only "not plain WAV" falls through.
    if (!(e instanceof FilmAudioDecodeError) || (e.code !== 'not_wav' && e.code !== 'unsupported_codec')) throw e;
  }
  if (!decoder) throw new FilmAudioDecodeError('unsupported_codec', 'This browser cannot decode audio.');
  // decodeAudioData detaches its buffer, so hand it a copy.
  const copy = bytes.slice().buffer;
  let buffer;
  try {
    buffer = await decoder(FILM_AUDIO_ANALYSIS_RATE).decodeAudioData(copy);
  } catch {
    throw new FilmAudioDecodeError('unsupported_codec', 'The browser could not decode this audio file.');
  }
  if (buffer.length > maxSeconds * buffer.sampleRate) throw new FilmAudioDecodeError('too_long', `The audio is longer than ${maxSeconds} s.`);
  const channels = Math.max(1, buffer.numberOfChannels);
  const samples = new Float32Array(buffer.length);
  for (let c = 0; c < channels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < samples.length; i++) samples[i] = samples[i]! + (data[i] ?? 0) / channels;
  }
  return { samples, sampleRate: buffer.sampleRate };
}

/** Decode a track and analyse it in one step, as the film editor does. */
export async function analyzeFilmAudio(
  bytes: Uint8Array,
  options: AnalyzeAudioOptions & { maxSeconds?: number; decoder?: AudioDecoderFactory | null } = {},
): Promise<FilmAudioAnalysis> {
  const { maxSeconds, decoder, ...analysis } = options;
  const decoded = await decodeFilmAudio(bytes, {
    ...(maxSeconds === undefined ? {} : { maxSeconds }),
    ...(decoder === undefined ? {} : { decoder }),
  });
  return analyzeAudio(decoded.samples, decoded.sampleRate, analysis);
}
