/**
 * ADR 0357 P1/P2/P4 — the goal-based budget engine + anomaly detection +
 * funnel/performer read models. ALL DETERMINISTIC pure functions over the
 * performance store: money math is never LLM-computed (the Analyst agent
 * narrates these results, it does not produce them).
 */

import type { CampaignPerformanceRecord } from '../campaign-connectors/types.js';
import { summarizePerformance } from '../campaign-connectors/performanceService.js';

const round2 = (n: number): number => Math.round(n * 100) / 100;

export interface BudgetGoal {
  totalBudgetMinor: number;
  targetConversions: number;
  horizonDays: number;
  /** Restrict planning to these platforms (default: every platform with history). */
  platforms?: string[];
}

export interface PlatformPlan {
  platform: string;
  historicalCpaMinor: number;
  historicalCvr: number;
  allocationMinor: number;
  expectedConversions: number;
  dataPoints: number;
  /** INT-04 — the platform's best and worst cost per conversion over its full
   *  recorded weeks. Absent with fewer than two such weeks. */
  cpaRangeMinor?: { best: number; worst: number };
}

/**
 * Machine-readable note codes (CS-UX-16 / POLISH-1) — the honest enumeration of
 * every prose branch `planBudget` emits today (currently one: the no-history
 * early return). UIs localize from this; `note` stays the English mirror for
 * API back-compat (surface/route callers may still read it).
 */
export type BudgetPlanNoteCode = 'no_history';

export interface BudgetPlan {
  verdict: 'feasible' | 'stretch' | 'infeasible';
  impliedCpaMinor: number;
  blendedHistoricalCpaMinor: number;
  expectedConversions: number;
  /** INT-04 — what the same split would produce at each platform's worst and best
   *  recorded week. Absent when no platform has two full weeks on record: a range
   *  that could not be measured is not shown as a point pretending to be one. */
  expectedRange?: { low: number; high: number };
  confidence: 'high' | 'medium' | 'low';
  /** INT-04 — the days of history the confidence rests on: each platform's own
   *  days, weighted by its share of the budget. Days are never added across
   *  platforms (three platforms with 20 days each is 20 days, not 60). */
  confidenceDays: number;
  platforms: PlatformPlan[];
  /** Weekly pacing over the horizon, proportional to the days in each week
   *  (a partial last week gets a partial share — CC-PERF-1): minor units per
   *  week + each week's share of the expected conversions. Each column sums
   *  exactly; remainders go to the earliest weeks. */
  pacing: Array<{ week: number; budgetMinor: number; expectedConversions: number }>;
  /** English prose mirror of `noteCode` — kept for API back-compat only. */
  note?: string;
  /** Structured note for localization; absent when there is nothing to say. */
  noteCode?: BudgetPlanNoteCode;
  /** Numeric interpolation params for `noteCode` — populated only when a code
   *  carries numbers. None of the current codes do (`no_history` fires on an
   *  EMPTY history, so there is no numeric to report); FE interpolation reads
   *  this when a future code supplies one. */
  noteParams?: Record<string, number>;
}

/** Aggregate per-platform history → CPA/CVR + volume. */
type DayTotals = Map<string, { spend: number; conversions: number }>;
interface PlatformStats { spend: number; conversions: number; clicks: number; days: Set<string>; byDay: DayTotals }
function platformStats(records: CampaignPerformanceRecord[]): Map<string, PlatformStats> {
  const by = new Map<string, PlatformStats>();
  for (const r of records) {
    // A row without conversion data (ADR 0907 D3 `null`) cannot inform CPA:
    // counting its spend against zero conversions would inflate CPA.
    if (r.conversions === null) continue;
    const p = by.get(r.platform) ?? { spend: 0, conversions: 0, clicks: 0, days: new Set<string>(), byDay: new Map() };
    p.spend += r.spend; p.conversions += r.conversions; p.clicks += r.clicks; p.days.add(r.date);
    const day = p.byDay.get(r.date) ?? { spend: 0, conversions: 0 };
    day.spend += r.spend; day.conversions += r.conversions; p.byDay.set(r.date, day);
    by.set(r.platform, p);
  }
  return by;
}

/**
 * INT-04 — a platform's best and worst cost per conversion across its FULL
 * recorded weeks (seven recorded days each, in date order; a short last week is
 * left out, since two days are not a week). Null with fewer than two such weeks
 * that had a conversion.
 */
function weeklyCpaRange(byDay: DayTotals): { best: number; worst: number } | null {
  const dates = [...byDay.keys()].sort();
  const cpas: number[] = [];
  for (let i = 0; i + 7 <= dates.length; i += 7) {
    let spend = 0; let conversions = 0;
    for (const d of dates.slice(i, i + 7)) { const x = byDay.get(d)!; spend += x.spend; conversions += x.conversions; }
    if (conversions > 0 && spend > 0) cpas.push(Math.round((spend / conversions) * 100));
  }
  return cpas.length < 2 ? null : { best: Math.min(...cpas), worst: Math.max(...cpas) };
}

/**
 * "$X for the quarter, I need N conversions" → deterministic feasibility +
 * efficiency-weighted allocation + pacing + a data-volume confidence band.
 * Spend in the store is MAJOR units; goals arrive in minor units (the money
 * discipline) — converted at the edge here.
 */
export function planBudget(records: CampaignPerformanceRecord[], goal: BudgetGoal): BudgetPlan {
  const wanted = goal.platforms?.map((p) => p.toLowerCase());
  const stats = [...platformStats(records).entries()]
    .filter(([p]) => !wanted || wanted.includes(p.toLowerCase()))
    .map(([platform, s]) => ({
      platform,
      cpaMinor: s.conversions > 0 ? Math.round((s.spend / s.conversions) * 100) : Number.POSITIVE_INFINITY,
      cvr: s.clicks > 0 ? s.conversions / s.clicks : 0,
      conversions: s.conversions,
      days: s.days.size,
      weekly: weeklyCpaRange(s.byDay),
    }))
    .filter((s) => Number.isFinite(s.cpaMinor) && s.cpaMinor > 0);

  if (stats.length === 0) {
    return {
      verdict: 'infeasible', impliedCpaMinor: 0, blendedHistoricalCpaMinor: 0, expectedConversions: 0,
      confidence: 'low', confidenceDays: 0, platforms: [], pacing: [],
      note: 'No conversion history to plan from — import performance data or run a discovery campaign first.',
      noteCode: 'no_history',
    };
  }

  // Efficiency-weighted allocation: platform weight ∝ 1/CPA. Largest-remainder
  // rounding so the allocations sum EXACTLY to totalBudgetMinor (independent
  // Math.round could overshoot — 101 across two equal CPAs → 51 + 51 = 102).
  const invSum = stats.reduce((s, p) => s + 1 / p.cpaMinor, 0);
  const raw = stats.map((p) => goal.totalBudgetMinor * ((1 / p.cpaMinor) / invSum));
  const allocations = raw.map(Math.floor);
  let residual = goal.totalBudgetMinor - allocations.reduce((s, a) => s + a, 0);
  const byRemainder = raw.map((r, i) => ({ i, frac: r - Math.floor(r) })).sort((a, b) => b.frac - a.frac);
  for (const { i } of byRemainder) {
    if (residual <= 0) break;
    allocations[i] = allocations[i]! + 1;
    residual -= 1;
  }
  const platforms: PlatformPlan[] = stats.map((p, idx) => {
    const allocationMinor = allocations[idx]!;
    return {
      platform: p.platform,
      historicalCpaMinor: p.cpaMinor,
      historicalCvr: round2(p.cvr),
      allocationMinor,
      expectedConversions: Math.floor(allocationMinor / p.cpaMinor),
      dataPoints: p.days,
      // The whole-history figure always sits inside the range it is shown beside.
      ...(p.weekly ? { cpaRangeMinor: { best: Math.min(p.weekly.best, p.cpaMinor), worst: Math.max(p.weekly.worst, p.cpaMinor) } } : {}),
    };
  });

  const expected = platforms.reduce((s, p) => s + p.expectedConversions, 0);
  const impliedCpaMinor = goal.targetConversions > 0 ? Math.round(goal.totalBudgetMinor / goal.targetConversions) : 0;
  const blended = Math.round(goal.totalBudgetMinor / Math.max(1, expected));
  const ratio = expected / Math.max(1, goal.targetConversions);
  const verdict: BudgetPlan['verdict'] = ratio >= 1 ? 'feasible' : ratio >= 0.7 ? 'stretch' : 'infeasible';

  // INT-04 — each platform's own days of history, weighted by its share of the
  // budget. Adding days across platforms called three thin histories a deep one.
  const allocated = platforms.reduce((s, p) => s + p.allocationMinor, 0);
  const confidenceDays = allocated > 0
    ? Math.round(platforms.reduce((s, p) => s + p.allocationMinor * p.dataPoints, 0) / allocated)
    : Math.min(...platforms.map((p) => p.dataPoints));
  const confidence: BudgetPlan['confidence'] = confidenceDays >= 60 ? 'high' : confidenceDays >= 21 ? 'medium' : 'low';
  const expectedRange = platforms.some((p) => p.cpaRangeMinor) ? {
    low: platforms.reduce((s, p) => s + Math.floor(p.allocationMinor / (p.cpaRangeMinor?.worst ?? p.historicalCpaMinor)), 0),
    high: platforms.reduce((s, p) => s + Math.floor(p.allocationMinor / (p.cpaRangeMinor?.best ?? p.historicalCpaMinor)), 0),
  } : undefined;

  const weeks = Math.max(1, Math.ceil(goal.horizonDays / 7));
  // Pacing ∝ days in each weekly bucket (CC-PERF-1): a 30-day horizon is
  // 7,7,7,7,2 days, so week 5 carries 2/7 of a full week, not an even 1/5
  // share. Floor each share in integer minor units, then BOTH remainders go
  // to the EARLIEST weeks (FU-DATA-5 — budget used to lump its remainder on
  // the LAST week while conversions front-loaded theirs, skewing the implied
  // weekly CPA at the ends). Each column still sums EXACTLY to its total; a
  // horizon that is a whole number of weeks paces evenly, as before.
  const dayWeights = Array.from({ length: weeks }, (_, i) => Math.min(7, Math.max(0, goal.horizonDays - 7 * i)));
  const weightSum = dayWeights.reduce((s, d) => s + d, 0);
  const weights = weightSum > 0 ? dayWeights : dayWeights.map(() => 1);
  const totalWeight = weightSum > 0 ? weightSum : weeks;
  const spread = (total: number): number[] => {
    const shares = weights.map((w) => Math.floor((total * w) / totalWeight));
    let residual = total - shares.reduce((s, v) => s + v, 0);
    for (let i = 0; residual > 0; i = (i + 1) % weeks, residual -= 1) shares[i] = shares[i]! + 1;
    return shares;
  };
  const budgetShares = spread(goal.totalBudgetMinor);
  const convShares = spread(expected);
  const pacing = Array.from({ length: weeks }, (_, i) => ({
    week: i + 1,
    budgetMinor: budgetShares[i]!,
    expectedConversions: convShares[i]!,
  }));

  return { verdict, impliedCpaMinor, blendedHistoricalCpaMinor: blended, expectedConversions: expected, ...(expectedRange ? { expectedRange } : {}), confidence, confidenceDays, platforms, pacing };
}

/** Scenario modeling: shift a % of one platform's allocation to another and
 *  recompute expected conversions — pure recompute, no new data. */
export function scenarioShift(plan: BudgetPlan, from: string, to: string, pct: number): { expectedConversions: number; delta: number } | null {
  const src = plan.platforms.find((p) => p.platform.toLowerCase() === from.toLowerCase());
  const dst = plan.platforms.find((p) => p.platform.toLowerCase() === to.toLowerCase());
  if (!src || !dst || src === dst || !Number.isFinite(pct) || pct <= 0 || pct > 1) return null;
  const moved = Math.round(src.allocationMinor * pct);
  const expected = plan.platforms.reduce((s, p) => {
    const alloc = p === src ? p.allocationMinor - moved : p === dst ? p.allocationMinor + moved : p.allocationMinor;
    return s + Math.floor(alloc / p.historicalCpaMinor);
  }, 0);
  return { expectedConversions: expected, delta: expected - plan.expectedConversions };
}

// ── ADR 0357 P2 — anomaly detection (rolling stats, min-N guarded) ──────────

export interface Anomaly {
  platform: string;
  campaignName: string;
  metric: 'spend' | 'ctr' | 'cpa';
  date: string;
  value: number;
  mean: number;
  z: number;
  direction: 'spike' | 'drop';
}

const Z_THRESHOLD = 3;
const MIN_POINTS = 7;

/** |z| ≥ 3 spikes/drops per (platform, campaign, metric) over its own daily
 *  series. Deterministic; series shorter than MIN_POINTS are skipped. */
export function detectAnomalies(records: CampaignPerformanceRecord[]): Anomaly[] {
  const series = new Map<string, CampaignPerformanceRecord[]>();
  for (const r of records) {
    const key = `${r.platform}::${r.campaignName}`;
    const arr = series.get(key) ?? [];
    arr.push(r);
    series.set(key, arr);
  }
  const out: Anomaly[] = [];
  for (const [key, rows] of series) {
    // R2 CI-SP-6 — a record is one day of ONE AD-SET: the raw list made each
    // ad-set row a "daily" series point, so the z-score baseline mixed
    // per-ad-set values with per-day semantics (a big ad-set beside a small
    // one inflates σ, and 3 days of 3 ad-sets satisfied MIN_POINTS=7).
    // Aggregate per DATE before anything statistical.
    const byDate = new Map<string, CampaignPerformanceRecord>();
    for (const r of rows) {
      const d = byDate.get(r.date);
      if (!d) byDate.set(r.date, { ...r, conversions: r.conversions ?? 0 });
      else { d.spend += r.spend; d.conversions = (d.conversions ?? 0) + (r.conversions ?? 0); d.clicks += r.clicks; d.impressions += r.impressions; }
    }
    const daily = [...byDate.values()];
    if (daily.length < MIN_POINTS) continue;
    const sorted = daily.sort((a, b) => a.date.localeCompare(b.date));
    const metrics: Array<{ name: Anomaly['metric']; of: (r: CampaignPerformanceRecord) => number }> = [
      { name: 'spend', of: (r) => r.spend },
      { name: 'ctr', of: (r) => (r.impressions > 0 ? r.clicks / r.impressions : 0) },
      { name: 'cpa', of: (r) => (r.conversions !== null && r.conversions > 0 ? r.spend / r.conversions : 0) },
    ];
    const separator = key.indexOf('::');
    const platform = key.slice(0, separator);
    const campaignName = key.slice(separator + 2);
    for (const m of metrics) {
      // CPA is UNDEFINED on a zero-conversion day — folding those days in as 0
      // poisons the baseline (a mostly-0 series makes every real CPA day read
      // as a spike). Build the cpa series from converting days only, and
      // re-apply the min-N guard to the filtered series.
      const days = m.name === 'cpa' ? sorted.filter((r) => r.conversions !== null && r.conversions > 0) : sorted;
      if (days.length < MIN_POINTS) continue;
      const values = days.map(m.of);
      const mean = values.reduce((s, v) => s + v, 0) / values.length;
      const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length;
      const std = Math.sqrt(variance);
      if (std === 0) continue;
      values.forEach((v, i) => {
        const z = (v - mean) / std;
        if (Math.abs(z) >= Z_THRESHOLD) {
          out.push({ platform, campaignName, metric: m.name, date: days[i]!.date, value: round2(v), mean: round2(mean), z: round2(z), direction: z > 0 ? 'spike' : 'drop' });
        }
      });
    }
  }
  return out.sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
}

// ── ADR 0357 P4 — funnel + top/bottom performers (read models) ──────────────

/** ADR 1246 D2.5 — the per-platform sums come from the ONE aggregation
 *  (`summarizePerformance`), never a private loop, so the funnel and the KPI
 *  summary cannot disagree. Conversions are the REPORTED ones (ADR 0907 D3). */
export function funnelByPlatform(records: CampaignPerformanceRecord[]): Array<{ platform: string; impressions: number; clicks: number; conversions: number; conversionsReported: boolean }> {
  // ANL-17 — `conversions` sums the rows that REPORTED conversions (ADR 0907 D3),
  // so a platform that reports none shows 0. `conversionsReported` says which it
  // is, so a reader can show "not reported" instead of a 0 nobody measured.
  return summarizePerformance(records).byPlatform
    .map(({ platform, impressions, clicks, conversions, reportedConversionRecordCount }) => ({ platform, impressions, clicks, conversions, conversionsReported: (reportedConversionRecordCount ?? 0) > 0 }))
    .sort((a, b) => b.impressions - a.impressions);
}

/** Top/bottom campaigns by ROAS (min-spend guarded so tiny spends don't rank). */
export function topBottomPerformers(records: CampaignPerformanceRecord[], opts: { minSpend?: number; limit?: number } = {}): { top: Array<{ campaignName: string; platform: string; spend: number; roas: number }>; bottom: Array<{ campaignName: string; platform: string; spend: number; roas: number }> } {
  const minSpend = opts.minSpend ?? 100;
  const limit = opts.limit ?? 5;
  const by = new Map<string, { platform: string; spend: number; revenue: number }>();
  for (const r of records) {
    // ROAS needs revenue: a row whose platform cannot report it (ADR 0907 D3
    // `null`) is left out of both sides instead of ranking as ROAS 0.
    if (r.revenue === null) continue;
    const key = `${r.platform}::${r.campaignName}`;
    const p = by.get(key) ?? { platform: r.platform, spend: 0, revenue: 0 };
    p.spend += r.spend; p.revenue += r.revenue;
    by.set(key, p);
  }
  const rows = [...by.entries()]
    .filter(([, v]) => v.spend >= minSpend)
    .map(([key, v]) => ({ campaignName: key.slice(key.indexOf('::') + 2), platform: v.platform, spend: round2(v.spend), roas: v.spend > 0 ? round2(v.revenue / v.spend) : 0 }))
    .sort((a, b) => b.roas - a.roas);
  // Disjoint slices: with fewer than 2×limit rows, bottom takes only what top
  // didn't (a campaign must never appear as both a top AND bottom performer).
  return { top: rows.slice(0, limit), bottom: rows.slice(Math.max(limit, rows.length - limit)).reverse() };
}
