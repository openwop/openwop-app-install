/**
 * ADR 1168 — the conversion that moves media bytes written BEFORE the upgrade
 * out of `host_ext_kv` and into the blob backend (ADR 1164 runner).
 *
 * Registered ONLY when new media bytes go to the blob backend
 * (`mediaBytesTarget() === 'blob'`). On a host with no object storage there is
 * nowhere to move them, and a job registered there would finish at once and
 * record a done-marker — so that when the operator later adds object storage,
 * nothing would move. Not registering keeps the job pending for that day.
 *
 * Each batch is idempotent: an already-moved row is skipped, an expired row is
 * removed, and a row is only swapped to its pointer form after the object has
 * been written AND read back identical.
 */
import { registerBackfill, type BackfillJob } from './backfillRunner.js';
import { countInlineMediaBytes, countLegacyMediaAssetRows, mediaBytesTarget, moveInlineMediaBytesPage, moveLegacyMediaAssetRowsPage } from '../inMemorySurfaces.js';

export const MEDIA_BYTES_BACKFILL_ID = 'media-bytes-to-object-storage';

export const mediaBytesBackfill: BackfillJob = {
  id: MEDIA_BYTES_BACKFILL_ID,
  description: 'Move media file bytes out of the database into object storage',
  async runBatch(_storage, cursor, { batchSize }) {
    // Rows here are whole files, so a window is a tenth of the row batch size.
    const out = await moveInlineMediaBytesPage(cursor, Math.max(1, Math.floor(batchSize / 10)));
    return { cursor: out.cursor, processed: out.moved };
  },
  async remaining() {
    return (await countInlineMediaBytes()).rows;
  },
};

/** Register the conversion iff this host stores new media bytes in the blob
 *  backend. Returns whether it registered. */
export function registerMediaBytesBackfill(): boolean {
  if (mediaBytesTarget() !== 'blob') return false;
  registerBackfill(mediaBytesBackfill);
  return true;
}

/**
 * RI-1 (ADR 1179 follow-up) — drain the legacy byte rows that still sit under
 * `media:asset`, the media feature's library-asset namespace, into
 * `media:bytes`. Until it finishes, two row types share one namespace and the
 * collection registry's slot (teardown, indexed purge) follows import order.
 * Runs on every host: it moves rows between two database namespaces, so it needs
 * no object storage. Once done, a later release removes the legacy handle.
 */
export const MEDIA_LEGACY_ROWS_BACKFILL_ID = 'media-legacy-asset-rows';

export const mediaLegacyRowsBackfill: BackfillJob = {
  id: MEDIA_LEGACY_ROWS_BACKFILL_ID,
  description: 'Move legacy media byte rows out of the media library namespace',
  async runBatch(_storage, cursor, { batchSize }) {
    const out = await moveLegacyMediaAssetRowsPage(cursor, Math.max(1, Math.floor(batchSize / 10)));
    return { cursor: out.cursor, processed: out.moved };
  },
  async remaining() {
    return countLegacyMediaAssetRows();
  },
};

export function registerMediaLegacyRowsBackfill(): void {
  registerBackfill(mediaLegacyRowsBackfill);
}
