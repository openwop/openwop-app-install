/**
 * ADR-1302 D1 — a production plan's deliverables on the campaign calendar. Access is the
 * plan routes' own: the toggle and `workspace:read` on the plan's client. A deliverable
 * is changed in the plan, so it cannot be moved here.
 *
 * Generating again writes a NEW plan, so one brief can hold several. The calendar shows
 * the plans a person accepted, else only the newest draft, never one deliverable twice.
 */
import { calendarPast, calendarPlace, inCalendarView, registerCampaignCalendar, type CalendarItem } from '../../host/campaignCalendar.js';
import { campaignForBrief } from '../../host/campaignRefs.js';
import { orgScopeChecker } from '../featureRoute.js';
import { listTenantPlans, type ProductionPlan } from './productionService.js';

/** `plans` is newest first. */
export function currentPlans(plans: readonly ProductionPlan[]): ProductionPlan[] {
  const briefOf = (p: ProductionPlan): string => `${p.orgId}::${p.briefId}`;
  const accepted = new Set(plans.filter((p) => p.briefId && p.status !== 'draft').map(briefOf));
  const drafted = new Set<string>();
  return plans.filter((p) => {
    if (!p.briefId || p.status !== 'draft') return true;
    if (accepted.has(briefOf(p)) || drafted.has(briefOf(p))) return false;
    drafted.add(briefOf(p));
    return true;
  });
}

export function registerProductionCalendar(): void {
  registerCampaignCalendar('production', {
    featureId: 'production',
    read: async (ctx) => {
      const may = orgScopeChecker(ctx.tenantId, ctx.reader.userId);
      const items: CalendarItem[] = [];
      let undated = 0;
      for (const plan of currentPlans(await listTenantPlans(ctx.tenantId))) {
        if (plan.timeline.milestones.length === 0 || (ctx.orgId && plan.orgId !== ctx.orgId) || !(await may(plan.orgId, 'workspace:read'))) continue;
        // Dates first: finding the plan's campaign is a read, so it is asked only for a plan
        // with something to show. A workspace keeps every plan it ever made.
        const placed = plan.timeline.milestones.map((m, i) => ({ title: m.deliverable, i, place: calendarPlace(m.date) }));
        const shown = placed.flatMap(({ place, ...m }) => (place && inCalendarView(ctx, { at: place.at, orgId: plan.orgId }) ? [{ ...m, place }] : []));
        const dateless = placed.filter((m) => !m.place).length;
        // Which campaign a date that cannot be placed belongs to matters only to one campaign's view.
        if (shown.length === 0 && (dateless === 0 || !ctx.campaignId)) { undated += dateless; continue; }
        ctx.signal.throwIfAborted();
        const ref = plan.briefId ? await campaignForBrief(ctx.tenantId, plan.briefId) : null;
        const campaignId = ref?.orgId === plan.orgId ? ref.campaignId : undefined;
        if (ctx.campaignId && campaignId !== ctx.campaignId) continue;
        undated += dateless;
        for (const { title, i, place } of shown) {
          items.push({
            id: `production:${plan.planId}:${i}`, kind: 'deliverable', title, ...place, orgId: plan.orgId,
            ...(campaignId ? { campaignId } : {}),
            state: plan.status === 'completed' ? 'done' : calendarPast(place, ctx.now) ? 'overdue' : 'planned',
            href: `/production?plan=${encodeURIComponent(plan.planId)}`,
          });
        }
      }
      return { items, undated };
    },
  });
}
