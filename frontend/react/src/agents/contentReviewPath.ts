import type { PendingApproval } from './approvalsClient.js';

/** Where the content of a `content-publish` review is read: its page, or its site release. */
export function contentReviewPath(a: Pick<PendingApproval, 'kind' | 'orgId' | 'pageId' | 'releaseId'>): string | null {
  if (a.kind !== 'content-publish' || !a.orgId) return null;
  if (a.releaseId) return `/cms/releases/${encodeURIComponent(a.orgId)}/${encodeURIComponent(a.releaseId)}`;
  return a.pageId ? `/cms/p/${encodeURIComponent(a.orgId)}/${encodeURIComponent(a.pageId)}` : null;
}
