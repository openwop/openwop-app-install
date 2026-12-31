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
import { ANALYTICS_ROLLUPS_PREFIX, AnalyticsRangeError, ROLLUP_NAMES, daysInRange, encodeTenantSegment, partFileDayFor, partFilesFingerprint, rollupFileKey, rollupMarkerKey, tenantPrefix } from './analyticsLayout.js';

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
  /** How many files were read: part files, plus one rollup per closed day served from it. */
  files: number;
  /** ADR 1226 D2 — days served from their `event_counts_daily` rollup instead of their part files. */
  rollupDays: number;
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
  costCache.clear();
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

/** ADR 1226 D2 — the tenant's sources for `days`. A day is served from its
 *  rollups only when the marker of its CURRENT part files is there with all
 *  three rollups: a day whose parts changed since its build (a late export, an
 *  erasure rewrite) reads its parts until the builder catches up, so a rollup
 *  never answers for data it did not see. Both listings are under the tenant's
 *  own prefix; nothing of another tenant is listed. */
export async function tenantDaySources(store: AnalyticsFileStore, tenantId: string, days: readonly string[]): Promise<{
  allParts: Array<{ key: string; sizeBytes: number | null }>;
  /** The part files of the days NOT served from rollups. */
  partFiles: Array<{ key: string; sizeBytes: number | null }>;
  rollupDays: string[];
  /** Listed sizes of the rollup files, by key. */
  rollupSizes: Map<string, number | null>;
}> {
  const allParts = await tenantPartFiles(store, tenantId, days);
  const byDay = new Map<string, Array<{ key: string; sizeBytes: number | null }>>();
  for (const f of allParts) {
    const day = partFileDayFor(f.key, tenantId);
    if (day === null) continue;
    const list = byDay.get(day) ?? [];
    list.push(f);
    byDay.set(day, list);
  }
  const rollupSizes = new Map<string, number | null>();
  if (byDay.size > 0) {
    for (const e of await store.list(`${ANALYTICS_ROLLUPS_PREFIX}tenant=${encodeTenantSegment(tenantId)}/`)) rollupSizes.set(e.key, e.sizeBytes);
  }
  const rollupDays: string[] = [];
  const partFiles: Array<{ key: string; sizeBytes: number | null }> = [];
  for (const [day, files] of byDay) {
    const fresh = rollupSizes.has(rollupMarkerKey(day, tenantId, partFilesFingerprint(files)))
      && ROLLUP_NAMES.every((r) => rollupSizes.has(rollupFileKey(day, tenantId, r)));
    if (fresh) rollupDays.push(day); else partFiles.push(...files);
  }
  rollupDays.sort();
  return { allParts, partFiles, rollupDays, rollupSizes };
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
    const src = await tenantDaySources(store, input.tenantId, days);
    // ADR 1226 D2 — a closed day with fresh rollups is one small file instead of
    // its part files; an engine that cannot read rollups reads every part file.
    const readRollup = engine.readRollup?.bind(engine);
    const rollupDays = readRollup ? src.rollupDays : [];
    const files = readRollup ? src.partFiles : src.allParts;
    const rollupKeys = rollupDays.map((d) => rollupFileKey(d, input.tenantId, 'event_counts_daily'));
    const listedBytes = files.reduce((a, f) => a + (f.sizeBytes ?? 0), 0) + rollupKeys.reduce((a, k) => a + (src.rollupSizes.get(k) ?? 0), 0);
    if (listedBytes > limits.maxBytes) throw new AnalyticsBudgetError(listedBytes, limits.maxBytes);
    const toExclusive = new Date(Date.parse(`${to}T00:00:00.000Z`) + 86_400_000).toISOString();
    const keys = [...files.map((f) => f.key), ...rollupKeys];
    const rows = keys.length === 0 ? [] : await store.withLocalFiles(keys, async (paths) => {
      const partPaths = paths.slice(0, files.length);
      const rollupPaths = paths.slice(files.length);
      const fromParts = partPaths.length === 0 ? [] : await engine.countEventsByTypeAndDay({
        files: partPaths,
        tenantId: input.tenantId,
        fromIso: `${from}T00:00:00.000Z`,
        toExclusiveIso: toExclusive,
      });
      const fromRollups = rollupPaths.length === 0 || !readRollup ? [] : await readRollup({ files: rollupPaths, rollup: 'event_counts_daily' });
      // A rollup row is per source and type; a count is per type.
      const merged = new Map<string, EventCountRow>();
      for (const r of fromParts) merged.set(`${r.day}\u0000${r.eventType}`, { ...r });
      for (const r of fromRollups) {
        const day = String(r.day);
        const eventType = String(r.event_type);
        const k = `${day}\u0000${eventType}`;
        const cur = merged.get(k);
        if (cur) cur.count += Number(r.count); else merged.set(k, { eventType, day, count: Number(r.count) });
      }
      return [...merged.values()].sort((a, b) => (a.day !== b.day ? (a.day < b.day ? -1 : 1) : a.eventType < b.eventType ? -1 : a.eventType > b.eventType ? 1 : 0));
    }, { deadlineAt, maxBytes: limits.maxBytes });
    return { tenantId: input.tenantId, from, to, files: keys.length, rollupDays: rollupDays.length, rows };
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

export interface RunCostDailyResult {
  tenantId: string;
  from: string;
  to: string;
  /** The days answered here: closed days whose rollups match their part files.
   *  Every other day is the caller's to answer from its live read. */
  rollupDays: string[];
  /** Spend per day per workflow (`null` for rows that named none), USD to 6 decimals. */
  rows: Array<{ day: string; workflowId: string | null; costUsd: number }>;
  cached?: boolean;
}

const costCache = new Map<string, { at: number; result: RunCostDailyResult }>();

/**
 * ADR 1226 D1/D2 (P4) — daily spend per workflow from the `run_cost_daily`
 * rollups of ONE tenant, over `from`..`to`. Only fresh rollup days are read; it
 * never reads part files, so a day without a fresh rollup is simply not in
 * `rollupDays`. The same gates as an event-count query (rate, cache, engine
 * slot, byte budget, deadline), and the same errors.
 */
export async function runCostDailyFromRollups(input: { tenantId: string; from: string; to: string }, deps: AnalyticsQueryDeps = {}): Promise<RunCostDailyResult> {
  if (typeof input.tenantId !== 'string' || input.tenantId.length === 0) throw new Error('analyticsQuery: tenantId is required');
  const days = daysInRange(input.from, input.to);
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const limits = analyticsQueryLimits(env);
  const from = days[0];
  const to = days[days.length - 1];

  // Its own rate window: a polling dashboard must not use up the tenant's event-count budget.
  const retryAfter = takeTenantBudget(`${input.tenantId}\u0000run-cost`, limits.tenantPerMin, now());
  if (retryAfter !== null) throw new AnalyticsBusyError('rate', retryAfter);

  const cacheKey = `${input.tenantId}\u0000${from}\u0000${to}`;
  const hit = limits.cacheTtlMs > 0 ? costCache.get(cacheKey) : undefined;
  if (hit && now() - hit.at < limits.cacheTtlMs) return { ...hit.result, cached: true };

  const engine = await resolveEngine(deps);
  const readRollup = engine.readRollup?.bind(engine);
  if (!readRollup) return { tenantId: input.tenantId, from, to, rollupDays: [], rows: [] };
  const release = tryAcquireAnalyticsEngineSlot(limits.concurrency);
  if (release === null) throw new AnalyticsBusyError('busy', 5);
  const deadlineAt = now() + limits.timeoutMs;
  const work = (async (): Promise<RunCostDailyResult> => {
    const store = deps.store ?? resolveAnalyticsFileStore(env);
    const src = await tenantDaySources(store, input.tenantId, days);
    const keys = src.rollupDays.map((d) => rollupFileKey(d, input.tenantId, 'run_cost_daily'));
    const listedBytes = keys.reduce((a, k) => a + (src.rollupSizes.get(k) ?? 0), 0);
    if (listedBytes > limits.maxBytes) throw new AnalyticsBudgetError(listedBytes, limits.maxBytes);
    const raw = keys.length === 0 ? [] : await store.withLocalFiles(keys, (paths) => readRollup({ files: paths, rollup: 'run_cost_daily' }), { deadlineAt, maxBytes: limits.maxBytes });
    const sums = new Map<string, { day: string; workflowId: string | null; costUsd: number }>();
    for (const r of raw) {
      const day = String(r.day);
      const workflowId = typeof r.workflow_id === 'string' ? r.workflow_id : null;
      const k = `${day}\u0000${workflowId ?? ''}`;
      const cur = sums.get(k) ?? { day, workflowId, costUsd: 0 };
      cur.costUsd += Number(r.cost_usd ?? 0);
      sums.set(k, cur);
    }
    const rows = [...sums.values()].map((r) => ({ ...r, costUsd: Number(r.costUsd.toFixed(6)) }))
      .sort((a, b) => (a.day !== b.day ? (a.day < b.day ? -1 : 1) : (a.workflowId ?? '') < (b.workflowId ?? '') ? -1 : 1));
    return { tenantId: input.tenantId, from, to, rollupDays: src.rollupDays, rows };
  })();
  work.then(release, release);
  const result = await withDeadline(work, deadlineAt, now);
  if (limits.cacheTtlMs > 0 && isClosedRange(to, now())) {
    costCache.set(cacheKey, { at: now(), result });
    while (costCache.size > CACHE_MAX_ENTRIES) { const oldest = costCache.keys().next().value; if (oldest === undefined) break; costCache.delete(oldest); }
  }
  return result;
}

/** Drop cached results of one tenant (teardown). */
export function forgetAnalyticsQueryCache(tenantId: string): void {
  for (const k of cache.keys()) if (k.startsWith(`${tenantId}\u0000`)) cache.delete(k);
  for (const k of costCache.keys()) if (k.startsWith(`${tenantId}\u0000`)) costCache.delete(k);
}

/** The module's public face, so callers read `analyticsQuery.eventCountsByTypeAndDay(…)`. */
export const analyticsQuery = { eventCountsByTypeAndDay, runCostDailyFromRollups } as const;
