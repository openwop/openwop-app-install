/**
 * ADR 1226 D3 (P3) — daily rollups: files beside the events, closed days only,
 * rebuilt by overwrite.
 *
 *   analytics/rollups/tenant=<encoded>/day=YYYY-MM-DD/event_counts_daily.parquet
 *                                                    /run_outcomes_daily.parquet
 *                                                    /run_cost_daily.parquet
 *                                                    /built-<fingerprint>.json
 *
 * One tenant per file, one UTC day per directory, aggregates only (no subject
 * column). A day is built once it is CLOSED: before today, and the exporter's
 * `lastExportAt` is past its end plus the anon hold. The marker names the
 * fingerprint of the part files the build read; a day whose part files no
 * longer match it (a late export, a re-export, an erasure rewrite) is rebuilt,
 * so convergence needs no clock and no database bookkeeping.
 *
 * Correction to the ADR's "under the exporter's lease": the builder takes its
 * OWN lease (`analytics-rollup-lease`, same shape), so a long export never
 * starves it and it never delays an export. Running beside the exporter is
 * safe: a part file that lands mid-build changes the fingerprint, and the next
 * tick rebuilds that day. Within the process it shares the engine's single
 * slot (ADR 1192 PQ-3) with queries and the exporter.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Storage } from '../../storage/storage.js';
import { createLogger } from '../../observability/logger.js';
import { runUnderWorkerContract } from '../../storage/eventEraAdapter.js';
import { loadAnalyticsEngine, tryAcquireAnalyticsEngineSlot, type AnalyticsEngine } from './analyticsEngine.js';
import { makeExportScratchDir, resolveAnalyticsStorePlan, type AnalyticsFileEntry, type AnalyticsFileStore } from './analyticsFileStore.js';
import { acquireAnalyticsLease, analyticsExportSettings, analyticsExportSwitch, readAnalyticsExportState } from './analyticsExporter.js';
import {
  ANALYTICS_EVENTS_PREFIX, ANALYTICS_ROLLUPS_PREFIX, ROLLUP_NAMES, decodeTenantSegment, isPartFileKeyFor,
  partFilesFingerprint, parseDay, partitionPrefix, rollupDayPrefix, rollupFileKey, rollupMarkerKey, type RollupName,
} from './analyticsLayout.js';
import { analyticsQueryLimits } from './analyticsQuery.js';

const log = createLogger('analytics.rollups');

export const ANALYTICS_ROLLUP_LEASE_KEY = 'analytics-rollup-lease';
export const ROLLUP_DEFAULT_MAX_DAYS_PER_TICK = 8;

/** `OPENWOP_ANALYTICS_ROLLUPS=off` stops the builder. No export, no rollups. */
export function analyticsRollupsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if ((env.OPENWOP_ANALYTICS_ROLLUPS ?? '').trim().toLowerCase() === 'off') return false;
  return analyticsExportSwitch(env) !== 'off';
}

/** `OPENWOP_ANALYTICS_ROLLUP_MAX_DAYS_PER_TICK`, a positive integer (default 8). */
export function rollupMaxDaysPerTick(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.OPENWOP_ANALYTICS_ROLLUP_MAX_DAYS_PER_TICK);
  return Number.isInteger(n) && n > 0 ? n : ROLLUP_DEFAULT_MAX_DAYS_PER_TICK;
}

/**
 * The last day that is closed: before `now`'s day, and ending no later than the
 * exporter's last export minus the anon hold (an anon tenant's rows wait out
 * the hold before they are exported). Null when nothing has been exported.
 */
export function lastClosedDay(lastExportAt: string | null, anonHoldHours: number, now: Date): string | null {
  if (!lastExportAt) return null;
  const exportedThrough = Date.parse(lastExportAt) - anonHoldHours * 3_600_000;
  if (Number.isNaN(exportedThrough)) return null;
  const through = Math.min(exportedThrough, Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`));
  // A day D is closed when D+1 00:00 <= through, so the last one is the day before `through`'s day boundary.
  return new Date(Math.floor(through / 86_400_000) * 86_400_000 - 86_400_000).toISOString().slice(0, 10);
}

export interface RollupCandidate {
  tenantId: string;
  day: string;
  files: AnalyticsFileEntry[];
  fingerprint: string;
}

/**
 * The closed tenant-days whose part files no longer match their marker, newest
 * day first (dashboards read recent days), at most `limit`.
 */
export async function findRollupCandidates(store: AnalyticsFileStore, lastClosed: string, limit: number): Promise<RollupCandidate[]> {
  const parts = new Map<string, { tenantId: string; day: string; files: AnalyticsFileEntry[] }>();
  for (const e of await store.list(ANALYTICS_EVENTS_PREFIX)) {
    const m = /^analytics\/events\/tenant=([^/]+)\/day=(\d{4}-\d{2}-\d{2})\//.exec(e.key);
    if (!m) continue;
    const tenantId = decodeTenantSegment(m[1]);
    const day = parseDay(m[2]);
    if (tenantId === null || day === null || day > lastClosed || !isPartFileKeyFor(e.key, day, tenantId)) continue;
    const id = `${m[1]}/${day}`;
    const entry = parts.get(id) ?? { tenantId, day, files: [] };
    entry.files.push(e);
    parts.set(id, entry);
  }
  const markers = new Set((await store.list(ANALYTICS_ROLLUPS_PREFIX)).map((e) => e.key));
  const out: RollupCandidate[] = [];
  for (const p of parts.values()) {
    const fingerprint = partFilesFingerprint(p.files);
    if (!markers.has(rollupMarkerKey(p.day, p.tenantId, fingerprint))) out.push({ ...p, fingerprint });
  }
  out.sort((a, b) => (a.day !== b.day ? (a.day < b.day ? 1 : -1) : a.tenantId < b.tenantId ? -1 : 1));
  return out.slice(0, limit);
}

/**
 * Build one tenant-day. Every key handed in must be exactly one of THIS
 * tenant-day's part files, or the build is refused before anything is read
 * (ADR 1226 D3 tenant isolation; the engine's tenant filter is the second
 * layer, its locked `allowed_paths` the third). Writes the three rollups, then
 * the marker, then removes older markers of the day.
 */
export async function buildTenantDayRollups(input: {
  engine: AnalyticsEngine;
  store: AnalyticsFileStore;
  candidate: RollupCandidate;
  scratchRoot?: string;
}): Promise<void> {
  const { engine, store, candidate: c } = input;
  for (const f of c.files) {
    if (!isPartFileKeyFor(f.key, c.day, c.tenantId)) throw new Error('analytics rollup: a file outside this tenant-day was handed to the builder; refused');
  }
  if (!engine.buildRollups) throw new Error(`analytics rollup: engine ${engine.name} cannot build rollups`);
  const build = engine.buildRollups.bind(engine);
  const scratch = await makeExportScratchDir(input.scratchRoot);
  try {
    const out = Object.fromEntries(ROLLUP_NAMES.map((r) => [r, path.join(scratch.dir, `${r}.parquet`)])) as Record<RollupName, string>;
    await store.withLocalFiles(c.files.map((f) => f.key), (paths) => build({ files: paths, tenantId: c.tenantId, day: c.day, out }));
    for (const r of ROLLUP_NAMES) await store.put(rollupFileKey(c.day, c.tenantId, r), await readFile(out[r]));
    const marker = rollupMarkerKey(c.day, c.tenantId, c.fingerprint);
    await store.put(marker, Buffer.from(JSON.stringify({ files: c.files.length, fingerprint: c.fingerprint })));
    for (const e of await store.list(rollupDayPrefix(c.day, c.tenantId))) {
      if (e.key !== marker && /\/built-[0-9a-f]{16}\.json$/.test(e.key)) await store.delete(e.key);
    }
    // TEARDOWN WINS (as the exporter's review M4). A tenant purged while this
    // build ran has lost its part files; the rollups just written are late and
    // nothing else would ever find them (candidates come from part files, and the
    // purge already ran). Delete the day's rollups, so personal data does not
    // outlive the tenant (ADR 1226 D3). The same holds for a day whose part files
    // went away by retention (D8).
    const stillThere = (await store.list(partitionPrefix(c.day, c.tenantId))).some((e) => isPartFileKeyFor(e.key, c.day, c.tenantId));
    if (!stillThere) {
      let deleted = 0;
      for (const e of await store.list(rollupDayPrefix(c.day, c.tenantId))) if (await store.delete(e.key)) deleted += 1;
      log.info('analytics_rollup_tenant_gone', { day: c.day, deleted });
    }
  } finally {
    await scratch.dispose().catch(() => { /* temp dir; the OS reclaims it */ });
  }
}

export interface RollupTickOutcome {
  outcome: 'off' | 'idle' | 'no-durable-store' | 'unavailable' | 'skipped' | 'engine-busy' | 'built' | 'errored';
  built: number;
  failed: number;
  pending: number;
  reason?: string;
}

export interface RollupTickDeps {
  storage: Storage;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  engine?: AnalyticsEngine;
  store?: AnalyticsFileStore;
  scratchRoot?: string;
}

/** One builder tick: switch → closed days → durable store → lease → engine → up to N tenant-days. */
export async function runAnalyticsRollupTick(deps: RollupTickDeps): Promise<RollupTickOutcome> {
  const env = deps.env ?? process.env;
  const now = (deps.now ?? (() => new Date()))();
  const out: RollupTickOutcome = { outcome: 'idle', built: 0, failed: 0, pending: 0 };
  if (!analyticsRollupsEnabled(env)) return { ...out, outcome: 'off' };
  const settings = analyticsExportSettings(env);
  const state = await readAnalyticsExportState(deps.storage);
  const closed = lastClosedDay(state.lastExportAt, settings.anonHoldHours, now);
  if (closed === null) return out;

  let store = deps.store;
  if (!store) {
    const plan = resolveAnalyticsStorePlan(env);
    if (!plan.durable && analyticsExportSwitch(env) === 'auto') return { ...out, outcome: 'no-durable-store' };
    store = plan.store;
  }
  const candidates = await findRollupCandidates(store, closed, rollupMaxDaysPerTick(env));
  out.pending = candidates.length;
  if (candidates.length === 0) return out;

  let engine = deps.engine;
  if (!engine) {
    const status = await loadAnalyticsEngine();
    if (!status.available) return { ...out, outcome: 'unavailable', reason: status.reason };
    engine = status.engine;
  }
  const lease = await acquireAnalyticsLease(deps.storage, ANALYTICS_ROLLUP_LEASE_KEY, settings.leaseMs, now.getTime());
  if (lease === null) return { ...out, outcome: 'skipped' };
  try {
    for (const c of candidates) {
      const release = tryAcquireAnalyticsEngineSlot(analyticsQueryLimits(env).concurrency);
      if (release === null) { if (out.built === 0) out.outcome = 'engine-busy'; break; }
      try {
        await buildTenantDayRollups({ engine, store, candidate: c, ...(deps.scratchRoot ? { scratchRoot: deps.scratchRoot } : {}) });
        out.built += 1;
        out.outcome = 'built';
      } catch (err) {
        out.failed += 1;
        out.outcome = 'errored';
        log.warn('analytics_rollup_build_failed', { day: c.day, error: err instanceof Error ? err.message : String(err) });
      } finally {
        release();
      }
    }
  } finally {
    await deps.storage.kvCompareAndDelete(ANALYTICS_ROLLUP_LEASE_KEY, lease).catch(() => { /* it expires */ });
  }
  if (out.built > 0 || out.failed > 0) log.info('analytics_rollup_tick', { ...out });
  return out;
}

let timer: ReturnType<typeof setInterval> | null = null;
let ticking: Promise<void> | null = null;

/** Start the builder beside the exporter, on the exporter's interval. `unref`'d. */
export function startAnalyticsRollups(storage: Storage, env: NodeJS.ProcessEnv = process.env): void {
  if (timer) return;
  if (!analyticsRollupsEnabled(env)) { log.info('analytics_rollups_off', {}); return; }
  const tick = (): void => {
    if (ticking) return;
    ticking = runUnderWorkerContract(async () => {
      const r = await runAnalyticsRollupTick({ storage, env });
      if (r.outcome === 'unavailable' && timer) { clearInterval(timer); timer = null; log.info('analytics_rollups_stopped_no_engine', { reason: r.reason }); }
    }, { job: 'analytics-rollup' }).catch((err: unknown) => {
      log.error('analytics_rollup_tick_failed', { error: err instanceof Error ? err.message : String(err) });
    }).finally(() => { ticking = null; });
  };
  timer = setInterval(tick, analyticsExportSettings(env).intervalMs);
  timer.unref?.();
}
