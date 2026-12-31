/**
 * ADR-1302 D1 — scheduled social posts on the campaign calendar. Access is the post
 * routes' own: the toggle and `workspace:read` on the post's client. No `href`: this
 * build has no screen for posts, only the API.
 */
import { calendarPast, inCalendarView, registerCampaignCalendar, type CalendarItem } from '../../host/campaignCalendar.js';
import { orgScopeChecker } from '../featureRoute.js';
import { EDITABLE, listScheduledPosts } from './postService.js';
import { SOCIAL_PUBLISHING_TOGGLE } from './routes.js';
import type { SocialPostStatus } from './types.js';

const TITLE_MAX = 80;
const titleOf = (text: string): string => {
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX - 1).join('')}…` : chars.join('');
};

function stateOf(status: SocialPostStatus, past: boolean): CalendarItem['state'] {
  switch (status) {
    case 'published': return 'done';
    case 'canceled': return 'cancelled';
    case 'failed': return 'held';
    case 'publishing':
    case 'processing': return 'planned';
    case 'draft':
    case 'pending_approval':
    case 'scheduled': return past ? 'overdue' : 'planned';
  }
}

export function registerSocialPostCalendar(): void {
  registerCampaignCalendar('posts', {
    featureId: SOCIAL_PUBLISHING_TOGGLE,
    read: async (ctx) => {
      const may = orgScopeChecker(ctx.tenantId, ctx.reader.userId);
      const items: CalendarItem[] = [];
      for (const { post, at } of await listScheduledPosts(ctx.tenantId)) {
        if (!inCalendarView(ctx, { at, orgId: post.orgId }) || !(await may(post.orgId, 'workspace:read'))) continue;
        items.push({
          id: `posts:${post.postId}`, kind: 'post', title: titleOf(post.text), at, allDay: false, orgId: post.orgId,
          ...(post.campaignId ? { campaignId: post.campaignId } : {}),
          state: stateOf(post.status, calendarPast({ at, allDay: false }, ctx.now)),
          ...(EDITABLE.includes(post.status) && (await may(post.orgId, 'workspace:write')) ? { move: 'post' as const } : {}),
        });
      }
      return { items };
    },
  });
}
