/**
 * ADR 1226 D2 (P4) — one switch for the readers that moved to the analytics
 * tier, a fallback, and a stated freshness.
 *
 * `OPENWOP_ANALYTICS_DASHBOARD_READS=live|auto|warehouse`:
 *  - `live`: every reader uses its transactional path. Nothing changes.
 *  - `auto`: the warehouse when ALL hold, decided per request and never an
 *    error: the engine loads; the export is current (enabled, not behind, no
 *    dead-lettered rows); the D6 parity check passed on each of the last 7
 *    days. Otherwise live.
 *  - `warehouse`: always; `unavailable` (the route's 503) without the engine.
 *
 * Default: `auto` on an install first booted on `DASHBOARD_READS_AUTO_SINCE` or
 * later (install provenance, the ADR 1172 mechanism); `live` on older installs.
 *
 * Correction to D6 as written: the 7-day condition counts the run-cost
 * reconcile's stamp-against-events pass, the D6 check that exists. Its second
 * half (rollups against stamps) is not built; when it lands it joins the same
 * streak, so `auto` gets stricter, never looser.
 */
import type { Storage } from '../../storage/storage.js';
import { installPredates } from '../appVersion.js';
import { loadAnalyticsEngine } from './analyticsEngine.js';
import { analyticsExportLag, analyticsExportSettings, analyticsExportSwitch, readAnalyticsExportState } from './analyticsExporter.js';

export type DashboardReadsMode = 'live' | 'auto' | 'warehouse';
/** The first release whose new installs default to `auto`. */
export const DASHBOARD_READS_AUTO_SINCE = '0.29.0';
/** Consecutive clean parity days `auto` needs. */
export const DASHBOARD_PARITY_DAYS = 7;
export const RUN_COST_PARITY_STREAK_KEY = 'analytics-reconcile:run-cost:streak:v1';

export interface ParityStreak {
  version: 1;
  /** The last UTC day the check ran for, `YYYY-MM-DD`. */
  lastDay: string;
  /** Consecutive days, ending at `lastDay`, whose check found no mismatch and no failed read. */
  cleanDays: number;
}

const DAY_MS = 86_400_000;
const dayBefore = (day: string): string => new Date(Date.parse(`${day}T00:00:00.000Z`) - DAY_MS).toISOString().slice(0, 10);

/** The streak after one more day's check. A re-run of the same day replaces that day's verdict. */
export function nextParityStreak(prev: ParityStreak | null, day: string, clean: boolean): ParityStreak {
  // Same day again: its verdict is replaced. A clean re-run keeps the run of days
  // it ends (at least itself); a dirty one breaks it.
  if (prev && prev.lastDay === day) return { version: 1, lastDay: day, cleanDays: clean ? Math.max(prev.cleanDays, 1) : 0 };
  const continues = prev !== null && prev.lastDay === dayBefore(day);
  return { version: 1, lastDay: day, cleanDays: clean ? (continues ? prev.cleanDays + 1 : 1) : 0 };
}

export async function readParityStreak(storage: Pick<Storage, 'kvGet'>): Promise<ParityStreak | null> {
  const raw = await storage.kvGet(RUN_COST_PARITY_STREAK_KEY);
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as Partial<ParityStreak>;
    if (v.version !== 1 || typeof v.lastDay !== 'string' || typeof v.cleanDays !== 'number' || !Number.isInteger(v.cleanDays) || v.cleanDays < 0) return null;
    return { version: 1, lastDay: v.lastDay, cleanDays: v.cleanDays };
  } catch { return null; }
}

/** The configured mode, or the install's default. An unknown value is ignored. */
export async function dashboardReadsMode(storage: Storage, env: NodeJS.ProcessEnv = process.env): Promise<DashboardReadsMode> {
  const raw = (env.OPENWOP_ANALYTICS_DASHBOARD_READS ?? '').trim().toLowerCase();
  if (raw === 'live' || raw === 'auto' || raw === 'warehouse') return raw;
  return (await installPredates(storage, DASHBOARD_READS_AUTO_SINCE)) ? 'live' : 'auto';
}

export type DashboardSource =
  | { source: 'live'; mode: DashboardReadsMode; reason: string }
  | { source: 'warehouse'; mode: DashboardReadsMode; asOf: string | null }
  | { source: 'unavailable'; mode: 'warehouse'; reason: string };

/** Which tier a moved reader uses for this request. `asOf` is the exporter's last export. */
export async function resolveDashboardSource(storage: Storage, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): Promise<DashboardSource> {
  const mode = await dashboardReadsMode(storage, env);
  if (mode === 'live') return { source: 'live', mode, reason: 'mode' };
  const engine = await loadAnalyticsEngine();
  const state = await readAnalyticsExportState(storage);
  if (mode === 'warehouse') {
    return engine.available ? { source: 'warehouse', mode, asOf: state.lastExportAt } : { source: 'unavailable', mode, reason: 'analytics_engine_unavailable' };
  }
  if (!engine.available) return { source: 'live', mode, reason: 'engine' };
  if (analyticsExportSwitch(env) === 'off' || state.lastExportAt === null) return { source: 'live', mode, reason: 'export' };
  const backlog = await storage.analyticsOutboxBacklog();
  if (backlog.deadLettered > 0 || analyticsExportLag(backlog, analyticsExportSettings(env), now).behind) return { source: 'live', mode, reason: 'export' };
  const streak = await readParityStreak(storage);
  // A streak that stopped more than a day before yesterday is stale: the check stopped running.
  const yesterday = new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS - DAY_MS).toISOString().slice(0, 10);
  if (!streak || streak.cleanDays < DASHBOARD_PARITY_DAYS || streak.lastDay < dayBefore(yesterday)) return { source: 'live', mode, reason: 'parity' };
  return { source: 'warehouse', mode, asOf: state.lastExportAt };
}
