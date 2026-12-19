/**
 * Campaign Studio EXP-15 — how long a planned test would take, and whether that is
 * worth running.
 *  - days = visitors needed across every variant ÷ daily visitors, rounded up.
 *  - up to 28 days: feasible, run it. 29–56: slow, make it simpler. Past 56: not
 *    feasible; make it simpler up to 180 days, do research beyond.
 *  - `powerPlan` returns the sample alone when no daily figure is given, and refuses
 *    a daily figure that is not a number above 0.
 *
 * Sabotage witness, run together: (feasibility.ts) `Math.floor` for `Math.ceil`,
 * `<` for `<=` on the 28-day limit, and `* 2` in place of `* arms`; (decide.ts
 * `powerPlan`) `Number(raw.dailyUnits) || 1` in place of the `num` check. Ten tests
 * went red across this file and the route case in adr0949-p2a-decide.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { feasibilityOf, FEASIBILITY_DAYS } from '../src/host/experiments/feasibility.js';
import { powerCalc, powerPlan } from '../src/host/experiments/decide.js';
import { OpenwopError } from '../src/types.js';

describe('EXP-15 — feasibilityOf (pure)', () => {
  it('the limits are 28, 56 and 180 days', () => {
    expect(FEASIBILITY_DAYS).toEqual({ comfortable: 28, longest: 56, beyondSimplifying: 180 });
  });

  it('days round up, and the need counts every variant', () => {
    expect(feasibilityOf(1000, 2, 300)).toEqual({ needed: 2000, dailyUnits: 300, days: 7, verdict: 'feasible', advice: 'run' }); // 6.67 → 7
    expect(feasibilityOf(1000, 3, 300)).toMatchObject({ needed: 3000, days: 10 });
    expect(feasibilityOf(1000, 2, 2000)).toMatchObject({ days: 1 });
    expect(feasibilityOf(1000, 2, 0.5)).toMatchObject({ days: 4000 });
  });

  it.each([
    [28, 'feasible', 'run'],
    [29, 'slow', 'simplify'],
    [56, 'slow', 'simplify'],
    [57, 'not_feasible', 'simplify'],
    [180, 'not_feasible', 'simplify'],
    [181, 'not_feasible', 'research'],
  ] as const)('exactly %i days is %s → %s', (days, verdict, advice) => {
    // 100 a day, two variants: `days` days needs days × 50 per variant.
    expect(feasibilityOf(days * 50, 2, 100)).toEqual({ needed: days * 100, dailyUnits: 100, days, verdict, advice });
  });

  it('refuses inputs that describe no test', () => {
    for (const [n, arms, daily] of [[0, 2, 100], [1000.5, 2, 100], [1000, 1, 100], [1000, 2.5, 100], [1000, 2, 0], [1000, 2, -5], [1000, 2, Number.NaN], [1000, 2, Number.POSITIVE_INFINITY]] as const) {
      expect(() => feasibilityOf(n, arms, daily), `${n}/${arms}/${daily}`).toThrow(RangeError);
    }
  });
});

describe('EXP-15 — powerPlan', () => {
  const PLAN = { baselineRate: 0.1, mde: 0.02, alpha: 0.05, power: 0.8 };

  it('without a daily figure it is the power calculation alone', () => {
    expect(powerPlan(PLAN)).toEqual({ samplePerArm: powerCalc(PLAN) });
  });

  it('with one, the estimate is made from the same sample and the plan\'s variant count', () => {
    const two = powerCalc(PLAN);
    expect(powerPlan({ ...PLAN, dailyUnits: 500 })).toEqual({ samplePerArm: two, feasibility: feasibilityOf(two, 2, 500) });
    const three = powerCalc({ ...PLAN, fdrQ: 0.05, arms: 3 });
    const out = powerPlan({ ...PLAN, fdrQ: 0.05, arms: 3, dailyUnits: 500 });
    expect(out).toEqual({ samplePerArm: three, feasibility: feasibilityOf(three, 3, 500) });
    expect(out.feasibility!.needed).toBe(three * 3);
  });

  it.each([[0], [-1], [Number.NaN], ['500'], [null], [1_000_000_000]])('refuses a daily figure of %j', (dailyUnits) => {
    let caught: unknown;
    try { powerPlan({ ...PLAN, dailyUnits }); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(OpenwopError);
    expect((caught as OpenwopError).httpStatus).toBe(400);
    expect(((caught as OpenwopError).details as { field?: string }).field).toBe('dailyUnits');
  });
});
