/**
 * ADR 1377 — one notice about a page that is not what somebody asked for, to everyone who may
 * publish it and to the person behind it, if that is a person who may still read the page. To the
 * workspace's admins when that is nobody. Best effort: the page is as it is whether or not it is sent.
 * Answers whether it was; the ids are fixed, so it can be sent again.
 */
import { approvalRecipients } from '../../host/approvalAudience.js';
import { resolveEffectiveAccess } from '../../host/accessControlService.js';
import { getNotificationEmitter } from '../../notifications/emitter.js';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('feature.cms.publisherNotice');

/** A signed-in person (`user:<hash>`, or an id with no kind). A key, a run and the host itself are not somebody to tell. */
const isPerson = (subject: string): boolean => /^(?:user:)?[^:]+$/.test(subject);

export async function tellPublishers(at: { tenantId: string; orgId: string; pageId: string }, by: string | undefined, notice: { once: string; type: string; title: string; message: string }): Promise<boolean> {
  try {
    const { refs } = await approvalRecipients(at.tenantId, { kind: 'content-publish', orgId: at.orgId });
    // The same question the page route asks, asked now: somebody who left is told nothing.
    const reads = by !== undefined && isPerson(by) && (await resolveEffectiveAccess(at.tenantId, { subject: by, orgId: at.orgId })).scopes.includes('workspace:read');
    const people = new Set([...(reads ? [by] : []), ...refs]);
    const once = notice.once.replace(/[^a-zA-Z0-9]/g, '-');
    for (const person of people.size > 0 ? people : [undefined]) {
      await getNotificationEmitter().emit({
        notificationId: person ? `${once}-${person.replace(/[^a-zA-Z0-9]/g, '-')}` : once,
        tenantId: at.tenantId, ...(person ? { recipientUserId: person } : { recipientRole: 'admin' as const }),
        type: notice.type, priority: 'high', title: notice.title, message: notice.message,
        actionUrl: `/cms/p/${encodeURIComponent(at.orgId)}/${encodeURIComponent(at.pageId)}`, metadata: { orgId: at.orgId, pageId: at.pageId },
      });
    }
    return true;
  } catch (err) {
    log.warn('publisher_notice_failed', { type: notice.type, pageId: at.pageId, error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}
