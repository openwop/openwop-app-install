/**
 * ADR 1180 P7 (D5, DOC-10) — fill `host_ext_kv.v_json`, the JSONB copy of each
 * value, on the rows written before the column existed (ADR 1164 runner).
 * Postgres only: SQLite has no `v_json` column (it reads `v` with json_extract).
 *
 * New rows get their copy from their writer (every write that sets `v` sets
 * `v_json`, ADR 1180 P7). This job reaches the rest. It pages the rows whose
 * `v_json` is NULL in key order and, for each one, applies the writers' own rule
 * (`kvJsonCopyEligible`: parses as JSON, carries no escape jsonb rejects):
 *
 *  - eligible: filled from the row's CURRENT `v`, read by the filling UPDATE
 *    itself, and only into a NULL `v_json`. A concurrent write that landed
 *    between the job's read and the fill set its own copy, which is never
 *    overwritten; an old binary's rewrite (no copy) is copied as it now is,
 *    or, if it is no longer JSON, refused by the cast and left NULL. So the
 *    fill needs no version guard: it can never copy a value the row no
 *    longer holds.
 *  - not eligible: left NULL and COUNTED (`notJson`, or `tooLarge` for a value
 *    over `OPENWOP_KV_JSON_COPY_MAX_BYTES`, which the fill's SQL also checks on
 *    the row's current `v`). NULL means "no copy" and the reads that will use
 *    the column fall back to `v`.
 *  - KVJ-1 (grade fix): a value over the cap is never READ. The page's SQL
 *    filters `octet_length(v) <= cap`, and `kvCountJsonCopyTooLarge` counts the
 *    left-out rows in the page's key range. Before this, a page of 200 CAD mesh
 *    rows (4 MB each) could pull ~800 MB, and an out-of-memory crash resumed at
 *    the same cursor on every boot.
 *
 * Throttle: the ADR 1164 runner already pauses between batches
 * (`OPENWOP_BACKFILL_BATCH_DELAY_MS`, default 250 ms; `OPENWOP_BACKFILL_BATCH_SIZE`,
 * default 200) and can be paused at runtime, so the job's WAL is spread out
 * rather than one table-sized burst.
 *
 * A copy is NOT a write (the P3 decision): `v`, `updated_at` and `version` are
 * untouched, so no concurrent version-checked CAS (P5) goes stale.
 *
 * Termination: the cursor passes every NULL row once, so a value that is not
 * JSON is passed, not retried. `remaining()` counts NULL rows whose value
 * starts with `{` or `[`, which is every `DurableCollection` value, and so it
 * catches rows an OLD binary wrote behind the cursor during a rolling deploy
 * (the runner then takes its one re-check pass).
 */
import { declarePreBootApplicability, registerBackfill, type BackfillJob } from './backfillRunner.js';
import { kvJsonCopyEligible, kvJsonCopyMaxBytes, kvJsonCopyWithinCap } from '../../storage/kvJsonCopy.js';
import type { Storage } from '../../storage/storage.js';

export const KV_JSON_COPY_BACKFILL_ID = 'kv-json-copy';

export const kvJsonCopyBackfill: BackfillJob = {
  id: KV_JSON_COPY_BACKFILL_ID,
  description: 'Store a JSON copy of each feature-store value',
  async runBatch(storage, cursor, { batchSize }) {
    if (!storage.kvListWithoutJsonCopy || !storage.kvFillJsonCopyBatch) {
      throw new Error('this storage backend has no host_ext_kv JSON copy column');
    }
    const maxBytes = kvJsonCopyMaxBytes();
    // KVJ-1 — the page leaves out values over the cap (they are never read
    // into this process), and a separate count over the same key range reports
    // them as `tooLarge`.
    const after = cursor ?? undefined;
    const page = await storage.kvListWithoutJsonCopy({ after, limit: batchSize, maxBytes });
    const fills: string[] = [];
    let notJson = 0;
    let tooLarge = 0;
    for (const row of page) {
      // The SQL cap counts UTF-8 bytes as this does; a value that slipped past it
      // (the cap changed between the two reads) is still refused here.
      if (!kvJsonCopyWithinCap(row.value, maxBytes)) tooLarge += 1;
      else if (kvJsonCopyEligible(row.value, maxBytes)) fills.push(row.key);
      else notJson += 1;
    }
    const last = page[page.length - 1];
    const finalPage = page.length < batchSize || last === undefined;
    if (storage.kvCountJsonCopyTooLarge) {
      tooLarge += await storage.kvCountJsonCopyTooLarge({ ...(after !== undefined ? { after } : {}), ...(finalPage || last === undefined ? {} : { upTo: last.key }), maxBytes });
    }
    const copied = fills.length > 0 ? await storage.kvFillJsonCopyBatch(fills) : 0;
    return {
      cursor: finalPage || last === undefined ? null : last.key,
      processed: page.length,
      // `skipped`: eligible rows Postgres refused to cast, or that a writer
      // filled (or rewrote as non-JSON) between the read and the fill.
      // `tooLarge`: over `OPENWOP_KV_JSON_COPY_MAX_BYTES`, left NULL for good.
      counters: { copied, notJson, tooLarge, skipped: fills.length - copied },
    };
  },
  async remaining(storage) {
    if (!storage.kvCountWithoutJsonCopy) return null;
    return storage.kvCountWithoutJsonCopy();
  },
  applies: (storage) => kvJsonCopySupported(storage),
  notApplicableReason: 'This database has no JSONB copy column (only Postgres does).',
};

const kvJsonCopySupported = (storage: Storage): boolean => Boolean(storage.kvListWithoutJsonCopy && storage.kvFillJsonCopyBatch);
// Reads the storage adapter alone, so a schema migration's removal gate can ask
// it before the job is registered (ADR 1235 E1 review).
declarePreBootApplicability(KV_JSON_COPY_BACKFILL_ID, kvJsonCopySupported);

/** Register the conversion on every host (ADR 1235 E1); it is `not-applicable`
 *  where the backend has no JSONB column. Returns whether it applies here. */
export function registerKvJsonCopyBackfill(storage: Storage): boolean {
  registerBackfill(kvJsonCopyBackfill);
  return kvJsonCopySupported(storage);
}
