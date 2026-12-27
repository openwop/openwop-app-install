/**
 * ADR 0175 Phase 3 — conversational-resume DECISION. `pickResumeInterrupt` resumes a
 * connection's active run only when it is non-terminal AND has an open interrupt a message
 * may answer. With nothing open a new run starts; with only other interrupts open, neither. The actual resolve+resume rides the already-tested
 * host `resolveAndResume`, so this unit-tests the routing decision with a fake run store.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { pickResumeInterrupt, __setInboundSessionForTest, __resetInboundStore } from '../src/features/connections/inboundWebhooks.js';
import { pairConnection, getPairing, sendOutbound, setMessagingTransport, __resetMessagingOutbound, type OutboundMessage } from '../src/features/connections/messagingOutbound.js';
import { DISPATCH_WAIT_EVENT_TYPE } from '../src/host/dispatchWaitAll.js';
import type { InterruptRecord, RunStatus } from '../src/types.js';
import type { Storage } from '../src/storage/storage.js';

// The inbound-session and pairing stores are host-ext DurableCollections, so the
// host-ext persistence is all this needs — not a full createApp boot (w72).
beforeAll(async () => {
  initHostExtPersistence(await openStorage('memory://'));
  await __resetInboundStore();
});

type FakeInterrupt = Pick<InterruptRecord, 'interruptId' | 'kind'> & { data?: unknown; resumeSchema?: Record<string, unknown> };
/** A plain question, as `core.interrupt` asks it. */
const ASK = { prompt: 'Which one?' };

/** A fake Storage exposing just the two reads `pickResumeInterrupt` uses.
 *  FIXTURE-HONESTY LIMIT (w72, recorded B†): `pickResumeInterrupt` takes the whole
 *  `Storage`, so a two-method fake needs this one cast; the statuses it returns
 *  are typed as the real `RunStatus`. */
function fakeStorage(run: { status: RunStatus } | null, interrupts: FakeInterrupt[]): Storage {
  return {
    getRun: async () => run,
    listOpenInterrupts: async () => interrupts,
  } as unknown as Storage;
}

describe('pickResumeInterrupt (Phase 3)', () => {
  it('returns null when the connection has no active session', async () => {
    expect(await pickResumeInterrupt(fakeStorage({ status: 'waiting-input' }, [{ interruptId: 'i1', kind: 'clarification' }]), 'conn:none')).toBeNull();
  });

  it('resumes when the active run is non-terminal AND has an open interrupt', async () => {
    await __setInboundSessionForTest('conn:a', 'run:a');
    const res = await pickResumeInterrupt(fakeStorage({ status: 'waiting-input' }, [{ interruptId: 'int:1', kind: 'clarification', data: ASK }]), 'conn:a');
    expect(res).toEqual({ runId: 'run:a', interruptId: 'int:1' });
  });

  it('picks the first interrupt a message may answer, not the first open one', async () => {
    await __setInboundSessionForTest('conn:pick', 'run:pick');
    const open: FakeInterrupt[] = [{ interruptId: 'int:gate', kind: 'approval' }, { interruptId: 'int:ask', kind: 'clarification', data: ASK }];
    expect(await pickResumeInterrupt(fakeStorage({ status: 'waiting-approval' }, open), 'conn:pick')).toEqual({ runId: 'run:pick', interruptId: 'int:ask' });
  });

  it.each<[string, Omit<FakeInterrupt, 'interruptId'>]>([
    ['question', { kind: 'clarification', data: ASK }],
    ['question with the preview the executor adds', { kind: 'clarification', data: { ...ASK, artifactId: 'art-1', revisionId: 'rev-1' } }],
    ['question list the host stored', { kind: 'clarification', data: { questions: [{ id: 'q1', question: 'Which one?' }], reason: 'clarification', resumeKey: 'ask', __resumeKey: 'ask', __resumeStyle: 'reinvoke' } }],
    ['chat question', { kind: 'clarification', data: { ...ASK, profile: 'openwop-chat', deadlineSeconds: null, chatId: 'c-1' } }],
    ['question whose schema takes a message', { kind: 'clarification', data: ASK, resumeSchema: { type: 'object', required: ['message'] } }],
    ['conversation', { kind: 'conversation', data: { conversationId: 'c-1' } }],
    ['event it matches', { kind: 'external-event', data: { eventType: 'chat.message', correlation: { source: 'slack' } } }],
  ])('a message may answer a %s', async (name, it_) => {
    await __setInboundSessionForTest(`conn:may-${name}`, 'run:may');
    expect(await pickResumeInterrupt(fakeStorage({ status: 'waiting-input' }, [{ interruptId: 'int:k', ...it_ }]), `conn:may-${name}`, { message: { text: 'the blue one' }, source: 'slack' })).toEqual({ runId: 'run:may', interruptId: 'int:k' });
  });

  it.each<[string, Omit<FakeInterrupt, 'interruptId'>]>([
    ['approval', { kind: 'approval' }],
    ['refinement', { kind: 'refinement' }],
    ['cancellation', { kind: 'cancellation' }],
    ['credential', { kind: 'credential' }],
    ['timer', { kind: 'timer' }],
    ['question for named people', { kind: 'clarification', data: { ...ASK, approverRefs: ['user:ana'] } }],
    ['conversation for named people', { kind: 'conversation', data: { conversationId: 'c-1', approverRefs: ['user:ana'] } }],
    ['agent question asked from outside content', { kind: 'clarification', data: { ...ASK, profile: 'openwop-agent-clarification', untrustedContext: true } }],
    ['request from an MCP server', { kind: 'clarification', data: { ...ASK, profile: 'openwop-mcp-elicitation' } }],
    ['request from another agent', { kind: 'clarification', data: { ...ASK, profile: 'openwop-a2a-input' } }],
    ['sign-in another agent asks for', { kind: 'clarification', data: { ...ASK, profile: 'openwop-a2a-auth' } }],
    ['form', { kind: 'clarification', data: { ...ASK, profile: 'openwop-form' } }],
    ['question with a form', { kind: 'clarification', data: { ...ASK, form: { surface: {} } } }],
    ['question with buttons', { kind: 'clarification', data: { ...ASK, actions: ['continue', 'stop'] } }],
    ['confidence check for an operator', { kind: 'clarification', data: { ...ASK, reason: 'confidence-floor-breached' } }],
    ['question of a kind added later', { kind: 'clarification', data: { ...ASK, profile: 'some-new-profile' } }],
    ['question with a field added later', { kind: 'clarification', data: { ...ASK, consentTo: 'terms' } }],
    ['clarification that asks nothing', { kind: 'clarification', data: {} }],
    ["sub-workflow's own conversation", { kind: 'conversation', data: { childRunId: 'run-child', childStatus: 'waiting-input', childInterruptNodeId: 'ask' } }],
    ['conversation whose schema refuses a message', { kind: 'conversation', data: {}, resumeSchema: { type: 'object', required: ['operation'] } }],
    ['event with no correlation', { kind: 'external-event', data: { eventType: 'payment.received' } }],
    ['wait for an approval', { kind: 'external-event', data: { key: 'approval:apr-1' } }],
    ['wait for the runs it started', { kind: 'external-event', data: { eventType: DISPATCH_WAIT_EVENT_TYPE, correlation: { source: 'slack' } } }],
    ['event with another correlation', { kind: 'external-event', data: { correlation: { orderId: 'o-1' } } }],
    ['task with a correlation id', { kind: 'external-event', data: { correlation: 'task-1' } }],
  ])('a run open only on a %s is kept: nothing to resume, and no new run', async (name, it_) => {
    await __setInboundSessionForTest(`conn:not-${name}`, 'run:not');
    expect(await pickResumeInterrupt(fakeStorage({ status: 'waiting-approval' }, [{ interruptId: 'int:n', ...it_ }]), `conn:not-${name}`, { message: { text: 'yes' }, source: 'slack' }))
      .toEqual({ runId: 'run:not', interruptId: null, openKinds: [it_.kind] });
  });

  // The app's REAL terminal statuses — the old fixture used 'succeeded', which
  // this host never writes, so dropping 'completed' from the terminal set stayed
  // green (w72 probe mgr-completed).
  it.each(['completed', 'failed', 'cancelled'] as const)('does NOT resume a terminal run (%s) — starts a new run instead', async (status) => {
    await __setInboundSessionForTest(`conn:b-${status}`, `run:b-${status}`);
    expect(await pickResumeInterrupt(fakeStorage({ status }, [{ interruptId: 'int:x', kind: 'clarification', data: ASK }]), `conn:b-${status}`)).toBeNull();
  });

  it('does NOT resume when the run has no open interrupt', async () => {
    await __setInboundSessionForTest('conn:c', 'run:c');
    expect(await pickResumeInterrupt(fakeStorage({ status: 'running' }, []), 'conn:c')).toBeNull();
  });

  it('does NOT resume a run that no longer exists', async () => {
    await __setInboundSessionForTest('conn:d', 'run:gone');
    expect(await pickResumeInterrupt(fakeStorage(null, []), 'conn:d')).toBeNull();
  });
});

describe('messaging outbound + pairing (ADR 0175 follow-on)', () => {
  it('pairs a connection, and sends only when paired + a transport is wired', async () => {
    await __resetMessagingOutbound();
    // unpaired → no delivery
    expect(await sendOutbound('conn:x', 'hi')).toEqual({ delivered: false, reason: 'no_pairing' });
    // pair it
    const p = await pairConnection('conn:x', 'discord', 'chan:1');
    expect(p).toMatchObject({ connectionId: 'conn:x', provider: 'discord', channelId: 'chan:1' });
    expect((await getPairing('conn:x'))?.channelId).toBe('chan:1');
    // paired but no transport → honest no-op
    expect(await sendOutbound('conn:x', 'hi')).toEqual({ delivered: false, reason: 'no_transport' });
    // wire a mock transport → delivered
    const sent: OutboundMessage[] = [];
    setMessagingTransport(async (m) => { sent.push(m); return true; });
    expect(await sendOutbound('conn:x', 'hello world')).toEqual({ delivered: true });
    expect(sent[0]).toMatchObject({ channelId: 'chan:1', provider: 'discord', text: 'hello world' });
    await __resetMessagingOutbound();
  });
});
