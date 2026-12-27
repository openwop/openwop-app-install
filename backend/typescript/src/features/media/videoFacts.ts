/**
 * ADR-1313 D1 — the measured facts of a stored video. `createAsset` calls this for every
 * lane (upload, vendor file, generation, workflow), so nobody reports a length for it.
 */
import { createHash } from 'node:crypto';
import { VIDEO_PROBE_VERSION, bufferSource, probeMp4, type VideoMeasurement } from '../../host/mp4Probe.js';
import { openMediaAssetBytes } from '../../host/inMemorySurfaces.js';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('features.media.video');

/** Server-only. ABSENT on a video means nobody has measured it yet (it was stored before
 *  this, or the store could not be read); `unmeasured` means it was tried and cannot be. */
export interface VideoFacts extends VideoMeasurement {
  probeVersion: string;
  /** SHA-256 of the bytes measured. Absent when the lane stored them without a hash. */
  contentHash?: string;
}

export async function measureVideo(a: { tenantId: string; contentType: string; storageRef: string; sizeBytes: number; contentHash?: string; bytes?: Buffer }): Promise<VideoFacts | undefined> {
  if (!a.contentType.toLowerCase().startsWith('video/')) return undefined;
  try {
    // `bytes` may be a leading slice; a measurement needs the whole file, whose index is often last.
    const whole = a.bytes && a.bytes.length === a.sizeBytes ? a.bytes : undefined;
    const src = whole ? bufferSource(whole) : await openMediaAssetBytes(a.tenantId, a.storageRef);
    if (!src) return undefined;
    const contentHash = a.contentHash ?? (whole ? createHash('sha256').update(whole).digest('hex') : undefined);
    return { probeVersion: VIDEO_PROBE_VERSION, ...(contentHash ? { contentHash } : {}), ...(await probeMp4(src)) };
  } catch (err) {
    log.warn('video_probe_read_failed', { error: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}
