/**
 * ADR 1192 (ANA-3 / ANA-8) — where exported analytics files live, as pure
 * functions. The exporter writes these keys and the query module reads ONLY
 * keys these functions produce for the caller's own tenant, so the tenant
 * boundary is one definition.
 *
 *   analytics/events/tenant=<encoded tenant>/day=YYYY-MM-DD/part-<batchId>.parquet
 *
 * TENANT FIRST (ADR 1192 review M3). A query is one listing of the tenant's
 * prefix, and tenant teardown is one prefix delete. (The first cut put `day`
 * first, which cost a listing per day per query and a walk of every day to
 * delete one tenant.)
 *
 * The tenant segment is an INJECTIVE encoding, not a lossy "sanitize": two
 * different tenant ids can never map to the same directory (`user:a` and
 * `user_a` stay apart), and the result only ever holds `[A-Za-z0-9_-]` and
 * `~`, so it cannot carry a path separator, `..` or a quote.
 */
import { createHash, randomBytes } from 'node:crypto';

export const ANALYTICS_EVENTS_PREFIX = 'analytics/events/';

/** ADR 1226 D3 — the daily rollups, beside the events, tenant first too:
 *  `analytics/rollups/tenant=<encoded>/day=YYYY-MM-DD/<rollup>.parquet`. */
export const ANALYTICS_ROLLUPS_PREFIX = 'analytics/rollups/';

/**
 * ADR 1226 D3 — every root a tenant's analytics files live under. Tenant
 * teardown deletes the tenant's prefix under EACH of these, and
 * `test/adr1192-analytics-parquet.test.ts` holds this list equal to the
 * `analytics/` prefixes this module defines, so a third root cannot be added
 * without the purge reaching it.
 */
export const ANALYTICS_ROOTS: readonly string[] = [ANALYTICS_EVENTS_PREFIX, ANALYTICS_ROLLUPS_PREFIX];

/** ADR 1226 D3 — the three daily rollups, one file each per (tenant, day). */
export const ROLLUP_NAMES = ['event_counts_daily', 'run_outcomes_daily', 'run_cost_daily'] as const;
export type RollupName = typeof ROLLUP_NAMES[number];

/** The widest date range one query may cover (inclusive days). */
export const ANALYTICS_MAX_RANGE_DAYS = 366;

const SAFE = /^[A-Za-z0-9_-]$/;

/** `[A-Za-z0-9_-]` pass through; every other UTF-8 byte becomes `~XX` (upper
 *  hex). `~` itself is encoded, which is what makes the mapping injective. */
export function encodeTenantSegment(tenantId: string): string {
  if (typeof tenantId !== 'string' || tenantId.length === 0) throw new Error('analytics: tenantId must be a non-empty string');
  let out = '';
  for (const ch of tenantId) {
    if (SAFE.test(ch)) { out += ch; continue; }
    for (const b of Buffer.from(ch, 'utf8')) out += `~${b.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/** Inverse of `encodeTenantSegment`; null for a segment it could not produce. */
export function decodeTenantSegment(segment: string): string | null {
  if (!/^(?:[A-Za-z0-9_-]|~[0-9A-F]{2})+$/.test(segment)) return null;
  const bytes: number[] = [];
  for (let i = 0; i < segment.length;) {
    if (segment[i] === '~') { bytes.push(parseInt(segment.slice(i + 1, i + 3), 16)); i += 3; } else { bytes.push(segment.charCodeAt(i)); i += 1; }
  }
  const decoded = Buffer.from(bytes).toString('utf8');
  return encodeTenantSegment(decoded) === segment ? decoded : null;
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar day `YYYY-MM-DD`, or null. */
export function parseDay(s: unknown): string | null {
  if (typeof s !== 'string') return null;
  const m = DAY_RE.exec(s);
  if (!m) return null;
  const d = new Date(`${s}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : null;
}

/** The UTC day an ISO timestamp falls on. Throws on an unparseable value. */
export function utcDay(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) throw new Error(`analytics: not a timestamp: ${iso}`);
  return new Date(t).toISOString().slice(0, 10);
}

/** Every day from `from` to `to`, inclusive. Throws when either is not a day,
 *  `to` is before `from`, or the range exceeds `ANALYTICS_MAX_RANGE_DAYS`. */
export function daysInRange(from: string, to: string): string[] {
  const f = parseDay(from);
  const t = parseDay(to);
  if (!f || !t) throw new AnalyticsRangeError('from and to must be calendar days, YYYY-MM-DD');
  if (t < f) throw new AnalyticsRangeError('to must not be before from');
  const out: string[] = [];
  for (let d = new Date(`${f}T00:00:00.000Z`); d.toISOString().slice(0, 10) <= t; d = new Date(d.getTime() + 86_400_000)) {
    out.push(d.toISOString().slice(0, 10));
    if (out.length > ANALYTICS_MAX_RANGE_DAYS) throw new AnalyticsRangeError(`a range may cover at most ${ANALYTICS_MAX_RANGE_DAYS} days`);
  }
  return out;
}

export class AnalyticsRangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AnalyticsRangeError';
  }
}

/** Every file of one tenant lives under this prefix (trailing slash). */
export function tenantPrefix(tenantId: string): string {
  return `${ANALYTICS_EVENTS_PREFIX}tenant=${encodeTenantSegment(tenantId)}/`;
}

/** ADR 1226 D3 — the tenant's prefix under every analytics root (the purge list). */
export function tenantPrefixes(tenantId: string): string[] {
  const seg = encodeTenantSegment(tenantId);
  return ANALYTICS_ROOTS.map((root) => `${root}tenant=${seg}/`);
}

/** ADR 1226 D3 — the rollup directory of one (tenant, day). */
export function rollupDayPrefix(day: string, tenantId: string): string {
  if (!parseDay(day)) throw new Error(`analytics: not a day: ${day}`);
  return `${ANALYTICS_ROLLUPS_PREFIX}tenant=${encodeTenantSegment(tenantId)}/day=${day}/`;
}

/** ADR 1226 D3 — the FIXED key of one rollup file: a rebuild overwrites it. */
export function rollupFileKey(day: string, tenantId: string, rollup: RollupName): string {
  return `${rollupDayPrefix(day, tenantId)}${rollup}.parquet`;
}

/**
 * ADR 1226 D3 — the marker a finished build leaves: the fingerprint of the part
 * files it read. A day is rebuilt when its part files no longer match the
 * marker (a late export, a re-export, an erasure rewrite), so no clock or
 * database bookkeeping decides it. Written after the three rollups.
 */
export function rollupMarkerKey(day: string, tenantId: string, fingerprint: string): string {
  if (!/^[0-9a-f]{16}$/.test(fingerprint)) throw new Error(`analytics: not a rollup fingerprint: ${fingerprint}`);
  return `${rollupDayPrefix(day, tenantId)}built-${fingerprint}.json`;
}

/** The fingerprint of a day's part files: their keys and sizes, order-free. */
export function partFilesFingerprint(files: ReadonlyArray<{ key: string; sizeBytes: number | null }>): string {
  const h = createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))) h.update(f.key).update('\u0000').update(String(f.sizeBytes ?? -1)).update('\u0000');
  return h.digest('hex').slice(0, 16);
}

/** The directory (key prefix, trailing slash) of one (tenant, day) partition. */
export function partitionPrefix(day: string, tenantId: string): string {
  if (!parseDay(day)) throw new Error(`analytics: not a day: ${day}`);
  return `${tenantPrefix(tenantId)}day=${day}/`;
}

/** The day of a part-file key of `tenantId`, or null when `key` is not exactly
 *  one of that tenant's part files. */
export function partFileDayFor(key: string, tenantId: string): string | null {
  const prefix = tenantPrefix(tenantId);
  if (!key.startsWith(prefix)) return null;
  const m = /^day=(\d{4}-\d{2}-\d{2})\//.exec(key.slice(prefix.length));
  if (!m) return null;
  const day = parseDay(m[1]);
  return day !== null && isPartFileKeyFor(key, day, tenantId) ? day : null;
}

const BATCH_RE = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$/;

/** A batch id: sortable by time, unique by its random suffix. */
export function newBatchId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `${stamp}-${randomBytes(6).toString('hex')}`;
}

/**
 * ADR 1192 grade fix GEN-W3-9 — a DETERMINISTIC batch id for a set of outbox
 * rows: the stamp is the first row's `created_at` (not the clock) and the
 * suffix is a hash of the row ids in order. The exporter names each partition's
 * file after its own rows, so a crash after an upload but before the stamp
 * re-exports the same rows to the SAME key (an overwrite), instead of a second
 * part file that only the read-side dedupe hid. A row set that differs (more
 * rows joined the partition) still gets a new name, and reads still deduplicate
 * on `dedupe_key`. `fallback` stamps a set whose first `created_at` does not
 * parse (and the empty set).
 */
export function batchIdFor(rows: ReadonlyArray<{ id: string; createdAt: string }>, fallback: Date = new Date()): string {
  const first = rows[0];
  const t = first ? Date.parse(first.createdAt) : Number.NaN;
  const at = Number.isNaN(t) ? fallback : new Date(t);
  const stamp = at.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const h = createHash('sha256');
  for (const r of rows) h.update(r.id).update('\u0000');
  return `${stamp}-${h.digest('hex').slice(0, 12)}`;
}

export function isBatchId(s: string): boolean {
  return BATCH_RE.test(s);
}

/** The key of one Parquet file. */
export function partFileKey(day: string, tenantId: string, batchId: string): string {
  if (!isBatchId(batchId)) throw new Error(`analytics: not a batch id: ${batchId}`);
  return `${partitionPrefix(day, tenantId)}part-${batchId}.parquet`;
}

/**
 * Is `key` a part file of exactly this (day, tenant) partition? The query
 * module filters every listed key through this, so a listing that returned a
 * neighbour's key (a prefix that is also a prefix of another tenant's
 * directory, a backend that ignored the prefix) can never reach the engine.
 */
export function isPartFileKeyFor(key: string, day: string, tenantId: string): boolean {
  const prefix = partitionPrefix(day, tenantId);
  if (!key.startsWith(prefix)) return false;
  const rest = key.slice(prefix.length);
  const m = /^part-(.+)\.parquet$/.exec(rest);
  return m !== null && isBatchId(m[1]);
}
