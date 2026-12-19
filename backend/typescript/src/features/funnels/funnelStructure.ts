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
 *
 * The first two refuse a publish (`assertFunnelPublishable`); the third is a warning.
 */
import type { StepRule } from './funnelRouting.js';

export const FUNNEL_STRUCTURE_PROBLEM_KINDS = ['unreachable_step', 'no_way_out', 'rule_never_used'] as const;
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

interface CheckedStep { stepId: string; routing?: StepRule[] }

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
    if (!rule.when || (rule.when.outcome === undefined && rule.when.utm === undefined)) always = true;
  });
  if (!always) next.add(ix + 1);
  return { next: [...next], unused };
}

export function funnelStructureProblems(steps: readonly CheckedStep[]): FunnelStructureProblem[] {
  if (steps.length === 0) return [];
  const done = steps.length;
  const ways = steps.map((_, ix) => waysOn(steps, ix));

  const reachable = new Set<number>([0]);
  for (const queue = [0]; queue.length > 0;) {
    for (const to of ways[queue.pop()!]!.next) {
      if (to !== done && !reachable.has(to)) { reachable.add(to); queue.push(to); }
    }
  }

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
  return `${label}: rule ${p.rule} is never used, because a rule before it always matches.`;
}
