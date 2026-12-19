/** Real host route + storage; no model/provider is dispatched. Source-authored, NOT RUN. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { openStorage, type Storage } from '../src/storage/index.js';
import { registerChatSessionRoutes } from '../src/routes/chatSessions.js';
import { errorEnvelopeMiddleware } from '../src/middleware/errorEnvelope.js';
import { initHostExtPersistence, __resetHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { ensureConversationMeta, setConversationRun, getConversationMeta, deleteConversationMeta } from '../src/host/conversationStore.js';
import { registerConversationFocusKind, __unregisterConversationFocusKind } from '../src/host/conversationFocus.js';
import { registerChannelConversationCheck } from '../src/host/channelConversationGuard.js';
import { registerRunSecret, clearRunSecrets } from '../src/byok/ephemeralRunSecrets.js';
import { messageView } from '../src/host/transcriptRenderer.js';
import { importConversation } from '../src/features/chat-export/importService.js';
import { FAILED_ATTEMPT, HISTORICAL_FAILED_ATTEMPT, branchedFailureMeta } from '../src/host/failedConversationAttempt.js';
import type { ChatMessageRecord } from '../src/types.js';
const T = 'failed-attempt-test', SID = 'private-session', RUN = 'private-run', AT = '2026-11-09T00:00:00.000Z';
let storage: Storage, server: Server, base: string;
const networkFetch = globalThis.fetch.bind(globalThis);
async function api(path: string, method = 'GET', body?: unknown, user = 'owner') {
  const response = await fetch(base + '/host/openwop-app/chat/sessions/' + path, { method, headers: { 'content-type': 'application/json', 'x-user': user }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
}
interface MessageJson extends Record<string, unknown> { messageId: string; sessionId: string; content: string; meta: string }
interface SessionJson extends Record<string, unknown> { sessionId: string }
function jsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isMessageJson(value: unknown): value is MessageJson {
  return jsonObject(value) && typeof value.messageId === 'string' && typeof value.sessionId === 'string'
    && typeof value.content === 'string' && typeof value.meta === 'string';
}
function isSessionJson(value: unknown): value is SessionJson {
  return jsonObject(value) && typeof value.sessionId === 'string';
}
async function messageApi(path: string, method = 'GET', input?: unknown, user = 'owner') {
  const result = await api(path, method, input, user);
  const body = result.body;
  if ((result.status !== 200 && result.status !== 201) || !isMessageJson(body)) throw new Error('Expected a successful actual message JSON response');
  return { status: result.status, body };
}
async function sessionApi(path: string, method = 'GET', input?: unknown, user = 'owner') {
  const result = await api(path, method, input, user);
  const body = result.body;
  if ((result.status !== 200 && result.status !== 201) || !isSessionJson(body)) throw new Error('Expected a successful actual session JSON response');
  return { status: result.status, body };
}
async function evidence(sequence = 1, priorCanonical = false, ingress = false, tenantId = T, stored: { workflowId?: string; nodeId?: string; payload?: Record<string, unknown> } = {}) {
  await storage.insertRun({ runId: RUN, workflowId: stored.workflowId ?? 'openwop-app.conversation', tenantId, status: 'waiting-input', inputs: {}, metadata: { chatSessionId: SID, ...(ingress ? { channelIngress: {} } : {}) }, configurable: {}, createdAt: AT, updatedAt: AT });
  for (let i = 0; i <= sequence; i++) {
    await storage.appendEvent({ eventId: `event-${i}`, runId: RUN, nodeId: i === sequence ? stored.nodeId ?? 'gate' : 'gate', type: i === sequence ? 'openwop-app.ai.message-error' : priorCanonical && i === 0 ? 'conversation.exchanged' : 'output.chunk', payload: i === sequence ? { conversationId: `${RUN}:gate:0`, turnIndex: 1, code: 'internal_error', message: 'do not copy raw provider body', ...stored.payload } : priorCanonical && i === 0 ? { conversationId: `${RUN}:gate:0`, turnIndex: 1, turn: { role: 'user' } } : {}, timestamp: AT });
  }
  return { v: 1, runId: RUN, nodeId: 'gate', eventId: `event-${sequence}`, sequence, startSeq: Math.max(0, sequence - 1), turnIndex: 1, code: 'internal_error' };
}
function payload(ref: unknown, text = 'Clearly synthetic failed request', placeholder = 'optimistic-one') {
  return { messageId: placeholder, role: 'user', content: JSON.stringify({ role: 'user', content: text, createdAt: AT }), meta: JSON.stringify({ kind: FAILED_ATTEMPT, failedAttempt: ref }) };
}
beforeEach(async () => {
  storage = await openStorage('memory://'); initHostExtPersistence(storage);
  await storage.createChatSession({ sessionId: SID, tenantId: T, title: 'QA failed attempts', createdAt: AT, updatedAt: AT, messageCount: 0 });
  await ensureConversationMeta(T, SID, { type: 'agent', ownerUserId: 'owner' }); await setConversationRun(T, SID, RUN);
  const app = express(); app.use(express.json()); app.use((req, _res, next) => { req.tenantId = T; req.userId = String(req.headers['x-user'] ?? 'owner'); next(); });
  registerChatSessionRoutes(app, { storage }); app.use(errorEnvelopeMiddleware());
  server = app.listen(0, '127.0.0.1'); await new Promise<void>(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubGlobal('fetch', (url: string | URL | Request, init?: RequestInit) => { const target = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url; if (!target.startsWith(base + '/')) throw new Error('No external network in failed-attempt witness'); return networkFetch(url, init); });
});
afterEach(async () => { vi.unstubAllGlobals(); registerChannelConversationCheck(null); clearRunSecrets(RUN); clearRunSecrets('unrelated-synthetic-run'); await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())); __resetHostExtPersistence(); await storage.close(); });
describe('failed-attempt host presentation ownership', () => {
  it('normalizes two different optimistic IDs to one event row without incrementing the count twice', async () => {
    const ref = await evidence(); const first = await messageApi(SID + '/messages', 'POST', payload(ref));
    expect(first.status).toBe(201); expect(first.body.messageId).toMatch(/^fa_[a-f0-9]{56}$/);
    const again = await messageApi(SID + '/messages', 'POST', payload(ref, undefined, 'other-placeholder'));
    expect(again.status).toBe(200); expect(again.body.messageId).toBe(first.body.messageId);
    expect((await storage.getChatSession(T, SID))?.messageCount).toBe(1); expect(await storage.listChatSessionMessages(SID)).toHaveLength(1);
    expect((await storage.listEvents(RUN)).filter(e => e.type === 'conversation.exchanged')).toHaveLength(0);
  });
  it('scrubs known secrets and never copies the raw provider error into the saved row', async () => {
    const ref = await evidence(); registerRunSecret(RUN, 'google:synthetic', 'known-secret-value');
    const result = await messageApi(SID + '/messages', 'POST', payload(ref, 'Text known-secret-value'));
    expect(result.status).toBe(201); expect(result.body.content).not.toContain('known-secret-value'); expect(JSON.stringify(result.body)).not.toContain('do not copy raw provider body');
  });
  it('redacts repeated overlapping known values literally with the longest current-run value first', async () => {
    const ref = await evidence();
    registerRunSecret(RUN, 'synthetic:short', 'literal.');
    registerRunSecret(RUN, 'synthetic:long', 'literal.*[x]token');
    const result = await messageApi(SID + '/messages', 'POST', payload(ref, 'literal.*[x]token / literal.*[x]token / literal.'));
    expect(result.status).toBe(201);
    expect(JSON.parse(result.body.content).content).toBe('[REDACTED:synthetic:long] / [REDACTED:synthetic:long] / [REDACTED:synthetic:short]');
    expect((await storage.getChatMessage(SID, result.body.messageId))?.content).toBe(result.body.content);
  });
  it('limits embedded known-value containment to the verified run while preserving unrelated ordinary text', async () => {
    const ref = await evidence();
    registerRunSecret(RUN, 'synthetic:current', 'current-secret-value');
    registerRunSecret('unrelated-synthetic-run', 'synthetic:other', 'unrelated-secret-value');
    const result = await messageApi(SID + '/messages', 'POST', payload(ref, 'Text current-secret-value and unrelated-secret-value.'));
    expect(result.status).toBe(201);
    expect(JSON.parse(result.body.content).content).toBe('Text [REDACTED:synthetic:current] and unrelated-secret-value.');
    expect(await storage.listChatSessionMessages(SID)).toHaveLength(1);
  });
  it('continues to scrub a whole-value registered secret in the saved presentation', async () => {
    const ref = await evidence(); registerRunSecret(RUN, 'synthetic:whole', 'whole-secret-value');
    const result = await messageApi(SID + '/messages', 'POST', payload(ref, 'whole-secret-value'));
    expect(result.status).toBe(201);
    expect(JSON.parse(result.body.content).content).toBe('[REDACTED:synthetic:whole]');
    expect(JSON.stringify(await storage.listChatSessionMessages(SID))).not.toContain('whole-secret-value');
  });
  it('retains credential-shape defense for an unregistered synthetic vendor-shaped value', async () => {
    const ref = await evidence(); const shaped = 'sk-' + 'syntheticvalue'.repeat(3);
    const result = await messageApi(SID + '/messages', 'POST', payload(ref, 'Text ' + shaped));
    expect(result.status).toBe(201);
    expect(JSON.parse(result.body.content).content).toBe('Text <<redacted:credential-shape>>');
    expect(JSON.stringify(await storage.listChatSessionMessages(SID))).not.toContain(shaped);
  });
  it('uses the existing eight-character substring floor without shredding shorter ordinary text', async () => {
    const ref = await evidence();
    registerRunSecret(RUN, 'synthetic:seven', 'seven77'); registerRunSecret(RUN, 'synthetic:eight', 'eight888');
    const result = await messageApi(SID + '/messages', 'POST', payload(ref, 'Before seven77 and eight888 after.'));
    expect(result.status).toBe(201);
    expect(JSON.parse(result.body.content).content).toBe('Before seven77 and [REDACTED:synthetic:eight] after.');
  });
  it('does not claim containment of ordinary embedded values after the run registry is cleared', async () => {
    const ref = await evidence(); registerRunSecret(RUN, 'synthetic:cleared', 'cleared-secret-value'); clearRunSecrets(RUN);
    const result = await messageApi(SID + '/messages', 'POST', payload(ref, 'Text cleared-secret-value.'));
    expect(result.status).toBe(201);
    expect(JSON.parse(result.body.content).content).toBe('Text cleared-secret-value.');
  });
  it('refuses redaction-expanded text over the UTF8 limit with zero saved rows', async () => {
    const ref = await evidence(); registerRunSecret(RUN, '界'.repeat(64), 'abcdefgh');
    const body = payload(ref, 'abcdefgh'.repeat(200));
    const expanded = ('[REDACTED:' + '界'.repeat(64) + ']').repeat(200);
    expect(expanded.length).toBeLessThan(32768);
    expect(Buffer.byteLength(expanded, 'utf8')).toBeGreaterThan(32768);
    expect(Buffer.byteLength(JSON.parse(body.content).content, 'utf8')).toBe(1600);
    expect((await api(SID + '/messages', 'POST', body)).status).toBe(422);
    expect(await storage.listChatSessionMessages(SID)).toEqual([]);
    expect((await storage.getChatSession(T, SID))?.messageCount).toBe(0);
  });
  it('refuses an expanded serialized presentation over the JSON limit even when its text fits', async () => {
    const ref = await evidence(); registerRunSecret(RUN, '"'.repeat(20), 'abcdefgh');
    const body = payload(ref, 'abcdefgh'.repeat(900));
    // Each literal marker is 31 bytes, but its twenty quotes require JSON escaping.
    expect(Buffer.byteLength('[REDACTED:' + '"'.repeat(20) + ']', 'utf8') * 900).toBe(27900);
    expect((await api(SID + '/messages', 'POST', body)).status).toBe(422);
    expect(await storage.listChatSessionMessages(SID)).toEqual([]);
    expect((await storage.getChatSession(T, SID))?.messageCount).toBe(0);
  });
  it('rejects a same-event conflicting text rather than overwriting the first attempt', async () => {
    const ref = await evidence(); const saved = await messageApi(SID + '/messages', 'POST', payload(ref));
    expect((await api(SID + '/messages', 'POST', payload(ref, 'different text'))).status).toBe(409);
    expect((await storage.getChatMessage(SID, saved.body.messageId))?.content).toBe(saved.body.content);
  });
  it('rejects canonical uncertainty hidden before the client cursor with zero message writes', async () => {
    const ref = await evidence(1, true); expect(ref.startSeq).toBe(0);
    expect((await api(SID + '/messages', 'POST', payload(ref))).status).toBe(422); expect(await storage.listChatSessionMessages(SID)).toEqual([]);
  });
  it('admits the 256-event proof boundary and refuses the 257th event without a false saved row', async () => {
    const ref = await evidence(255); expect((await api(SID + '/messages', 'POST', payload(ref))).status).toBe(201);
    const next = await storage.appendEvent({ eventId: 'event-256', runId: RUN, nodeId: 'gate', type: 'openwop-app.ai.message-error', payload: { conversationId: `${RUN}:gate:0`, turnIndex: 1, code: 'internal_error' }, timestamp: AT });
    expect(next.sequence).toBe(256); expect((await api(SID + '/messages', 'POST', payload({ ...ref, eventId: next.eventId, sequence: 256, startSeq: 255 }))).status).toBe(422);
    expect(await storage.listChatSessionMessages(SID)).toHaveLength(1);
  });
  it('rejects a channel-ingress run even when its ordinary-looking agent row belongs to the caller', async () => {
    const ref = await evidence(1, false, true); expect((await api(SID + '/messages', 'POST', payload(ref))).status).toBe(422); expect(await storage.listChatSessionMessages(SID)).toEqual([]);
  });
  it('rejects an ingress session and an unreadable ingress marker without writes', async () => {
    const ref = await evidence(); registerChannelConversationCheck(async () => true);
    expect((await api(SID + '/messages', 'POST', payload(ref))).status).toBe(422);
    registerChannelConversationCheck(async () => { throw new Error('unavailable'); });
    expect((await api(SID + '/messages', 'POST', payload(ref))).status).toBe(422); expect(await storage.listChatSessionMessages(SID)).toEqual([]);
  });
  it.each(['wrong-event', 'wrong-code', 'wrong-node', 'wrong-run', 'too-large-text', 'extra-meta', 'historical', 'embedded'] as const)('refuses %s marker evidence through the real route', async kind => {
    const ref = await evidence(); let body = payload(ref);
    if (kind === 'wrong-event') body = payload({ ...ref, eventId: 'missing' });
    if (kind === 'wrong-code') body = payload({ ...ref, code: 'validation_error' });
    if (kind === 'wrong-node') body = payload({ ...ref, nodeId: 'other' });
    if (kind === 'wrong-run') body = payload({ ...ref, runId: 'other' });
    if (kind === 'too-large-text') body = payload(ref, 'x'.repeat(32769));
    if (kind === 'extra-meta') body.meta = JSON.stringify({ kind: FAILED_ATTEMPT, failedAttempt: ref, extra: true });
    if (kind === 'historical') body.meta = JSON.stringify({ kind: HISTORICAL_FAILED_ATTEMPT, failedAttemptHistory: {} });
    if (kind === 'embedded') { body.meta = '{}'; body.content = JSON.stringify({ role: 'user', content: 'text', meta: { kind: FAILED_ATTEMPT, failedAttempt: ref } }); }
    expect((await api(SID + '/messages', 'POST', body)).status).toBe(422); expect(await storage.listChatSessionMessages(SID)).toEqual([]);
  });
  it('preserves private ownership and current binding rather than saving into a visible or stale target', async () => {
    const ref = await evidence(); expect((await api(SID + '/messages', 'POST', payload(ref), 'other-user')).status).toBe(404);
    await setConversationRun(T, SID, 'new-run'); expect((await api(SID + '/messages', 'POST', payload(ref))).status).toBe(422); expect(await storage.listChatSessionMessages(SID)).toEqual([]);
  });
  it('reserves the marker on PUT and makes a normalized failed row immutable', async () => {
    const ref = await evidence(); const ordinary = { messageId: 'ordinary', role: 'user', content: 'plain text' };
    expect((await api(SID + '/messages', 'POST', ordinary)).status).toBe(201);
    expect((await api(SID + '/messages/ordinary', 'PUT', payload(ref))).status).toBe(409);
    const saved = await messageApi(SID + '/messages', 'POST', payload(ref));
    for (const update of [{ content: 'replacement' }, { content: saved.body.content, meta: '{}' }, { content: saved.body.content, meta: saved.body.meta }]) expect((await api(SID + '/messages/' + saved.body.messageId, 'PUT', update)).status).toBe(409);
    expect((await storage.getChatMessage(SID, saved.body.messageId))?.content).toBe(saved.body.content);
  });
  it('retains ordinary edit behavior while refusing an embedded marker manufactured through PUT', async () => {
    await evidence(); await api(SID + '/messages', 'POST', { messageId: 'ordinary', role: 'user', content: 'before' });
    expect((await api(SID + '/messages/ordinary', 'PUT', { content: 'after' })).status).toBe(200);
    expect((await api(SID + '/messages/ordinary', 'PUT', { content: JSON.stringify({ content: 'forged', meta: { failedAttempt: {} } }) })).status).toBe(409);
    expect((await storage.getChatMessage(SID, 'ordinary'))?.content).toBe('after');
  });
  it('tombstones the failed row and refuses duplicate POST resurrection', async () => {
    const ref = await evidence(); const saved = await messageApi(SID + '/messages', 'POST', payload(ref));
    expect((await api(SID + '/messages/' + saved.body.messageId, 'DELETE')).status).toBe(204);
    const stored = await storage.getChatMessage(SID, saved.body.messageId); expect(stored?.content).toBe('{"deleted":true}');
    expect((await api(SID + '/messages', 'POST', payload(ref))).status).toBe(409); expect((await storage.getChatSession(T, SID))?.messageCount).toBe(1);
  });
  it('branches a recognized failed row as bounded historical provenance without child event authority', async () => {
    const ref = await evidence(); const saved = await messageApi(SID + '/messages', 'POST', payload(ref));
    const branch = await sessionApi(SID + '/branch', 'POST', {}); expect(branch.status).toBe(201);
    const copied = await storage.listChatSessionMessages(branch.body.sessionId); expect(copied).toHaveLength(1);
    const row = copied[0]; if (!row) throw new Error('missing actual copied row');
    expect(row.messageId).toBe(branch.body.sessionId + '-m0'); expect(JSON.parse(row.meta ?? '{}')).toEqual({ kind: HISTORICAL_FAILED_ATTEMPT, failedAttemptHistory: { sessionId: SID, messageId: saved.body.messageId, reference: ref } });
    const twice = await sessionApi(branch.body.sessionId + '/branch', 'POST', {}); const twiceRows = await storage.listChatSessionMessages(twice.body.sessionId);
    expect(twiceRows[0]?.meta).toBe(row.meta);
  });
  it('never upgrades bogus current or malformed historical markers during a branch copy', async () => {
    const ref = await evidence();
    const row: ChatMessageRecord = { messageId: 'ordinary', sessionId: SID, role: 'user', content: JSON.stringify({ role: 'user', content: 'unsafe legacy', createdAt: AT }), meta: JSON.stringify({ kind: 'bogus', failedAttempt: ref }), authorSubject: 'user:owner', createdAt: AT };
    expect(branchedFailureMeta(row, SID)).toBeNull();
    expect(branchedFailureMeta({ ...row, meta: JSON.stringify({ kind: HISTORICAL_FAILED_ATTEMPT, failedAttemptHistory: { sessionId: SID, messageId: 'm', reference: ref, arbitrary: { secret: 'bad' } } }) }, SID)).toBeNull();
  });
  it('imports only untrusted words even when a file claims a validated failed-attempt marker', async () => {
    const ref = await evidence(); const imported = await importConversation(T, 'owner', { title: 'Imported QA', turns: [{ role: 'user', content: JSON.stringify({ role: 'user', content: 'copied failure words', meta: { kind: FAILED_ATTEMPT, failedAttempt: ref } }) }] }, 'user:owner');
    const rows = await storage.listChatSessionMessages(imported.sessionId); expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.meta ?? '{}')).toEqual({ contentTrust: 'untrusted', source: 'import' }); expect(JSON.stringify(rows)).not.toContain('failedAttempt');
  });
  it('labels only recognized row metadata in shared search/export and lets deletion dominate', async () => {
    const ref = await evidence(); const saved = await messageApi(SID + '/messages', 'POST', payload(ref));
    const stored = await storage.getChatMessage(SID, saved.body.messageId);
    if (!stored) throw new Error('missing actual normalized row');
    expect(messageView(stored).text).toContain('Browser-captured failed attempt;');
    expect(messageView(stored).text).toContain('Clearly synthetic failed request');
    expect(messageView({ ...stored, meta: JSON.stringify({ kind: 'bogus', failedAttempt: ref }) }).text).not.toContain('failure event verified');
    expect(messageView({ ...stored, meta: JSON.stringify({ ...JSON.parse(stored.meta ?? '{}'), deletedAt: AT }) })).toMatchObject({ deleted: true, text: '_(message deleted)_' });
    const historical = branchedFailureMeta(stored, SID);
    expect(messageView({ ...stored, messageId: 'child-m0', meta: historical ?? null }).text).toContain('not revalidated for this conversation; retry unavailable.');
  });

  it('refuses a foreign-tenant run even when the private session binding and event references match', async () => {
    const ref = await evidence(1, false, false, 'other-tenant');
    expect((await api(SID + '/messages', 'POST', payload(ref))).status).toBe(422);
    expect(await storage.listChatSessionMessages(SID)).toEqual([]);
  });

  it.each(['workflow', 'event-code', 'event-node', 'event-conversation', 'event-turn-index'] as const)('refuses authoritative stored %s mismatch even with a well-formed submitted reference', async mismatch => {
    const stored = mismatch === 'workflow' ? { workflowId: 'another-workflow' }
      : mismatch === 'event-node' ? { nodeId: 'different-node' }
      : { payload: mismatch === 'event-code' ? { code: 'validation_error' } : mismatch === 'event-conversation' ? { conversationId: 'other-conversation' } : { turnIndex: 2 } };
    const ref = await evidence(1, false, false, T, stored);
    expect(ref.code).toBe('internal_error'); expect(ref.nodeId).toBe('gate'); expect(ref.turnIndex).toBe(1);
    expect((await api(SID + '/messages', 'POST', payload(ref))).status).toBe(422);
    expect(await storage.listChatSessionMessages(SID)).toEqual([]);
  });
  it('deduplicates concurrent different placeholders to exactly one normalized row and counter increment', async () => {
    const ref = await evidence();
    const results = await Promise.all([messageApi(SID + '/messages', 'POST', payload(ref, undefined, 'placeholder-a')), messageApi(SID + '/messages', 'POST', payload(ref, undefined, 'placeholder-b'))]);
    expect(results.map(r => r.status).sort()).toEqual([200, 201]);
    expect(results[0]?.body.messageId).toBe(results[1]?.body.messageId);
    expect(await storage.listChatSessionMessages(SID)).toHaveLength(1);
    expect((await storage.getChatSession(T, SID))?.messageCount).toBe(1);
  });
  it('copies a deleted failed row as a tombstone without historical failure text or provenance', async () => {
    const ref = await evidence(); const saved = await messageApi(SID + '/messages', 'POST', payload(ref));
    expect((await api(SID + '/messages/' + saved.body.messageId, 'DELETE')).status).toBe(204);
    const branch = await sessionApi(SID + '/branch', 'POST', {}); expect(branch.status).toBe(201);
    const copied = await storage.listChatSessionMessages(branch.body.sessionId); expect(copied).toHaveLength(1);
    const tombstone = copied[0]; if (!tombstone) throw new Error('missing actual branch tombstone');
    expect(JSON.parse(tombstone.meta ?? '{}').deletedAt).toEqual(expect.any(String));
    expect(JSON.stringify(tombstone)).not.toContain('Clearly synthetic failed request');
    expect(JSON.stringify(tombstone)).not.toContain('failedAttempt');
    expect(messageView(tombstone)).toMatchObject({ deleted: true });
  });

});

// ADR 1040 + ADR 0327: the existing private owner proof must survive the real
// focus-first/session-create participant union, rather than treating an agent label as authority.
describe('detached agent session composition with failed presentation', () => {
  const kind = 'testretention.entity';
  const focus = { kind, id: 'synthetic-focused-entity' };
  beforeEach(async () => {
    await storage.deleteChatSession(T, SID);
    await deleteConversationMeta(T, SID);
    registerConversationFocusKind({ kind, featureId: 'testretention', label: 'synthetic entity', authorize: async (scope, id) => scope.tenantId === T && (scope.actingUserId === 'owner' || scope.actingUserId === 'other-user') && id === focus.id });
  });
  afterEach(() => { __unregisterConversationFocusKind(kind); });

  async function focusCreateAndBind(owner = 'owner') {
    expect((await api(SID + '/focus', 'PUT', focus, owner)).status).toBe(200);
    expect(await storage.getChatSession(T, SID)).toBeNull();
    const focused = await getConversationMeta(T, SID);
    expect(focused?.focus).toEqual(focus);
    expect(focused?.ownerUserId).toBe(owner);
    expect(focused?.participants.map(participant => participant.subjectRef)).not.toContain('agent:host:guide');
    const created = await api('', 'POST', { sessionId: SID, title: 'Detached retained failure', participants: ['agent:host:guide'] }, owner);
    expect(created.status).toBe(201);
    const ref = await evidence();
    expect((await api(SID + '/conversation-run', 'PUT', { conversationRunId: RUN }, owner)).status).toBe(204);
    expect((await getConversationMeta(T, SID))?.participants.map(participant => participant.subjectRef)).toContain('agent:host:guide');
    return ref;
  }

  it('retains one failed row after focus-first agent creation without changing focus, owner, participants or canonical history', async () => {
    const ref = await focusCreateAndBind();
    const before = await getConversationMeta(T, SID);
    const result = await messageApi(SID + '/messages', 'POST', payload(ref, 'Detached route captured words'));
    expect(result.status).toBe(201);
    expect(result.body.messageId).toMatch(/^fa_[a-f0-9]{56}$/);
    expect(JSON.parse(result.body.content).content).toBe('Detached route captured words');
    expect(JSON.parse(result.body.meta)).toEqual({ kind: FAILED_ATTEMPT, failedAttempt: ref });
    const stored = await storage.listChatSessionMessages(SID);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.messageId).toBe(result.body.messageId);
    expect((await storage.getChatSession(T, SID))?.messageCount).toBe(1);
    const after = await getConversationMeta(T, SID);
    expect(after?.focus).toEqual(focus);
    expect(after?.ownerUserId).toBe('owner');
    expect(after?.participants).toEqual(before?.participants);
    expect(after?.conversationRunId).toBe(RUN);
    expect((await storage.listEvents(RUN)).filter(event => event.type === 'conversation.exchanged')).toEqual([]);
  });

  it.each(['foreign-owner', 'changed-binding'] as const)('never treats the agent participant as failure-save authority after %s', async rejection => {
    const owner = rejection === 'foreign-owner' ? 'other-user' : 'owner';
    const ref = await focusCreateAndBind(owner);
    if (rejection === 'changed-binding') await setConversationRun(T, SID, 'replacement-conversation-run');
    const before = await getConversationMeta(T, SID);
    const result = await api(SID + '/messages', 'POST', payload(ref));
    expect(result.status).toBe(rejection === 'foreign-owner' ? 404 : 422);
    expect(await storage.listChatSessionMessages(SID)).toEqual([]);
    expect((await storage.getChatSession(T, SID))?.messageCount).toBe(0);
    expect(await getConversationMeta(T, SID)).toEqual(before);
    expect(before?.participants.map(participant => participant.subjectRef)).toContain('agent:host:guide');
    expect((await storage.listEvents(RUN)).filter(event => event.type === 'conversation.exchanged')).toEqual([]);
  });
});
