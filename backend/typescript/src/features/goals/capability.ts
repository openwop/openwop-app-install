/**
 * RFC 0097 standing goals — the ONE reading of the `agents.goals` advertisement
 * (ADR 0412). Moved out of `routes/discovery.ts` by core-shrink S6 (ADR 1241):
 * the goals feature registers it into `host/discoveryFacets.ts`, so a build
 * without goals cannot advertise it.
 *
 * Advertised when `OPENWOP_GOALS_ENABLED=true`. HONESTY FLIP (ADR 0412 P5): every
 * claim is behaviorally honored — `judge: verifier` invokes the registered goal
 * verifier over an immutable evidence snapshot (`evaluateGoal`, P1); `schedule`
 * continuation arms a real scheduler job (P4); `manual` is the un-armed default.
 * `commitment` was DROPPED from the advertisement (never wired — ADR 0412 P4
 * decision); `heartbeat` stays honest-omitted. `requiresBounds` true ⇒ create
 * without RFC 0058 bounds is 422, and bounds are runtime-enforced (P2).
 * `test/goals-advertisement-guard.test.ts` pins ad↔behavior parity.
 */
import { requiresBounds } from './goalsService.js';

export interface GoalsFacet {
  judge: 'verifier';
  continuation: ['schedule', 'manual'];
  requiresBounds: boolean;
}

export function goalsFacet(): GoalsFacet | null {
  if (process.env.OPENWOP_GOALS_ENABLED !== 'true') return null;
  return { judge: 'verifier', continuation: ['schedule', 'manual'], requiresBounds: requiresBounds() };
}
