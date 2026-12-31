/**
 * ADR 0755 correction (2026-12-23) — tell a shared workspace's admins, once, that it has
 * webhooks nobody is recorded for.
 *
 * Those webhooks were registered before the registrant was stored, when any member could
 * add one, and they keep receiving the full events. The Operations → Webhooks page marks
 * them; this is what sends an admin there. Runs once per boot (`onStart`) and when the
 * `operations` feature is written, no daemon.
 *
 * - **Where:** a workspace several people share (`isMultiMemberWorkspace`), and only while
 *   the `operations` feature is on there, because the page the notice links to is behind
 *   it. A workspace without it is left unmarked and asked again when it is turned on.
 * - **Once:** the notice has a fixed id per workspace, so sending it again adds nothing. A
 *   durable marker follows the send, so a notice someone deleted does not come back. In
 *   that order a crash between the two sends the same ids again, never nothing.
 *   `claimOnce` would not do for the marker: its rows are pruned after a week.
 * - **What it says:** how many, and where to look. Never an address.
 */
import { createHash } from 'node:crypto';
import type { Storage } from '../../storage/storage.js';
import { createLogger } from '../../observability/logger.js';
import { getNotificationEmitter, type RecordInput } from '../../notifications/emitter.js';
import { isMultiMemberWorkspace } from '../../host/accessControlService.js';
import { defineCollection } from '../../host/dataCatalog.js';
import { registerToggleWriteListener, resolveOne } from '../../host/featureToggles/service.js';

const log = createLogger('operations.unknownRegistrantNotice');

export const UNKNOWN_REGISTRANT_NOTICE_TYPE = 'openwop-app.operations.webhooks-unknown-registrant';

interface NoticeSent { tenantId: string; sentAt: string }

const sent = defineCollection<NoticeSent>({
  name: 'operations:webhook-registrant-notice',
  owner: 'operations',
  description: 'Marks that a workspace\'s admins were told once about webhooks whose registrant was never recorded',
  idOf: (r) => r.tenantId,
  tenantOf: (r) => r.tenantId,
  tenantKey: 'indexed',
  pii: [],
  erasure: 'not-subject-keyed',
  retention: { kind: 'permanent', reason: 'the notice is sent once per workspace, so the marker lives as long as the workspace' },
  schema: {
    type: 'object',
    required: ['tenantId', 'sentAt'],
    additionalProperties: false,
    properties: { tenantId: { type: 'string', minLength: 1 }, sentAt: { type: 'string', minLength: 1 } },
  },
});

/** Send under its fixed id. An id that is already there counts as sent. */
async function sendOnce(storage: Storage, notice: RecordInput & { notificationId: string }): Promise<void> {
  try {
    await getNotificationEmitter().emit(notice);
  } catch (err) {
    // A second instance may have written the same ids first. One row per admin: the emitter
    // skips the ids it finds, so asking again succeeds. A single shared row: look for it.
    if (await storage.getNotification(notice.notificationId)) return;
    log.info('unknown_registrant_notice_retry', { tenantId: notice.tenantId, error: err instanceof Error ? err.message : String(err) });
    await getNotificationEmitter().emit(notice);
  }
}

/** Returns the number of workspaces THIS call told. */
export async function sendUnknownRegistrantNotices(storage: Storage, now: number = Date.now()): Promise<number> {
  let told = 0;
  for (const tenantId of await storage.listTenantsWithUnknownWebhookCreators()) {
    if (!isMultiMemberWorkspace(tenantId)) continue;
    try {
      if ((await resolveOne('operations', { tenantId }))?.enabled !== true) {
        log.info('unknown_registrant_notice_waits', { tenantId, reason: 'operations_off' });
        continue;
      }
      if (await sent.get(tenantId)) continue;
      const count = (await storage.listWebhooks({ tenantId })).filter((w) => w.createdBy === undefined).length;
      if (count === 0) continue;
      await sendOnce(storage, {
        notificationId: `webhook-registrants-${createHash('sha256').update(tenantId).digest('hex').slice(0, 32)}`,
        tenantId,
        recipientRole: 'admin',
        type: UNKNOWN_REGISTRANT_NOTICE_TYPE,
        priority: 'high',
        title: count === 1 ? 'A webhook was registered by an unknown member' : `${count} webhooks were registered by unknown members`,
        message: `${count === 1 ? 'It keeps' : 'They keep'} sending this workspace's events to an outside address. Open Webhooks to keep or delete ${count === 1 ? 'it' : 'each one'}.`,
        actionUrl: '/operations/webhooks',
        metadata: { count },
      });
      if (await sent.putIfAbsent({ tenantId, sentAt: new Date(now).toISOString() })) told += 1;
    } catch (err) {
      log.warn('unknown_registrant_notice_failed', { tenantId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return told;
}

/** A workspace that had `operations` off at boot is told when it is turned on. */
export function noticeWhenOperationsTurnsOn(storage: Storage): void {
  registerToggleWriteListener('operations-unknown-registrant-notice', async ({ ids }) => {
    if (ids.includes('operations')) await sendUnknownRegistrantNotices(storage);
  });
}

/** Boot: one pass, off the boot path. A failure is logged and the next boot asks again. */
export function startUnknownRegistrantNotice(storage: Storage): void {
  noticeWhenOperationsTurnsOn(storage);
  void sendUnknownRegistrantNotices(storage).catch((err: unknown) => {
    log.warn('unknown_registrant_notice_failed', { error: err instanceof Error ? err.message : String(err) });
  });
}
