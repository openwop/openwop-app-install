/** ADR-1307 D1 — a funnel takes comments, whole. Its step pages are `cms_page` targets already. */
import { pruneThreadsForDeletedResources, registerCommentTarget } from '../comments/commentsService.js';
import { getFunnel } from './funnelsService.js';

export function registerFunnelCommentTarget(): void {
  registerCommentTarget('funnels.funnel', {
    featureId: 'funnels',
    async validate(tenantId, orgId, resourceId) {
      const f = await getFunnel(tenantId, orgId, resourceId);
      return f ? { title: f.name, ownerId: f.createdBy, restricted: false } : null;
    },
  });
}

/** A deleted funnel leaves no surface for its threads. */
export const pruneFunnelComments = (tenantId: string, funnelId: string): Promise<number> =>
  pruneThreadsForDeletedResources(tenantId, 'funnels.funnel', [funnelId]);
