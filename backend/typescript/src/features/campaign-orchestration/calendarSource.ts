/**
 * ADR-1302 D1 — the campaign's own dates on the calendar: its planned start and end
 * (`schedule`) and its goal date (`goal.outcome.by`), changed by the campaign PATCH.
 * Also answers which campaign a linked project belongs to, for the milestone source.
 *
 * Access is the campaign routes' own rule (`campaignScopeChecker`).
 */
import { calendarPast, registerCalendarCampaignLinks, registerCampaignCalendar, type CalendarItem } from '../../host/campaignCalendar.js';
import { campaignScopeChecker } from './autonomyAccess.js';
import { campaignIdsByProject } from './campaignProject.js';
import { listCampaigns } from './campaignService.js';
import { stopOf, type MarketingCampaign } from './types.js';

/** Archived campaigns are left out of the all-campaigns view, as on the home. */
export const onCalendar = (c: MarketingCampaign, campaignId: string | undefined): boolean => (campaignId ? c.id === campaignId : c.status !== 'archived');

function stateOf(c: MarketingCampaign, kind: 'campaign-start' | 'campaign-end' | 'goal', past: boolean): CalendarItem['state'] {
  const stop = stopOf(c);
  if (stop === 'archived') return 'cancelled';
  if (c.status === 'completed') return 'done';
  if (kind === 'campaign-start' && past && c.status !== 'draft') return 'done';
  if (stop === 'paused') return 'held';
  // Whether the goal was MET is a result, not a date: a past goal date claims nothing.
  return past && kind !== 'goal' ? 'overdue' : 'planned';
}

export function registerCampaignDatesCalendar(): void {
  registerCalendarCampaignLinks('project', { featureId: null, read: campaignIdsByProject });
  registerCampaignCalendar('campaigns', {
    featureId: 'campaign-orchestration',
    read: async (ctx) => {
      const may = campaignScopeChecker(ctx.tenantId, { subject: ctx.reader.subject });
      const items: CalendarItem[] = [];
      for (const c of await listCampaigns(ctx.tenantId, ctx.orgId)) {
        if (!onCalendar(c, ctx.campaignId) || !(await may(c.orgId, 'workspace:read'))) continue;
        const canMove = await may(c.orgId, 'workspace:write');
        const dates = [
          ['campaign-start', 'start', c.schedule?.startDate], ['campaign-end', 'end', c.schedule?.endDate], ['goal', 'goal', c.goal?.outcome.by?.slice(0, 10)],
        ] as const;
        for (const [kind, field, at] of dates) {
          if (!at) continue;
          items.push({
            id: `campaigns:${c.id}:${field}`, kind, title: c.name, at, allDay: true, orgId: c.orgId, campaignId: c.id,
            state: stateOf(c, kind, calendarPast({ at, allDay: true }, ctx.now)),
            href: `/campaign-studio/campaigns/${encodeURIComponent(c.id)}/plan`,
            ...(canMove ? { move: 'campaign' as const } : {}),
          });
        }
      }
      return { items };
    },
  });
}
