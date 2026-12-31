/**
 * Funnel test run (Campaign Studio FUN-12) — the path ONE described visitor would take
 * through a funnel as it is saved, draft or live. PURE: no visit is recorded, nothing
 * is charged, no page is served. Each hop is the router's own answer
 * (`funnelRouting.ts` `resolveNextStepVia`), so a test run cannot disagree with what a
 * real visitor gets for the same tags and the same outcomes.
 *
 * The visitor is described by their link tags (constant for the visit) and by the
 * outcome the tester says each step ends with. For the steps whose outcome only the
 * server decides for a real visitor (a webinar's attendance, an offer's recorded
 * decision), the tester's choice stands in for that decision: this is a what-if, and
 * it authorizes nothing.
 *
 * With the tags and outcomes fixed, arriving at a step a second time means the visitor
 * would go round for ever, so the run ends there and says so.
 */
import { resolveNextStepVia, type StepOutcome, type StepRule } from './funnelRouting.js';

export interface TestRunVisitor {
  /** Link tags as the router holds them: `source`, not `utm_source`. */
  utm?: Readonly<Record<string, string>>;
  /** stepId → the outcome that step ends with for this visitor. */
  outcomes?: Readonly<Record<string, StepOutcome>>;
}

export interface TestRunStop {
  stepId: string;
  /** 1-based place of the step in the funnel. */
  position: number;
  kind: string;
  name?: string;
  pageId: string;
  /** How the visitor got here: the first step, a routing rule, or the next step in order. */
  arrivedBy: 'start' | 'rule' | 'order';
  /** `arrivedBy: 'rule'` only: the 1-based place of that rule on the step before. */
  rule?: number;
  /** The outcome the tester gave this step, when they gave one. */
  outcome?: StepOutcome;
  /** ADR-1326 P1 — the step has a rule by answer or device that a real visitor might
   *  match first. This run describes neither, so the path from here is one of several. */
  untestedRules?: true;
}

export interface TestRunResult {
  path: TestRunStop[];
  /** `complete`: the visitor finished. `loop`: they came back to `loopStepId` and would
   *  never finish. `empty`: the funnel has no steps. */
  end: 'complete' | 'loop' | 'empty';
  loopStepId?: string;
}

interface RunStep { stepId: string; kind: string; name?: string; pageId: string; routing?: StepRule[] }

export function funnelTestRun(steps: readonly RunStep[], visitor: TestRunVisitor = {}): TestRunResult {
  if (steps.length === 0) return { path: [], end: 'empty' };
  const path: TestRunStop[] = [];
  const seen = new Set<string>();
  let ix = 0;
  let arrived: Pick<TestRunStop, 'arrivedBy' | 'rule'> = { arrivedBy: 'start' };
  for (;;) {
    const step = steps[ix]!;
    if (seen.has(step.stepId)) return { path, end: 'loop', loopStepId: step.stepId };
    seen.add(step.stepId);
    const outcome = visitor.outcomes?.[step.stepId];
    path.push({
      stepId: step.stepId, position: ix + 1, kind: step.kind, ...(step.name ? { name: step.name } : {}), pageId: step.pageId,
      ...arrived, ...(outcome ? { outcome } : {}),
    });
    const next = resolveNextStepVia(steps, step.stepId, { ...(outcome ? { outcome } : {}), ...(visitor.utm ? { utm: visitor.utm } : {}) });
    const tried = (step.routing ?? []).slice(0, 'ix' in next && next.rule !== undefined ? next.rule : undefined);
    if (tried.some((r) => r.when?.answers || r.when?.device)) path[path.length - 1]!.untestedRules = true;
    if (!('ix' in next)) return { path, end: 'complete' }; // the step is one of `steps`, so never `unknown_step`
    arrived = next.rule === undefined ? { arrivedBy: 'order' } : { arrivedBy: 'rule', rule: next.rule + 1 };
    ix = next.ix;
  }
}
