/**
 * Campaign Studio EXP-15 — can this test finish in a sensible time?
 *
 * The power calculator says how many visitors a plan needs. That number means
 * nothing to a planner until it is set against how many visitors the page gets: a
 * plan that needs 40,000 visitors on a page with 50 a day would run for over two
 * years, and would be launched anyway because nothing said so.
 *
 * PURE. The daily figure is supplied by the caller. This module does not read
 * traffic: analytics events are not joined to an experiment's surface anywhere in
 * this host, and a guessed join would be worse than a stated number.
 *
 * The two limits are a product choice, not a statistical law: four weeks is a
 * comfortable test, eight weeks is the longest worth running (visitor identity
 * and the page itself drift), and past about six months no smaller version of the
 * same test is likely to fit either, so the advice changes from "make the test
 * simpler" to "learn another way".
 */
export const FEASIBILITY_DAYS = { comfortable: 28, longest: 56, beyondSimplifying: 180 } as const;

export type FeasibilityVerdict = 'feasible' | 'slow' | 'not_feasible';
/** `run` it as planned; `simplify` it (fewer variants, a bigger expected lift, a
 *  busier page); or do customer `research` instead of a test. */
export type FeasibilityAdvice = 'run' | 'simplify' | 'research';

export interface Feasibility {
  /** Visitors needed across every variant. */
  needed: number;
  /** The daily visitors the estimate was made with (as given). */
  dailyUnits: number;
  /** Whole days to reach `needed` at `dailyUnits` a day. */
  days: number;
  verdict: FeasibilityVerdict;
  advice: FeasibilityAdvice;
}

/** `samplePerArm` and `arms` are positive whole numbers; `dailyUnits` is > 0. */
export function feasibilityOf(samplePerArm: number, arms: number, dailyUnits: number): Feasibility {
  if (!(Number.isInteger(samplePerArm) && samplePerArm > 0)) throw new RangeError('feasibilityOf: samplePerArm must be a positive whole number');
  if (!(Number.isInteger(arms) && arms >= 2)) throw new RangeError('feasibilityOf: arms must be a whole number of at least 2');
  if (!(Number.isFinite(dailyUnits) && dailyUnits > 0)) throw new RangeError('feasibilityOf: dailyUnits must be greater than 0');
  const needed = samplePerArm * arms;
  const days = Math.ceil(needed / dailyUnits);
  const verdict: FeasibilityVerdict = days <= FEASIBILITY_DAYS.comfortable ? 'feasible' : days <= FEASIBILITY_DAYS.longest ? 'slow' : 'not_feasible';
  const advice: FeasibilityAdvice = verdict === 'feasible' ? 'run' : days <= FEASIBILITY_DAYS.beyondSimplifying ? 'simplify' : 'research';
  return { needed, dailyUnits, days, verdict, advice };
}
