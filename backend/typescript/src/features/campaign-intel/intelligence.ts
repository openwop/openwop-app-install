/**
 * Campaign intelligence engine (ADR 0160 Phase 1) — PURE budget optimizer +
 * forecaster over campaign performance records (ADR 0159). Deterministic,
 * unit-testable, replay-trivial; the LLM-scenario layer is the node's optional
 * enrichment (the ADR 0155 heuristic-in-service / AI-in-node seam).
 *
 * @see docs/adr/0160-campaign-studio-intelligence.md
 */

import type { CampaignPerformanceRecord } from '../campaign-connectors/types.js';
import { confidenceFromDays } from './budgetPlanner.js';

export interface BudgetReallocation {
  platform: string;
  currentSpend: number;
  suggestedSpend: number;
  changeAmount: number;
  changePercent: number;
  roas: number;
  reason: string;
}

export interface BudgetRecommendation {
  totalSpend: number;
  reallocations: BudgetReallocation[];
  projectedRoasGain: number;
  /** R2 CI-SP-3 — structured note the FE localizes+formats; `note` is the
   *  English prose mirror for older frontends. */
  noteCode?: 'concentrated' | 'shift' | 'not_enough_platforms';
  noteParams?: { shift: number; from: string; to: string };
  note: string;
}

const round2 = (n: number): number => Number(n.toFixed(2));

/**
 * Heuristic budget reallocation: rank platforms by ROAS, shift up to `maxShiftPct`
 * of total spend from below-median toward above-median ROAS, respecting a
 * `minSpendFloor` per platform. Advisory — uses ROAS as the marginal proxy with a
 * diminishing-returns dampener (the shift is capped, not all-in).
 */
export function optimizeBudget(
  records: CampaignPerformanceRecord[],
  opts: { maxShiftPct?: number; minSpendFloor?: number } = {},
): BudgetRecommendation {
  const maxShiftPct = opts.maxShiftPct ?? 0.2;
  const minSpendFloor = opts.minSpendFloor ?? 0;

  // Aggregate spend + revenue per platform.
  const byPlatform = new Map<string, { spend: number; revenue: number }>();
  for (const r of records) {
    // A platform that cannot report revenue (ADR 0907 D3 `null`) is left out
    // of the ROAS comparison rather than read as ROAS 0 and drained of budget.
    if (r.revenue === null) continue;
    const p = byPlatform.get(r.platform) ?? { spend: 0, revenue: 0 };
    p.spend += r.spend; p.revenue += r.revenue;
    byPlatform.set(r.platform, p);
  }
  const platforms = [...byPlatform.entries()].map(([platform, v]) => ({
    platform, spend: v.spend, revenue: v.revenue, roas: v.spend > 0 ? v.revenue / v.spend : 0,
  }));
  const totalSpend = platforms.reduce((s, p) => s + p.spend, 0);
  if (platforms.length < 2 || totalSpend <= 0) {
    return { totalSpend: round2(totalSpend), reallocations: [], projectedRoasGain: 0, noteCode: 'not_enough_platforms', note: 'Not enough platforms to reallocate.' };
  }

  const sorted = [...platforms].sort((a, b) => b.roas - a.roas);
  const best = sorted[0];
  const worst = sorted[sorted.length - 1];
  // Shift budget = min(maxShiftPct of total, worst's spend above the floor).
  const shift = Math.min(totalSpend * maxShiftPct, Math.max(0, worst.spend - minSpendFloor));

  const reallocations: BudgetReallocation[] = [];
  if (shift > 0 && best.roas > worst.roas) {
    reallocations.push({
      platform: worst.platform, currentSpend: round2(worst.spend), suggestedSpend: round2(worst.spend - shift),
      changeAmount: round2(-shift), changePercent: round2((-shift / worst.spend) * 100), roas: round2(worst.roas),
      reason: `Lowest ROAS (${round2(worst.roas)}×) — trim and reinvest.`,
    });
    reallocations.push({
      platform: best.platform, currentSpend: round2(best.spend), suggestedSpend: round2(best.spend + shift),
      changeAmount: round2(shift), changePercent: round2((shift / best.spend) * 100), roas: round2(best.roas),
      reason: `Highest ROAS (${round2(best.roas)}×) — scale into headroom.`,
    });
  }
  // Projected gain: the shifted spend earns at best ROAS instead of worst (capped).
  const projectedRoasGain = shift > 0 ? round2(shift * (best.roas - worst.roas)) : 0;
  return {
    totalSpend: round2(totalSpend),
    reallocations,
    projectedRoasGain,
    // R2 CI-SP-3 — the structured code+params are the real content; the FE
    // localizes and formats them under the mixed-currency rule. The prose
    // mirror stays for older frontends but no longer mints a `$` the org's own
    // figures were carefully un-labelled from (the round-1 fix's surviving
    // sibling: a EUR+GBP org read "Shift ~$1,234" one line above its unlabelled
    // table).
    noteCode: reallocations.length === 0 ? 'concentrated' as const : 'shift' as const,
    ...(reallocations.length > 0 ? { noteParams: { shift: round2(shift), from: worst.platform, to: best.platform } } : {}),
    note: reallocations.length === 0 ? 'Spend is already concentrated in the best-performing platform.' : `Shift ~${round2(shift)} from ${worst.platform} to ${best.platform}.`,
  };
}

/** ADR 1305 D4 — the closed list of assumptions a forecast or plan rests on; the UI
 *  translates each code, so a model or a person never reads free text here. */
export type AssumptionCode = 'recent_average' | 'no_seasonality' | 'budget_unchanged' | 'platform_reported_conversions' | 'too_little_history' | 'fatigue_detected';

export interface CampaignForecast {
  campaignName: string;
  platform: string;
  creativeFatigue: { detected: boolean; firstHalfCtr: number; secondHalfCtr: number; dropPercent: number };
  projection: { days: number; projectedSpend: number; projectedConversions: number };
  /** ADR 1305 D4 — the 10th to 90th percentile of this campaign's own rolling 7-day
   *  daily averages, times the horizon. Absent with under 14 days of history, or
   *  when no 7 consecutive calendar days were recorded (`too_little_history`). */
  range?: { spend: { low: number; high: number }; conversions: { low: number; high: number } };
  /** Distinct days of history the forecast read. */
  historyDays: number;
  assumptions: AssumptionCode[];
}

/** ADR 1305 D4 — under this many recorded days a forecast has no range. */
export const RANGE_MIN_DAYS = 14;
const DAY_MS = 86_400_000;

/** Nearest-rank percentile of an ascending list (p in 0..1). */
function percentile(sortedAsc: number[], p: number): number {
  const i = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(p * sortedAsc.length) - 1));
  return sortedAsc[i]!;
}

/**
 * ADR 1305 D4 — the range from the campaign's OWN rolling 7-day averages. A window
 * is 7 consecutive CALENDAR days that were all recorded: a missing day is not a
 * zero day, so a window across a gap is skipped rather than read as a slow week.
 */
export function forecastRange(
  days: ReadonlyArray<{ date: string; spend: number; conversions: number }>,
  horizonDays: number,
): CampaignForecast['range'] {
  if (days.length < RANGE_MIN_DAYS) return undefined;
  const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date));
  const t = sorted.map((d) => Date.parse(`${d.date}T00:00:00Z`));
  const spend: number[] = [];
  const conv: number[] = [];
  for (let i = 0; i + 7 <= sorted.length; i++) {
    if (t[i + 6]! - t[i]! !== 6 * DAY_MS) continue;
    const w = sorted.slice(i, i + 7);
    spend.push(w.reduce((a, d) => a + d.spend, 0) / 7);
    conv.push(w.reduce((a, d) => a + d.conversions, 0) / 7);
  }
  if (spend.length === 0) return undefined;
  spend.sort((a, b) => a - b); conv.sort((a, b) => a - b);
  return {
    spend: { low: round2(percentile(spend, 0.1) * horizonDays), high: round2(percentile(spend, 0.9) * horizonDays) },
    conversions: { low: round2(percentile(conv, 0.1) * horizonDays), high: round2(percentile(conv, 0.9) * horizonDays) },
  };
}

/**
 * Per-campaign forecast: creative-fatigue (second-half CTR mean vs first-half,
 * flagged when it drops >`fatigueThreshold`) + a linear outcome projection of the
 * daily spend/conversions run-rate over `horizonDays`.
 */
export function forecastCampaigns(
  records: CampaignPerformanceRecord[],
  opts: { fatigueThreshold?: number; horizonDays?: number } = {},
): CampaignForecast[] {
  const fatigueThreshold = opts.fatigueThreshold ?? 0.15;
  const horizonDays = opts.horizonDays ?? 30;

  const groups = new Map<string, CampaignPerformanceRecord[]>();
  for (const r of records) {
    const key = `${r.platform}\u0000${r.campaignName}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(r);
  }

  const out: CampaignForecast[] = [];
  for (const [key, recs] of groups) {
    const [platform, campaignName] = key.split('\u0000');
    // R2 CI-SP-6 — a record is one day of ONE AD-SET, and the group key drops
    // the ad-set: dividing by record count tripled `days` for a 3-ad-set
    // campaign and projected ⅓ of truth (pacing.ts counts distinct dates — the
    // two modules disagreed on what a "day" is). Aggregate per DATE first; CTR
    // is impression-weighted, not an unweighted mean of per-row ratios.
    const byDate = new Map<string, { date: string; spend: number; conversions: number; clicks: number; impressions: number }>();
    for (const r of recs) {
      const d = byDate.get(r.date) ?? { date: r.date, spend: 0, conversions: 0, clicks: 0, impressions: 0 };
      d.spend += r.spend; d.conversions += r.conversions ?? 0; d.clicks += r.clicks; d.impressions += r.impressions;
      byDate.set(r.date, d);
    }
    const sorted = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
    const mid = Math.floor(sorted.length / 2);
    const meanCtr = (arr: Array<{ clicks: number; impressions: number }>): number => {
      const impressions = arr.reduce((s, r) => s + r.impressions, 0);
      if (impressions === 0) return 0;
      return arr.reduce((s, r) => s + r.clicks, 0) / impressions;
    };
    const firstHalfCtr = meanCtr(sorted.slice(0, mid || 1));
    const secondHalfCtr = meanCtr(sorted.slice(mid));
    const dropPercent = firstHalfCtr > 0 ? (firstHalfCtr - secondHalfCtr) / firstHalfCtr : 0;

    const days = sorted.length || 1;
    const dailySpend = sorted.reduce((s, r) => s + r.spend, 0) / days;
    const dailyConv = sorted.reduce((s, r) => s + r.conversions, 0) / days;
    const detected = sorted.length >= 4 && dropPercent > fatigueThreshold;
    const range = forecastRange(sorted, horizonDays);
    const assumptions: AssumptionCode[] = ['recent_average', 'no_seasonality', 'budget_unchanged', 'platform_reported_conversions'];
    if (!range) assumptions.push('too_little_history');
    if (detected) assumptions.push('fatigue_detected');
    out.push({
      campaignName, platform,
      creativeFatigue: { detected, firstHalfCtr: round2(firstHalfCtr), secondHalfCtr: round2(secondHalfCtr), dropPercent: round2(dropPercent * 100) },
      projection: { days: horizonDays, projectedSpend: round2(dailySpend * horizonDays), projectedConversions: round2(dailyConv * horizonDays) },
      ...(range ? { range } : {}),
      historyDays: sorted.length,
      assumptions,
    });
  }
  return out;
}

// ── ADR 1305 D5 — advice per campaign, by rule, with evidence ───────────────

/** The volume every rule needs. Below it a campaign gets `not_enough_data`, never advice. */
export const ADVICE_MIN_DAYS = 14;
export const ADVICE_MIN_IMPRESSIONS = 1000;
/** `scale`: cost per conversion at least 20% under the benchmark. */
export const ADVICE_SCALE_BELOW = 0.8;
/** `reduce`: at least 30% over it. */
export const ADVICE_REDUCE_ABOVE = 1.3;
/** `pause`: spend of at least 3 benchmark conversions, and none. */
export const ADVICE_PAUSE_SPEND_TIMES = 3;
/** `retarget`: more than this many landing visits, and a lead rate under half the client's median. */
export const ADVICE_RETARGET_MIN_VISITS = 200;
export const ADVICE_RETARGET_RATE_SHARE = 0.5;

export type AdviceKind = 'scale' | 'reduce' | 'pause' | 'refresh' | 'retarget' | 'reallocate';
/** The closed list of reasons. The UI translates each; no model writes one. */
export type AdviceReason =
  | 'cpa_below_benchmark' | 'cpa_above_benchmark' | 'spend_without_conversions' | 'creative_fatigue'
  | 'landing_leads_low' | 'platform_pair' | 'not_enough_data' | 'scale_blocked_by_cap' | 'no_rule_met';
/** What acting on the advice opens. */
export type AdviceOpens = 'reallocation' | 'staged_pause' | 'create_step' | 'audience';
export interface AdviceEvidence {
  metric: 'days' | 'impressions' | 'spend_minor' | 'conversions' | 'cpa_minor' | 'ctr_drop_percent' | 'landing_visits' | 'lead_rate' | 'roas' | 'spend_cap';
  value: number;
  /** What the value was held against (the benchmark, a limit or the other platform). */
  compareTo: number | null;
  from: string;
  to: string;
  source: 'platform_records' | 'site_analytics' | 'spend_cap';
}
export interface CampaignAdvice {
  platform: string;
  campaignName: string;
  campaignId?: string;
  /** `null` with `not_enough_data`, `scale_blocked_by_cap` or `no_rule_met`. */
  advice: AdviceKind | null;
  reasonCode: AdviceReason;
  opens?: AdviceOpens;
  evidence: AdviceEvidence[];
  /** From the campaign's days of history, on the planner's thresholds. */
  confidence: 'high' | 'medium' | 'low';
  historyDays: number;
}
export interface AdviceContext {
  /** The client's target cost per conversion, minor units. Without one, the median of
   *  the client's campaigns that converted is the benchmark. */
  targetCpaMinor?: number;
  /** Spend caps at `near` or `breached`: the whole client's, or a campaign's. */
  capNear?: { client: boolean; campaignIds: ReadonlySet<string> };
  /** Site visits that landed with each campaign's links, and the leads among them. */
  landing?: ReadonlyMap<string, { visits: number; leads: number }>;
}
export interface AdviceReport {
  items: CampaignAdvice[];
  /** What CPA was held against: the client's target, the median, or nothing to compare. */
  benchmark: { kind: 'target' | 'median'; cpaMinor: number } | { kind: 'none' };
}

const medianOf = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/**
 * One item per campaign (platform + name). Each rule needs {@link ADVICE_MIN_DAYS} days
 * and {@link ADVICE_MIN_IMPRESSIONS} impressions; the first rule met wins, in the order
 * pause, refresh, reduce, scale, retarget, reallocate. Pure and deterministic: the
 * figures and the choice are the rule's, never a model's.
 */
export function recommendCampaigns(records: CampaignPerformanceRecord[], context: AdviceContext = {}): AdviceReport {
  interface Group { platform: string; campaignName: string; campaignIds: Set<string>; dates: Set<string>; spend: number; impressions: number; conversions: number; convKnown: boolean; from: string; to: string }
  const groups = new Map<string, Group>();
  for (const r of records) {
    const key = `${r.platform}\u0000${r.campaignName}`;
    const g = groups.get(key) ?? { platform: r.platform, campaignName: r.campaignName, campaignIds: new Set<string>(), dates: new Set<string>(), spend: 0, impressions: 0, conversions: 0, convKnown: false, from: r.date, to: r.date };
    if (r.campaignId) g.campaignIds.add(r.campaignId);
    g.dates.add(r.date);
    g.spend += r.spend;
    g.impressions += r.impressions;
    if (r.conversions !== null) { g.conversions += r.conversions; g.convKnown = true; }
    if (r.date < g.from) g.from = r.date;
    if (r.date > g.to) g.to = r.date;
    groups.set(key, g);
  }
  const all = [...groups.values()].sort((a, b) => a.platform.localeCompare(b.platform) || a.campaignName.localeCompare(b.campaignName));
  const eligible = (g: Group): boolean => g.dates.size >= ADVICE_MIN_DAYS && g.impressions >= ADVICE_MIN_IMPRESSIONS;
  const cpaOf = (g: Group): number | null => (g.convKnown && g.conversions > 0 ? Math.round((g.spend * 100) / g.conversions) : null);

  const median = medianOf(all.filter(eligible).map(cpaOf).filter((c): c is number => c !== null));
  const benchmark: AdviceReport['benchmark'] = context.targetCpaMinor !== undefined && context.targetCpaMinor > 0
    ? { kind: 'target', cpaMinor: Math.round(context.targetCpaMinor) }
    : median !== null ? { kind: 'median', cpaMinor: Math.round(median) } : { kind: 'none' };
  const bench = benchmark.kind === 'none' ? null : benchmark.cpaMinor;

  const fatigue = new Map(forecastCampaigns(records).map((f) => [`${f.platform}\u0000${f.campaignName}`, f.creativeFatigue] as const));
  const landing = context.landing ?? new Map<string, { visits: number; leads: number }>();
  const rateOf = (l: { visits: number; leads: number }): number => (l.visits > 0 ? l.leads / l.visits : 0);
  const medianRate = medianOf([...landing.values()].filter((l) => l.visits > ADVICE_RETARGET_MIN_VISITS).map(rateOf));
  const pair = optimizeBudget(records).reallocations;
  const pairFrom = pair.find((x) => x.changeAmount < 0);
  const pairTo = pair.find((x) => x.changeAmount > 0);

  return {
    benchmark,
    items: all.map((g): CampaignAdvice => {
      const ev = (metric: AdviceEvidence['metric'], value: number, compareTo: number | null, source: AdviceEvidence['source'] = 'platform_records'): AdviceEvidence =>
        ({ metric, value, compareTo, from: g.from, to: g.to, source });
      const campaignId = g.campaignIds.size === 1 ? [...g.campaignIds][0]! : undefined;
      const base = { platform: g.platform, campaignName: g.campaignName, ...(campaignId ? { campaignId } : {}), confidence: confidenceFromDays(g.dates.size), historyDays: g.dates.size };
      const volume = [ev('days', g.dates.size, ADVICE_MIN_DAYS), ev('impressions', g.impressions, ADVICE_MIN_IMPRESSIONS)];
      if (!eligible(g)) return { ...base, advice: null, reasonCode: 'not_enough_data', evidence: volume };
      const spendMinor = Math.round(g.spend * 100);
      const cpa = cpaOf(g);
      const fat = fatigue.get(`${g.platform}\u0000${g.campaignName}`);

      if (bench !== null && g.convKnown && g.conversions === 0 && spendMinor >= ADVICE_PAUSE_SPEND_TIMES * bench) {
        return { ...base, advice: 'pause', reasonCode: 'spend_without_conversions', opens: 'staged_pause',
          evidence: [ev('spend_minor', spendMinor, ADVICE_PAUSE_SPEND_TIMES * bench), ev('conversions', 0, null), ...volume] };
      }
      if (fat?.detected) {
        return { ...base, advice: 'refresh', reasonCode: 'creative_fatigue', opens: 'create_step', evidence: [ev('ctr_drop_percent', fat.dropPercent, null), ...volume] };
      }
      if (bench !== null && cpa !== null && cpa >= ADVICE_REDUCE_ABOVE * bench) {
        return { ...base, advice: 'reduce', reasonCode: 'cpa_above_benchmark', opens: 'reallocation', evidence: [ev('cpa_minor', cpa, bench), ev('conversions', g.conversions, null), ...volume] };
      }
      if (bench !== null && cpa !== null && cpa <= ADVICE_SCALE_BELOW * bench) {
        const capped = context.capNear && (context.capNear.client || (campaignId !== undefined && context.capNear.campaignIds.has(campaignId)));
        if (capped) return { ...base, advice: null, reasonCode: 'scale_blocked_by_cap', evidence: [ev('cpa_minor', cpa, bench), ev('spend_cap', 1, null, 'spend_cap'), ...volume] };
        return { ...base, advice: 'scale', reasonCode: 'cpa_below_benchmark', opens: 'reallocation', evidence: [ev('cpa_minor', cpa, bench), ev('conversions', g.conversions, null), ...volume] };
      }
      const land = campaignId !== undefined ? landing.get(campaignId) : undefined;
      if (land && medianRate !== null && land.visits > ADVICE_RETARGET_MIN_VISITS && rateOf(land) < ADVICE_RETARGET_RATE_SHARE * medianRate) {
        return { ...base, advice: 'retarget', reasonCode: 'landing_leads_low', opens: 'audience',
          evidence: [ev('landing_visits', land.visits, ADVICE_RETARGET_MIN_VISITS, 'site_analytics'), ev('lead_rate', round2(rateOf(land) * 100), round2(medianRate * 100), 'site_analytics'), ...volume] };
      }
      if (pairFrom && pairTo && pairFrom.platform === g.platform) {
        return { ...base, advice: 'reallocate', reasonCode: 'platform_pair', opens: 'reallocation', evidence: [ev('roas', pairFrom.roas, pairTo.roas), ...volume] };
      }
      return { ...base, advice: null, reasonCode: 'no_rule_met', evidence: [...(cpa !== null ? [ev('cpa_minor', cpa, bench)] : []), ...volume] };
    }),
  };
}
