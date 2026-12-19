/** ADR 0067/0079/0327: host-only presentation, NEVER a canonical conversation turn. */
import { createHash } from 'node:crypto';
import { OpenwopError, type ChatMessageRecord } from '../types.js';
import type { Storage } from '../storage/storage.js';
import { isChannelIngressConversation, isChannelIngressRun } from './channelConversationGuard.js';
import { CONVERSATION_WORKFLOW_ID } from './conversation.js';
import { getConversationMeta, userRef, type ConversationMeta } from './conversationStore.js';
import { getRunSecrets, stripSecretsFromPersisted } from '../byok/ephemeralRunSecrets.js';
import { redactRunSecretsForMemory } from '../byok/textRedaction.js';

export const FAILED_ATTEMPT = 'failed-conversation-attempt';
export const HISTORICAL_FAILED_ATTEMPT = 'historical-failed-conversation-attempt';
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const parse = (v: unknown): unknown => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };
const has = (v: unknown): boolean => object(v) && (v.kind === FAILED_ATTEMPT || v.kind === HISTORICAL_FAILED_ATTEMPT || 'failedAttempt' in v || 'failedAttemptHistory' in v);
export function reservedFailure(meta: unknown, content?: unknown): boolean {
  const envelope = parse(content);
  return has(parse(meta)) || (object(envelope) && (has(envelope.meta) || 'failedAttempt' in envelope || 'failedAttemptHistory' in envelope));
}
function refuse(message = 'Failed-attempt evidence is unavailable or ambiguous.'): never { throw new OpenwopError('validation_error', message, 422); }
const exact = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
export interface FailureReference { v: 1; runId: string; nodeId: string; eventId: string; sequence: number; startSeq: number; turnIndex: number; code: 'internal_error' }
function reference(v: unknown): FailureReference {
  if (!object(v) || !exact(v, ['v', 'runId', 'nodeId', 'eventId', 'sequence', 'startSeq', 'turnIndex', 'code']) || v.v !== 1 || v.code !== 'internal_error') refuse();
  if (typeof v.runId !== 'string' || !ID.test(v.runId) || typeof v.nodeId !== 'string' || !ID.test(v.nodeId) || typeof v.eventId !== 'string' || !ID.test(v.eventId)) refuse();
  if (!integer(v.sequence) || !integer(v.startSeq) || !integer(v.turnIndex) || v.startSeq < -1 || v.sequence <= v.startSeq || v.sequence - v.startSeq > 256 || v.turnIndex < 0) refuse();
  return { v: 1, runId: v.runId, nodeId: v.nodeId, eventId: v.eventId, sequence: v.sequence, startSeq: v.startSeq, turnIndex: v.turnIndex, code: 'internal_error' };
}
function privateOwner(meta: ConversationMeta | null, tenant: string, caller: string | undefined, runId: string): boolean {
  return !!meta && !!caller && meta.tenantId === tenant && meta.type === 'agent' && meta.ownerUserId === caller && meta.conversationRunId === runId
    && (!meta.ownerSubject || (meta.ownerSubject.kind === 'user' && meta.ownerSubject.id === caller))
    && meta.participants.every(p => p.subjectRef === userRef(caller) || p.subjectRef.startsWith('agent:'));
}
export interface NormalizedFailure { messageId: string; role: 'user'; content: string; meta: string }
export async function normalizeFailedAttempt(input: { storage: Storage; tenantId: string; sessionId: string; caller: string | undefined; body: { messageId?: unknown; role?: unknown; content?: unknown; meta?: unknown } }): Promise<NormalizedFailure | null> {
  const { storage, tenantId, sessionId, caller, body } = input;
  if (!reservedFailure(body.meta, body.content)) return null;
  if (typeof body.messageId !== 'string' || !ID.test(body.messageId)) refuse();
  if (typeof body.meta !== 'string' || Buffer.byteLength(body.meta, 'utf8') > 4096 || typeof body.content !== 'string' || Buffer.byteLength(body.content, 'utf8') > 40_960) refuse();
  const meta = parse(body.meta); const content = parse(body.content);
  if (!object(meta) || !exact(meta, ['kind', 'failedAttempt']) || meta.kind !== FAILED_ATTEMPT || !object(content) || has(content.meta) || body.role !== 'user') refuse();
  if (!exact(content, ['role', 'content', 'createdAt']) || content.role !== 'user' || typeof content.content !== 'string' || Buffer.byteLength(content.content, 'utf8') > 32768 || !content.content.trim()) refuse();
  const ref = reference(meta.failedAttempt);
  const owned = await getConversationMeta(tenantId, sessionId);
  if (await isChannelIngressConversation(tenantId, sessionId)) refuse();
  if (!privateOwner(owned, tenantId, caller, ref.runId)) refuse('Only a private owned chat can retain a failed attempt.');
  const run = await storage.getRun(ref.runId);
  if (!run || isChannelIngressRun(run) || run.tenantId !== tenantId || run.workflowId !== CONVERSATION_WORKFLOW_ID || run.metadata?.chatSessionId !== sessionId) refuse();
  // Exclusive bounded cursor. Do not infer a missing event, or trust caller-supplied error text.
  // Stricter initial-phase proof: caller cursor cannot hide an already-persisted turn.
  // No trusted reverse-index exists; a prefix beyond 256 remains explicitly unsaved.
  const prefix = await storage.listEvents(ref.runId, { fromSeq: -1, limit: 257 });
  if (ref.sequence >= 256) refuse();
  const prior = prefix.filter(e => e.sequence <= ref.sequence);
  if (prior.length !== ref.sequence + 1 || prior.some((e, i) => e.sequence !== i)) refuse();
  const before = prior.filter(e => e.sequence > ref.startSeq);
  const event = before.find(e => e.eventId === ref.eventId && e.sequence === ref.sequence);
  if (!event || event.nodeId !== ref.nodeId || event.type !== 'openwop-app.ai.message-error' || !object(event.payload)) refuse();
  const payload = event.payload;
  if (payload.code !== 'internal_error' || payload.turnIndex !== ref.turnIndex || typeof payload.conversationId !== 'string') refuse();
  const conversationId = payload.conversationId;
  if (prior.some(e => e.sequence < event.sequence && e.type === 'conversation.exchanged' && object(e.payload) && e.payload.conversationId === conversationId && e.payload.turnIndex === ref.turnIndex)) refuse();
  if (conversationId !== `${ref.runId}:${ref.nodeId}:0`) refuse();
  if (before.some(e => e.eventId !== event.eventId && e.nodeId === ref.nodeId && (e.type === 'openwop-app.ai.message-error' || e.type === 'conversation.exchanged'))) refuse();
  const time = Date.parse(event.timestamp); if (!Number.isFinite(time)) refuse();
  const timestamp = new Date(time).toISOString();
  // Admission check, not a cross-store lease: a saved row is historical presentation, never authority.
  if (!privateOwner(await getConversationMeta(tenantId, sessionId), tenantId, caller, ref.runId)) refuse();
  const text = stripSecretsFromPersisted(redactRunSecretsForMemory(content.content, getRunSecrets(ref.runId)));
  // Redaction markers may expand text or JSON escapes; never truncate a saved presentation.
  if (Buffer.byteLength(text, 'utf8') > 32768) refuse();
  const presentation = JSON.stringify({ role: 'user', content: text, createdAt: timestamp });
  if (Buffer.byteLength(presentation, 'utf8') > 40_960) refuse();
  const messageId = 'fa_' + createHash('sha256').update([tenantId, sessionId, ref.runId, ref.eventId, String(ref.sequence)].join('\0')).digest('hex').slice(0, 56);
  return { messageId, role: 'user', content: presentation, meta: JSON.stringify({ kind: FAILED_ATTEMPT, failedAttempt: ref }) };
}
export function refuseFailureEdit(existing: ChatMessageRecord, incoming: { meta?: unknown; content?: unknown }): void {
  if (reservedFailure(existing.meta, existing.content) || reservedFailure(incoming.meta, incoming.content)) {
    throw new OpenwopError('conflict', 'Failed-attempt presentation cannot be rewritten; it may be deleted.', 409);
  }
}
/** Branch copies are historical only, never validated against the child's new binding. */
export function branchedFailureMeta(row: Pick<ChatMessageRecord, 'messageId' | 'role' | 'content' | 'meta'>, parentId: string): string | null | undefined {
  const meta = parse(row.meta);
  if (!object(meta) || !reservedFailure(row.meta, row.content)) return row.meta;
  if (typeof meta.deletedAt === 'string') return JSON.stringify({ deletedAt: meta.deletedAt, ...(typeof meta.deletedBy === 'string' ? { deletedBy: meta.deletedBy } : {}) });
  const content = parse(row.content);
  if (row.role !== 'user' || !object(content) || !exact(content, ['role', 'content', 'createdAt']) || content.role !== 'user' || typeof content.content !== 'string' || !content.content.trim() || Buffer.byteLength(content.content, 'utf8') > 32768 || typeof content.createdAt !== 'string' || !Number.isFinite(Date.parse(content.createdAt))) return null;
  if (typeof row.meta !== 'string' || Buffer.byteLength(row.meta, 'utf8') > 4096) return null;
  if (meta.kind === FAILED_ATTEMPT && (!exact(meta, ['kind', 'failedAttempt']) || !/^fa_[a-f0-9]{56}$/.test(row.messageId))) return null;
  if (meta.kind === HISTORICAL_FAILED_ATTEMPT && !exact(meta, ['kind', 'failedAttemptHistory'])) return null;
  if (meta.kind !== FAILED_ATTEMPT && meta.kind !== HISTORICAL_FAILED_ATTEMPT) return null;
  let origin: unknown;
  if (meta.kind === HISTORICAL_FAILED_ATTEMPT) {
    const h = meta.failedAttemptHistory;
    if (!object(h) || !exact(h, ['sessionId', 'messageId', 'reference']) || typeof h.sessionId !== 'string' || !ID.test(h.sessionId) || typeof h.messageId !== 'string' || !ID.test(h.messageId)) return null;
    try { origin = { sessionId: h.sessionId, messageId: h.messageId, reference: reference(h.reference) }; }
    catch { return null; }
  }
  else {
    try { origin = { sessionId: parentId, messageId: row.messageId, reference: reference(meta.failedAttempt) }; }
    catch { return null; } // Never upgrade a malformed/embedded marker to historical authority.
  }
  const result = JSON.stringify(stripSecretsFromPersisted({ kind: HISTORICAL_FAILED_ATTEMPT, failedAttemptHistory: origin }));
  return Buffer.byteLength(result, 'utf8') <= 4096 ? result : null;
}

/** Shared search/export projection: labels presentation without granting model authority. */
export function failurePresentationText(row: Pick<ChatMessageRecord, 'messageId' | 'role' | 'content' | 'meta'>): string | null {
  const meta = parse(row.meta);
  if (!object(meta) || typeof meta.deletedAt === 'string' || (meta.kind !== FAILED_ATTEMPT && meta.kind !== HISTORICAL_FAILED_ATTEMPT)) return null;
  const rebuilt = branchedFailureMeta(row, 'presentation');
  const historical = parse(rebuilt);
  const content = parse(row.content);
  if (!object(historical) || historical.kind !== HISTORICAL_FAILED_ATTEMPT || !object(content) || typeof content.content !== 'string') return null;
  const label = meta.kind === FAILED_ATTEMPT ? 'Browser-captured failed attempt; failure event verified, submitted text not independently verified.' : 'Historical browser-captured failed attempt; not revalidated for this conversation; retry unavailable.';
  return `${label}\n${content.content}`;
}
