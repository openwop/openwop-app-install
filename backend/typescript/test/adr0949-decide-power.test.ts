/**
 * ADR 0949 D2, correction 2026-12-15: a Decide plan's sample size delivers the
 * plan's power under the rule that calls the test.
 *
 * Simulated visitors go through the real pair `lockPlan` (which derives the sample
 * size) and `decideVerdict` (which calls the winner), so a change to either side
 * that breaks the promise fails here. The generator is seeded: the numbers are the
 * same on every run.
 *
 *   1. Power: at the planned size, the share of tests that call the true winner is
 *      the plan's power, across baselines, lifts, power targets and arm counts. The
 *      size used before (a z-test read once) is the negative control.
 *   2. False positives: with no real lift, reading the result at every step from the
 *      planned size to four times it calls a winner in at most 5% of tests.
 *
 * What reds it: sizing with `sampleSizePerArm` (1), sizing three variants as if
 * there were one (1), loosening the decision rule to a fixed z threshold (2).
 */
import { describe, expect, it } from 'vitest';
import { decideVerdict, lockPlan } from '../src/host/experiments/decide.js';
import { sampleSizePerArm, seededRandom } from '../src/host/experiments/stats.js';
import type { Arm, PlanInput } from '../src/host/experiments/types.js';

const STARTED = '2026-01-01T00:00:00.000Z';
const LOOK = '2026-01-15T00:00:00.000Z';

const plan = (over: Partial<PlanInput>): PlanInput => ({
  primaryMetric: { kind: 'conversion', name: 'signup' }, guardrails: [],
  baselineRate: 0.1, mde: 0.02, alpha: 0.05, power: 0.8, fdrQ: 0.05, minDays: 7, maxDays: 60, ...over,
});
const armsOf = (count: number): Arm[] => Array.from({ length: count }, (_, i) => ({ key: i === 0 ? 'control' : `t${i}`, ref: null, weight: 1 }));

/** Binomial(n, p) by geometric skips: O(conversions), not O(visitors). */
function binomial(random: () => number, n: number, p: number): number {
  const logQ = Math.log(1 - p);
  let hits = 0;
  for (let i = 0; ; hits++) {
    i += Math.floor(Math.log(1 - random()) / logQ) + 1;
    if (i > n) return hits;
  }
}

/** The arm the real rule calls at `units` per arm, or null. `size` overrides the gate. */
function winnerOf(input: PlanInput, arms: Arm[], conversions: number[], units: number, size?: number): string | null {
  const locked = lockPlan(input, arms, STARTED);
  const { verdict } = decideVerdict(
    { arms, plan: size === undefined ? locked : { ...locked, minSamplePerArm: size }, status: 'running', startedAt: STARTED },
    arms.map((a, i) => ({ key: a.key, units, conversions: conversions[i]! })), 'complete', LOOK,
  );
  return verdict.kind === 'winner' ? verdict.arm ?? null : null;
}

/** Share of simulated tests that call arm `t1`, the only arm with the planned lift. */
function simulatedPower(input: PlanInput, armCount: number, units: number, tests: number, seed: number): number {
  const random = seededRandom(seed);
  const arms = armsOf(armCount);
  let called = 0;
  for (let i = 0; i < tests; i++) {
    const conversions = arms.map((a) => binomial(random, units, input.baselineRate + (a.key === 't1' ? input.mde : 0)));
    if (winnerOf(input, arms, conversions, units, units) === 't1') called += 1;
  }
  return called / tests;
}

describe('1. the planned sample size delivers the stated power', () => {
  const TESTS = 1000; // standard error about 0.013
  it.each([
    { baselineRate: 0.02, mde: 0.01, power: 0.8, arms: 2 },
    { baselineRate: 0.05, mde: 0.02, power: 0.9, arms: 2 },
    { baselineRate: 0.1, mde: 0.02, power: 0.8, arms: 2 },
    { baselineRate: 0.1, mde: 0.05, power: 0.8, arms: 2 },
    { baselineRate: 0.3, mde: 0.05, power: 0.9, arms: 2 },
    { baselineRate: 0.5, mde: 0.1, power: 0.8, arms: 2 },
    { baselineRate: 0.1, mde: 0.04, power: 0.8, arms: 4 },
  ])('baseline $baselineRate, lift $mde, power $power, $arms arms', ({ arms, ...over }) => {
    const input = plan(over);
    const size = lockPlan(input, armsOf(arms), STARTED).minSamplePerArm;
    const power = simulatedPower(input, arms, size, TESTS, 7);
    expect(power).toBeGreaterThan(input.power - 0.045);
    expect(power).toBeLessThan(input.power + 0.045);
  });

  it('negative control: the size used before gives about half the stated power', () => {
    const input = plan({});
    const before = sampleSizePerArm(input.baselineRate, input.mde, { alpha: input.alpha, power: input.power });
    expect(simulatedPower(input, 2, before, TESTS, 7)).toBeLessThan(0.5);
  });

  it('is sized by the rule that calls the winner: fdrQ over the treatments, or alpha when it is tighter', () => {
    const size = (over: Partial<PlanInput>, arms = 2): number => lockPlan(plan(over), armsOf(arms), STARTED).minSamplePerArm;
    expect(size({})).toBe(7438);
    expect(size({ fdrQ: 0.1 })).toBe(size({})); // alpha is the tighter of the two
    expect(size({ fdrQ: 0.1 }, 3)).toBe(size({})); // 0.10 over two treatments is 0.05
    expect(size({}, 4)).toBeGreaterThan(size({}));
  });
});

describe('2. reading at any time keeps the false-positive rate', () => {
  it.each([
    { baselineRate: 0.05, mde: 0.02, arms: 2 },
    { baselineRate: 0.3, mde: 0.06, arms: 2 },
    { baselineRate: 0.1, mde: 0.05, arms: 4 },
  ])('no real lift: baseline $baselineRate, planned lift $mde, $arms arms', ({ arms: armCount, ...over }) => {
    const input = plan(over);
    const arms = armsOf(armCount);
    const size = lockPlan(input, arms, STARTED).minSamplePerArm;
    const step = Math.ceil(size / 4);
    const random = seededRandom(11);
    const TESTS = 400;
    let falseCalls = 0;
    for (let i = 0; i < TESTS; i++) {
      const conversions = arms.map(() => 0);
      let called = false;
      for (let look = 1; look <= 16; look++) {
        arms.forEach((_, a) => { conversions[a] = conversions[a]! + binomial(random, step, input.baselineRate); });
        if (winnerOf(input, arms, conversions, look * step) !== null) called = true;
      }
      if (called) falseCalls += 1;
    }
    expect(falseCalls / TESTS).toBeLessThanOrEqual(0.05);
  });
});
