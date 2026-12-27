/**
 * ADR 1220 D4 / P4 — stamp `expires_at` on the `host_ext_kv` rows written before
 * their writer stamped it (ADR 1164 runner, conversion `kv-expiry-stamp`).
 *
 * New writes are stamped by `DurableCollection` (P3). This job reaches the rest:
 * every row, in a namespace that has an expiry rule, whose `expires_at` is NULL.
 *
 *  - A namespace with a declared non-permanent class gets `updated_at + window`:
 *    the age ADR 1177 reports, and what the row's next write would stamp.
 *  - A namespace that registered `expiresOf` (ADR 1219 D4) gets what
 *    `expiresOf` returns for the stored value. A value over the KVJ-1 cap
 *    (`OPENWOP_KV_STAMP_MAX_BYTES`) is not in the page; it is read alone. A row
 *    whose `expiresOf` returns no instant is passed and counted `noExpiry`.
 *  - A namespace with neither is not listed: `permanent` stamps nothing.
 *
 * A stamp is not a write: `v`, `version` and `updated_at` are untouched. A row
 * is stamped only while `expires_at` is NULL and the row is unchanged since the
 * page read it, so a concurrent writer's own stamp always wins.
 *
 * It deletes nothing. ADR 1221's sweep is the only reader, and it re-checks the
 * current class and `updated_at` at delete time, so a stamp computed from a
 * window that later changes can never delete early (the restamp job, P4b,
 * `kvExpiryRestampBackfill` below, brings such stamps up to date).
 *
 * Rows with no `ns` (not yet stamped by `kv-namespace-stamp`) are out of reach:
 * the namespace is what says which rule applies. Their own next write stamps
 * them, or this job does once they have an `ns`: `reopen` restarts a done job
 * whenever `remaining()` counts a row again.
 *
 * Termination: the cursor walks every listed row once in key order; a row that
 * cannot be stamped is passed. `remaining()` counts only rows a batch would
 * stamp, so a `noExpiry` row never holds the conversion open.
 */
import { registerBackfill, type BackfillJob } from './backfillRunner.js';
import { expiryStampTargets } from '../hostExtPersistence.js';
import { kvStampMaxBytes } from './kvNamespaceBackfill.js';
import type { KvExpiryStamp, Storage } from '../../storage/storage.js';

export const KV_EXPIRY_BACKFILL_ID = 'kv-expiry-stamp';

/** The instant `expiresOf` gives for a stored value, or null (unparseable value,
 *  or no instant: `null` / `undefined` / not a date). */
function computedExpiry(fn: (row: unknown) => string | null | undefined, raw: string): string | null {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  let out: string | null | undefined;
  try { out = fn(parsed); } catch { return null; }
  return typeof out === 'string' && Number.isFinite(Date.parse(out)) ? out : null;
}

export const kvExpiryBackfill: BackfillJob = {
  id: KV_EXPIRY_BACKFILL_ID,
  description: 'Stamp each feature-store row with when its retention class lets it expire',
  async runBatch(storage, cursor, { batchSize }) {
    if (!storage.kvListExpiryUnstamped || !storage.kvStampExpiryBatch) {
      throw new Error('this storage backend cannot list or stamp host_ext_kv expiry');
    }
    const { windows, computed } = expiryStampTargets();
    const namespaces = [...windows.keys(), ...computed.keys()].sort();
    const page = await storage.kvListExpiryUnstamped({
      namespaces, withValue: [...computed.keys()], maxBytes: kvStampMaxBytes(), after: cursor ?? undefined, limit: batchSize,
    });
    const stamps: KvExpiryStamp[] = [];
    let byClass = 0;
    let byValue = 0;
    let noExpiry = 0;
    let oversize = 0;
    let gone = 0;
    let badUpdatedAt = 0;
    for (const row of page) {
      const expect = { version: row.version, updatedAt: row.updatedAt };
      const fn = computed.get(row.ns);
      if (fn) {
        let raw = row.value;
        if (row.oversize === true) {
          oversize += 1;
          raw = (await storage.kvGet(row.key)) ?? undefined; // read alone (KVJ-1); a changed row fails the stamp's version check
        }
        if (raw === undefined) { gone += 1; continue; }
        const at = computedExpiry(fn, raw);
        if (at === null) { noExpiry += 1; continue; }
        stamps.push({ key: row.key, expiresAt: at, expect });
        byValue += 1;
        continue;
      }
      const windowMs = windows.get(row.ns);
      const written = Date.parse(row.updatedAt);
      if (windowMs === undefined) continue; // the class changed under the page: its next walk decides
      if (!Number.isFinite(written)) { badUpdatedAt += 1; continue; }
      stamps.push({ key: row.key, expiresAt: new Date(written + windowMs).toISOString(), expect });
      byClass += 1;
    }
    const stamped = stamps.length > 0 ? await storage.kvStampExpiryBatch(stamps) : 0;
    const last = page[page.length - 1];
    return {
      cursor: page.length < batchSize || last === undefined ? null : last.key,
      processed: page.length,
      // `raced`: computed here but refused by the guard, because a writer
      // changed (and so stamped) the row after the page read it.
      counters: { stamped, raced: stamps.length - stamped, byClass, byValue, noExpiry, oversize, gone, badUpdatedAt },
    };
  },
  async remaining(storage) {
    if (!storage.kvCountExpiryUnstamped) return null;
    const { windows, computed } = expiryStampTargets();
    let left = await storage.kvCountExpiryUnstamped([...windows.keys()]);
    // A computed namespace counts only the rows `expiresOf` WOULD stamp, so a
    // row it gives no instant never holds the conversion open.
    if (computed.size > 0 && storage.kvListExpiryUnstamped) {
      let after: string | undefined;
      for (;;) {
        const page = await storage.kvListExpiryUnstamped({ namespaces: [...computed.keys()], withValue: [...computed.keys()], maxBytes: kvStampMaxBytes(), after, limit: 500 });
        for (const row of page) {
          const fn = computed.get(row.ns);
          const raw = row.oversize === true ? (await storage.kvGet(row.key)) ?? undefined : row.value;
          if (fn && raw !== undefined && computedExpiry(fn, raw) !== null) left += 1;
        }
        const last = page[page.length - 1];
        if (page.length < 500 || last === undefined) break;
        after = last.key;
      }
    }
    return left;
  },
  /**
   * Reopen a done job when rows it would stamp appear again: a row that
   * `kv-namespace-stamp` gave its `ns` after this job's walk, a namespace that
   * gained a class, or a write from a binary older than the P3 writer. One
   * indexed count per pass (`host_ext_kv_ns_expires`).
   */
  async reopen(storage) {
    const left = await kvExpiryBackfill.remaining!(storage);
    return left !== null && left > 0;
  },
};

// ── ADR 1220 D4 / P4b — the restamp job for a changed window ───────────────
//
// A class namespace's stamps are `updated_at + window`. When the window changes
// (or the class becomes `permanent`, or the namespace starts computing its own
// expiry), the stamps already written are stale: a shorter window would delete
// late, and a namespace now `permanent` would keep stamps nothing should act on.
// ADR 1221 D4 already makes a stale stamp unable to delete EARLY (the sweep
// re-checks the current class and `updated_at` at delete time).
//
// The record: app meta `kv-expiry-stamp-windows`, `{ ns: windowMs }`, the window
// each class namespace was last brought in line with. A namespace is PENDING
// when its current window differs from the record, when it has a record but no
// window now, or when it has a window and no record. Pending namespaces are
// cleared in batches (`kvClearExpiryBatch`); when one has none left, the record
// takes its current window (or drops it). The cleared rows are then stamped
// again by `kv-expiry-stamp`, whose `reopen` sees them (hourly timer). Until
// then they have no stamp, which only delays a deletion: nothing deletes early.
//
// "No record" is pending on purpose: nothing recorded which window the P3
// writer and P4a stamped with, so the first run after this ships restamps every
// class namespace once rather than guessing that no window changed.

export const KV_EXPIRY_RESTAMP_ID = 'kv-expiry-restamp';
export const KV_EXPIRY_WINDOWS_META = 'kv-expiry-stamp-windows';

async function readStampedWindows(storage: Storage): Promise<Record<string, number>> {
  const raw = await storage.getAppMeta(KV_EXPIRY_WINDOWS_META);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [ns, ms] of Object.entries(parsed as Record<string, unknown>)) if (typeof ms === 'number' && Number.isFinite(ms)) out[ns] = ms;
    return out;
  } catch {
    return {}; // an unreadable record restamps everything once: slower, never wrong
  }
}

/** The namespaces whose stamps do not match their current rule, sorted. */
export function pendingRestamp(windows: ReadonlyMap<string, number>, stamped: Readonly<Record<string, number>>): string[] {
  const out = new Set<string>();
  for (const [ns, ms] of windows) if (stamped[ns] !== ms) out.add(ns);
  for (const ns of Object.keys(stamped)) if (!windows.has(ns)) out.add(ns);
  return [...out].sort();
}

export const kvExpiryRestampBackfill: BackfillJob = {
  id: KV_EXPIRY_RESTAMP_ID,
  description: 'Bring expiry stamps in line after a retention window changed',
  async runBatch(storage, _cursor, { batchSize }) {
    if (!storage.kvClearExpiryBatch) throw new Error('this storage backend cannot clear host_ext_kv expiry');
    const { windows } = expiryStampTargets();
    const stamped = await readStampedWindows(storage);
    const pending = pendingRestamp(windows, stamped);
    const ns = pending[0];
    if (ns === undefined) return { cursor: null, processed: 0, counters: { cleared: 0, namespacesDone: 0 } };
    const cleared = await storage.kvClearExpiryBatch({ ns, limit: batchSize });
    let namespacesDone = 0;
    if (cleared < batchSize) {
      // None left in this namespace: record the rule its rows now follow. The
      // stamp conversion stamps the cleared rows from `updated_at + window`.
      const next = { ...stamped };
      const windowMs = windows.get(ns);
      if (windowMs === undefined) delete next[ns]; else next[ns] = windowMs;
      await storage.setAppMeta(KV_EXPIRY_WINDOWS_META, JSON.stringify(next));
      namespacesDone = 1;
    }
    const left = namespacesDone === 1 ? pending.length - 1 : pending.length;
    // The cursor only says "not done"; each batch re-reads the record.
    return { cursor: left > 0 ? ns : null, processed: cleared, counters: { cleared, namespacesDone } };
  },
  /** Namespaces left, not rows: a count of stamped rows would cost a scan of
   *  each pending namespace for a number nobody acts on. */
  async remaining(storage) {
    return pendingRestamp(expiryStampTargets().windows, await readStampedWindows(storage)).length;
  },
  /** A window changed in a new release, or a namespace appeared or lost its
   *  class: one app-meta read, no table scan. */
  async reopen(storage) {
    return pendingRestamp(expiryStampTargets().windows, await readStampedWindows(storage)).length > 0;
  },
};

/** Register the conversion iff this backend can list and stamp expiry. Returns
 *  whether it registered (both built-in adapters can). The restamp job goes
 *  first, so a release that changes a window clears stale stamps before the
 *  stamp conversion's next pass. */
export function registerKvExpiryBackfill(storage: Storage): boolean {
  if (!storage.kvListExpiryUnstamped || !storage.kvStampExpiryBatch) return false;
  if (storage.kvClearExpiryBatch) registerBackfill(kvExpiryRestampBackfill);
  registerBackfill(kvExpiryBackfill);
  return true;
}
