/**
 * Funnel step routing (ADR 0294 / Funnel A, Phase 2) — a PURE function from
 * (funnel, from-step, visitor context) to the next step. Per the ADR ruling:
 * request-time, per-visitor decisions live here; anything time-based or
 * contact-based (abandonment timers, nurture) is an EVENT handled by journeys
 * (ADR 0222/0267) — this module must never grow a scheduler or state.
 *
 * Rule semantics: a step's `routing` rules are evaluated in order; the first
 * rule whose `when` conditions ALL hold (an absent `when` always matches)
 * routes to its `goto` step. No rule match ⇒ the next step in order; past the
 * last step ⇒ null (funnel complete). Segment-membership predicates are a
 * recorded deferral (they need the consented identity join, ADR 0294 P3+).
 */
import { answersMeet, type FieldWhen } from '../../host/formFieldConditions.js';

export const STEP_OUTCOMES = ['accepted', 'declined'] as const;
export type StepOutcome = (typeof STEP_OUTCOMES)[number];

/** ADR-1326 D1 — the device classes a rule may name (`deviceClassOf`'s three). */
export const STEP_DEVICES = ['mobile', 'tablet', 'desktop'] as const;
export type StepDevice = (typeof STEP_DEVICES)[number];

/** ADR-1326 D1 — steps a visitor is never moved past just because their page is not
 *  published: the ones that take money, and an application. Without a fallback the
 *  operator named, such a step answers "not found", so nobody reaches what comes
 *  after a purchase without one. */
export const NEVER_SKIPPED_STEP_KINDS: readonly string[] = ['checkout', 'upsell', 'downsell', 'application'];

export interface StepRule {
  when?: {
    /** Matches the outcome the renderer reported for the completed step
     *  (e.g. an upsell offer accepted vs declined). */
    outcome?: StepOutcome;
    /** Matches a UTM parameter carried on the visitor's navigation. */
    utm?: { key: string; value: string };
    /** ADR-1326 D1 — conditions on the answers given on THIS step's form; all must
     *  hold. The forms condition grammar, never a second one. */
    answers?: FieldWhen[];
    /** ADR-1326 D1 — matches when the visitor's device is any of these. */
    device?: StepDevice[];
  };
  /** The stepId to route to (validated against the funnel's steps at write). */
  goto: string;
}

export interface RoutingContext {
  outcome?: StepOutcome;
  utm?: Readonly<Record<string, string | undefined>>;
  /** The answers of the visitor's STORED submission on the step being left. Absent =
   *  unknown, and an answer rule never matches an unknown (not even "is not X"). */
  answers?: Readonly<Record<string, unknown>>;
  /** Absent = the request did not say; a device rule then never matches. */
  device?: StepDevice;
}

interface RoutableStep { stepId: string; kind?: string; routing?: StepRule[]; whenUnavailable?: string }

/** A rule that matches every visitor: it has no condition at all. The ONE reading of
 *  "always", shared with the structure check. */
export function alwaysMatches(rule: StepRule): boolean {
  return !rule.when || Object.values(rule.when).every((part) => part === undefined);
}

/** A rule's key as the tags are held: `source`. An operator who types the name they see
 *  in a link, `utm_source`, means the same tag. */
const tagName = (key: string): string => key.trim().toLowerCase().replace(/^utm_/, '');

function ruleMatches(rule: StepRule, ctx: RoutingContext): boolean {
  const when = rule.when;
  if (!when) return true;
  if (when.outcome !== undefined && when.outcome !== ctx.outcome) return false;
  if (when.answers !== undefined && (ctx.answers === undefined || !answersMeet(when.answers, ctx.answers))) return false;
  if (when.device !== undefined && (ctx.device === undefined || !when.device.includes(ctx.device))) return false;
  if (when.utm !== undefined && (ctx.utm?.[tagName(when.utm.key)] ?? null) !== when.utm.value) return false;
  return true;
}

/**
 * Resolve the index of the step AFTER `fromStepId`. Returns the next step's
 * index, or null when the funnel is complete, or `{ error }` when the from
 * step is unknown (the route maps it to a 400 — a stale/forged step id must
 * fail loudly, not restart the funnel).
 */
export function resolveNextStepIx(
  steps: readonly RoutableStep[],
  fromStepId: string,
  ctx: RoutingContext,
): { ix: number } | { complete: true } | { error: 'unknown_step' } {
  const via = resolveNextStepVia(steps, fromStepId, ctx);
  return 'ix' in via ? { ix: via.ix } : via;
}

/**
 * The same decision, with HOW it was made: `rule` is the 0-based index of the rule
 * that routed the visitor, absent when they went to the next step in order. The one
 * implementation; `resolveNextStepIx` is this without the reason (FUN-12: a test run
 * must explain a path with the router's own answer, never a second reading of rules).
 */
export function resolveNextStepVia(
  steps: readonly RoutableStep[],
  fromStepId: string,
  ctx: RoutingContext,
): { ix: number; rule?: number } | { complete: true } | { error: 'unknown_step' } {
  const fromIx = steps.findIndex((s) => s.stepId === fromStepId);
  if (fromIx === -1) return { error: 'unknown_step' };
  const rules = steps[fromIx].routing ?? [];
  for (let ruleIx = 0; ruleIx < rules.length; ruleIx += 1) {
    const rule = rules[ruleIx]!;
    if (ruleMatches(rule, ctx)) {
      const targetIx = steps.findIndex((s) => s.stepId === rule.goto);
      // A dangling goto is prevented at write; if one slips through (e.g. a
      // partial future edit), fall through to sequential rather than crash.
      if (targetIx !== -1) return { ix: targetIx, rule: ruleIx };
    }
  }
  const nextIx = fromIx + 1;
  return nextIx < steps.length ? { ix: nextIx } : { complete: true };
}

/**
 * ADR-1326 D1 — where a visitor sent to step `ix` really lands when that step's page is
 * not published: the step it names in `whenUnavailable`, else the next step in order.
 * Each step is tried once. `null` when nothing can be served: the path ran out, came
 * back on itself, or reached a step that is never skipped (`NEVER_SKIPPED_STEP_KINDS`).
 * `isServed` is the caller's read; this module still holds no state.
 */
export async function resolveServedStepIx(
  steps: readonly RoutableStep[],
  ix: number,
  isServed: (ix: number) => Promise<boolean>,
): Promise<{ ix: number; skipped: number[] } | null> {
  const skipped: number[] = [];
  for (let at = ix; at >= 0 && at < steps.length && !skipped.includes(at);) {
    if (await isServed(at)) return { ix: at, skipped };
    const step = steps[at]!;
    skipped.push(at);
    if (step.whenUnavailable !== undefined) at = steps.findIndex((s) => s.stepId === step.whenUnavailable);
    else if (step.kind !== undefined && NEVER_SKIPPED_STEP_KINDS.includes(step.kind)) return null;
    else at += 1;
  }
  return null;
}
