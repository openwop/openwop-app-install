/**
 * ADR-1302 D1 — client reviews with a due time on the campaign calendar, and the link
 * from a registered page to its campaign (`CampaignAsset.campaignId`) for the page source.
 * Access is this feature's one client predicate (`clientReaderScopeChecker`) at `workspace:read`;
 * an access read that fails throws, so the source reads `failed` and never "no reviews".
 * A due time is fixed when the review is sent, so it cannot be moved here.
 */
import { calendarPast, inCalendarView, registerCalendarCampaignLinks, registerCampaignCalendar, type CalendarItem } from '../../host/campaignCalendar.js';
import { pageCampaignLinks } from './assetService.js';
import { requestLine } from './campaignAttention.js';
import { listChangeSets } from './changeSetService.js';
import { listClients } from './clientService.js';
import { listRequests } from './requestService.js';
import { CAMPAIGN_OPS_TOGGLE, clientReaderScopeChecker } from './routes.js';
import type { ChangeSetStatus } from './types.js';

function stateOf(status: ChangeSetStatus, past: boolean): CalendarItem['state'] {
  if (status === 'stale') return 'cancelled'; // closed without an answer; it is sent again as a new review
  if (status === 'proposed' || status === 'in_review') return past ? 'overdue' : 'planned';
  return 'done'; // answered
}

export function registerReviewDueCalendar(): void {
  registerCalendarCampaignLinks('page', { featureId: CAMPAIGN_OPS_TOGGLE, read: pageCampaignLinks });
  registerCampaignCalendar('reviews', {
    featureId: CAMPAIGN_OPS_TOGGLE,
    read: async (ctx) => {
      const may = await clientReaderScopeChecker(ctx.tenantId, ctx.reader, 'throw');
      const items: CalendarItem[] = [];
      for (const client of await listClients(ctx.tenantId)) {
        if ((ctx.orgId && client.orgId !== ctx.orgId) || !(await may(client.orgId, 'workspace:read'))) continue;
        ctx.signal.throwIfAborted();
        const due = (await listChangeSets(ctx.tenantId, client.orgId)).filter((cs) => cs.reviewDueAt && inCalendarView(ctx, { at: cs.reviewDueAt, orgId: cs.orgId }));
        if (due.length === 0) continue;
        const requests = new Map((await listRequests(ctx.tenantId, client.orgId)).map((r) => [r.requestId, r]));
        for (const cs of due) {
          const request = requests.get(cs.requestId);
          const at = cs.reviewDueAt!;
          items.push({
            id: `reviews:${cs.changeSetId}`, kind: 'review-due', title: request ? requestLine(request.text) : client.displayName, at, allDay: false, orgId: cs.orgId,
            ...(request?.campaignId ? { campaignId: request.campaignId } : {}),
            state: stateOf(cs.status, calendarPast({ at, allDay: false }, ctx.now)),
            href: `/campaign-ops?org=${encodeURIComponent(cs.orgId)}&request=${encodeURIComponent(cs.requestId)}`,
          });
        }
      }
      return { items };
    },
  });
}
