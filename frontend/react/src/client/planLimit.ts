/**
 * ADR-1346: reads the server's plan-limit refusal (403, `plan_limit_reached`)
 * off a thrown error, so a screen can say it in the reader's language and link
 * to the plan page instead of showing the server's English sentence.
 *
 * It shares its status with "no access". Ask `planLimitOf` before the status.
 */
import { errorDetailsOf } from './classifyHttpError.js';

export interface PlanLimit { limitKey: string; limit: number; count: number }

/** What a failed action shows: a sentence, or a plan limit (`ui/Refusal`). */
export type Refusal = string | PlanLimit;

export function planLimitOf(err: unknown): PlanLimit | null {
  const d = errorDetailsOf(err);
  if (!d || d.reason !== 'plan_limit_reached') return null;
  const { limitKey, limit, count } = d;
  return typeof limitKey === 'string' && typeof limit === 'number' && typeof count === 'number' ? { limitKey, limit, count } : null;
}

export const refusalOf = (err: unknown, otherwise: string): Refusal => planLimitOf(err) ?? otherwise;
