/**
 * ADR 1168 — the conversion that moves media bytes written BEFORE the upgrade
 * out of `host_ext_kv` and into the blob backend (ADR 1164 runner).
 *
 * Applies ONLY when new media bytes go to the blob backend
 * (`mediaBytesTarget() === 'blob'`). On a host with no object storage there is
 * nowhere to move them, and a job run there would finish at once and record a
 * done-marker — so that when the operator later adds object storage, nothing
 * would move. ADR 1235 E1: the job is registered on every host (so the release
 * manifest never sees host-dependent registration) and its `applies` predicate
 * keeps it `not-applicable`, re-asked at every pass, until that day.
 *
 * Each batch is idempotent: an already-moved row is skipped, an expired row is
 * removed, and a row is only swapped to its pointer form after the object has
 * been written AND read back identical.
 */
import { registerBackfill, type BackfillJob } from './backfillRunner.js';
import { countInlineMediaBytes, countLegacyMediaAssetRows, mediaBytesTarget, moveInlineMediaBytesPage, moveInlineMediaBytesToTablePage, moveLegacyMediaAssetRowsPage } from '../inMemorySurfaces.js';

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
    // ADR 1219 P5 — rows in the media table move too, once object storage is added.
    const c = await countInlineMediaBytes();
    return c.rows + c.inTable;
  },
  applies: () => mediaBytesTarget() === 'blob',
  notApplicableReason: 'New media bytes are stored in the database here (no object storage selected), so there is nowhere to move them.',
};

/**
 * ADR 1219 P5 — on a host with no object storage, move the bytes written inline
 * before this release into the database's `media_bytes` table, out of the
 * feature store. Applies only while that table is the target; when an operator
 * later adds object storage, `media-bytes-to-object-storage` moves inline and
 * table rows alike.
 */
export const MEDIA_BYTES_TO_TABLE_BACKFILL_ID = 'media-bytes-to-table';

export const mediaBytesToTableBackfill: BackfillJob = {
  id: MEDIA_BYTES_TO_TABLE_BACKFILL_ID,
  description: 'Move media file bytes out of the feature store into the media table',
  async runBatch(_storage, cursor, { batchSize }) {
    const out = await moveInlineMediaBytesToTablePage(cursor, Math.max(1, Math.floor(batchSize / 10)));
    return { cursor: out.cursor, processed: out.moved };
  },
  async remaining() {
    return (await countInlineMediaBytes()).rows;
  },
  applies: () => mediaBytesTarget() === 'table',
  notApplicableReason: 'New media bytes do not go to the media table here (object storage is selected, or OPENWOP_MEDIA_BYTES=inline), so nothing moves there.',
};

/** Register the conversions on every host (ADR 1235 E1). Returns whether the
 *  object-storage one applies to this host now. */
export function registerMediaBytesBackfill(): boolean {
  registerBackfill(mediaBytesBackfill);
  registerBackfill(mediaBytesToTableBackfill);
  return mediaBytesTarget() === 'blob';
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
