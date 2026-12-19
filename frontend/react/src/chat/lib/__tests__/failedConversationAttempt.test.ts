/** Actual codec/merge/promotion owners. Authored source; execution is separate. */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { parsePersistedMessages, conversationMessageId } from '../../hooks/chatSession/lib.js';
import { encodeMessageForStore, promoteConversation } from '../promoteConversation.js';
import { FAILED_ATTEMPT, HISTORICAL_FAILED_ATTEMPT, boundedFailureWait, FAILED_SAVE_WAIT_MS, reconcileFailedRead, normalizeFailedTombstone, projectFailedRow, retryFailedPresentation, savedFailureAck, mergeFailedPresentations, type FailedAttemptReference } from '../failedConversationAttempt.js';
import type { ChatMessage } from '../../types.js';
import type { ChatMessagePersisted } from '../../../client/chatSessionsClient.js';
const client = vi.hoisted(() => ({ createChatSession: vi.fn<(input: unknown) => Promise<void>>(async () => undefined), setConversationRun: vi.fn<(id: string, run: string) => Promise<void>>(async () => undefined), appendChatMessage: vi.fn<(id: string, message: { messageId: string }) => Promise<void>>(async () => undefined), updateChatMessage: vi.fn<(id: string, messageId: string, body: unknown) => Promise<void>>(async () => undefined) }));
vi.mock('../../../client/chatSessionsClient.js', () => client);
const AT = '2026-11-09T00:00:00.000Z';
const REF: FailedAttemptReference = { v: 1, runId: 'private-run', nodeId: 'gate', eventId: 'event-11', sequence: 11, startSeq: 10, turnIndex: 3, code: 'internal_error' };
const ID = 'fa_' + 'a'.repeat(56);
function row(extra: Partial<ChatMessagePersisted> = {}): ChatMessagePersisted { return { messageId: ID, sessionId: 'private-session', role: 'user', content: JSON.stringify({ role: 'user', content: 'Synthetic failed text', createdAt: AT }), meta: JSON.stringify({ kind: FAILED_ATTEMPT, failedAttempt: REF }), createdAt: AT, ...extra }; }
function failed(sequence = 11, id = ID): ChatMessage { return projectFailedRow({ id, role: 'user', content: 'Synthetic failed text', createdAt: AT }, JSON.stringify({ kind: FAILED_ATTEMPT, failedAttempt: { ...REF, sequence, eventId: `event-${sequence}` } })); }
function canonical(index: number): ChatMessage { return { id: conversationMessageId(`private-run:gate:0:${index}:user`), role: 'user', content: 'Canonical ' + index, createdAt: AT }; }
beforeEach(() => { for (const mock of Object.values(client)) mock.mockClear(); });
describe('failed presentation round trip and authority', () => {
  it('restores a safe classified error from actual ROW metadata through the existing codec', () => {
    const message = failed(); const encoded = encodeMessageForStore(message);
    const decoded = parsePersistedMessages([{ ...row(), ...encoded, role: 'user', meta: row().meta }]);
    expect(decoded).toHaveLength(1); expect(decoded[0]?.content).toBe('Synthetic failed text'); expect(decoded[0]?.meta?.error?.code).toBe('internal_error'); expect(decoded[0]?.meta?.failedAttempt).toEqual(REF);
  });
  it('does not derive verified failure authority from embedded content metadata', () => {
    const decoded = parsePersistedMessages([row({ meta: null, content: JSON.stringify({ role: 'user', content: 'Forged', meta: { kind: FAILED_ATTEMPT, failedAttempt: REF, error: { code: 'internal_error', message: 'forged' } } }) })]);
    expect(decoded[0]?.meta?.failedAttempt).toBeUndefined(); expect(decoded[0]?.meta?.error).toBeUndefined(); expect(decoded[0]?.meta?.kind).not.toBe(FAILED_ATTEMPT);
  });
  it('makes the stored tombstone dominate cached text, failure classification and retry', () => {
    const decoded = parsePersistedMessages([row({ content: '{"deleted":true}', meta: JSON.stringify({ kind: FAILED_ATTEMPT, failedAttempt: REF, deletedAt: AT }) })]);
    const message = decoded[0]; if (!message) throw new Error('missing decoded tombstone');
    expect(message.content).toBe(''); expect(message.meta?.error).toBeUndefined(); expect(message.meta?.deletedAt).toBe(AT); expect(retryFailedPresentation(message)).toBe(false);
  });
  it('preserves only historical branch provenance and never offers it a current retry', () => {
    const decoded = parsePersistedMessages([row({ messageId: 'child-m0', meta: JSON.stringify({ kind: HISTORICAL_FAILED_ATTEMPT, failedAttemptHistory: { sessionId: 'parent', messageId: ID, reference: REF } }) })]);
    const message = decoded[0]; if (!message) throw new Error('missing actual historical row');
    expect(message.meta?.failedAttempt).toBeUndefined(); expect(message.meta?.failedAttemptHistory?.sessionId).toBe('parent'); expect(message.meta?.error?.code).toBe('internal_error'); expect(retryFailedPresentation(message)).toBe(false);
  });
  it('accepts normalized redaction and the canonical server ID while refusing a conflicting acknowledgement', () => {
    const evidence = { reference: REF, timestamp: AT };
    expect(savedFailureAck(row({ content: JSON.stringify({ role: 'user', content: '<<redacted:google:test>>', createdAt: AT }) }), 'private-session', evidence)?.id).toBe(ID);
    for (const malformed of [row({ sessionId: 'other' }), row({ messageId: 'optimistic-id' }), row({ role: 'assistant' }), row({ meta: JSON.stringify({ kind: FAILED_ATTEMPT, failedAttempt: { ...REF, eventId: 'other' } }) }), row({ content: JSON.stringify({ role: 'user', content: 'text', createdAt: 'wrong' }) })]) expect(savedFailureAck(malformed, 'private-session', evidence)).toBeNull();
  });
  it('keeps a failed attempt once before the next canonical success and leaves the canonical array unchanged', () => {
    const canonicalRows = [canonical(1), canonical(3), canonical(4)]; const wire = canonicalRows.map((m, i) => ({ messageId: m.id, turnIndex: [1, 3, 4][i] ?? 0 }));
    const result = mergeFailedPresentations(canonicalRows, [failed(), failed()], wire, 'private-run');
    expect(result.map(m => m.id)).toEqual([canonicalRows[0]?.id, ID, canonicalRows[1]?.id, canonicalRows[2]?.id]); expect(canonicalRows).toHaveLength(3);
  });
  it('orders same-anchor failures by event sequence even when pagination arrives out of order', () => {
    const earlier = failed(11, 'fa_' + 'b'.repeat(56)), later = failed(12, 'fa_' + 'c'.repeat(56)); const next = canonical(3);
    expect(mergeFailedPresentations([next], [later, earlier], [{ messageId: next.id, turnIndex: 3 }], 'private-run').map(m => m.id)).toEqual([earlier.id, later.id, next.id]);
  });
  it('does not let duplicate cached failure data override a newer tombstone in either arrival order', () => {
    const live = failed(); const deleted = { ...live, content: '', meta: { kind: 'failed-attempt-tombstone', deletedAt: AT } };
    for (const previous of [[live, deleted], [deleted, live]]) expect(mergeFailedPresentations([], previous, [], 'private-run')).toEqual([deleted]);
  });
  it('keeps historical and cross-run failures before child turns without reversing their chronology', () => {
    const earlier = { ...failed(11), createdAt: '2026-11-08T00:00:00.000Z' }; const later = { ...failed(12, 'fa_' + 'b'.repeat(56)), createdAt: AT }; const child: ChatMessage = { id: 'child-turn', role: 'assistant', content: 'New child answer', createdAt: '2026-11-10T00:00:00.000Z' };
    expect(mergeFailedPresentations([child], [later, earlier], [{ messageId: child.id, turnIndex: 1 }], 'child-run').map(m => m.id)).toEqual([earlier.id, later.id, child.id]);
  });
  it('promotion copies ordinary settled words but neither validated nor historical failed presentation', async () => {
    const historical = projectFailedRow({ id: 'child-m0', role: 'user', content: 'historical words', createdAt: AT }, JSON.stringify({ kind: HISTORICAL_FAILED_ATTEMPT, failedAttemptHistory: { sessionId: 'parent', messageId: ID, reference: REF } }));
    await promoteConversation({ id: 's', title: 'QA', messages: [canonical(1), failed(), historical] });
    expect(client.appendChatMessage).toHaveBeenCalledTimes(1); expect(client.appendChatMessage.mock.calls[0]?.[1]).toMatchObject({ messageId: canonical(1).id }); expect(client.updateChatMessage).not.toHaveBeenCalled();
  });
});

describe('owned optional failure-save deadline', () => {
  afterEach(() => vi.useRealTimers());
  it('bounds a never-settling operation and ignores its late acknowledgement', async () => {
    vi.useFakeTimers();
    let acknowledge: (value: string) => void = () => undefined;
    const pending = new Promise<string>(resolve => { acknowledge = resolve; });
    const result = boundedFailureWait(pending);
    await vi.advanceTimersByTimeAsync(FAILED_SAVE_WAIT_MS);
    expect(await result).toBeUndefined();
    acknowledge('late saved');
    expect(await result).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('settles on owner invalidation and cancels its deadline', async () => {
    vi.useFakeTimers();
    const owner = new AbortController();
    const result = boundedFailureWait(new Promise<string>(() => undefined), owner.signal);
    owner.abort();
    expect(await result).toBeUndefined(); expect(vi.getTimerCount()).toBe(0);
  });
  it('keeps an ordinary deleted workflow row on the existing codec path', () => {
    const ordinary: ChatMessage = { id: 'workflow', role: 'system', content: 'existing codec value', createdAt: AT, meta: { kind: 'workflow_run', deletedAt: AT } };
    expect(projectFailedRow(ordinary, JSON.stringify(ordinary.meta))).toEqual(ordinary);
  });
  it('retains the captured local prompt and its error together through a later canonical merge', () => {
    const prompt: ChatMessage = { id: 'prompt', role: 'user', content: 'Recoverable submitted text', createdAt: AT, meta: { kind: 'failed-attempt-unsaved', failedAttemptDraft: { pairId: 'prompt', part: 'prompt', runId: 'private-run', turnIndex: 3 } } };
    const error: ChatMessage = { id: 'error', role: 'assistant', content: '', createdAt: AT, meta: { kind: 'failed-attempt-unsaved', failedAttemptDraft: { pairId: 'prompt', part: 'error', runId: 'private-run', turnIndex: 3 }, error: { code: 'internal_error', message: 'safe failure' } } };
    const next = canonical(3);
    expect(mergeFailedPresentations([next], [error, prompt], [{ messageId: next.id, turnIndex: 3 }], 'private-run').map(m => m.id)).toEqual(['prompt', 'error', next.id]);
    expect(retryFailedPresentation(error)).toBe(false);
  });
});


describe('failure ordering adversarial arrival and tombstone controls', () => {
  it('keeps a deleted failure at its original canonical anchor after decoding and duplicate arrivals', () => {
    const original = failed(); const next = canonical(3);
    const tombstone = projectFailedRow({ ...original, content: '' }, JSON.stringify({ kind: FAILED_ATTEMPT, failedAttempt: REF, deletedAt: AT }));
    for (const arrivals of [[original, tombstone], [tombstone, original]]) {
      const merged = mergeFailedPresentations([next], arrivals, [{ messageId: next.id, turnIndex: 3 }], 'private-run');
      expect(merged.map(m => m.id)).toEqual([ID, next.id]);
      expect(merged[0]?.content).toBe(''); expect(merged[0]?.meta?.deletedAt).toBe(AT);
      expect(retryFailedPresentation(merged[0]!)).toBe(false);
    }
  });
  it('orders independent run groups consistently despite clock inversion and pagination order', () => {
    const a = { ...failed(11, 'fa_' + 'a'.repeat(56)), createdAt: '2026-11-09T00:03:00.000Z' };
    const b = { ...failed(12, 'fa_' + 'b'.repeat(56)), createdAt: '2026-11-09T00:01:00.000Z' };
    const c = projectFailedRow({ id: 'fa_' + 'c'.repeat(56), role: 'user', content: 'Other run', createdAt: '2026-11-09T00:02:00.000Z' }, JSON.stringify({ kind: FAILED_ATTEMPT, failedAttempt: { ...REF, runId: 'second-run' } }));
    const orders = [[a, b, c], [b, c, a], [c, a, b]].map(rows => mergeFailedPresentations([], rows, [], 'child-run').map(m => m.id));
    expect(orders[0]).toEqual(orders[1]); expect(orders[1]).toEqual(orders[2]);
    expect(orders[0]!.indexOf(a.id)).toBeLessThan(orders[0]!.indexOf(b.id));
  });
  it('keeps a local prompt and its error adjacent when an unrelated failure has an intervening timestamp', () => {
    const prompt: ChatMessage = { id: 'prompt', role: 'user', content: 'Captured words', createdAt: '2026-11-09T00:01:00.000Z', meta: { kind: 'failed-attempt-unsaved', failedAttemptDraft: { pairId: 'prompt', part: 'prompt' } } };
    const error: ChatMessage = { id: 'error', role: 'assistant', content: '', createdAt: '2026-11-09T00:03:00.000Z', meta: { kind: 'failed-attempt-unsaved', failedAttemptDraft: { pairId: 'prompt', part: 'error' }, error: { code: 'internal_error', message: 'safe failure' } } };
    const unrelated = { ...failed(), createdAt: '2026-11-09T00:02:00.000Z' };
    for (const arrivals of [[prompt, unrelated, error], [error, prompt, unrelated]]) {
      const merged = mergeFailedPresentations([], arrivals, [], undefined).map(m => m.id);
      expect(merged.indexOf(error.id)).toBe(merged.indexOf(prompt.id) + 1);
    }
  });
});


describe('conservative late-read correspondence', () => {
  function pair(text = 'Synthetic failed text', pairId = 'local-pair', ref: FailedAttemptReference = REF, sessionId = 'private-session'): ChatMessage[] {
    const common = { pairId, runId: ref.runId, turnIndex: ref.turnIndex, sequence: ref.sequence, sessionId, evidence: { reference: ref, timestamp: AT } };
    return [{ id: pairId, role: 'user', content: text, createdAt: AT, meta: { kind: 'failed-attempt-unsaved', failedAttemptDraft: { ...common, part: 'prompt' } } }, { id: pairId + '-error', role: 'assistant', content: '', createdAt: AT, meta: { kind: 'failed-attempt-unsaved', failedAttemptDraft: { ...common, part: 'error' }, error: { code: 'internal_error', message: 'safe failure' } } }];
  }
  it('replaces only its exact pair once at the pair anchor while preserving unrelated order', () => {
    const local = pair(); const server = failed(); const before = canonical(0), middle = canonical(1), after = canonical(4);
    const messages = [before, local[0]!, middle, local[1]!, server, after];
    const result = reconcileFailedRead(messages, [server], 'private-session');
    expect(result.map(m => m.id)).toEqual([before.id, server.id, middle.id, after.id]);
    expect(messages).toHaveLength(6);
    expect(reconcileFailedRead(result, [server], 'private-session')).toBe(result);
  });
  it.each(['different browser words', '<<redacted:synthetic>>'])('keeps unconfirmed recovery for same-event text mismatch %s', content => {
    const local = pair(); const server = { ...failed(), content };
    const messages = [...local, server];
    expect(reconcileFailedRead(messages, [server], 'private-session')).toBe(messages);
    expect(messages[0]?.content).toBe('Synthetic failed text');
  });
  it.each(['eventId', 'nodeId', 'runId', 'sequence', 'startSeq', 'turnIndex', 'v', 'code'] as const)('requires complete event identity including %s', field => {
    const different = { ...REF, [field]: field === 'startSeq' ? REF.startSeq - 1 : typeof REF[field] === 'number' ? Number(REF[field]) + 1 : 'other' };
    const server = projectFailedRow({ id: ID, role: 'user', content: 'Synthetic failed text', createdAt: AT }, JSON.stringify({ kind: FAILED_ATTEMPT, failedAttempt: different }));
    const messages = [...pair(), server];
    expect(reconcileFailedRead(messages, [server], 'private-session')).toBe(messages);
  });
  it('does not associate foreign-session, wrong-time, malformed or historical presentation', () => {
    const current = failed();
    for (const server of [{ ...current, createdAt: '2026-11-10T00:00:00.000Z' }, { ...current, meta: { kind: FAILED_ATTEMPT } }, projectFailedRow({ id: 'child-m0', role: 'user', content: 'Synthetic failed text', createdAt: AT }, JSON.stringify({ kind: HISTORICAL_FAILED_ATTEMPT, failedAttemptHistory: { sessionId: 'parent', messageId: ID, reference: REF } }))]) {
      const messages = [...pair(), server]; expect(reconcileFailedRead(messages, [server], 'private-session')).toBe(messages);
    }
    const foreign = [...pair('Synthetic failed text', 'local-pair', REF, 'other-session'), current];
    expect(reconcileFailedRead(foreign, [current], 'private-session')).toBe(foreign);
  });
  it('retains ambiguous identical pairs and consumes no conflicting browser text', () => {
    const server = failed(); const ambiguous = [...pair(), ...pair('Synthetic failed text', 'another-pair'), server];
    expect(reconcileFailedRead(ambiguous, [server], 'private-session')).toBe(ambiguous);
    const conflict = pair('Other browser text', 'conflict');
    expect(reconcileFailedRead([...pair(), ...conflict, server], [server], 'private-session').map(m => m.id)).toEqual([server.id, conflict[0]?.id, conflict[1]?.id]);
  });
  it('lets a queued normalized tombstone dominate an exact live read without recovering deleted words', () => {
    const server = failed(); const tombstone = projectFailedRow({ ...server, content: '' }, JSON.stringify({ kind: FAILED_ATTEMPT, failedAttempt: REF, deletedAt: AT }));
    const result = reconcileFailedRead([...pair(), tombstone], [server], 'private-session');
    expect(result).toEqual([tombstone]); expect(result[0]?.content).toBe(''); expect(retryFailedPresentation(result[0]!)).toBe(false);
  });
  it('leaves first-ever tombstone-only correspondence unconfirmed rather than guessing which text was stored', () => {
    const tombstone = projectFailedRow({ ...failed(), content: '' }, JSON.stringify({ kind: FAILED_ATTEMPT, failedAttempt: REF, deletedAt: AT }));
    const messages = [...pair(), tombstone];
    expect(reconcileFailedRead(messages, [tombstone], 'private-session')).toBe(messages);
    expect(messages[0]?.content).toBe('Synthetic failed text'); expect(tombstone.content).toBe('');
  });
  it('reuses exact read correspondence during canonical merge without reintroducing the local pair', () => {
    const server = failed(); const next = canonical(3);
    const merged = mergeFailedPresentations([next], [...pair(), server], [{ messageId: next.id, turnIndex: 3 }], REF.runId, 'private-session');
    expect(merged.map(m => m.id)).toEqual([server.id, next.id]);
  });
  it.each([false, true])('blanks a deleted failure after delayed live content even with local pair %s', withPair => {
    const server = failed();
    const error = server.meta?.error;
    if (!error) throw new Error('Expected failed fixture to contain an error');
    const tombstone = projectFailedRow(server, JSON.stringify({ kind: FAILED_ATTEMPT, failedAttempt: REF, deletedAt: AT }));
    const overwritten = { ...tombstone, content: server.content, meta: { ...tombstone.meta, error, failedAttempt: REF } };
    const result = reconcileFailedRead([...(withPair ? pair() : []), overwritten], [server], 'private-session');
    expect(result).toHaveLength(1); expect(result[0]?.content).toBe('');
    expect(result[0]?.meta).toEqual({ kind: 'failed-attempt-tombstone', deletedAt: AT, failedAttemptOrder: { runId: REF.runId, turnIndex: REF.turnIndex, sequence: REF.sequence } });
    expect(retryFailedPresentation(result[0]!)).toBe(false);
    const next = canonical(3);
    const canonicalResult = mergeFailedPresentations([next, server], result, [{ messageId: next.id, turnIndex: 3 }], REF.runId);
    expect(canonicalResult.find(m => m.id === ID)?.content).toBe('');
    expect(canonicalResult.filter(m => m.id === ID)).toHaveLength(1);
  });
  it('strips invalid ordering and action metadata without changing an ordinary deleted row', () => {
    const dirty: ChatMessage = { ...failed(), meta: { ...failed().meta, deletedAt: AT, failedAttemptOrder: { runId: 'bad space', sequence: 2, turnIndex: 1 } } };
    const cleaned = normalizeFailedTombstone(dirty);
    expect(cleaned.content).toBe(''); expect(cleaned.meta?.error).toBeUndefined(); expect(cleaned.meta?.failedAttempt).toBeUndefined();
    expect(cleaned.meta?.failedAttemptOrder).toEqual({ runId: REF.runId, turnIndex: REF.turnIndex, sequence: REF.sequence });
    const invalid = normalizeFailedTombstone({ ...dirty, meta: { kind: 'failed-attempt-tombstone', deletedAt: AT, failedAttemptOrder: { runId: 'bad space', sequence: 2, turnIndex: 1 } } });
    expect(invalid.meta?.failedAttemptOrder).toBeUndefined();
    const ordinary: ChatMessage = { id: 'workflow', role: 'system', content: 'Ordinary deleted content', createdAt: AT, meta: { kind: 'workflow_run', deletedAt: AT } };
    expect(normalizeFailedTombstone(ordinary)).toBe(ordinary);
    expect(reconcileFailedRead([ordinary], [], 'private-session')[0]).toBe(ordinary);
  });

});
