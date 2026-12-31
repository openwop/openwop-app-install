/**
 * ADR-1302 D1 — scheduled launches on the campaign calendar. The launch job is the one
 * record of the time (`scheduledLaunch.ts`), so this reads it and keeps no copy.
 * Access is the campaign routes' own rule, as for every autopilot route.
 */
import { calendarPast, registerCampaignCalendar, type CalendarItem } from '../../host/campaignCalendar.js';
import { campaignScopeChecker } from '../campaign-orchestration/autonomyAccess.js';
import { onCalendar } from '../campaign-orchestration/calendarSource.js';
import { listCampaigns } from '../campaign-orchestration/campaignService.js';
import type { MarketingCampaign } from '../campaign-orchestration/types.js';
import { AUTOPILOT_TOGGLE } from './ids.js';
import { closedReason, readScheduledLaunch } from './scheduledLaunch.js';

/** One point read per campaign; this many at once. */
const READ_BATCH = 25;

export function registerScheduledLaunchCalendar(): void {
  registerCampaignCalendar('launches', {
    featureId: AUTOPILOT_TOGGLE,
    read: async (ctx) => {
      const may = campaignScopeChecker(ctx.tenantId, { subject: ctx.reader.subject });
      const campaigns: MarketingCampaign[] = [];
      for (const c of await listCampaigns(ctx.tenantId, ctx.orgId)) {
        if (onCalendar(c, ctx.campaignId) && (await may(c.orgId, 'workspace:read'))) campaigns.push(c);
      }
      const items: CalendarItem[] = [];
      for (let i = 0; i < campaigns.length; i += READ_BATCH) {
        ctx.signal.throwIfAborted();
        await Promise.all(campaigns.slice(i, i + READ_BATCH).map(async (c) => {
          const launch = await readScheduledLaunch(ctx.tenantId, c.id);
          if (!launch) return;
          const at = launch.launchAt;
          const pending = launch.state === 'pending';
          items.push({
            id: `launches:${c.id}`, kind: 'launch', title: c.name, at, allDay: false, orgId: c.orgId, campaignId: c.id,
            // `skipped`: it was due and did not start, so it waits on a person.
            state: launch.state === 'started' ? 'done' : !pending ? 'held' : calendarPast({ at, allDay: false }, ctx.now) ? 'overdue' : 'planned',
            href: `/campaign-studio/campaigns/${encodeURIComponent(c.id)}/launch`,
            // A closed or live campaign's launch time is refused by its route.
            ...(pending && !closedReason(c) && (await may(c.orgId, 'workspace:write')) ? { move: 'launch' as const } : {}),
          });
        }));
      }
      return { items };
    },
  });
}
