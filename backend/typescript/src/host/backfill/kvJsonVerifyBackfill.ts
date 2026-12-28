/**
 * ADR 1180 D5 (review HIGH-4) / ADR 1220 D3 — the verification sweep: clear
 * every `host_ext_kv.v_json` copy that is not what its row's `v` casts to now.
 *
 * WHY. The mig 56 guard trigger keeps a copy equal to its value, but a database
 * that ran an earlier build of the ADR 1180 branch could hold copies written
 * before the trigger existed. An indexed read (ADR 1220 D3, P8b) matches on
 * `v_json`, so it must not run over a stale copy; ADR 1220 gates it on this job
 * being done. A cleared row reads through the `v_json IS NULL` leg, and its next
 * write copies it again.
 *
 * HOW. Pages the rows that HAVE a copy, in key order, keys only, and clears each
 * stale copy in SQL (`kvClearStaleJsonCopyBatch`): the copy is compared, never
 * read into this process, so the ADR 1180 read guard holds. A row whose `v` no
 * longer casts has a stale copy by definition and is cleared. A clear is not a
 * write: `v`, `updated_at` and `version` are untouched, so no CAS goes stale.
 *
 * Registered BEFORE `kv-json-copy`, so a fresh install verifies and then fills.
 * Postgres only: SQLite has no copy column. Throttled and pausable by the ADR
 * 1164 runner like every conversion. `remaining()` is unknown (counting stale
 * copies is a full cast scan, the work itself).
 */
import { declarePreBootApplicability, registerBackfill, type BackfillJob } from './backfillRunner.js';
import type { Storage } from '../../storage/storage.js';

export const KV_JSON_VERIFY_BACKFILL_ID = 'kv-json-verify';

export const kvJsonVerifyBackfill: BackfillJob = {
  id: KV_JSON_VERIFY_BACKFILL_ID,
  description: 'Check each feature-store JSON copy against its value, and clear a copy that differs',
  async runBatch(storage, cursor, { batchSize }) {
    if (!storage.kvClearStaleJsonCopyBatch) throw new Error('this storage backend has no host_ext_kv JSON copy column');
    const page = await storage.kvClearStaleJsonCopyBatch({ ...(cursor ? { after: cursor } : {}), limit: batchSize });
    return { cursor: page.lastKey, processed: page.scanned, counters: { checked: page.scanned, cleared: page.cleared } };
  },
  applies: (storage) => kvJsonVerifySupported(storage),
  notApplicableReason: 'This database has no JSONB copy column (only Postgres does).',
};

const kvJsonVerifySupported = (storage: Storage): boolean => Boolean(storage.kvClearStaleJsonCopyBatch);
declarePreBootApplicability(KV_JSON_VERIFY_BACKFILL_ID, kvJsonVerifySupported);

/** Register the sweep on every host (ADR 1235 E1); `not-applicable` where the
 *  backend has no copy column. Call before `registerKvJsonCopyBackfill`. */
export function registerKvJsonVerifyBackfill(storage: Storage): boolean {
  registerBackfill(kvJsonVerifyBackfill);
  return kvJsonVerifySupported(storage);
}
