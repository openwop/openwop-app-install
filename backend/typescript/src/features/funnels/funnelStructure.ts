/**
 * Funnel structure check (Campaign Studio FUN-06) — a PURE function from a funnel's
 * ordered steps to the routing mistakes a visitor would meet. It reads the same rule
 * semantics as `funnelRouting.ts` `resolveNextStepIx` and must stay in step with it:
 * a step's rules are tried in order, the first match routes to its `goto`, a rule with
 * no `when` always matches, a rule whose target is unknown is skipped, and with no
 * match the visitor goes to the next step in order (past the last step the funnel is
 * complete).
 *
 * Which conditional rule matches depends on the visitor, so every conditional rule is
 * taken as "may match, may not". That over-counts the ways through a funnel, never
 * under-counts them, so each problem reported here is certain:
 *
 * - `unreachable_step`: no visitor who starts at the first step can arrive at it.
 * - `no_way_out`: a visitor can arrive at it, and from there can never finish.
 *   (The only way to build one is a loop of unconditional rules.)
 * - `rule_never_used`: a rule placed after a rule that always matches.
 * - `answer_before_offer` (ADR-1326 D1): a rule by answer on a step that sits between a
 *   checkout and an upsell or downsell. After payment the server works out the buyer's
 *   offer from the order (`offerDecisions.ts` `currentOfferStep`), and an order does not
 *   hold the answers, so it would refuse the very offer the rule sent the buyer to.
 *
 * All but `rule_never_used` refuse a publish (`assertFunnelPublishable`); that one is a
 * warning. `answer_before_offer` also refuses a save of a LIVE funnel (`updateFunnel`).
 * A step's `whenUnavailable` counts as a way to REACH its target, never as a way to
 * finish: it is used only while the step's own page is not published.
 */
import { alwaysMatches, type StepRule } from './funnelRouting.js';

export const FUNNEL_STRUCTURE_PROBLEM_KINDS = ['unreachable_step', 'no_way_out', 'rule_never_used', 'answer_before_offer'] as const;
export type FunnelStructureProblemKind = (typeof FUNNEL_STRUCTURE_PROBLEM_KINDS)[number];

export interface FunnelStructureProblem {
  kind: FunnelStructureProblemKind;
  stepId: string;
  /** 1-based place of the step in the funnel, for a message a person can act on. */
  position: number;
  /** `rule_never_used` only: the 1-based place of the rule on its step. */
  rule?: number;
  /** True when the funnel cannot be published until this is fixed. */
  blocksPublish: boolean;
}

interface CheckedStep { stepId: string; kind?: string; routing?: StepRule[]; whenUnavailable?: string }

/** `steps.length` stands for "the funnel is complete". */
function waysOn(steps: readonly CheckedStep[], ix: number): { next: number[]; unused: number[] } {
  const next = new Set<number>();
  const unused: number[] = [];
  let always = false;
  (steps[ix]!.routing ?? []).forEach((rule, ruleIx) => {
    if (always) { unused.push(ruleIx); return; }
    const target = steps.findIndex((s) => s.stepId === rule.goto);
    if (target === -1) return; // skipped at request time too
    next.add(target);
    if (alwaysMatches(rule)) always = true;
  });
  if (!always) next.add(ix + 1);
  return { next: [...next], unused };
}

/** Every step a visitor can arrive at from `starts`, `starts` included. */
function reach(starts: readonly number[], next: ReadonlyArray<readonly number[]>): Set<number> {
  const seen = new Set<number>(starts);
  for (const queue = [...starts]; queue.length > 0;) {
    for (const to of next[queue.pop()!] ?? []) if (to < next.length && !seen.has(to)) { seen.add(to); queue.push(to); }
  }
  return seen;
}

export function funnelStructureProblems(steps: readonly CheckedStep[]): FunnelStructureProblem[] {
  if (steps.length === 0) return [];
  const done = steps.length;
  const ways = steps.map((_, ix) => waysOn(steps, ix));

  const arrivals = ways.map((w, ix) => {
    const fallback = steps.findIndex((s) => s.stepId === steps[ix]!.whenUnavailable);
    return fallback === -1 ? w.next : [...w.next, fallback];
  });
  const reachable = reach([0], arrivals);
  const afterCheckout = reach(steps.flatMap((s, ix) => (s.kind === 'checkout' ? [ix] : [])), arrivals);
  const isOffer = (ix: number): boolean => steps[ix]!.kind === 'upsell' || steps[ix]!.kind === 'downsell';

  // Walk backwards from "complete": a step finishes if one of its ways on does.
  const finishes = new Set<number>([done]);
  for (let grew = true; grew;) {
    grew = false;
    ways.forEach((w, ix) => {
      if (!finishes.has(ix) && w.next.some((to) => finishes.has(to))) { finishes.add(ix); grew = true; }
    });
  }

  const out: FunnelStructureProblem[] = [];
  steps.forEach((step, ix) => {
    const at = { stepId: step.stepId, position: ix + 1 };
    if (!reachable.has(ix)) out.push({ kind: 'unreachable_step', ...at, blocksPublish: true });
    else if (!finishes.has(ix)) out.push({ kind: 'no_way_out', ...at, blocksPublish: true });
    if (afterCheckout.has(ix) && step.routing?.some((r) => r.when?.answers) && [...reach(arrivals[ix]!.filter((to) => to < done), arrivals)].some(isOffer)) {
      out.push({ kind: 'answer_before_offer', ...at, blocksPublish: true });
    }
    for (const ruleIx of ways[ix]!.unused) out.push({ kind: 'rule_never_used', ...at, rule: ruleIx + 1, blocksPublish: false });
  });
  return out;
}

/** One sentence per problem, naming the step as the editor shows it. */
export function describeStructureProblem(p: FunnelStructureProblem, steps: ReadonlyArray<{ stepId: string; kind: string; name?: string }>): string {
  const step = steps.find((s) => s.stepId === p.stepId);
  const label = `Step ${p.position} (${step?.name || step?.kind || p.stepId})`;
  if (p.kind === 'unreachable_step') return `${label} can never be reached: no route leads to it.`;
  if (p.kind === 'no_way_out') return `${label} has no way out: its routing rules loop back and a visitor can never finish.`;
  if (p.kind === 'answer_before_offer') return `${label}: a rule by answer cannot sit between a checkout and an upsell or downsell. Move it before the checkout.`;
  return `${label}: rule ${p.rule} is never used, because a rule before it always matches.`;
}
