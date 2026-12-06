/**
 * ADR 1042 D8 — subject erasure (ADR 0464) for the channel core's stores.
 *
 * Two kinds of subject live here, and one eraser handles both, because a
 * `SubjectEraser` is handed one key and does not know which kind it is:
 *
 *  • An APP USER who owns channel threads (`ownerUserId` on approved senders,
 *    threads and owed replies). Matched through `subjectKeyForms`, the same
 *    spellings every other eraser uses (`user:<id>`, the bare id, …).
 *  • An EXTERNAL PERSON writing in from a channel (a WhatsApp E.164 number, a
 *    Telegram/Slack/Discord user id, a relay peer). Matched EXACTLY on
 *    `senderId` or `chatId`: no normalisation, no prefix or substring match, so a
 *    key cannot reach a different person's rows.
 *
 * Per store:
 *  • `channel-ingress:sender`  — DELETED. The row is an approval about one
 *    person; erasing either side ends it (the owner can no longer be the paired
 *    owner; the external sender is no longer approved).
 *  • `channel-ingress:pending` — DELETED. It is only "this person wrote in".
 *  • `channel-ingress:thread`  — for the OWNER, or for the one external person of
 *    a one-to-one chat (matched on the chat id OR on the senders seen there, since a
 *    Slack DM's chat id is not the person's id): DELETED, together with the main-chat
 *    conversation it created (the chat session and every message in it, and the
 *    conversation meta). For one writer in a GROUP: only their messages are redacted
 *    in place (security review M5), and the group conversation stays. The transcript is the external person's words and the owner's
 *    agent's replies, nothing else; the generic chat-post eraser would NOT reach
 *    it, because those rows carry no `authorSubject` (they were written by the
 *    host, not by a signed-in author).
 *  • `channel-ingress:reply`   — DELETED. An owed reply to an erased person must
 *    never be sent.
 *  • `channel-ingress:settings` — for a CONNECTION lane the bot handle is the
 *    connected account's handle, and a person may connect their own account.
 *    DELETED when the lane's connection is the subject's (a USER-scoped
 *    connection owned by them) or is already gone (CHAN-F19 #10). The revoke
 *    consumer also deletes it, but the lifecycle seam swallows its failures.
 *    Kept for org/workspace connections: their account is the workspace's, the
 *    scope the connections eraser draws (ADR 0780 D4). A RELAY lane's row has no
 *    handle (the route refuses one) — agent id and model only — so it stays.
 *
 * Runs (round 3): a deleted DM or owner thread also deletes every conversation run
 * it opened (`runIds`), which deletes their event logs. Residual, GROUPS only: an
 * erased group writer's turns stay in the group run's `conversation.exchanged`
 * events (fenced text + `sender="…"`), since this host has no per-event redaction
 * path; they live until the run is deleted or retained out.
 */
import { registerSubjectEraser, type SubjectEraseReport } from '../../host/subjectErasure.js';
import { subjectKeyForms } from '../../host/subjectErasureRedaction.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { hostExtStorage } from '../../host/hostExtPersistence.js';
import { deleteConversationMeta } from '../../host/conversationStore.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { channelIngressStores, deleteChannelConversationMarker, laneKeyOf } from './stores.js';
import { actingUserIds, getConnection } from '../connections/connectionsService.js';

/** `laneKeyOf` for a connection lane: `conn:<connectionId>`. */
const CONNECTION_LANE = 'conn:';

/** The placeholder a redacted group message keeps (the row stays: other people's thread order). */
export const ERASED_CHANNEL_MESSAGE = '[message removed: the sender\'s data was erased]';

/** Did `senderId` write this stored transcript message? (The ingress stamps `meta.channelSender`.) */
function writtenBy(meta: string | null, senderId: string): boolean {
  if (!meta) return false;
  try {
    const m = JSON.parse(meta) as { channelSender?: { senderId?: unknown } };
    return m.channelSender?.senderId === senderId;
  } catch { return false; }
}

export async function eraseChannelIngressSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey) return { rowsTouched: 0 };
  const owner = subjectKeyForms(subjectKey).forms;
  const external = (id: string | undefined): boolean => id !== undefined && id === subjectKey;
  const s = channelIngressStores;
  const storage = hostExtStorage();
  let rowsTouched = 0;

  for (const row of await s.senders.listForTenantIndexed(tenantId)) {
    if (owner.has(row.ownerUserId) || external(row.senderId)) { await s.senders.delete(row.key); rowsTouched += 1; }
  }
  for (const row of await s.pending.listForTenantIndexed(tenantId)) {
    if (external(row.senderId) || external(row.chatId)) { await s.pending.delete(row.key); rowsTouched += 1; }
  }
  for (const row of await s.replies.listForTenantIndexed(tenantId)) {
    if (owner.has(row.ownerUserId) || external(row.chatId) || external(row.senderId)) { await s.replies.delete(row.exchangeKey); rowsTouched += 1; }
  }
  // Review M5 — the uncapped who-wrote-where index: every thread this person ever
  // wrote in, however early (the old capped list kept only the latest 50).
  const wroteIn = new Set<string>();
  // CHAN-F5 — the OTHER writers' index rows, by thread, so a thread this erasure
  // deletes takes its whole index with it. Without this, erasing an owner left
  // every outsider's (lane, sender, thread) row pointing at a deleted thread: the
  // only part of the index that grew without bound, and outsider ids kept for
  // nothing. Deliberately NOT a sweep of rows whose thread is missing: ingress
  // writes the index row BEFORE the thread (`ensureThread`), so such a sweep
  // would race a first message and lose its writer from the index.
  const othersByThread = new Map<string, string[]>();
  for (const r of await s.senderThreads.listForTenantIndexed(tenantId)) {
    if (!external(r.senderId)) {
      const keys = othersByThread.get(r.threadKey);
      if (keys) keys.push(r.key); else othersByThread.set(r.threadKey, [r.key]);
      continue;
    }
    wroteIn.add(r.threadKey);
    await s.senderThreads.delete(r.key);
    rowsTouched += 1;
  }
  for (const row of await s.threads.listForTenantIndexed(tenantId)) {
    const wroteHere = wroteIn.has(row.threadKey);
    const ownersThread = owner.has(row.ownerUserId);
    // A one-person chat IS that person's conversation (a DM's chat id is often not
    // their id — a Slack `D…` channel — so the senders seen there count too).
    const theirDm = !row.isGroup && (external(row.chatId) || wroteHere);
    if (ownersThread || theirDm) {
      // The conversation it created goes with it: messages, header, meta, and every
      // conversation run it opened (deleting a run deletes its event log too).
      await storage.deleteChatSession(tenantId, row.conversationId);
      await deleteConversationMeta(tenantId, row.conversationId);
      for (const runId of new Set([...(row.runIds ?? []), ...(row.runId ? [row.runId] : [])])) {
        const run = await storage.getRun(runId);
        if (run && run.tenantId === tenantId) await storage.deleteRun(runId);
      }
      await deleteChannelConversationMarker(tenantId, row.conversationId);
      await s.threads.delete(row.threadKey);
      rowsTouched += 1;
      // Housekeeping, not this subject's rows, so not counted in rowsTouched.
      for (const key of othersByThread.get(row.threadKey) ?? []) await s.senderThreads.delete(key);
      continue;
    }
    if (!row.isGroup || !wroteHere) continue;
    // A group: only THEIR messages go (redacted in place, so the others' thread
    // keeps its order); the group conversation stays.
    for (const m of await storage.listChatSessionMessages(row.conversationId)) {
      if (m.role !== 'user' || !writtenBy(m.meta, subjectKey)) continue;
      await storage.updateChatMessageContent(row.conversationId, m.messageId, JSON.stringify({ role: 'user', content: ERASED_CHANNEL_MESSAGE }), null);
      rowsTouched += 1;
    }
  }
  // CHAN-F19 #10 — a connection lane's settings (its bot handle can be a person's
  // own account): deleted with the subject's connection, or when that connection is
  // already gone and the best-effort revoke consumer left the row behind.
  const subjectUsers = await actingUserIds(tenantId, subjectKey);
  for (const row of await s.settings.listForTenantIndexed(tenantId)) {
    if (!row.laneKey.startsWith(CONNECTION_LANE)) continue;
    const conn = await getConnection(tenantId, row.laneKey.slice(CONNECTION_LANE.length));
    const theirs = conn?.userId !== undefined && subjectUsers.has(conn.userId);
    if (conn && !theirs) continue;
    await s.settings.delete(row.laneKey);
    if (theirs) rowsTouched += 1; // an orphan is housekeeping, not this subject's row
  }
  return { rowsTouched };
}

/** The sender id a stored transcript message carries, or undefined. */
function senderOf(meta: string | null): string | undefined {
  if (!meta) return undefined;
  try {
    const id = (JSON.parse(meta) as { channelSender?: { senderId?: unknown } }).channelSender?.senderId;
    return typeof id === 'string' ? id : undefined;
  } catch { return undefined; }
}

/** The text of a stored chat message (`{role, content}` JSON), or the raw content. */
function textOf(content: string): unknown {
  try {
    const m = JSON.parse(content) as { content?: unknown };
    return m.content ?? content;
  } catch { return content; }
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseChannelIngressSubject`, matched
 * the SAME way (the owner through `subjectKeyForms`; an external person EXACTLY
 * on `senderId` / `chatId`; their DM also through the who-wrote-where index):
 *  - `channelApprovedSenders`: approvals the person owns, or that approve them.
 *    An approved sender who is someone else (not the owner's own account) is
 *    `other-participant`, and so is the owner when the person is the sender.
 *  - `channelPendingSenders`: the person writing in before approval.
 *  - `channelOwedReplies`: replies owed on their threads or to them.
 *  - `channelSenderThreads`: which threads the person wrote in.
 *  - `channelThreads`: each thread the eraser deletes (the person's own threads,
 *    and their one-to-one chats), with its TRANSCRIPT: the agent's replies, and
 *    every message the person wrote (on their own thread: the messages from
 *    their own approved account). A message someone else wrote is listed as
 *    `from: 'other-participant'` with no text. The conversation runs it opened
 *    are listed by id, status and time; their inputs, metadata and event logs
 *    are not read (the transcript is the conversation).
 *  - `channelGroupMessages`: the person's own messages in a group thread (the
 *    eraser redacts exactly these).
 *  - `channelLaneSettings`: the settings of a connection lane whose connection
 *    is the person's own (its bot handle can be their account).
 * Read only.
 */
export async function exportChannelIngressSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const owner = subjectKeyForms(subjectKey).forms;
  const external = (id: string | undefined): boolean => id !== undefined && id === subjectKey;
  const s = channelIngressStores;
  const storage = hostExtStorage();
  const mask = (v: string | undefined, mine: boolean): string | undefined => (v === undefined ? undefined : mine ? v : 'other-participant');

  const senderRows = (await s.senders.listForTenantIndexed(tenantId)).filter((r) => r.tenantId === tenantId);
  // The owner's own accounts on each lane: their messages are the owner's.
  const selfSenders = new Set(senderRows.filter((r) => r.self && owner.has(r.ownerUserId)).map((r) => `${r.laneKey}\u0000${r.senderId}`));
  const approved = senderRows.filter((r) => owner.has(r.ownerUserId) || external(r.senderId)).map((r) => {
    const asOwner = owner.has(r.ownerUserId);
    const isPerson = external(r.senderId) || (asOwner && r.self === true);
    return {
      laneKey: r.laneKey, senderId: mask(r.senderId, isPerson), ownerUserId: mask(r.ownerUserId, asOwner),
      ...(r.self ? { self: true } : {}), ...(r.label !== undefined && (isPerson || !asOwner) ? { label: r.label } : {}), approvedAt: r.approvedAt,
    };
  });
  const pending = (await s.pending.listForTenantIndexed(tenantId))
    .filter((r) => r.tenantId === tenantId && (external(r.senderId) || external(r.chatId)))
    .map((r) => ({ laneKey: r.laneKey, senderId: r.senderId, chatId: r.chatId, firstSeenAt: r.firstSeenAt, lastSeenAt: r.lastSeenAt, count: r.count }));
  const replies = (await s.replies.listForTenantIndexed(tenantId))
    .filter((r) => r.tenantId === tenantId && (owner.has(r.ownerUserId) || external(r.chatId) || external(r.senderId)))
    .map((r) => {
      const asOwner = owner.has(r.ownerUserId);
      return {
        laneKey: laneKeyOf(r.lane), chatId: mask(r.chatId, !asOwner || external(r.chatId)), ...(r.senderId !== undefined ? { senderId: mask(r.senderId, !asOwner || external(r.senderId)) } : {}),
        inboundMessageId: r.inboundMessageId, conversationId: r.conversationId, ownerUserId: mask(r.ownerUserId, asOwner), createdAt: r.createdAt,
      };
    });
  const wroteIn = new Set<string>();
  const senderThreads: unknown[] = [];
  for (const r of await s.senderThreads.listForTenantIndexed(tenantId)) {
    if (r.tenantId !== tenantId || !external(r.senderId)) continue;
    wroteIn.add(r.threadKey);
    senderThreads.push({ laneKey: r.laneKey, senderId: r.senderId, threadKey: r.threadKey });
  }

  const threads: unknown[] = [];
  const groupMessages: unknown[] = [];
  for (const row of await s.threads.listForTenantIndexed(tenantId)) {
    if (row.tenantId !== tenantId) continue;
    const laneKey = laneKeyOf(row.lane);
    const wroteHere = wroteIn.has(row.threadKey);
    const ownersThread = owner.has(row.ownerUserId);
    const theirDm = !row.isGroup && (external(row.chatId) || wroteHere);
    const session = ownersThread || theirDm || (row.isGroup && wroteHere) ? await storage.getChatSession(tenantId, row.conversationId) : null;
    const messages = session ? await storage.listChatSessionMessages(row.conversationId) : [];
    if (ownersThread || theirDm) {
      const transcript = messages.filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => {
        const from = senderOf(m.meta);
        const theirs = m.role === 'assistant'
          || (ownersThread ? from !== undefined && selfSenders.has(`${laneKey}\u0000${from}`) : from === undefined || external(from));
        return theirs
          ? { messageId: m.messageId, role: m.role, text: textOf(m.content), createdAt: m.createdAt }
          : { messageId: m.messageId, role: m.role, from: 'other-participant', createdAt: m.createdAt };
      });
      const runs: unknown[] = [];
      for (const runId of new Set([...(row.runIds ?? []), ...(row.runId ? [row.runId] : [])])) {
        const run = await storage.getRun(runId);
        if (run && run.tenantId === tenantId) runs.push({ runId: run.runId, status: run.status, createdAt: run.createdAt, ...(run.completedAt ? { completedAt: run.completedAt } : {}) });
      }
      threads.push({
        laneKey, chatId: mask(row.chatId, !ownersThread || external(row.chatId)), conversationId: row.conversationId,
        ownerUserId: mask(row.ownerUserId, ownersThread), ...(row.isGroup ? { isGroup: true } : {}), ...(row.scope ? { scope: row.scope } : {}),
        createdAt: row.createdAt, updatedAt: row.updatedAt, transcript, ...(runs.length ? { runs } : {}),
      });
      continue;
    }
    if (!row.isGroup || !wroteHere) continue;
    for (const m of messages) {
      if (m.role !== 'user' || !writtenBy(m.meta, subjectKey)) continue;
      groupMessages.push({ laneKey, conversationId: row.conversationId, messageId: m.messageId, text: textOf(m.content), createdAt: m.createdAt });
    }
  }

  const subjectUsers = await actingUserIds(tenantId, subjectKey);
  const settings: unknown[] = [];
  for (const row of await s.settings.listForTenantIndexed(tenantId)) {
    if (row.tenantId !== tenantId || !row.laneKey.startsWith(CONNECTION_LANE)) continue;
    const conn = await getConnection(tenantId, row.laneKey.slice(CONNECTION_LANE.length));
    // An orphan (connection gone) is housekeeping for the eraser, not the person's row.
    if (!(conn?.userId !== undefined && subjectUsers.has(conn.userId))) continue;
    settings.push({
      laneKey: row.laneKey, ...(row.agentId ? { agentId: row.agentId } : {}), ...(row.botHandle ? { botHandle: row.botHandle } : {}),
      ...(row.provider ? { provider: row.provider } : {}), ...(row.model ? { model: row.model } : {}), updatedAt: row.updatedAt,
    });
  }
  return {
    ...(approved.length ? { channelApprovedSenders: approved } : {}),
    ...(pending.length ? { channelPendingSenders: pending } : {}),
    ...(replies.length ? { channelOwedReplies: replies } : {}),
    ...(senderThreads.length ? { channelSenderThreads: senderThreads } : {}),
    ...(threads.length ? { channelThreads: threads } : {}),
    ...(groupMessages.length ? { channelGroupMessages: groupMessages } : {}),
    ...(settings.length ? { channelLaneSettings: settings } : {}),
  };
}

/** Called from the feature's `registerRoutes` (idempotent: the seam dedupes by reference). */
export function registerChannelIngressErasure(): void {
  registerSubjectEraser(eraseChannelIngressSubject);
  registerSubjectExporter(exportChannelIngressSubject, { mirrors: ['eraseChannelIngressSubject'] });
  // Entity-scoped only: `chatId`, `senderId` and `label` are generic names other
  // entities use for non-personal values, so they must not mask globally.
  const local = { maskGloballyByFieldName: false } as const;
  declarePiiFields('channel-ingress:sender', ['senderId', 'ownerUserId', 'label'], local);
  declarePiiFields('channel-ingress:pending', ['senderId', 'chatId'], local);
  declarePiiFields('channel-ingress:thread', ['ownerUserId', 'chatId'], local);
  declarePiiFields('channel-ingress:sender-thread', ['senderId'], local);
  declarePiiFields('channel-ingress:reply', ['ownerUserId', 'chatId', 'senderId'], local);
  // CHAN-F19 #10 — a connection lane's bot handle can be a person's own account.
  declarePiiFields('channel-ingress:settings', ['botHandle'], local);
}
