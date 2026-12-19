/** Podcasts retain their whole-second feed duration contract (ADR 0390).
 * Parsing is shared with the speech adapter; there is only one frame walker. */
import { measureAudioDurationSeconds } from '../../util/audioDuration.js';

export function estimateAudioDurationSeconds(buf: Buffer, contentType: string): number | null {
  const raw = measureAudioDurationSeconds(buf, contentType);
  if (raw === null) return null;
  const rounded = Math.round(raw);
  return rounded > 0 ? rounded : null;
}
