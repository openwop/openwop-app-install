/**
 * ADR-1302 D1 — scheduled email sends on the campaign calendar, from the schedule rows
 * the minute sweep sends from (ADR 1257). Access is the email routes' own: the toggle,
 * the plan, and `workspace:read` on the send's client.
 */
import { registerCampaignCalendar, calendarPast, inCalendarView, type CalendarItem } from '../../host/campaignCalendar.js';
import { campaignForBrief } from '../../host/campaignRefs.js';
import { orgScopeChecker } from '../featureRoute.js';
import { getCampaign, getTemplate, type Campaign } from './emailService.js';
import { schedules, type ScheduledSend } from './scheduledSends.js';

/** The marketing campaign of a send: its own link, else (rows from before the link) the
 *  campaign of the brief it was drafted from, in the same client. */
async function marketingCampaignOf(send: Campaign): Promise<string | undefined> {
  if (send.marketingCampaignId || !send.sourceBriefId) return send.marketingCampaignId;
  const ref = await campaignForBrief(send.tenantId, send.sourceBriefId);
  return ref?.orgId === send.orgId ? ref.campaignId : undefined;
}

function stateOf(s: ScheduledSend, now: number): CalendarItem['state'] {
  if (s.state === 'scheduled') return calendarPast({ at: s.at, allDay: false }, now) ? 'overdue' : 'planned';
  return s.state === 'sending' ? 'planned' : s.state;
}

export function registerScheduledSendCalendar(): void {
  registerCampaignCalendar('emails', {
    featureId: 'email',
    read: async (ctx) => {
      if (!(await ctx.planIncludes('email'))) return null;
      const may = orgScopeChecker(ctx.tenantId, ctx.reader.userId);
      const items: CalendarItem[] = [];
      for (const s of await schedules.listForTenantIndexed(ctx.tenantId)) {
        if (!inCalendarView(ctx, s) || !(await may(s.orgId, 'workspace:read'))) continue;
        ctx.signal.throwIfAborted();
        const send = await getCampaign(ctx.tenantId, s.orgId, s.campaignId);
        if (!send) continue; // the email was deleted; nothing will be sent
        const [template, campaignId] = await Promise.all([getTemplate(ctx.tenantId, s.orgId, send.templateId), marketingCampaignOf(send)]);
        // Only a send that has not started can be cancelled and scheduled again (ADR 1257 D3).
        const movable = s.state === 'scheduled' || (s.state === 'held' && !s.startedAt);
        items.push({
          id: `emails:${s.campaignId}`, kind: 'email', title: template?.name ?? '', at: s.at, allDay: false, orgId: s.orgId,
          ...(campaignId ? { campaignId } : {}),
          state: stateOf(s, ctx.now), href: `/email?org=${encodeURIComponent(s.orgId)}`,
          ...(movable && (await may(s.orgId, 'workspace:write')) ? { move: 'email' as const } : {}),
        });
      }
      return { items };
    },
  });
}
