/**
 * ADR-1326 D1 — what the router is told about a visitor, and which step can really be
 * served. The public `next` route and the post-purchase offer walk
 * (`offerDecisions.ts` `currentOfferStep`) both read here: if they were told different
 * things, a buyer would be shown one offer and refused it on accept.
 */
import { servingDefaults } from '../../host/experiments/serveDefaults.js';
import { resolveServedStepIx, type RoutingContext } from './funnelRouting.js';
import { stepPagePublished, type Funnel } from './funnelsService.js';

type VisitorFacts = Pick<RoutingContext, 'utm' | 'device'>;

/**
 * The visitor's own facts (link tags, device). An org on defaults (RTE-07) ignores the
 * rules keyed on them; outcome and answer rules are the funnel's own flow and still
 * apply. The switch is read only when this funnel has such a rule and there is a fact
 * for it to match.
 */
export async function visitorFacts(tenantId: string, funnel: Pick<Funnel, 'orgId' | 'steps'>, facts: VisitorFacts): Promise<VisitorFacts> {
  const rules = funnel.steps.flatMap((s) => s.routing ?? []);
  const utm = facts.utm && Object.keys(facts.utm).length > 0 && rules.some((r) => r.when?.utm) ? facts.utm : undefined;
  const device = facts.device && rules.some((r) => r.when?.device) ? facts.device : undefined;
  if ((!utm && !device) || await servingDefaults(tenantId, funnel.orgId)) return {};
  return { ...(utm ? { utm } : {}), ...(device ? { device } : {}) };
}

/** Where a visitor routed to step `ix` lands: that step, or its fallback while its page
 *  is not published. `null` when no step can be served. */
export async function servedStep(tenantId: string, funnel: Pick<Funnel, 'orgId' | 'steps'>, ix: number): Promise<{ ix: number; skipped: number[] } | null> {
  return resolveServedStepIx(funnel.steps, ix, (at) => stepPagePublished(tenantId, funnel.orgId, funnel.steps[at]!));
}
