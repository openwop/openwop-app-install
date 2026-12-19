/** Host-only failed presentation. Authority comes ONLY from normalized ROW metadata. */
import i18n from '../../i18n/index.js';
import type { ChatMessage } from '../types.js';
import type { ChatMessagePersisted } from '../../client/chatSessionsClient.js';
export const FAILED_ATTEMPT = 'failed-conversation-attempt';
export const HISTORICAL_FAILED_ATTEMPT = 'historical-failed-conversation-attempt';
export interface FailedAttemptReference { v: 1; runId: string; nodeId: string; eventId: string; sequence: number; startSeq: number; turnIndex: number; code: 'internal_error' }
export interface FailedAttemptHistory { sessionId: string; messageId: string; reference: FailedAttemptReference }
export interface FailureEvidence { reference: FailedAttemptReference; timestamp: string }
export type FailedSaveOutcome = { kind: 'saved'; message: ChatMessage } | { kind: 'unconfirmed' };
const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const parse = (v: unknown): unknown => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };
const id = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
export function readFailureReference(v: unknown): FailedAttemptReference | null {
  if (!object(v) || Object.keys(v).length !== 8 || v.v !== 1 || v.code !== 'internal_error' || !id(v.runId) || !id(v.nodeId) || !id(v.eventId) || !integer(v.sequence) || !integer(v.startSeq) || !integer(v.turnIndex) || v.startSeq < -1 || v.sequence <= v.startSeq || v.sequence - v.startSeq > 256 || v.turnIndex < 0) return null;
  return { v: 1, runId: v.runId, nodeId: v.nodeId, eventId: v.eventId, sequence: v.sequence, startSeq: v.startSeq, turnIndex: v.turnIndex, code: 'internal_error' };
}
export function failureEvidence(event: unknown, runId: string, nodeId: string, startSeq: number): FailureEvidence | null {
  if (!object(event) || event.type !== 'openwop-app.ai.message-error' || event.runId !== runId || event.nodeId !== nodeId || !object(event.payload) || event.payload.conversationId !== `${runId}:${nodeId}:0` || typeof event.timestamp !== 'string' || !Number.isFinite(Date.parse(event.timestamp))) return null;
  const reference = readFailureReference({ v: 1, runId, nodeId, eventId: event.eventId, sequence: event.sequence, startSeq, turnIndex: event.payload.turnIndex, code: event.payload.code });
  return reference ? { reference, timestamp: new Date(event.timestamp).toISOString() } : null;
}
/** A bound on this optional save only; it neither retries nor changes provider deadlines. */
export const FAILED_SAVE_WAIT_MS = 5000;
export function boundedFailureWait<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (value: T | undefined) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', aborted); resolve(value); };
    const aborted = () => finish(undefined);
    const timer = setTimeout(aborted, FAILED_SAVE_WAIT_MS);
    signal?.addEventListener('abort', aborted, { once: true });
    if (signal?.aborted) aborted();
    void pending.then(value => finish(value), () => finish(undefined));
  });
}
export function failedPresentation(message: ChatMessage): boolean { return message.meta?.kind === FAILED_ATTEMPT || message.meta?.kind === HISTORICAL_FAILED_ATTEMPT || message.meta?.kind === 'failed-attempt-unsaved' || message.meta?.kind === 'failed-attempt-tombstone'; }
export function retryFailedPresentation(message: ChatMessage): boolean { return !message.meta?.deletedAt && message.meta?.kind === FAILED_ATTEMPT && !!message.meta.failedAttempt && typeof message.content === 'string'; }
/** Strip embedded claims first; only the independently stored row meta can supply this marker. */
export function projectFailedRow(message: ChatMessage, rawRowMeta: unknown): ChatMessage {
  const raw = parse(rawRowMeta);
  const meta = { ...message.meta };
  delete meta.failedAttempt; delete meta.failedAttemptHistory; delete meta.failedAttemptDraft; delete meta.failedAttemptOrder;
  if (meta.kind === FAILED_ATTEMPT || meta.kind === HISTORICAL_FAILED_ATTEMPT || meta.kind === 'failed-attempt-unsaved' || meta.kind === 'failed-attempt-tombstone') { delete meta.kind; delete meta.error; }
  const clean = { ...message, meta };
  if (!object(raw)) return clean;
  if (typeof raw.deletedAt === 'string' && (raw.kind === FAILED_ATTEMPT || raw.kind === HISTORICAL_FAILED_ATTEMPT || 'failedAttempt' in raw || 'failedAttemptHistory' in raw)) {
    const order = raw.kind === FAILED_ATTEMPT ? readFailureReference(raw.failedAttempt) : raw.kind === HISTORICAL_FAILED_ATTEMPT && object(raw.failedAttemptHistory) ? readFailureReference(raw.failedAttemptHistory.reference) : null;
    return { ...clean, content: '', meta: { kind: 'failed-attempt-tombstone', deletedAt: raw.deletedAt, ...(typeof raw.deletedBy === 'string' ? { deletedBy: raw.deletedBy } : {}), ...(order ? { failedAttemptOrder: { runId: order.runId, turnIndex: order.turnIndex, sequence: order.sequence } } : {}) } };
  }
  if (message.role !== 'user' || typeof message.content !== 'string' || new TextEncoder().encode(message.content).length > 32768) return clean;
  const error = { code: 'internal_error', message: i18n.t('chat:replyFailed') };
  if (Object.keys(raw).length === 2 && raw.kind === FAILED_ATTEMPT && /^fa_[a-f0-9]{56}$/.test(message.id)) {
    const ref = readFailureReference(raw.failedAttempt);
    if (ref) return { ...clean, meta: { ...meta, kind: FAILED_ATTEMPT, failedAttempt: ref, error: { ...error, userMessage: i18n.t('chat:replyFailed'), action: 'retry' } } };
  }
  if (Object.keys(raw).length === 2 && raw.kind === HISTORICAL_FAILED_ATTEMPT && object(raw.failedAttemptHistory)) {
    const history = raw.failedAttemptHistory; const ref = readFailureReference(history.reference);
    if (Object.keys(history).length === 3 && id(history.sessionId) && id(history.messageId) && ref) return { ...clean, meta: { ...meta, kind: HISTORICAL_FAILED_ATTEMPT, failedAttemptHistory: { sessionId: history.sessionId, messageId: history.messageId, reference: ref }, error } };
  }
  return clean;
}
export function savedFailureAck(row: ChatMessagePersisted, sessionId: string, evidence: FailureEvidence): ChatMessage | null {
  const content = parse(row.content); const meta = parse(row.meta);
  if (row.sessionId !== sessionId || row.role !== 'user' || !/^fa_[a-f0-9]{56}$/.test(row.messageId) || !object(content) || Object.keys(content).length !== 3 || content.role !== 'user' || typeof content.content !== 'string' || !content.content.trim() || content.createdAt !== evidence.timestamp || !object(meta) || Object.keys(meta).length !== 2 || meta.kind !== FAILED_ATTEMPT || JSON.stringify(readFailureReference(meta.failedAttempt)) !== JSON.stringify(evidence.reference)) return null;
  const message = projectFailedRow({ id: row.messageId, role: 'user', content: content.content, createdAt: evidence.timestamp }, row.meta);
  return retryFailedPresentation(message) ? message : null;
}
/** Failure tombstones retain position only, never captured text or action authority. */
export function normalizeFailedTombstone(message: ChatMessage): ChatMessage {
  const meta = message.meta;
  if (!meta?.deletedAt || (meta.kind !== FAILED_ATTEMPT && meta.kind !== HISTORICAL_FAILED_ATTEMPT && meta.kind !== 'failed-attempt-tombstone')) return message;
  const reference = meta.kind === FAILED_ATTEMPT ? readFailureReference(meta.failedAttempt) : meta.kind === HISTORICAL_FAILED_ATTEMPT ? readFailureReference(meta.failedAttemptHistory?.reference) : null;
  const candidate = reference ?? meta.failedAttemptOrder;
  const order = candidate && id(candidate.runId) && integer(candidate.turnIndex) && candidate.turnIndex >= 0 && integer(candidate.sequence) && candidate.sequence >= 0 && (reference || Object.keys(candidate).length === 3)
    ? { runId: candidate.runId, turnIndex: candidate.turnIndex, sequence: candidate.sequence } : undefined;
  const cleanMeta = { kind: 'failed-attempt-tombstone', deletedAt: meta.deletedAt, ...(typeof meta.deletedBy === 'string' ? { deletedBy: meta.deletedBy } : {}), ...(order ? { failedAttemptOrder: order } : {}) };
  if (message.content === '' && !message.isStreaming && JSON.stringify(meta) === JSON.stringify(cleanMeta)) return message;
  return { ...message, content: '', ...(message.isStreaming ? { isStreaming: false } : {}), meta: cleanMeta };
}
/** A later current-session GET can prove exact presentation correspondence, never a timed-out ACK. */
export function reconcileFailedRead(messages: ChatMessage[], confirmedRows: readonly ChatMessage[], sessionId: string): ChatMessage[] {
  const normalized = messages.map(normalizeFailedTombstone);
  if (normalized.some((row, index) => row !== messages[index])) messages = normalized;
  const referenceKey = (value: unknown): string | null => { const ref = readFailureReference(value); return ref ? JSON.stringify(ref) : null; };
  const pairs = new Map<string, ChatMessage[]>();
  for (const message of messages) {
    const draft = message.meta?.failedAttemptDraft;
    if (message.meta?.kind !== 'failed-attempt-unsaved' || !draft) continue;
    pairs.set(draft.pairId, [...(pairs.get(draft.pairId) ?? []), message]);
  }
  const proposals: { pair: ChatMessage[]; target: ChatMessage }[] = [];
  for (const pair of pairs.values()) {
    if (pair.length !== 2 || pair.some(m => m.meta?.deletedAt || m.isStreaming)) continue;
    const prompt = pair.find(m => m.role === 'user' && m.meta?.failedAttemptDraft?.part === 'prompt');
    const error = pair.find(m => m.role === 'assistant' && m.meta?.failedAttemptDraft?.part === 'error');
    const draft = prompt?.meta?.failedAttemptDraft; const other = error?.meta?.failedAttemptDraft;
    if (!prompt || !error || !draft?.evidence || !other?.evidence || draft.sessionId !== sessionId || other.sessionId !== sessionId || typeof prompt.content !== 'string') continue;
    const time = Date.parse(draft.evidence.timestamp);
    if (!Number.isFinite(time) || new Date(time).toISOString() !== draft.evidence.timestamp) continue;
    const key = referenceKey(draft.evidence.reference);
    if (!key || key !== referenceKey(other.evidence.reference) || draft.evidence.timestamp !== other.evidence.timestamp) continue;
    const matching = confirmedRows.filter(row => row.role === 'user' && row.meta?.kind === FAILED_ATTEMPT && !row.meta.deletedAt && /^fa_[a-f0-9]{56}$/.test(row.id) && referenceKey(row.meta.failedAttempt) === key);
    if (matching.length !== 1) continue;
    const row = matching[0];
    if (!row || row.createdAt !== draft.evidence.timestamp || row.content !== prompt.content || typeof row.content !== 'string') continue;
    const existing = messages.filter(m => m.id === row.id);
    // A newer queued deletion wins even over this live GET's exact correspondence proof.
    const deleted = existing.find(m => m.meta?.deletedAt);
    if (!deleted && existing.some(m => m.content !== row.content || referenceKey(m.meta?.failedAttempt) !== key)) continue;
    proposals.push({ pair, target: deleted ?? row });
  }
  const unique = proposals.filter(proposal => proposals.filter(other => other.target.id === proposal.target.id).length === 1);
  if (!unique.length) return messages;
  const consumed = new Set(unique.flatMap(proposal => [...proposal.pair.map(m => m.id), proposal.target.id]));
  const insert = new Map<string, ChatMessage>();
  for (const proposal of unique) {
    const anchor = messages.find(m => proposal.pair.some(part => part.id === m.id));
    if (anchor) insert.set(anchor.id, proposal.target);
  }
  const result: ChatMessage[] = [];
  for (const message of messages) {
    const target = insert.get(message.id); if (target) result.push(target);
    if (!consumed.has(message.id)) result.push(message);
  }
  return result;
}
/** Pure grouped merge: group keys and unit keys are total orders, never pairwise exceptions. */
export function mergeFailedPresentations(canonical: ChatMessage[], previous: readonly ChatMessage[], wire: readonly { messageId: string; turnIndex: number }[], runId: string | undefined, sessionId?: string): ChatMessage[] {
  const retained = sessionId ? reconcileFailedRead([...previous], previous, sessionId) : previous.map(normalizeFailedTombstone);
  const byId = new Map<string, ChatMessage>();
  for (const input of [...canonical, ...retained]) {
    const row = normalizeFailedTombstone(input);
    const prior = byId.get(row.id);
    if (prior?.meta?.deletedAt) continue;
    if (!prior || row.meta?.deletedAt || failedPresentation(row)) byId.set(row.id, row);
  }
  const failures = [...byId.values()].filter(row => failedPresentation(row) || (row.id.startsWith('fa_') && !!row.meta?.deletedAt));
  type Unit = { id: string; rows: ChatMessage[]; time: string; sequence: number; run: string; turn?: number };
  const units = new Map<string, Unit>();
  for (const row of failures) {
    const draft = row.meta?.failedAttemptDraft;
    const order = row.meta?.failedAttempt ?? row.meta?.failedAttemptHistory?.reference ?? row.meta?.failedAttemptOrder;
    const key = draft ? `pair:${draft.pairId}` : `row:${row.id}`;
    const prior = units.get(key);
    if (prior) { prior.rows.push(row); if (row.createdAt < prior.time) prior.time = row.createdAt; continue; }
    const turn = order?.turnIndex ?? draft?.turnIndex;
    units.set(key, { id: key, rows: [row], time: row.createdAt, sequence: order?.sequence ?? draft?.sequence ?? Number.MAX_SAFE_INTEGER, run: order?.runId ?? draft?.runId ?? key, ...(turn !== undefined ? { turn } : {}) });
  }
  type Group = { key: string; index: number; time: string; units: Unit[] };
  const groups = new Map<string, Group>();
  for (const unit of units.values()) {
    // A pair is one presentation unit, so unrelated rows cannot split its text/error.
    unit.rows.sort((a, b) => {
      const ap = a.meta?.failedAttemptDraft?.part === 'prompt' ? 0 : 1;
      const bp = b.meta?.failedAttemptDraft?.part === 'prompt' ? 0 : 1;
      return ap - bp || a.id.localeCompare(b.id);
    });
    const turn = unit.turn;
    const anchor = unit.run === runId && turn !== undefined ? wire.find(t => t.turnIndex >= turn) : undefined;
    const found = anchor ? canonical.findIndex(m => m.id === anchor.messageId) : -1;
    const index = found >= 0 ? found : unit.run !== runId && !unit.run.startsWith('pair:') && !unit.run.startsWith('row:') ? 0 : canonical.length;
    const key = `${index}:${unit.run}`;
    const prior = groups.get(key);
    if (prior) { prior.units.push(unit); if (unit.time < prior.time) prior.time = unit.time; }
    else groups.set(key, { key, index, time: unit.time, units: [unit] });
  }
  const orderedGroups = [...groups.values()].sort((a, b) => a.index - b.index || a.time.localeCompare(b.time) || a.key.localeCompare(b.key));
  for (const group of orderedGroups) group.units.sort((a, b) => a.sequence - b.sequence || a.time.localeCompare(b.time) || a.id.localeCompare(b.id));
  const failedIds = new Set(failures.map(row => row.id));
  const result: ChatMessage[] = [];
  for (let i = 0; i <= canonical.length; i++) {
    for (const group of orderedGroups) if (group.index === i) for (const unit of group.units) result.push(...unit.rows);
    const row = canonical[i];
    if (row && !failedIds.has(row.id)) result.push(byId.get(row.id) ?? row);
  }
  return result;
}
