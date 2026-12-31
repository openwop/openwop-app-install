/**
 * ADR 1390 (issue 5922) — "Margaret is waiting for your reply". Tells a person that
 * someone in a shared chat needs an answer from them, with a link to reply.
 *
 * Fires on a PERSON's message, never on a step that suspends, in two cases:
 *  - it addresses `@channel`: everyone else in the channel or group;
 *  - the chat is between exactly two people, with no agent in it: the other one.
 *    With an agent there, a plain message may be for the agent, so it says nothing.
 *
 * One notice per person per chat until they open it: its id is derived from their read
 * marker, so more messages before they read add nothing. Reading the chat marks it read.
 * Best-effort, like `channelActivityNotify`: a failure never affects the message.
 */
import { createHash } from 'node:crypto';
import type { ChatMessageRecord } from '../types.js';
import { getConversationMeta } from './conversationStore.js';
import { getReadMarker } from './conversationReadState.js';
import { hostExtStorage } from './hostExtPersistence.js';
import { getNotificationEmitter } from '../notifications/emitter.js';
import { isNotificationMuted } from './notificationPolicy.js';
import { resolveSubjectDisplays } from './subjectDisplay.js';
import { extractMessageText } from './chatMessageText.js'; // NOT chatMessageBus — that would form a cycle
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.replyWaitingNotify');

/** Mirrored in the frontend `KNOWN_TYPES` and the preferences route's list. */
export const REPLY_WAITING_NOTIFICATION_TYPE = 'chat.reply_waiting';
const SNIPPET_MAX = 140;

async function noticeId(tenantId: string, conversationId: string, subjectRef: string): Promise<string> {
  const readAt = (await getReadMarker(tenantId, conversationId, subjectRef))?.lastReadAt ?? 'never';
  return `reply-waiting.${createHash('sha256').update(JSON.stringify([tenantId, conversationId, subjectRef, readAt])).digest('hex').slice(0, 40)}`;
}

async function markNoticeRead(id: string): Promise<void> {
  const storage = hostExtStorage();
  if ((await storage.getNotification(id))?.status === 'unread') await storage.updateNotificationStatus(id, 'read', new Date().toISOString());
}

/** Call BEFORE the person's read marker moves: the notice is found through the old one. */
export async function clearReplyWaiting(tenantId: string, conversationId: string, subjectRef: string): Promise<void> {
  try { await markNoticeRead(await noticeId(tenantId, conversationId, subjectRef)); }
  catch (err) { log.warn('reply_waiting_clear_failed', { conversationId, error: String(err) }); }
}

export async function notifyReplyWaiting(tenantId: string | undefined, record: ChatMessageRecord, addressesAll: boolean): Promise<void> {
  const author = record.authorSubject;
  if (!tenantId || record.role !== 'user' || !author?.startsWith('user:')) return;
  try {
    const conversationId = record.sessionId;
    const meta = await getConversationMeta(tenantId, conversationId);
    if (!meta || (meta.type !== 'channel' && meta.type !== 'group')) return;
    const members = new Set((meta.participants ?? []).map((p) => p.subjectRef));
    if (meta.ownerUserId) members.add(`user:${meta.ownerUserId}`);
    const people = [...members].filter((s) => s.startsWith('user:'));
    if (!addressesAll && (people.length !== 2 || people.length !== members.size)) return;

    const emitter = getNotificationEmitter();
    const storage = hostExtStorage();
    const waiting: Array<{ subject: string; userId: string; id: string }> = [];
    for (const subject of people) {
      if (subject === author) continue;
      const userId = subject.slice('user:'.length);
      if (await isNotificationMuted(tenantId, userId, { conversationId, type: REPLY_WAITING_NOTIFICATION_TYPE, priority: 'normal' })) continue;
      const id = await noticeId(tenantId, conversationId, subject);
      if (!(await storage.getNotification(id))) waiting.push({ subject, userId, id });
    }
    if (waiting.length === 0) return;

    const name = (await resolveSubjectDisplays(tenantId, [author])).get(author)?.displayName;
    const where = meta.channel?.name ? `#${meta.channel.name}: ` : '';
    const snippet = extractMessageText(record.content).replace(/\s+/g, ' ').trim().slice(0, SNIPPET_MAX);
    await emitter.emitMany(waiting.map(({ userId, id }) => ({
      notificationId: id,
      tenantId,
      recipientUserId: userId,
      type: REPLY_WAITING_NOTIFICATION_TYPE,
      priority: 'normal' as const,
      title: `${name || 'Someone'} is waiting for your reply`,
      message: `${where}${snippet}`,
      actionUrl: `/chat?conversation=${encodeURIComponent(conversationId)}`,
      metadata: { conversationId, authorSubject: author },
    })));
    // Someone who read the chat while this was being written has nothing waiting.
    for (const { subject, id } of waiting) {
      if ((await noticeId(tenantId, conversationId, subject)) !== id) await markNoticeRead(id);
    }
  } catch (err) {
    log.warn('reply_waiting_notify_failed', { conversationId: record.sessionId, error: String(err) });
  }
}
