/**
 * ADR 0357 — goal budgeting, anomalies, presets, breaker. Pins:
 *  - planBudget: no-history infeasible; efficiency-weighted allocation favors
 *    the cheaper-CPA platform; verdict banding; pacing sums to the budget;
 *    scenarioShift recomputes deterministically;
 *  - detectAnomalies: |z|≥3 spike detection; zero-conversion days are
 *    excluded from the CPA series. HONEST CEILING (INTEL-ANOM-MINN): the
 *    MIN_POINTS=7 guard is unobservable — under population σ the largest
 *    |z| in n points is √(n−1) (Samuelson), so n ≤ 9 can never reach 3;
 *    no test can witness it, so none claims to;
 *  - funnel + top/bottom (min-spend guard);
 *  - CSV preset pins exact platform headers over autodetect;
 *  - the circuit breaker opens after 5 failures, half-opens after cooldown,
 *    success closes it, a FAILED probe re-opens it (fresh cooldown), and
 *    half-open admits exactly one probe at a time.
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { planBudget, parseBudgetLimits, scenarioShift, parseSplits, compareSplits, detectAnomalies, funnelByPlatform, topBottomPerformers } from '../src/features/campaign-intel/budgetPlanner.js';
import { OpenwopError } from '../src/types.js';
import { mappingWithPreset, parseCsv } from '../src/features/campaign-connectors/csvImport.js';
import { reportConnectionFailure, reportConnectionSuccess, circuitStatus, __resetCircuitBreakers } from '../src/features/connections/connectionsService.js';
import type { AdPlatform, CampaignPerformanceRecord } from '../src/features/campaign-connectors/types.js';

afterEach(() => { __resetCircuitBreakers(); vi.useRealTimers(); });

it('retains full campaign names containing separators in performer and anomaly results', () => {
  // Campaign names are user content: decoding a group key must not truncate it.
  const rows = Array.from({ length: 11 }, (_, i) => rec('google', `2026-06-${String(i + 1).padStart(2, '0')}`, {
    campaignName: 'Launch::EU::Q4', spend: i === 10 ? 1000 : 1,
  }));
  expect(topBottomPerformers(rows).top[0]?.campaignName).toBe('Launch::EU::Q4');
  const anomalies = detectAnomalies(rows);
  expect(anomalies.length).toBeGreaterThan(0);
  expect(anomalies.every((a) => a.campaignName === 'Launch::EU::Q4')).toBe(true);
});

function rec(platform: AdPlatform, date: string, over: Partial<CampaignPerformanceRecord> = {}): CampaignPerformanceRecord {
  return {
    id: `${platform}:${date}`, tenantId: 't', orgId: 'o', platform,
    campaignName: 'Camp', adSet: 'A', date, spend: 100, impressions: 10_000, clicks: 200, conversions: 10, revenue: 500,
    ctr: 0.02, cpc: 0.5, cvr: 0.05, cpa: 10, roas: 5, source: 'csv',
    ...over,
  } as CampaignPerformanceRecord;
}

describe('planBudget (P1)', () => {
  it('refuses same-platform and non-finite scenario shifts instead of reporting lost conversions', () => {
    // A shift must transfer allocation between two different platforms. The
    // same row used as source and destination previously lost the source share.
    const plan = planBudget([rec('google', '2026-06-01'), rec('meta', '2026-06-01')], {
      totalBudgetMinor: 20_000, targetConversions: 20, horizonDays: 7,
    });
    expect(scenarioShift(plan, 'google', 'google', 0.2, 7)).toBeNull();
    expect(scenarioShift(plan, 'GOOGLE', 'google', 0.2, 7)).toBeNull();
    expect(scenarioShift(plan, 'google', 'meta', Number.NaN, 7)).toBeNull();
    expect(scenarioShift(plan, 'google', 'meta', Number.POSITIVE_INFINITY, 7)).toBeNull();
    expect(scenarioShift(plan, 'google', 'meta', 0.2, 7)).toEqual({
      allocations: [{ platform: 'google', allocationMinor: 8_000 }, { platform: 'meta', allocationMinor: 12_000 }],
      totalMinor: 20_000, expectedConversions: 20, delta: 0, limits: [], beyondHistory: [],
    });
  });

  it('no history → infeasible with a note (structured noteCode + English mirror)', () => {
    const p = planBudget([], { totalBudgetMinor: 50_000_00, targetConversions: 500, horizonDays: 90 });
    expect(p.verdict).toBe('infeasible');
    // CS-UX-16/POLISH-1: the note is machine-readable so UIs localize it…
    expect(p.noteCode).toBe('no_history');
    // …while the English prose stays for API back-compat.
    expect(p.note).toContain('No conversion history');
  });

  it('allocates by inverse CPA, bands the verdict, paces to the total', () => {
    const records = [
      // google: $100 → 10 conv (CPA $10); meta: $100 → 2 conv (CPA $50)
      ...Array.from({ length: 10 }, (_, i) => rec('google', `2026-06-${String(i + 1).padStart(2, '0')}`, { spend: 10, conversions: 1 })),
      ...Array.from({ length: 10 }, (_, i) => rec('meta', `2026-06-${String(i + 1).padStart(2, '0')}`, { spend: 10, conversions: 0.2 })),
    ];
    const p = planBudget(records, { totalBudgetMinor: 100_000, targetConversions: 50, horizonDays: 28 });
    const google = p.platforms.find((x) => x.platform === 'google')!;
    const meta = p.platforms.find((x) => x.platform === 'meta')!;
    // CPA google 1000 minor, meta 5000 → weights 5:1 → 83333.3 / 16666.7,
    // largest remainder gives meta the residual unit.
    expect(google.allocationMinor).toBe(83_333); // cheaper CPA gets more
    expect(meta.allocationMinor).toBe(16_667);
    expect(p.expectedConversions).toBe(86); // floor(83333/1000) + floor(16667/5000)
    expect(p.pacing.reduce((s, w) => s + w.budgetMinor, 0)).toBe(100_000); // pacing sums exactly
    expect(p.pacing.reduce((s, w) => s + w.expectedConversions, 0)).toBe(p.expectedConversions); // weekly conv. shares sum exactly
    expect(p.noteCode).toBeUndefined(); // a plannable goal carries no note
    // Verdict bands on expected/target: 86/50 ≥ 1 feasible; 86/100 = .86 stretch; 86/200 = .43 infeasible.
    expect(p.verdict).toBe('feasible');
    expect(planBudget(records, { totalBudgetMinor: 100_000, targetConversions: 100, horizonDays: 28 }).verdict).toBe('stretch');
    expect(planBudget(records, { totalBudgetMinor: 100_000, targetConversions: 200, horizonDays: 28 }).verdict).toBe('infeasible');

    // Move 50% of meta (8334) to google: floor(91667/1000) + floor(8333/5000) = 92.
    const sc = scenarioShift(p, 'meta', 'google', 0.5, 28);
    expect([sc?.expectedConversions, sc?.delta, sc?.totalMinor]).toEqual([92, 6, 100_000]);
  });

  it('allocations sum EXACTLY to the budget — incl. 101 across two equal CPAs (largest remainder)', () => {
    // Two platforms with IDENTICAL CPA: 101 minor units → 50.5 each; naive
    // per-platform rounding produced 51 + 51 = 102 (over-allocation).
    const equal = [
      ...Array.from({ length: 8 }, (_, i) => rec('google', `2026-06-0${i + 1}`, { spend: 10, conversions: 1 })),
      ...Array.from({ length: 8 }, (_, i) => rec('meta', `2026-06-0${i + 1}`, { spend: 10, conversions: 1 })),
    ];
    const p = planBudget(equal, { totalBudgetMinor: 101, targetConversions: 1, horizonDays: 7 });
    expect(p.platforms.reduce((s, x) => s + x.allocationMinor, 0)).toBe(101);

    // Uneven three-way split still sums exactly.
    const uneven = [
      ...Array.from({ length: 8 }, (_, i) => rec('google', `2026-06-0${i + 1}`, { spend: 10, conversions: 1 })),
      ...Array.from({ length: 8 }, (_, i) => rec('meta', `2026-06-0${i + 1}`, { spend: 30, conversions: 1 })),
      ...Array.from({ length: 8 }, (_, i) => rec('tiktok', `2026-06-0${i + 1}`, { spend: 70, conversions: 1 })),
    ];
    const q = planBudget(uneven, { totalBudgetMinor: 99_999, targetConversions: 100, horizonDays: 30 });
    expect(q.platforms.reduce((s, x) => s + x.allocationMinor, 0)).toBe(99_999);
  });
});

// Campaign Studio INT-04 — a likely range, and confidence that does not add days
// across platforms. Sabotage (run, each red): days summed across platforms; an
// unweighted mean of days; the range built from a short last week or from one
// week; best and worst swapped; the whole-history CPA left outside its range; a
// range claimed with no platform that has two weeks; zero-conversion weeks counted.
describe('planBudget range and confidence (INT-04)', () => {
  const days = (platform: AdPlatform, from: number, n: number, over: Partial<CampaignPerformanceRecord>) =>
    Array.from({ length: n }, (_, i) => rec(platform, `2026-${String(Math.floor((from + i - 1) / 28) + 3).padStart(2, '0')}-${String(((from + i - 1) % 28) + 1).padStart(2, '0')}`, over));
  const GOAL = { totalBudgetMinor: 100_000, targetConversions: 50, horizonDays: 28 };

  it('confidence rests on each platform\'s own days, weighted by budget — never the sum', () => {
    // Three platforms, 20 days each, equal CPA: 60 days if added, 20 if not.
    const thin = (['google', 'meta', 'linkedin'] as AdPlatform[]).flatMap((pf) => days(pf, 1, 20, {}));
    const p = planBudget(thin, GOAL);
    expect([p.confidenceDays, p.confidence]).toEqual([20, 'low']);
    // One deep, cheap platform takes most of the budget; a thin, dear one takes little.
    const mixed = [...days('google', 1, 70, { spend: 10, conversions: 1 }), ...days('meta', 1, 7, { spend: 90, conversions: 1 })];
    // A budget inside both platforms' history (ADR 1305 D2 lowers a plan that spends
    // past it; that has its own case below).
    const q = planBudget(mixed, { ...GOAL, totalBudgetMinor: 20_000 });
    // Weights 9:1 → google 18,000 × 70 days + meta 2,000 × 7 days = 63.7 → 64.
    expect(q.platforms.map((x) => [x.platform, x.allocationMinor, x.dataPoints])).toEqual([['google', 18_000, 70], ['meta', 2_000, 7]]);
    expect([q.confidenceDays, q.confidence]).toEqual([64, 'high']);
    // The bands themselves: 21 and 60 days.
    expect(planBudget(days('google', 1, 21, {}), GOAL).confidence).toBe('medium');
    expect(planBudget(days('google', 1, 59, {}), GOAL).confidence).toBe('medium');
    expect(planBudget(days('google', 1, 60, {}), GOAL).confidence).toBe('high');
    expect(planBudget([], GOAL).confidenceDays).toBe(0);
  });

  it('the range is the same split at each platform\'s worst and best full week', () => {
    // Week 1: $10 a conversion. Week 2: $20. Then two stray days at $5, which are not a week.
    const g = [...days('google', 1, 7, { spend: 10, conversions: 1 }), ...days('google', 8, 7, { spend: 20, conversions: 1 }), ...days('google', 15, 2, { spend: 5, conversions: 1 })];
    const p = planBudget(g, GOAL);
    // Whole history: $220 / 16 = $13.75.
    expect(p.platforms[0]).toMatchObject({ historicalCpaMinor: 1375, cpaRangeMinor: { best: 1000, worst: 2000 } });
    expect(p.expectedConversions).toBe(72);            // floor(100,000 / 1,375)
    expect(p.expectedRange).toEqual({ low: 50, high: 100 });
    expect(p.verdict).toBe('feasible');                 // the verdict stays on the whole-history figure
    // Two campaigns on one platform share each day: the day is their sum, so the
    // same money and results split across two campaigns give the same range.
    const split = g.flatMap((r) => [{ ...r, campaignName: 'One', spend: r.spend * 0.75, conversions: 0.5 }, { ...r, campaignName: 'Two', spend: r.spend * 0.25, conversions: 0.5 }]);
    const viaTwo = planBudget(split, GOAL);
    expect(viaTwo.platforms[0]).toMatchObject({ historicalCpaMinor: 1375, cpaRangeMinor: { best: 1000, worst: 2000 }, dataPoints: 16 });
    expect(viaTwo.expectedRange).toEqual({ low: 50, high: 100 });
  });

  it('no range from under two full weeks, from weeks with no conversion, or from one steady week twice over', () => {
    expect(planBudget(days('google', 1, 13, {}), GOAL).expectedRange).toBeUndefined();
    expect(planBudget(days('google', 1, 13, {}), GOAL).platforms[0]!.cpaRangeMinor).toBeUndefined();
    // Fourteen days, but the second week converted nothing: one usable week.
    const dry = [...days('google', 1, 7, { spend: 10, conversions: 1 }), ...days('google', 8, 7, { spend: 10, conversions: 0 })];
    expect(planBudget(dry, GOAL).expectedRange).toBeUndefined();
    // Two identical weeks: a range of one point, said as such.
    expect(planBudget(days('google', 1, 14, { spend: 10, conversions: 1 }), GOAL).expectedRange).toEqual({ low: 100, high: 100 });
  });

  it('a platform with no range counts at its own figure, and the whole-history figure never sits outside the range', () => {
    const g = [...days('google', 1, 7, { spend: 10, conversions: 1 }), ...days('google', 8, 7, { spend: 20, conversions: 1 })];
    const p = planBudget([...g, ...days('meta', 1, 5, { spend: 15, conversions: 1 })], GOAL);
    const [google, meta] = [p.platforms.find((x) => x.platform === 'google')!, p.platforms.find((x) => x.platform === 'meta')!];
    expect(meta.cpaRangeMinor).toBeUndefined();
    const metaAt = Math.floor(meta.allocationMinor / meta.historicalCpaMinor);
    expect(p.expectedRange).toEqual({ low: Math.floor(google.allocationMinor / 2000) + metaAt, high: Math.floor(google.allocationMinor / 1000) + metaAt });
    expect(p.expectedRange!.low).toBeLessThanOrEqual(p.expectedConversions);
    expect(p.expectedRange!.high).toBeGreaterThanOrEqual(p.expectedConversions);
    // Two cheap weeks, then six dear stray days: the whole-history cost ($27.50) is
    // above both weeks ($10, $12), so the range widens to hold it.
    const skew = [...days('google', 1, 7, { spend: 10, conversions: 1 }), ...days('google', 8, 7, { spend: 12, conversions: 1 }), ...days('google', 15, 6, { spend: 66, conversions: 1 })];
    const s2 = planBudget(skew, GOAL);
    expect(s2.platforms[0]).toMatchObject({ historicalCpaMinor: 2750, cpaRangeMinor: { best: 1000, worst: 2750 } });
    expect(s2.expectedRange).toEqual({ low: s2.expectedConversions, high: 100 });
  });
});

// ADR 1305 D1 (INT-03) — platform limits are inputs to the one planner.
describe('planBudget limits (ADR 1305 D1)', () => {
  const day = (i: number): string => `2026-${String(Math.floor(i / 28) + 3).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`;
  const hist = (platform: AdPlatform, spend: number, conversions: number, n = 14) => Array.from({ length: n }, (_, i) => rec(platform, day(i), { spend, conversions }));
  // google costs 10 a conversion, meta 90: weights 9:1.
  const two = [...hist('google', 10, 1), ...hist('meta', 90, 1)];
  const GOAL = { totalBudgetMinor: 100_000, targetConversions: 50, horizonDays: 28 };
  const reason = (fn: () => unknown): unknown => { try { fn(); return 'no error'; } catch (e) { return e instanceof OpenwopError ? [e.httpStatus, e.details?.reason, e.details?.limitsReason, e.details?.platform] : e; } };
  const alloc = (p: ReturnType<typeof planBudget>) => p.platforms.map((x) => [x.platform, x.allocationMinor]);

  it('a maximum holds and the rest is split again; a minimum is funded first; the sum is exact', () => {
    expect(alloc(planBudget(two, GOAL))).toEqual([['google', 90_000], ['meta', 10_000]]);
    const capped = planBudget(two, { ...GOAL, limits: [{ platform: 'Google', maxMinor: 50_000 }] });
    expect(alloc(capped)).toEqual([['google', 50_000], ['meta', 50_000]]);
    expect(capped.platforms[0]!.limit).toEqual({ maxMinor: 50_000, atMin: false, atMax: true });
    expect(capped.unallocatedMinor).toBe(0);
    // meta's 30,000 first, then 9:1 of the other 70,000.
    const floored = planBudget(two, { ...GOAL, limits: [{ platform: 'meta', minMinor: 30_000 }] });
    expect(alloc(floored)).toEqual([['google', 63_000], ['meta', 37_000]]);
    // Odd totals still sum exactly, and no remainder lifts a platform past its maximum.
    const odd = planBudget([...hist('google', 10, 1), ...hist('meta', 10, 1)], { ...GOAL, totalBudgetMinor: 101, limits: [{ platform: 'google', maxMinor: 30 }] });
    expect(alloc(odd)).toEqual([['google', 30], ['meta', 71]]);
  });

  it('money the maximums leave over is shown, never spent past a limit, and pacing spends only what is allocated', () => {
    const p = planBudget(two, { ...GOAL, limits: [{ platform: 'google', maxMinor: 20_000 }, { platform: 'meta', minMinor: 5_000, maxMinor: 10_000 }] });
    expect(alloc(p)).toEqual([['google', 20_000], ['meta', 10_000]]);
    expect(p.unallocatedMinor).toBe(70_000);
    expect(p.platforms[1]!.limit).toEqual({ minMinor: 5_000, maxMinor: 10_000, atMin: false, atMax: true });
    expect(p.pacing.reduce((s, w) => s + w.budgetMinor, 0)).toBe(30_000);
    expect(planBudget(two, GOAL).unallocatedMinor).toBe(0);
  });

  it('a limit set it cannot honour is a typed 400 naming the platform, from the one parser or the planner', () => {
    expect(reason(() => planBudget(two, { ...GOAL, limits: [{ platform: 'google', minMinor: 60_000 }, { platform: 'meta', minMinor: 50_000 }] })))
      .toEqual([400, 'budget_limits_invalid', 'mins_above_total', undefined]);
    expect(reason(() => planBudget(two, { ...GOAL, limits: [{ platform: 'tiktok', maxMinor: 1 }] })))
      .toEqual([400, 'budget_limits_invalid', 'platform_without_history', 'tiktok']);
    expect(reason(() => parseBudgetLimits([{ platform: 'meta', minMinor: 10, maxMinor: 5 }]))).toEqual([400, 'budget_limits_invalid', 'min_above_max', 'meta']);
    expect(reason(() => parseBudgetLimits([{ platform: 'meta', maxMinor: 5 }, { platform: 'META', minMinor: 1 }]))).toEqual([400, 'budget_limits_invalid', 'duplicate_platform', 'META']);
    const malformed: Array<[unknown, string | undefined]> = [
      [[{ platform: 'meta', maxMinor: -1 }], 'meta'], [[{ platform: 'meta', maxMinor: 1.5 }], 'meta'], [[{ platform: 'meta', maxMinor: '5' }], 'meta'],
      [[{ platform: 'meta' }], 'meta'], [[{ maxMinor: 5 }], undefined], ['x', undefined],
      [Array.from({ length: 21 }, (_, i) => ({ platform: `p${i}`, maxMinor: 1 })), undefined],
    ];
    for (const [bad, platform] of malformed) {
      expect(reason(() => parseBudgetLimits(bad)), JSON.stringify(bad).slice(0, 60)).toEqual([400, 'budget_limits_invalid', 'malformed', platform]);
    }
    expect(parseBudgetLimits(undefined)).toBeUndefined();
    expect(parseBudgetLimits([{ platform: ' meta ', maxMinor: 0 }])).toEqual([{ platform: 'meta', maxMinor: 0 }]);
  });
});

// ADR 1305 P3 (INT-05) — splits compared side by side on the plan's own model: each
// with a range, its change against the plan, and any limit it crosses said.
describe('split comparison (ADR 1305 P3)', () => {
  const day = (i: number): string => `2026-${String(Math.floor(i / 28) + 3).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`;
  // google: a $10 week then a $20 week ($15 overall); meta: $50 throughout.
  const g = Array.from({ length: 14 }, (_, i) => rec('google', day(i), { spend: i < 7 ? 10 : 20, conversions: 1 }));
  const m = Array.from({ length: 14 }, (_, i) => rec('meta', day(i), { spend: 50, conversions: 1 }));
  const GOAL = { totalBudgetMinor: 100_000, targetConversions: 50, horizonDays: 28 };
  const reason = (fn: () => unknown): unknown => { try { fn(); return 'no error'; } catch (e) { return e instanceof OpenwopError ? [e.httpStatus, e.details?.field, e.details?.reason, e.details?.platform] : e; } };

  it('two splits compare with ranges, the change against the plan, the limit crossed and spend past history', () => {
    const plan = planBudget([...g, ...m], { ...GOAL, limits: [{ platform: 'google', maxMinor: 60_000 }] });
    expect(plan.expectedConversions).toBe(48); // google 60,000 / 1,500 = 40, meta 40,000 / 5,000 = 8
    const [all, half] = compareSplits(plan, 28, parseSplits([[{ platform: 'Google', allocationMinor: 100_000 }], [{ platform: 'google', allocationMinor: 50_000 }, { platform: 'meta', allocationMinor: 50_000 }]], plan));
    expect(all).toEqual({
      allocations: [{ platform: 'google', allocationMinor: 100_000 }, { platform: 'meta', allocationMinor: 0 }],
      totalMinor: 100_000, expectedConversions: 66, delta: 18,
      range: { low: 50, high: 100 },
      limits: [{ platform: 'google', bound: 'max', limitMinor: 60_000, allocationMinor: 100_000 }],
      // 25,000 a week against a highest week of 14,000: past 1.5×.
      beyondHistory: ['google'],
    });
    expect(half).toEqual({
      allocations: [{ platform: 'google', allocationMinor: 50_000 }, { platform: 'meta', allocationMinor: 50_000 }],
      totalMinor: 100_000, expectedConversions: 43, delta: -5,
      range: { low: 35, high: 60 }, limits: [], beyondHistory: [],
    });
    // The what-if shift is the same model: 20% of google's 60,000 to meta.
    expect(scenarioShift(plan, 'google', 'meta', 0.2, 28)).toEqual({
      allocations: [{ platform: 'google', allocationMinor: 48_000 }, { platform: 'meta', allocationMinor: 52_000 }],
      totalMinor: 100_000, expectedConversions: 42, delta: -6, range: { low: 34, high: 58 }, limits: [], beyondHistory: [],
    });
    // A minimum crossed is said too.
    const floored = planBudget([...g, ...m], { ...GOAL, limits: [{ platform: 'meta', minMinor: 30_000 }] });
    expect(scenarioShift(floored, 'meta', 'google', 0.5, 28)?.limits).toEqual([{ platform: 'meta', bound: 'min', limitMinor: 30_000, allocationMinor: floored.platforms[1]!.allocationMinor - Math.round(floored.platforms[1]!.allocationMinor * 0.5) }]);
  });

  it('splits it cannot read are a typed 400 naming the reason', () => {
    const plan = planBudget([...g, ...m], GOAL);
    const ok = { platform: 'google', allocationMinor: 1 };
    expect(reason(() => parseSplits(Array.from({ length: 5 }, () => [ok]), plan))).toEqual([400, 'splits', 'too_many_splits', undefined]);
    expect(reason(() => parseSplits([[{ platform: 'tiktok', allocationMinor: 1 }]], plan))).toEqual([400, 'splits', 'platform_without_history', 'tiktok']);
    expect(reason(() => parseSplits([[ok, { platform: 'GOOGLE', allocationMinor: 2 }]], plan))).toEqual([400, 'splits', 'duplicate_platform', 'GOOGLE']);
    for (const bad of [[], [[]], 'x', [[{ platform: 'google', allocationMinor: -1 }]], [[{ platform: 'google', allocationMinor: 1.5 }]], [[{ platform: 'google' }]], [ok]]) {
      expect(reason(() => parseSplits(bad, plan)), JSON.stringify(bad)).toEqual([400, 'splits', 'malformed', undefined]);
    }
  });
});

// ADR 1305 D2 (INT-03) — falling returns are measured from the platform's own
// weeks, or said to be unmeasured; never a guessed curve.
describe('planBudget falling returns (ADR 1305 D2)', () => {
  const day = (i: number): string => `2026-${String(Math.floor(i / 28) + 3).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`;
  /** Full weeks, each seven days: `[spendPerDay, conversionsOverTheWeek]`. */
  const weeks = (platform: AdPlatform, spec: Array<[number, number]>) => spec.flatMap(([spend, conv], w) =>
    Array.from({ length: 7 }, (_, d) => rec(platform, day(w * 7 + d), { spend, conversions: Math.floor(conv / 7) + (d < conv % 7 ? 1 : 0) })));
  const LOW: [number, number] = [10, 7]; // 70 a week for 7 conversions
  const HIGH: [number, number] = [20, 10]; // 140 a week for 10
  const eight = weeks('google', [LOW, LOW, LOW, LOW, HIGH, HIGH, HIGH, HIGH]);

  it('measured: spend past the highest week buys conversions at the marginal cost, and a split past 1.5× it is less sure', () => {
    const p = planBudget(eight, { totalBudgetMinor: 100_000, targetConversions: 50, horizonDays: 28 });
    const g = p.platforms[0]!;
    // Average 840 / 68 = 12.35; marginal (140 − 70) / (10 − 7) = 23.33; highest week 140.
    expect([g.returns, g.historicalCpaMinor, g.marginalCpaMinor, g.highestWeekMinor]).toEqual(['measured', 1235, 2333, 14_000]);
    // 56,000 (four highest weeks) at 1235 = 45.3, the other 44,000 at 2333 = 18.9 → 64, not the flat 80.
    expect(g.expectedConversions).toBe(64);
    expect([g.beyondHistory, g.confidence, p.confidence]).toEqual([true, 'low', 'low']); // 56 days → medium, lowered
    // ADR 1305 P3 — a compared split uses the same curve: 64, not the flat 80.
    expect(compareSplits(p, 28, parseSplits([[{ platform: 'google', allocationMinor: 100_000 }]], p))[0]!.expectedConversions).toBe(64);
    const inside = planBudget(eight, { totalBudgetMinor: 40_000, targetConversions: 10, horizonDays: 28 });
    expect([inside.platforms[0]!.expectedConversions, inside.platforms[0]!.beyondHistory, inside.confidence]).toEqual([32, false, 'medium']);
  });

  it('not measured with under 8 full weeks or without a 1.3× step: today\'s average throughout, no curve', () => {
    for (const recs of [weeks('google', [LOW, LOW, LOW, HIGH, HIGH, HIGH, HIGH]), weeks('google', [LOW, LOW, LOW, LOW, [12, 8], [12, 8], [12, 8], [12, 8]])]) {
      const g = planBudget(recs, { totalBudgetMinor: 100_000, targetConversions: 50, horizonDays: 28 }).platforms[0]!;
      expect(g.returns).toBe('not_measured');
      expect(g.marginalCpaMinor).toBeUndefined();
      expect(g.expectedConversions).toBe(Math.floor(100_000 / g.historicalCpaMinor));
    }
  });

  it('extra spend that bought nothing buys nothing; a marginal cost is never cheaper than the average', () => {
    const flat = planBudget(weeks('google', [LOW, LOW, LOW, LOW, [20, 7], [20, 7], [20, 7], [20, 7]]), { totalBudgetMinor: 100_000, targetConversions: 50, horizonDays: 28 }).platforms[0]!;
    expect([flat.returns, flat.marginalCpaMinor]).toEqual(['measured', null]);
    // Only the 56,000 up to the highest weeks' rate counts: 56,000 / 1500 = 37.
    expect([flat.historicalCpaMinor, flat.expectedConversions]).toEqual([1500, 37]);
    const steep = planBudget(weeks('google', [LOW, LOW, LOW, LOW, [20, 30], [20, 30], [20, 30], [20, 30]]), { totalBudgetMinor: 100_000, targetConversions: 50, horizonDays: 28 }).platforms[0]!;
    expect(steep.marginalCpaMinor).toBe(steep.historicalCpaMinor);
  });
});

describe('planBudget weekly pacing — partial last week (CC-PERF-1)', () => {
  // Live 2026-11-11 (build a1d1dccb7): 1500 over 30 days paced 5 × 300, so
  // the 2-day week 5 got a full 7-day week's money. Pacing is now ∝ days in
  // each bucket (7,7,7,7,2), integer minor units, each column summing exactly,
  // remainders to the EARLIEST weeks (the FU-DATA-5 rule, unchanged).
  // One platform, CPA 10 minor (spend 10 / 1 conv per day) → expected = floor(total / 10).
  const oneCpa = Array.from({ length: 8 }, (_, i) => rec('google', `2026-06-0${i + 1}`, { spend: 0.1, conversions: 1 }));
  const col = (p: ReturnType<typeof planBudget>, k: 'budgetMinor' | 'expectedConversions') => p.pacing.map((w) => w[k]);

  it('30 days: the 2-day week gets 2/7 of a full week (live repro)', () => {
    const p = planBudget(oneCpa, { totalBudgetMinor: 1500, targetConversions: 10, horizonDays: 30 });
    expect(p.pacing.map((w) => w.week)).toEqual([1, 2, 3, 4, 5]);
    expect(col(p, 'budgetMinor')).toEqual([350, 350, 350, 350, 100]);
    // expected = floor(1500 / 10) = 150 → 35 per full week, 10 for 2 days.
    expect(p.expectedConversions).toBe(150);
    expect(col(p, 'expectedConversions')).toEqual([35, 35, 35, 35, 10]);
  });

  it('odd total over 30 days: sums exact, remainders to the earliest weeks', () => {
    const p = planBudget(oneCpa, { totalBudgetMinor: 1001, targetConversions: 10, horizonDays: 30 });
    // floors: 233.56→233 ×4, 66.73→66 = 998; residual 3 → weeks 1–3.
    expect(col(p, 'budgetMinor')).toEqual([234, 234, 234, 233, 66]);
    expect(col(p, 'budgetMinor').reduce((s, v) => s + v, 0)).toBe(1001);
    // expected = 100: floors 23 ×4 + 6 = 98; residual 2 → weeks 1–2.
    expect(p.expectedConversions).toBe(100);
    expect(col(p, 'expectedConversions')).toEqual([24, 24, 23, 23, 6]);
  });

  it('control: 28 days stays four equal weeks', () => {
    const p = planBudget(oneCpa, { totalBudgetMinor: 1500, targetConversions: 10, horizonDays: 28 });
    expect(col(p, 'budgetMinor')).toEqual([375, 375, 375, 375]);
    expect(col(p, 'expectedConversions')).toEqual([38, 38, 37, 37]);
  });

  it('control: 7 days is a single week carrying everything', () => {
    const p = planBudget(oneCpa, { totalBudgetMinor: 1001, targetConversions: 10, horizonDays: 7 });
    expect(p.pacing).toEqual([{ week: 1, budgetMinor: 1001, expectedConversions: 100 }]);
  });
});

describe('detectAnomalies (P2)', () => {
  it('flags a 10x spend spike (min-N itself is unobservable — see header)', () => {
    const rows = Array.from({ length: 13 }, (_, i) => rec('google', `2026-06-${String(i + 1).padStart(2, '0')}`));
    rows.push(rec('google', '2026-06-14', { spend: 5000 })); // the spike
    const found = detectAnomalies(rows);
    expect(found.some((a) => a.metric === 'spend' && a.direction === 'spike' && a.date === '2026-06-14')).toBe(true);
  });

  it('zero-conversion days do not poison the CPA baseline', () => {
    // 20 steady converting days (CPA 10) + ONE zero-conversion day. Folded in
    // as CPA 0, that day scores z ≈ −4.47 against the steady 10s and reads as
    // a "drop"; built from converting days only, the series is flat → nothing.
    const steady: CampaignPerformanceRecord[] = [
      ...Array.from({ length: 20 }, (_, i) => rec('google', `2026-06-${String(i + 1).padStart(2, '0')}`, { spend: 100, conversions: 10 })),
      rec('google', '2026-06-21', { spend: 100, conversions: 0 }),
    ];
    expect(detectAnomalies(steady).filter((a) => a.metric === 'cpa')).toEqual([]);

    // A real CPA spike is still flagged beside zero-conversion days, and no
    // cpa anomaly is ever dated on a zero-conversion day.
    const rows: CampaignPerformanceRecord[] = [];
    for (let i = 1; i <= 13; i++) {
      rows.push(rec('google', `2026-06-${String(i * 2 - 1).padStart(2, '0')}`, { spend: 100, conversions: 10 })); // CPA 10
      rows.push(rec('google', `2026-06-${String(i * 2).padStart(2, '0')}`, { spend: 100, conversions: 0 }));
    }
    rows.push(rec('google', '2026-06-27', { spend: 1000, conversions: 1 })); // CPA 1000 — the real spike
    const found = detectAnomalies(rows).filter((a) => a.metric === 'cpa');
    expect(found.some((a) => a.direction === 'spike' && a.date === '2026-06-27')).toBe(true);
    const zeroDays = new Set(rows.filter((r) => r.conversions === 0).map((r) => r.date));
    expect(found.some((a) => zeroDays.has(a.date))).toBe(false);
  });

  it('zero-conversion days are excluded BEFORE the CPA statistics (16 raw → 6 usable)', () => {
    // 6 converting days + 10 zero-conversion days. Unfiltered, the mostly-0
    // series flags the 1000-CPA day as a spike (z ≈ 3.87). Filtered, 6 points
    // can never reach |z| ≥ 3 (√5 ≈ 2.24) — so this witnesses the FILTER; the
    // post-filter MIN_POINTS recheck itself is unobservable (INTEL-ANOM-MINN).
    const rows: CampaignPerformanceRecord[] = [
      ...Array.from({ length: 10 }, (_, i) => rec('google', `2026-06-${String(i + 1).padStart(2, '0')}`, { spend: 100, conversions: 0 })),
      ...Array.from({ length: 5 }, (_, i) => rec('google', `2026-06-${String(i + 11).padStart(2, '0')}`, { spend: 100, conversions: 10 })),
      rec('google', '2026-06-16', { spend: 1000, conversions: 1 }),
    ];
    expect(detectAnomalies(rows).filter((a) => a.metric === 'cpa')).toEqual([]);
  });
});

describe('funnel + performers (P4)', () => {
  it('aggregates the funnel; min-spend guards the rankings', () => {
    const records = [
      rec('google', '2026-06-01', { campaignName: 'Big', spend: 1000, revenue: 8000 }),
      rec('google', '2026-06-02', { campaignName: 'Tiny', spend: 1, revenue: 100 }), // below min-spend
    ];
    // Funnel: per-platform SUMS, ordered by impressions.
    const funnel = funnelByPlatform([
      ...records,
      rec('meta', '2026-06-01', { impressions: 5_000, clicks: 50, conversions: 3 }),
    ]);
    expect(funnel).toEqual([
      { platform: 'google', impressions: 20_000, clicks: 400, conversions: 20, conversionsReported: true },
      { platform: 'meta', impressions: 5_000, clicks: 50, conversions: 3, conversionsReported: true },
    ]);
    // ANL-17 — a platform whose rows report no conversions is flagged, so a reader
    // shows "not reported" rather than the 0 the sum gives. A reported 0 is reported.
    const unreported = funnelByPlatform([
      ...records,
      rec('meta', '2026-06-01', { impressions: 5_000, clicks: 50, conversions: null }),
      rec('linkedin', '2026-06-01', { impressions: 1_000, clicks: 10, conversions: 0 }),
    ]);
    expect(unreported.map((r) => [r.platform, r.conversions, r.conversionsReported])).toEqual([
      ['google', 20, true], ['meta', 0, false], ['linkedin', 0, true],
    ]);
    const perf = topBottomPerformers(records, { minSpend: 100 });
    expect(perf.top.map((p) => p.campaignName)).toEqual(['Big']); // Tiny filtered
  });

  it('top/bottom slices are DISJOINT when rows < 2×limit', () => {
    const records = [
      rec('google', '2026-06-01', { campaignName: 'A', spend: 1000, revenue: 9000 }), // roas 9
      rec('google', '2026-06-02', { campaignName: 'B', spend: 1000, revenue: 5000 }), // roas 5
      rec('google', '2026-06-03', { campaignName: 'C', spend: 1000, revenue: 1000 }), // roas 1
    ];
    // limit 2 over 3 rows: top takes A+B; bottom may only take what's left (C).
    const perf = topBottomPerformers(records, { minSpend: 100, limit: 2 });
    expect(perf.top.map((p) => p.campaignName)).toEqual(['A', 'B']);
    expect(perf.bottom.map((p) => p.campaignName)).toEqual(['C']);
    // Default limit 5 over 3 rows: everything is top; bottom is honestly empty.
    const all = topBottomPerformers(records, { minSpend: 100 });
    expect(all.top.map((p) => p.campaignName)).toEqual(['A', 'B', 'C']);
    expect(all.bottom).toEqual([]);
  });
});

describe('CSV presets (P5)', () => {
  it('a preset pins the platform headers; unknown preset falls back to autodetect', () => {
    // Both 'Spend' and 'Cost' are spend aliases; autodetect takes the FIRST
    // alias ('spend'), so only the google preset can choose 'Cost'.
    const { headers } = parseCsv('Campaign,Ad group,Day,Spend,Cost,Impr.,Clicks,Conversions,Total conv. value\nA,B,2026-06-01,10,10,100,5,1,50');
    expect(mappingWithPreset(headers).spend).toBe('Spend'); // autodetect alone
    const google = mappingWithPreset(headers, 'google');
    expect(google.spend).toBe('Cost'); // pinned by the preset, over autodetect
    expect(google.impressions).toBe('Impr.');
    const unknown = mappingWithPreset(headers, 'no-such-platform');
    expect(unknown.spend).toBe('Spend'); // unknown preset = plain autodetect
    expect(unknown.campaignName).toBe('Campaign');
  });
});

describe('circuit breaker (P6)', () => {
  it('opens after 5 consecutive failures, half-opens after cooldown, closes on success', () => {
    vi.useFakeTimers();
    const T = 'tb'; const K = 'ads:meta';
    for (let i = 0; i < 4; i++) expect(reportConnectionFailure(T, K)).toBe(false);
    expect(circuitStatus(T, K)).toBe('closed');
    expect(reportConnectionFailure(T, K)).toBe(true); // the 5th opens
    expect(circuitStatus(T, K)).toBe('open');

    vi.advanceTimersByTime(121_000);
    expect(circuitStatus(T, K)).toBe('half-open'); // one probe allowed

    reportConnectionSuccess(T, K);
    expect(circuitStatus(T, K)).toBe('closed');
  });

  it('a failed half-open probe RE-OPENS the circuit with a fresh cooldown', () => {
    vi.useFakeTimers();
    const T = 'tb2'; const K = 'ads:google';
    for (let i = 0; i < 5; i++) reportConnectionFailure(T, K);
    expect(circuitStatus(T, K)).toBe('open');

    vi.advanceTimersByTime(121_000);
    expect(circuitStatus(T, K)).toBe('half-open'); // the probe is admitted
    expect(reportConnectionFailure(T, K)).toBe(true); // the probe FAILS → re-opened

    // Without the openedAtMs refresh this stayed 'half-open' forever.
    expect(circuitStatus(T, K)).toBe('open');
    vi.advanceTimersByTime(60_000);
    expect(circuitStatus(T, K)).toBe('open'); // fresh cooldown still running
    vi.advanceTimersByTime(61_000);
    expect(circuitStatus(T, K)).toBe('half-open'); // next probe after the FULL new cooldown
  });

  it('half-open admits exactly ONE probe; concurrent readers stay refused', () => {
    vi.useFakeTimers();
    const T = 'tb3'; const K = 'ads:meta';
    for (let i = 0; i < 5; i++) reportConnectionFailure(T, K);
    vi.advanceTimersByTime(121_000);

    expect(circuitStatus(T, K)).toBe('half-open'); // first reader claims the probe slot
    expect(circuitStatus(T, K)).toBe('open'); // a concurrent reader is refused
    expect(circuitStatus(T, K)).toBe('open');

    // A probe that never reports back must not wedge the breaker: the slot
    // expires after the probe window and the next reader may try again.
    vi.advanceTimersByTime(31_000);
    expect(circuitStatus(T, K)).toBe('half-open');

    reportConnectionSuccess(T, K); // this probe succeeds
    expect(circuitStatus(T, K)).toBe('closed');
  });
});
