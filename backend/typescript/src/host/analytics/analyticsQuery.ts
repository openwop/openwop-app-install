/**
 * ADR 1192 (ANA-4 / ANA-8 groundwork) — `analyticsQuery`: typed reads over the
 * exported Parquet files, run by the embedded engine in this process.
 *
 * TENANT SCOPING IS BY PARTITION PATH. A query names one tenant. The file set
 * is built ONLY from ONE listing of `tenantPrefix(tenantId)`, and every listed
 * key is re-checked with `partFileDayFor` (which applies `isPartFileKeyFor`)
 * before it reaches the engine. The engine then opens a database that can read
 * exactly those files (`allowed_paths`, external access off, configuration
 * locked), and its SQL also filters on `tenant_id`. There is no caller-supplied
 * SQL: callers pass a tenant and a date range, nothing else.
 *
 * BOUNDED (review H1). A query holds a native engine and, on a blob store, a
 * temporary copy of the files. So every query passes, in order:
 *   1. a per-tenant rate limit (fixed 60 s window, the ANL-7 beacon precedent);
 *   2. the result cache, for ranges of closed past days only;
 *   3. a process-wide concurrency limit (refused, never queued), shared with
 *      the exporter since PQ-3;
 *   4. a byte budget on the listed sizes, and again on the downloaded bytes;
 *   5. a wall-clock deadline over the downloads and the engine call.
 *
 * Every count deduplicates on `dedupe_key` (at-least-once export, ADR 1192 D2).
 */
import { loadAnalyticsEngine, tryAcquireAnalyticsEngineSlot, __resetAnalyticsEngineSlotsForTests, type AnalyticsEngine, type EventCountRow } from './analyticsEngine.js';
import { AnalyticsBudgetError, AnalyticsDeadlineError, resolveAnalyticsFileStore, type AnalyticsFileStore } from './analyticsFileStore.js';
import { AnalyticsRangeError, daysInRange, partFileDayFor, tenantPrefix } from './analyticsLayout.js';

/** Most part files one query may read. A wider range is a 400, not a slow
 *  request that holds an instance's memory. */
export const ANALYTICS_QUERY_MAX_FILES = 2_000;

export class AnalyticsEngineUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`The analytics engine is not available on this install: ${reason}`);
    this.name = 'AnalyticsEngineUnavailableError';
  }
}

/** Refused before any work: the process is at its concurrency limit
 *  (`kind: 'busy'`, a 503) or the tenant is over its rate (`kind: 'rate'`, a 429). */
export class AnalyticsBusyError extends Error {
  constructor(readonly kind: 'busy' | 'rate', readonly retryAfterSeconds: number) {
    super(kind === 'busy' ? 'analytics: the server is running its maximum number of analytics queries' : 'analytics: too many analytics queries for this workspace');
    this.name = 'AnalyticsBusyError';
  }
}

export { AnalyticsRangeError, AnalyticsBudgetError, AnalyticsDeadlineError };

export interface AnalyticsQueryDeps {
  engine?: AnalyticsEngine;
  store?: AnalyticsFileStore;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export interface EventCountsResult {
  tenantId: string;
  from: string;
  to: string;
  /** How many part files were read (before deduplication). */
  files: number;
  rows: EventCountRow[];
  /** True when served from the in-process cache. */
  cached?: boolean;
}

// ── limits, read per call so an env update and a test both take effect ──────

const envInt = (env: NodeJS.ProcessEnv, name: string, fallback: number, min: number): number => {
  const raw = env[name];
  const n = raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
};

export interface AnalyticsQueryLimits {
  /** `OPENWOP_ANALYTICS_QUERY_CONCURRENCY` (default 1, min 1). Since PQ-3 it
   *  is the ONE engine budget the exporter shares (`tryAcquireAnalyticsEngineSlot`). */
  concurrency: number;
  /** `OPENWOP_ANALYTICS_QUERY_MAX_BYTES` (default 64 MiB, PQ-3). */
  maxBytes: number;
  /** `OPENWOP_ANALYTICS_QUERY_TIMEOUT_MS` (default 30 s). */
  timeoutMs: number;
  /** `OPENWOP_ANALYTICS_QUERY_TENANT_PER_MIN` (default 30; 0 disables). */
  tenantPerMin: number;
  /** `OPENWOP_ANALYTICS_QUERY_CACHE_TTL_MS` (default 10 min; 0 disables). */
  cacheTtlMs: number;
}

export function analyticsQueryLimits(env: NodeJS.ProcessEnv = process.env): AnalyticsQueryLimits {
  return {
    // ADR 1192 grade fix PQ-3 — memory-safe on a 512 MiB container: one engine
    // at a time (shared with the exporter) and 64 MiB of downloaded files, so
    // the worst case is one 128MB engine plus 64 MiB in /tmp (which is memory
    // on Cloud Run). Raise both on a larger instance.
    concurrency: envInt(env, 'OPENWOP_ANALYTICS_QUERY_CONCURRENCY', 1, 1),
    maxBytes: envInt(env, 'OPENWOP_ANALYTICS_QUERY_MAX_BYTES', 64 * 1024 * 1024, 1),
    timeoutMs: envInt(env, 'OPENWOP_ANALYTICS_QUERY_TIMEOUT_MS', 30_000, 1),
    tenantPerMin: envInt(env, 'OPENWOP_ANALYTICS_QUERY_TENANT_PER_MIN', 30, 0),
    cacheTtlMs: envInt(env, 'OPENWOP_ANALYTICS_QUERY_CACHE_TTL_MS', 600_000, 0),
  };
}

// ── process-wide state ───────────────────────────────────────────────────────

const tenantWindows = new Map<string, { windowStart: number; count: number }>();
const CACHE_MAX_ENTRIES = 200;
const cache = new Map<string, { at: number; result: EventCountsResult }>();

function takeTenantBudget(tenantId: string, perMin: number, now: number): number | null {
  if (perMin === 0) return null;
  const w = tenantWindows.get(tenantId);
  if (!w || now - w.windowStart >= 60_000) {
    tenantWindows.set(tenantId, { windowStart: now, count: 1 });
    if (tenantWindows.size > 10_000) for (const [k, v] of tenantWindows) if (now - v.windowStart >= 60_000) tenantWindows.delete(k);
    return null;
  }
  if (w.count >= perMin) return Math.max(1, Math.ceil((w.windowStart + 60_000 - now) / 1000));
  w.count += 1;
  return null;
}

/** A range is cacheable when its last day closed more than two days ago: the
 *  anon hold (24 h by default) and a normal export backlog both land late rows
 *  in the last day or two, never further back. */
function isClosedRange(to: string, now: number): boolean {
  return Date.parse(`${to}T00:00:00.000Z`) + 3 * 86_400_000 <= now;
}

/** Test seam: forget rate windows and cached results, and the active count. */
export function __resetAnalyticsQueryStateForTests(): void {
  __resetAnalyticsEngineSlotsForTests();
  tenantWindows.clear();
  cache.clear();
}

async function resolveEngine(deps: AnalyticsQueryDeps): Promise<AnalyticsEngine> {
  if (deps.engine) return deps.engine;
  const status = await loadAnalyticsEngine();
  if (!status.available) throw new AnalyticsEngineUnavailableError(status.reason);
  return status.engine;
}

/** The part files of `tenantId` on the given days, from ONE listing of the
 *  tenant's prefix, and nothing else. Throws over the file cap. */
export async function tenantPartFiles(store: AnalyticsFileStore, tenantId: string, days: readonly string[]): Promise<Array<{ key: string; sizeBytes: number | null }>> {
  const wanted = new Set(days);
  const out: Array<{ key: string; sizeBytes: number | null }> = [];
  for (const e of await store.list(tenantPrefix(tenantId))) {
    const day = partFileDayFor(e.key, tenantId);
    if (day === null || !wanted.has(day)) continue;
    out.push(e);
    if (out.length > ANALYTICS_QUERY_MAX_FILES) throw new AnalyticsRangeError(`the range holds more than ${ANALYTICS_QUERY_MAX_FILES} export files; narrow it`);
  }
  return out;
}

/** Race `work` against the deadline. The work itself is NOT abandoned: the
 *  caller keeps its concurrency slot until it really ends. */
function withDeadline<T>(work: Promise<T>, deadlineAt: number, now: () => number): Promise<T> {
  const ms = deadlineAt - now();
  if (ms <= 0) return Promise.reject(new AnalyticsDeadlineError());
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new AnalyticsDeadlineError()), ms);
    t.unref?.();
    work.then((v) => { clearTimeout(t); resolve(v); }, (err: unknown) => { clearTimeout(t); reject(err); });
  });
}

/**
 * Distinct analytics events per type per UTC day for ONE tenant, over the
 * inclusive day range `from`..`to` (`YYYY-MM-DD`, at most 366 days).
 * Throws `AnalyticsRangeError` (bad range, too many files),
 * `AnalyticsBudgetError` (too many bytes), `AnalyticsBusyError` (rate or
 * concurrency), `AnalyticsDeadlineError`, and
 * `AnalyticsEngineUnavailableError` when the engine is not installed.
 */
export async function eventCountsByTypeAndDay(input: { tenantId: string; from: string; to: string }, deps: AnalyticsQueryDeps = {}): Promise<EventCountsResult> {
  if (typeof input.tenantId !== 'string' || input.tenantId.length === 0) throw new Error('analyticsQuery: tenantId is required');
  const days = daysInRange(input.from, input.to);
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const limits = analyticsQueryLimits(env);
  const from = days[0];
  const to = days[days.length - 1];

  const retryAfter = takeTenantBudget(input.tenantId, limits.tenantPerMin, now());
  if (retryAfter !== null) throw new AnalyticsBusyError('rate', retryAfter);

  const cacheKey = `${input.tenantId}\u0000${from}\u0000${to}`;
  const hit = limits.cacheTtlMs > 0 ? cache.get(cacheKey) : undefined;
  if (hit && now() - hit.at < limits.cacheTtlMs) return { ...hit.result, cached: true };

  // Resolve the engine before taking a slot: an absent engine is a 503 that
  // costs nothing, not a slot held while it is discovered.
  const engine = await resolveEngine(deps);
  // PQ-3 — the slot is the process-wide engine budget the exporter shares.
  const release = tryAcquireAnalyticsEngineSlot(limits.concurrency);
  if (release === null) throw new AnalyticsBusyError('busy', 5);
  const deadlineAt = now() + limits.timeoutMs;
  const work = (async (): Promise<EventCountsResult> => {
    const store = deps.store ?? resolveAnalyticsFileStore(env);
    const files = await tenantPartFiles(store, input.tenantId, days);
    const listedBytes = files.reduce((a, f) => a + (f.sizeBytes ?? 0), 0);
    if (listedBytes > limits.maxBytes) throw new AnalyticsBudgetError(listedBytes, limits.maxBytes);
    const toExclusive = new Date(Date.parse(`${to}T00:00:00.000Z`) + 86_400_000).toISOString();
    const rows = files.length === 0 ? [] : await store.withLocalFiles(files.map((f) => f.key), (paths) => engine.countEventsByTypeAndDay({
      files: paths,
      tenantId: input.tenantId,
      fromIso: `${from}T00:00:00.000Z`,
      toExclusiveIso: toExclusive,
    }), { deadlineAt, maxBytes: limits.maxBytes });
    return { tenantId: input.tenantId, from, to, files: files.length, rows };
  })();
  // The slot is released when the WORK ends, not when the caller stops
  // waiting: a timed-out engine call still holds memory until it returns.
  work.then(release, release);
  const result = await withDeadline(work, deadlineAt, now);
  if (limits.cacheTtlMs > 0 && isClosedRange(to, now())) {
    cache.set(cacheKey, { at: now(), result });
    while (cache.size > CACHE_MAX_ENTRIES) { const oldest = cache.keys().next().value; if (oldest === undefined) break; cache.delete(oldest); }
  }
  return result;
}

/** Drop cached results of one tenant (teardown). */
export function forgetAnalyticsQueryCache(tenantId: string): void {
  for (const k of cache.keys()) if (k.startsWith(`${tenantId}\u0000`)) cache.delete(k);
}

/** The module's public face, so callers read `analyticsQuery.eventCountsByTypeAndDay(…)`. */
export const analyticsQuery = { eventCountsByTypeAndDay } as const;
