/**
 * Campaign Studio EXP-08 — how a Decide result is read on the page. Pure, so the
 * wording rules are tested without rendering.
 *
 * The server's verdict stays the only source of the call. A `winner` whose arm is the
 * control means every variant did worse, which the page calls a LOSS, not "variant
 * control wins". Nothing here makes a call the verdict did not make: a row is marked
 * only under a `winner` verdict.
 */
import type { ArmInference, DecideResults } from './experimentsClient.js';

/** The verdict is `winner` and the winner is the original (the first arm). */
export function isLoss(results: Pick<DecideResults, 'verdict' | 'arms'>): boolean {
  return results.verdict.kind === 'winner' && results.arms.length > 0 && results.verdict.arm === results.arms[0]!.key;
}

/**
 * The difference as a share of the original's rate: +0.25 is "25% more conversions".
 * `null` when it cannot be stated: the original's row, an arm with no difference on
 * record, or an original with no conversions (a share of zero is not a number).
 */
export function relativeLift(arm: Pick<ArmInference, 'delta'>, control: Pick<ArmInference, 'rate'> | undefined): number | null {
  if (arm.delta === undefined || !control || !(control.rate > 0)) return null;
  const lift = arm.delta / control.rate;
  return Number.isFinite(lift) ? lift : null;
}

export type ArmOutcome = 'winner' | 'lost' | null;

/**
 * What the verdict says about one row. Under a `winner` verdict: the winning arm is
 * `winner`. When the original won, every variant lost to it. When a variant won, the
 * original lost to it; the other variants are left unmarked, because the verdict says
 * nothing about them. Under any other verdict no row is marked.
 */
export function armOutcome(results: Pick<DecideResults, 'verdict' | 'arms'>, index: number): ArmOutcome {
  const arm = results.arms[index];
  if (results.verdict.kind !== 'winner' || !arm) return null;
  if (arm.key === results.verdict.arm) return 'winner';
  if (isLoss(results)) return 'lost';
  return index === 0 && results.arms.some((a) => a.key === results.verdict.arm) ? 'lost' : null;
}

/** The figures behind a variant's win, for the plain answer at the top of the result:
 *  its rate, the original's, and the likely range of the difference (in rate units)
 *  when the server gave one. `null` for any other verdict, and for a loss. */
export interface WinnerFigures { arm: string; rate: number; controlRate: number; range?: [number, number] }
export function winnerFigures(results: Pick<DecideResults, 'verdict' | 'arms'>): WinnerFigures | null {
  const v = results.verdict;
  if (v.kind !== 'winner' || isLoss(results)) return null;
  const control = results.arms[0];
  const arm = results.arms.find((a) => a.key === v.arm);
  if (!control || !arm) return null;
  const cs = arm.confidenceSequence;
  const range = cs && Number.isFinite(cs[0]) && Number.isFinite(cs[1]) ? cs : undefined;
  return { arm: arm.key, rate: arm.rate, controlRate: control.rate, ...(range ? { range } : {}) };
}
