/**
 * ADR-1302 D1 — scheduled page publishes and unpublishes on the campaign calendar, read
 * from the schedule markers the minute sweep uses (never a page scan). Access is the CMS
 * routes' own `workspace:read` on the page's client; changing a schedule needs the
 * publish right its route asks for (`host:content:publish`), a page in a state that route accepts and, for a publish, the
 * approval gate off (when it is on, the inbox is the only way to publish). A page has no
 * campaign of its own: the link is the asset campaign-ops registered for it, and a page
 * without one is in the all-campaigns view only.
 */
import { calendarCampaignLinks, calendarPast, inCalendarView, registerCampaignCalendar, type CalendarItem } from '../../host/campaignCalendar.js';
import { orgScopeChecker } from '../featureRoute.js';
import { canSchedulePublish, canScheduleUnpublish, getPage, listPageScheduleMarkers, type Page } from './cmsService.js';
import { isApprovalGateOn } from './contentApproval.js';

export function registerPageScheduleCalendar(): void {
  registerCampaignCalendar('pages', {
    featureId: null, // the CMS is always on (ADR 0027)
    read: async (ctx) => {
      const may = orgScopeChecker(ctx.tenantId, ctx.reader.userId);
      const [markers, links] = await Promise.all([listPageScheduleMarkers(ctx.tenantId), calendarCampaignLinks(ctx, 'page')]);
      // Without the links, which pages are this campaign's is unknown: unavailable, not none.
      if (!links && ctx.campaignId) return null;
      const gates = new Map<string, Promise<boolean>>();
      const gated = (orgId: string): Promise<boolean> => {
        let gate = gates.get(orgId);
        if (!gate) { gate = isApprovalGateOn(ctx.tenantId, orgId, ctx.planExemption ?? undefined); gates.set(orgId, gate); }
        return gate;
      };
      const movable = async (page: Page, lane: 'publish' | 'unpublish'): Promise<boolean> => {
        if (!(await may(page.orgId, 'host:content:publish'))) return false;
        return lane === 'publish' ? canSchedulePublish(page) && !(await gated(page.orgId)) : canScheduleUnpublish(page);
      };
      const items: CalendarItem[] = [];
      for (const m of markers) {
        const campaignId = links?.get(m.pageId);
        if (ctx.campaignId && campaignId !== ctx.campaignId) continue;
        if (!inCalendarView(ctx, m) || !(await may(m.orgId, 'workspace:read'))) continue;
        ctx.signal.throwIfAborted();
        const page = await getPage(ctx.tenantId, m.orgId, m.pageId);
        // A marker can outlive its schedule; the page row is the truth.
        const at = m.lane === 'publish' ? page?.scheduledPublishAt : page?.scheduledUnpublishAt;
        if (!page || !at) continue;
        items.push({
          id: `pages:${page.pageId}:${m.lane}`, kind: m.lane === 'publish' ? 'page-publish' : 'page-unpublish', title: page.title, at, allDay: false, orgId: page.orgId,
          ...(campaignId ? { campaignId } : {}),
          state: calendarPast({ at, allDay: false }, ctx.now) ? 'overdue' : 'planned',
          href: `/cms/p/${encodeURIComponent(page.orgId)}/${encodeURIComponent(page.pageId)}`,
          ...((await movable(page, m.lane)) ? { move: 'page' as const } : {}),
        });
      }
      return { items };
    },
  });
}
