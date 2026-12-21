/**
 * ADR 0820 §7 / ADR 1157 P1 (issue 6184) — Comments' READ-ONLY data exporter for
 * the portability lapsed-data door (`host/featureDataExport.ts`; the CRM exporter
 * is the reference). One section, `comments`: every thread row of the workspace,
 * internal and shared, roots and replies, with anchors, intent, visibility,
 * status, `resolvedBy` and `parentId` as stored. List calls only: no write, no
 * mutation event, no run, no model call. Tenant-scoped to the `tenantId` given;
 * workspace-wide (the door is admin-class, `host:billing:manage`).
 *
 * A person's own comments go out through the other lane, the ADR 1170 subject
 * exporter (`exportCommentsSubject`), which masks other participants.
 */
import { listWorkspaceComments } from './commentsService.js';
import type { FeatureDataSections } from '../../host/featureDataExport.js';

export async function exportCommentsData(tenantId: string): Promise<FeatureDataSections> {
  return { comments: await listWorkspaceComments(tenantId) };
}
