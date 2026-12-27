/**
 * ADR 0357 P1/P2/P4 — the goal-based budget engine + anomaly detection +
 * funnel/performer read models. ALL DETERMINISTIC pure functions over the
 * performance store: money math is never LLM-computed (the Analyst agent
 * narrates these results, it does not produce them).
 */

import type { CampaignPerformanceRecord } from '../campaign-connectors/types.js';
import { summarizePerformance } from '../campaign-connectors/performanceService.js';
import { OpenwopError } from '../../types.js';

const round2 = (n: number): number => Math.round(n * 100) / 100;

export interface BudgetGoal {
  totalBudgetMinor: number;
  targetConversions: number;
  horizonDays: number;
  /** Restrict planning to these platforms (default: every platform with history). */
  platforms?: string[];
  /** ADR 1305 D1 (INT-03) — per-platform limits, in minor units, for the whole
   *  horizon. Minimums are filled first; the rest is split by 1/CPA; a platform
   *  that reaches its maximum is fixed there and the remainder split again. */
  limits?: BudgetLimit[];
}

export interface BudgetLimit { platform: string; minMinor?: number; maxMinor?: number }

/** ADR 1305 D1 — a limit set the planner cannot honour. `reason` is the code the
 *  UI translates; `platform` names the platform when one is at fault. */
export type BudgetLimitsReason = 'malformed' | 'duplicate_platform' | 'min_above_max' | 'mins_above_total' | 'platform_without_history';
export function budgetLimitsError(reason: BudgetLimitsReason, platform?: string): OpenwopError {
  const text: Record<BudgetLimitsReason, string> = {
    malformed: 'Each limit needs a platform and a whole, non-negative minimum or maximum in minor units.',
    duplicate_platform: 'A platform has more than one limit.',
    min_above_max: 'A minimum is above its maximum.',
    mins_above_total: 'The minimums add up to more than the budget.',
    platform_without_history: 'A limit names a platform with no conversion history to plan from.',
  };
  return new OpenwopError('validation_error', `${text[reason]}${platform ? ` (${platform})` : ''}`, 400, { reason: 'budget_limits_invalid', limitsReason: reason, ...(platform ? { platform } : {}) });
}

/** ADR 1305 D1 — the ONE parser of untrusted limits, for the route, the chat tool
 *  and the workflow node alike. Absent → undefined; anything malformed throws. */
export function parseBudgetLimits(v: unknown): BudgetLimit[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 20) throw budgetLimitsError('malformed');
  const seen = new Set<string>();
  return v.map((raw) => {
    const r = (raw ?? {}) as { platform?: unknown; minMinor?: unknown; maxMinor?: unknown };
    const platform = typeof r.platform === 'string' ? r.platform.trim() : '';
    const whole = (x: unknown): number | undefined => {
      if (x === undefined || x === null || x === '') return undefined;
      if (typeof x !== 'number' || !Number.isSafeInteger(x) || x < 0) throw budgetLimitsError('malformed', platform || undefined);
      return x;
    };
    if (!platform) throw budgetLimitsError('malformed');
    const key = platform.toLowerCase();
    if (seen.has(key)) throw budgetLimitsError('duplicate_platform', platform);
    seen.add(key);
    const minMinor = whole(r.minMinor);
    const maxMinor = whole(r.maxMinor);
    if (minMinor === undefined && maxMinor === undefined) throw budgetLimitsError('malformed', platform);
    if (minMinor !== undefined && maxMinor !== undefined && minMinor > maxMinor) throw budgetLimitsError('min_above_max', platform);
    return { platform, ...(minMinor !== undefined ? { minMinor } : {}), ...(maxMinor !== undefined ? { maxMinor } : {}) };
  });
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
  /** ADR 1305 D1 — the limit this platform was planned under, and whether it was
   *  held at its maximum (`atMax`) or lifted to its minimum (`atMin`). */
  limit?: { minMinor?: number; maxMinor?: number; atMin: boolean; atMax: boolean };
  /** ADR 1305 D2 — falling returns. `measured`: at least 8 full weeks, and the
   *  higher-spend weeks spent at least 1.3× the lower. Spend above the highest
   *  recorded week then buys conversions at `marginalCpaMinor` (never cheaper than
   *  the average); `null` means the extra spend bought no extra conversions on
   *  record, so none are expected from it. `not_measured`: today's average is used
   *  throughout, and no curve is guessed. */
  returns: 'measured' | 'not_measured';
  marginalCpaMinor?: number | null;
  /** ADR 1305 D2 — the highest full week of spend on record, in minor units. */
  highestWeekMinor?: number;
  /** ADR 1305 D2 — this split spends over 1.5× the highest recorded week. */
  beyondHistory: boolean;
  /** The platform's own confidence: its days of history, one level lower when
   *  the split goes beyond its history. */
  confidence: 'high' | 'medium' | 'low';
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
  /** ADR 1305 D1 — budget the maximums leave over. It is never pushed past a
   *  limit; the platform allocations plus this sum exactly to the budget. */
  unallocatedMinor: number;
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

/** A platform's FULL recorded weeks (seven recorded days each, in date order; a
 *  short last week is left out, since two days are not a week), major units. */
function fullWeeks(byDay: DayTotals): Array<{ spend: number; conversions: number }> {
  const dates = [...byDay.keys()].sort();
  const weeks: Array<{ spend: number; conversions: number }> = [];
  for (let i = 0; i + 7 <= dates.length; i += 7) {
    let spend = 0; let conversions = 0;
    for (const d of dates.slice(i, i + 7)) { const x = byDay.get(d)!; spend += x.spend; conversions += x.conversions; }
    weeks.push({ spend, conversions });
  }
  return weeks;
}

/**
 * INT-04 — a platform's best and worst cost per conversion across its full
 * recorded weeks. Null with fewer than two such weeks that had a conversion.
 */
function weeklyCpaRange(weeks: Array<{ spend: number; conversions: number }>): { best: number; worst: number } | null {
  const cpas = weeks.filter((w) => w.conversions > 0 && w.spend > 0).map((w) => Math.round((w.spend / w.conversions) * 100));
  return cpas.length < 2 ? null : { best: Math.min(...cpas), worst: Math.max(...cpas) };
}

const median = (xs: number[]): number => {
  const a = [...xs].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m]! : (a[m - 1]! + a[m]!) / 2;
};
const mean = (xs: number[]): number => xs.reduce((s, x) => s + x, 0) / xs.length;

/** ADR 1305 D2 — the minimum full weeks, and the spend step between the two
 *  halves, before falling returns count as measured. */
export const RETURNS_MIN_WEEKS = 8;
export const RETURNS_MIN_STEP = 1.3;
/** ADR 1305 D2 — a split past this multiple of the highest week is beyond history. */
export const BEYOND_HISTORY = 1.5;

/**
 * ADR 1305 D2 — falling returns from the platform's own weeks. The weeks are split
 * by spend into a lower and an upper half (the middle week of an odd count is in
 * neither). The gate compares the halves' MEDIAN spend; the marginal cost uses the
 * halves' MEAN spend and conversions, so each half's spend and conversions come
 * from the same weeks. Never cheaper than the platform's average cost.
 */
function fallingReturns(weeks: Array<{ spend: number; conversions: number }>, avgCpaMinor: number): {
  returns: 'measured' | 'not_measured'; marginalCpaMinor?: number | null;
} {
  if (weeks.length < RETURNS_MIN_WEEKS) return { returns: 'not_measured' };
  const sorted = [...weeks].sort((a, b) => a.spend - b.spend);
  const half = Math.floor(sorted.length / 2);
  const lower = sorted.slice(0, half);
  const upper = sorted.slice(sorted.length - half);
  const mLower = median(lower.map((w) => w.spend));
  const mUpper = median(upper.map((w) => w.spend));
  if (!(mUpper > 0) || mUpper < RETURNS_MIN_STEP * mLower) return { returns: 'not_measured' };
  const dSpend = mean(upper.map((w) => w.spend)) - mean(lower.map((w) => w.spend));
  const dConv = mean(upper.map((w) => w.conversions)) - mean(lower.map((w) => w.conversions));
  if (!(dSpend > 0)) return { returns: 'not_measured' };
  if (!(dConv > 0)) return { returns: 'measured', marginalCpaMinor: null };
  return { returns: 'measured', marginalCpaMinor: Math.max(avgCpaMinor, Math.round((dSpend / dConv) * 100)) };
}

const LEVELS = ['low', 'medium', 'high'] as const;
export const confidenceFromDays = (days: number): 'high' | 'medium' | 'low' => (days >= 60 ? 'high' : days >= 21 ? 'medium' : 'low');
const lowerOne = (c: 'high' | 'medium' | 'low'): 'high' | 'medium' | 'low' => LEVELS[Math.max(0, LEVELS.indexOf(c) - 1)]!;

/**
 * "$X for the quarter, I need N conversions" → deterministic feasibility +
 * efficiency-weighted allocation + pacing + a data-volume confidence band.
 * Spend in the store is MAJOR units; goals arrive in minor units (the money
 * discipline) — converted at the edge here.
 */
/** ADR 1305 D2 — what a platform's falling-returns read says about extra spend. */
interface ReturnsShape { returns: 'measured' | 'not_measured'; marginalCpaMinor?: number | null; highestWeekMinor?: number }

/** ADR 1305 D2 — expected conversions for an allocation over `horizonDays`: spend up
 *  to the highest recorded week's rate buys at `cpaMinor`, the rest at the measured
 *  marginal cost (none when the extra spend bought nothing on record). The one model
 *  the plan, the what-if and split comparisons all use. */
function conversionsAt(allocationMinor: number, cpaMinor: number, p: ReturnsShape, horizonDays: number): number {
  if (p.returns !== 'measured' || p.highestWeekMinor === undefined) return Math.floor(allocationMinor / cpaMinor);
  const ceiling = (p.highestWeekMinor * horizonDays) / 7;
  const below = Math.min(allocationMinor, ceiling);
  const above = allocationMinor - below;
  return Math.floor(below / cpaMinor + (p.marginalCpaMinor ? above / Math.max(p.marginalCpaMinor, cpaMinor) : 0));
}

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
      weeks: fullWeeks(s.byDay),
    }))
    .filter((s) => Number.isFinite(s.cpaMinor) && s.cpaMinor > 0)
    .map((s) => ({ ...s, weekly: weeklyCpaRange(s.weeks) }));

  if (stats.length === 0) {
    return {
      verdict: 'infeasible', impliedCpaMinor: 0, blendedHistoricalCpaMinor: 0, expectedConversions: 0,
      confidence: 'low', confidenceDays: 0, platforms: [], pacing: [], unallocatedMinor: 0,
      note: 'No conversion history to plan from — import performance data or run a discovery campaign first.',
      noteCode: 'no_history',
    };
  }

  // ADR 1305 D1 — limits. Every limit must name a platform the plan has history
  // for; minimums must fit in the budget (the parser already refused min > max).
  const limitOf = new Map((goal.limits ?? []).map((l) => [l.platform.toLowerCase(), l]));
  for (const l of goal.limits ?? []) {
    if (!stats.some((p) => p.platform.toLowerCase() === l.platform.toLowerCase())) throw budgetLimitsError('platform_without_history', l.platform);
  }
  const mins = stats.map((p) => limitOf.get(p.platform.toLowerCase())?.minMinor ?? 0);
  const maxes = stats.map((p) => limitOf.get(p.platform.toLowerCase())?.maxMinor);
  if (mins.reduce((a, b) => a + b, 0) > goal.totalBudgetMinor) throw budgetLimitsError('mins_above_total');

  // Efficiency-weighted allocation: platform weight ∝ 1/CPA, on top of the
  // minimums. A platform whose share would cross its maximum is fixed there and
  // the rest is split again among the others ("water filling").
  const weight = stats.map((p) => 1 / p.cpaMinor);
  const target = [...mins];
  let remaining = goal.totalBudgetMinor - mins.reduce((a, b) => a + b, 0);
  let active = stats.map((_, i) => i).filter((i) => maxes[i] === undefined || maxes[i]! > target[i]!);
  while (remaining > 0 && active.length > 0) {
    const wsum = active.reduce((sum, i) => sum + weight[i]!, 0);
    const crossing = active.filter((i) => maxes[i] !== undefined && target[i]! + remaining * (weight[i]! / wsum) >= maxes[i]!);
    if (crossing.length === 0) {
      for (const i of active) target[i] = target[i]! + remaining * (weight[i]! / wsum);
      remaining = 0;
      break;
    }
    for (const i of crossing) { remaining -= maxes[i]! - target[i]!; target[i] = maxes[i]!; }
    active = active.filter((i) => !crossing.includes(i));
  }
  // Money the maximums leave over. Every platform then sits at an integer
  // maximum, so this is exact.
  const unallocatedMinor = active.length === 0 ? goal.totalBudgetMinor - target.reduce((a, b) => a + b, 0) : 0;
  // Largest-remainder rounding so the allocations sum EXACTLY to the budget less
  // the unallocated money (independent Math.round could overshoot — 101 across two
  // equal CPAs → 51 + 51 = 102). A platform at its maximum is already whole, so a
  // remainder never lifts one past it.
  const allocations = target.map(Math.floor);
  let residual = goal.totalBudgetMinor - unallocatedMinor - allocations.reduce((sum, a) => sum + a, 0);
  const byRemainder = target.map((r, i) => ({ i, frac: r - Math.floor(r) })).sort((a, b) => b.frac - a.frac);
  for (const { i } of byRemainder) {
    if (residual <= 0) break;
    if (maxes[i] !== undefined && allocations[i]! >= maxes[i]!) continue;
    allocations[i] = allocations[i]! + 1;
    residual -= 1;
  }

  // ADR 1305 D2 — expected conversions honour falling returns: spend up to the
  // highest recorded week's rate (for the whole horizon) at the average cost, and
  // the rest at the measured marginal cost.
  const conversionsFor = (allocationMinor: number, cpaMinor: number, p: ReturnsShape): number => conversionsAt(allocationMinor, cpaMinor, p, goal.horizonDays);
  const platforms: PlatformPlan[] = stats.map((p, idx) => {
    const allocationMinor = allocations[idx]!;
    const highestWeekMinor = p.weeks.length > 0 ? Math.round(Math.max(...p.weeks.map((w) => w.spend)) * 100) : undefined;
    const r = fallingReturns(p.weeks, p.cpaMinor);
    const shape = { ...r, ...(highestWeekMinor !== undefined ? { highestWeekMinor } : {}) };
    const beyondHistory = highestWeekMinor !== undefined && highestWeekMinor > 0 && goal.horizonDays > 0
      && (allocationMinor * 7) / goal.horizonDays > BEYOND_HISTORY * highestWeekMinor;
    const lim = limitOf.get(p.platform.toLowerCase());
    const own = confidenceFromDays(p.days);
    return {
      platform: p.platform,
      historicalCpaMinor: p.cpaMinor,
      historicalCvr: round2(p.cvr),
      allocationMinor,
      expectedConversions: conversionsFor(allocationMinor, p.cpaMinor, shape),
      dataPoints: p.days,
      // The whole-history figure always sits inside the range it is shown beside.
      ...(p.weekly ? { cpaRangeMinor: { best: Math.min(p.weekly.best, p.cpaMinor), worst: Math.max(p.weekly.worst, p.cpaMinor) } } : {}),
      ...(lim ? { limit: {
        ...(lim.minMinor !== undefined ? { minMinor: lim.minMinor } : {}),
        ...(lim.maxMinor !== undefined ? { maxMinor: lim.maxMinor } : {}),
        atMin: lim.minMinor !== undefined && allocationMinor === lim.minMinor,
        atMax: lim.maxMinor !== undefined && allocationMinor === lim.maxMinor,
      } } : {}),
      returns: r.returns,
      ...(r.returns === 'measured' ? { marginalCpaMinor: r.marginalCpaMinor ?? null } : {}),
      ...(highestWeekMinor !== undefined ? { highestWeekMinor } : {}),
      beyondHistory,
      confidence: beyondHistory ? lowerOne(own) : own,
    };
  });
  const shapeOf = (pp: PlatformPlan) => ({ returns: pp.returns, ...(pp.marginalCpaMinor !== undefined ? { marginalCpaMinor: pp.marginalCpaMinor } : {}), ...(pp.highestWeekMinor !== undefined ? { highestWeekMinor: pp.highestWeekMinor } : {}) });

  const expected = platforms.reduce((s, p) => s + p.expectedConversions, 0);
  const impliedCpaMinor = goal.targetConversions > 0 ? Math.round(goal.totalBudgetMinor / goal.targetConversions) : 0;
  const blended = Math.round((goal.totalBudgetMinor - unallocatedMinor) / Math.max(1, expected));
  const ratio = expected / Math.max(1, goal.targetConversions);
  const verdict: BudgetPlan['verdict'] = ratio >= 1 ? 'feasible' : ratio >= 0.7 ? 'stretch' : 'infeasible';

  // INT-04 — each platform's own days of history, weighted by its share of the
  // budget. Adding days across platforms called three thin histories a deep one.
  const allocated = platforms.reduce((s, p) => s + p.allocationMinor, 0);
  const confidenceDays = allocated > 0
    ? Math.round(platforms.reduce((s, p) => s + p.allocationMinor * p.dataPoints, 0) / allocated)
    : Math.min(...platforms.map((p) => p.dataPoints));
  // ADR 1305 D2 — a plan that spends past any platform's history is one level less sure.
  const byDays = confidenceFromDays(confidenceDays);
  const confidence: BudgetPlan['confidence'] = platforms.some((p) => p.beyondHistory && p.allocationMinor > 0) ? lowerOne(byDays) : byDays;
  const expectedRange = platforms.some((p) => p.cpaRangeMinor) ? {
    low: platforms.reduce((s, p) => s + conversionsFor(p.allocationMinor, p.cpaRangeMinor?.worst ?? p.historicalCpaMinor, shapeOf(p)), 0),
    high: platforms.reduce((s, p) => s + conversionsFor(p.allocationMinor, p.cpaRangeMinor?.best ?? p.historicalCpaMinor, shapeOf(p)), 0),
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
  const budgetShares = spread(goal.totalBudgetMinor - unallocatedMinor);
  const convShares = spread(expected);
  const pacing = Array.from({ length: weeks }, (_, i) => ({
    week: i + 1,
    budgetMinor: budgetShares[i]!,
    expectedConversions: convShares[i]!,
  }));

  return { verdict, impliedCpaMinor, blendedHistoricalCpaMinor: blended, expectedConversions: expected, ...(expectedRange ? { expectedRange } : {}), confidence, unallocatedMinor, confidenceDays, platforms, pacing };
}

/** ADR 1305 P3 — a platform limit a split crosses. A what-if is a question, so the
 *  split is worked out as asked and the crossing is said, never silently clamped. */
export interface SplitLimitNote { platform: string; bound: 'min' | 'max'; limitMinor: number; allocationMinor: number }

/** ADR 1305 P3 — one split worked out on the plan's own model. */
export interface SplitResult {
  allocations: Array<{ platform: string; allocationMinor: number }>;
  totalMinor: number;
  expectedConversions: number;
  /** Against the plan's own expected conversions. */
  delta: number;
  /** At each platform's worst and best recorded week; absent when the plan has none. */
  range?: { low: number; high: number };
  limits: SplitLimitNote[];
  /** Platforms this split spends past 1.5× their highest recorded week. */
  beyondHistory: string[];
}

function evaluateSplit(plan: BudgetPlan, horizonDays: number, allocationOf: (p: PlatformPlan) => number): SplitResult {
  const shape = (p: PlatformPlan): ReturnsShape => ({ returns: p.returns, ...(p.marginalCpaMinor !== undefined ? { marginalCpaMinor: p.marginalCpaMinor } : {}), ...(p.highestWeekMinor !== undefined ? { highestWeekMinor: p.highestWeekMinor } : {}) });
  const rows = plan.platforms.map((p) => ({ p, a: allocationOf(p) }));
  const expected = rows.reduce((s, { p, a }) => s + conversionsAt(a, p.historicalCpaMinor, shape(p), horizonDays), 0);
  const ranged = plan.platforms.some((p) => p.cpaRangeMinor);
  const limits: SplitLimitNote[] = [];
  for (const { p, a } of rows) {
    if (p.limit?.maxMinor !== undefined && a > p.limit.maxMinor) limits.push({ platform: p.platform, bound: 'max', limitMinor: p.limit.maxMinor, allocationMinor: a });
    if (p.limit?.minMinor !== undefined && a < p.limit.minMinor) limits.push({ platform: p.platform, bound: 'min', limitMinor: p.limit.minMinor, allocationMinor: a });
  }
  return {
    allocations: rows.map(({ p, a }) => ({ platform: p.platform, allocationMinor: a })),
    totalMinor: rows.reduce((s, { a }) => s + a, 0),
    expectedConversions: expected,
    delta: expected - plan.expectedConversions,
    ...(ranged ? { range: {
      low: rows.reduce((s, { p, a }) => s + conversionsAt(a, p.cpaRangeMinor?.worst ?? p.historicalCpaMinor, shape(p), horizonDays), 0),
      high: rows.reduce((s, { p, a }) => s + conversionsAt(a, p.cpaRangeMinor?.best ?? p.historicalCpaMinor, shape(p), horizonDays), 0),
    } } : {}),
    limits,
    beyondHistory: rows.filter(({ p, a }) => p.highestWeekMinor !== undefined && p.highestWeekMinor > 0 && horizonDays > 0 && (a * 7) / horizonDays > BEYOND_HISTORY * p.highestWeekMinor).map(({ p }) => p.platform),
  };
}

/** Scenario modeling: shift a % of one platform's allocation to another and work the
 *  split out on the plan's own model (falling returns, ranges, limits; ADR 1305 P3). */
export function scenarioShift(plan: BudgetPlan, from: string, to: string, pct: number, horizonDays: number): SplitResult | null {
  const src = plan.platforms.find((p) => p.platform.toLowerCase() === from.toLowerCase());
  const dst = plan.platforms.find((p) => p.platform.toLowerCase() === to.toLowerCase());
  if (!src || !dst || src === dst || !Number.isFinite(pct) || pct <= 0 || pct > 1) return null;
  const moved = Math.round(src.allocationMinor * pct);
  return evaluateSplit(plan, horizonDays, (p) => (p === src ? p.allocationMinor - moved : p === dst ? p.allocationMinor + moved : p.allocationMinor));
}

/** ADR 1305 P3 — at most this many splits compared at once. */
export const MAX_COMPARED_SPLITS = 4;
export type SplitInputReason = 'malformed' | 'too_many_splits' | 'duplicate_platform' | 'platform_without_history';

/** ADR 1305 P3 — parse the splits to compare: each a list of `{platform, allocationMinor}`
 *  (whole, non-negative minor units) naming platforms the plan has history for. A
 *  platform a split leaves out gets nothing in it. */
export function parseSplits(v: unknown, plan: BudgetPlan): Array<Map<string, number>> {
  const bad = (reason: SplitInputReason, platform?: string): OpenwopError =>
    new OpenwopError('validation_error', `\`splits\` is invalid: ${reason}${platform ? ` (${platform})` : ''}.`, 400, { field: 'splits', reason, ...(platform ? { platform } : {}) });
  if (!Array.isArray(v) || v.length === 0) throw bad('malformed');
  if (v.length > MAX_COMPARED_SPLITS) throw bad('too_many_splits');
  const known = new Set(plan.platforms.map((p) => p.platform.toLowerCase()));
  return v.map((split) => {
    if (!Array.isArray(split) || split.length === 0) throw bad('malformed');
    const out = new Map<string, number>();
    for (const e of split) {
      const o = e as { platform?: unknown; allocationMinor?: unknown } | null;
      if (!o || typeof o !== 'object' || typeof o.platform !== 'string' || typeof o.allocationMinor !== 'number'
        || !Number.isSafeInteger(o.allocationMinor) || o.allocationMinor < 0) throw bad('malformed');
      const key = o.platform.toLowerCase();
      if (!known.has(key)) throw bad('platform_without_history', o.platform);
      if (out.has(key)) throw bad('duplicate_platform', o.platform);
      out.set(key, o.allocationMinor);
    }
    return out;
  });
}

/** ADR 1305 P3 — work several splits out side by side on the plan's own model. */
export function compareSplits(plan: BudgetPlan, horizonDays: number, splits: Array<Map<string, number>>): SplitResult[] {
  return splits.map((m) => evaluateSplit(plan, horizonDays, (p) => m.get(p.platform.toLowerCase()) ?? 0));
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
