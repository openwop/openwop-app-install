/**
 * ADR-1302 D1/D2 — the milestones of campaigns' linked projects on the campaign calendar.
 * They stay on the project's charter; this only reads them. Access is the project list's
 * own rule (`listVisibleProjects`), so a project the caller cannot open is absent. A
 * project no campaign is linked to is not campaign work and is left out.
 */
import { calendarCampaignLinks, calendarPast, calendarPlace, registerCampaignCalendar, type CalendarItem } from '../../host/campaignCalendar.js';
import { listVisibleProjects } from './projectsService.js';

export function registerMilestoneCalendar(): void {
  registerCampaignCalendar('milestones', {
    featureId: null, // projects are always on (ADR 0046)
    read: async (ctx) => {
      const campaignOf = await calendarCampaignLinks(ctx, 'project');
      if (!campaignOf) return null;
      if (campaignOf.size === 0) return { items: [] };
      const items: CalendarItem[] = [];
      let undated = 0;
      for (const { project, level } of await listVisibleProjects(ctx.tenantId, ctx.reader.subject)) {
        const campaignId = campaignOf.get(project.id);
        if (!campaignId || (ctx.campaignId && campaignId !== ctx.campaignId) || (ctx.orgId && project.orgId !== ctx.orgId)) continue;
        if (project.charter?.status === 'archived') continue;
        for (const m of project.charter?.milestones ?? []) {
          if (!m.dueDate) continue;
          const place = calendarPlace(m.dueDate);
          if (!place) { undated += 1; continue; }
          items.push({
            id: `milestones:${project.id}:${m.id}`, kind: 'milestone', title: m.title, ...place, orgId: project.orgId, campaignId,
            state: m.done ? 'done' : calendarPast(place, ctx.now) ? 'overdue' : 'planned',
            href: `/projects/${encodeURIComponent(project.id)}`,
            ...(level === 'write' ? { move: 'milestone' as const } : {}),
          });
        }
      }
      return { items, undated };
    },
  });
}
