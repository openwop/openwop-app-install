/**
 * ADR 0834 / ADR 1156 (corrections 2026-12-17) — a one-call approval is taken out of the ledger
 * BEFORE its call runs, in chat and voice; and a turn whose reply fails still says what ran.
 *
 * Real chat turn, exchange route, voice bridge and ledger. Only the managed model round and the
 * probe tool are fixtures.
 *
 * Sabotage notes: making `claimForRun` always true reds 1 and 3; skipping it in the chat loop
 * reds 2 and 3, in the voice bridge 5; not handing a colleague's refused call back reds 8, and handing back
 * more than the owner check's own refusal reds 8b; a whole-metadata stamp reds 9; reading a ledger error as a win reds 3b; not writing the
 * settled events reds 6 (failed turn) and 7 (deadline); dropping the note from the scaffold, or
 * never clearing it, reds 6.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface Round { call?: Record<string, unknown>; text?: string; fail?: boolean; delayMs?: number; before?: () => Promise<void> }
const script = vi.hoisted(() => ({ rounds: [] as Round[], tool: '', seen: [] as string[] }));
vi.mock('../src/providers/managedProvider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/providers/managedProvider.js')>();
  return {
    ...actual,
    dispatchManagedToolsRound: vi.fn(async (req: unknown) => {
      script.seen.push(JSON.stringify(req));
      const next = script.rounds.shift() ?? { text: 'done' };
      await next.before?.();
      if (next.delayMs) await new Promise((r) => setTimeout(r, next.delayMs));
      if (next.fail) throw new Error('scripted provider failure');
      return next.call ? { text: '', toolUses: [{ id: 'c', name: script.tool, input: next.call }] } : { text: next.text ?? 'done', toolUses: [] };
    }),
  };
});

import { createApp } from '../src/index.js';
import { getAgentRegistry, type ResolvedAgentManifest } from '../src/executor/agentRegistry.js';
import { __clearAgentIdentityCache } from '../src/host/agentIdentity.js';
import { registerFeatureAgentTool, type BuiltinTool } from '../src/host/agentToolProvider.js';
import { runConversationAgentToolTurn } from '../src/host/conversationToolLoop.js';
import { ensureConversationMeta, setConversationCapabilityScope } from '../src/host/conversationStore.js';
import { listToolApprovals, makeApprovalGrant, recordToolApprovalRequested, resolveToolApproval, revokeToolApproval } from '../src/host/conversationTools/approvalLedger.js';
import { APPROVAL_GONE_MESSAGE, TOOL_APPROVAL_SETTLED_EVENT, unreportedCallsNote } from '../src/host/heldCallCard.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { markClosedByOther, NOT_OWNER_HINT, runActorOwns, STARTED_BY_OTHER_KEY, withTurnStarter } from '../src/host/runOwnerActor.js';
import { CAPABILITY_FIREWALL_KEY } from '../src/features/capability-firewall/firewallHook.js';
import { setCapabilityRules } from '../src/features/capability-firewall/ruleStore.js';
import { CAPABILITY_SCOPE_KEY } from '../src/host/conversationTools/capabilityScopeStamp.js';
import { executeRealtimeToolCall } from '../src/features/voice/realtime/toolBridge.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';

const PROBE = 'openwop:adr0834.claim-probe';
const AGENT: ResolvedAgentManifest = { agentId: 'adr0834.claim-agent', persona: 'P', modelClass: 'chat', systemPrompt: 'sp', toolAllowlist: [PROBE], packName: 'test.adr0834claim', packVersion: '0.0.1' };
const T = 't-0834-claim'; const OWNER = 'owner-claim'; const X = { to: 'the window' };
const ran: Array<Record<string, unknown>> = [];
let duringRun: () => Promise<void> = async () => {};
/** What the probe does before it answers: nothing, the owner check first (as the canvas
 *  tools do), a write and then the owner check, or a not-found that is about something else. */
let refusal: 'none' | 'owner-first' | 'write-then-owner' | 'missing' = 'none';
const notFound = { content: JSON.stringify({ error: 'not_found', message: 'That was not found in this workspace.' }), isError: true, hostMessage: true } as const;
const probe: BuiltinTool = {
  contentTrust: 'trusted', contentOrigin: 'workspace', effect: 'write', def: { name: PROBE, description: 'claim probe', inputSchema: { type: 'object' } },
  run: async (input: Record<string, unknown>) => {
    if (refusal === 'missing') return notFound;
    if (refusal === 'owner-first' && !runActorOwns(OWNER, OWNER)) return notFound;
    ran.push(input); await duringRun();
    return refusal === 'write-then-owner' && !runActorOwns(OWNER, OWNER) ? notFound : { content: 'moved' };
  },
};
let storage: Storage; let server: http.Server; let BASE = ''; let n = 0;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  registerFeatureAgentTool(probe);
  getAgentRegistry().register(AGENT);
  __clearAgentIdentityCache();
}, 120_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });
beforeEach(() => {
  script.rounds = []; script.seen = []; script.tool = PROBE; ran.length = 0; duringRun = async () => {}; refusal = 'none'; delete probe.ownerCheckFirst;
  delete process.env.OPENWOP_APPROVED_CALL_RUN; delete process.env.OPENWOP_CONVERSATION_TURN_DEADLINE_MS;
});

const rowOf = async (t: string, session: string) => (await listToolApprovals(t, session)).find((r) => r.toolName === PROBE);
/** An approved one-call ask for X on a conversation whose scope holds the probe. */
async function approved(t: string, session: string, owner: string): Promise<void> {
  await ensureConversationMeta(t, session, { type: 'agent', ownerUserId: owner });
  await setConversationCapabilityScope(t, session, { mode: 'restricted', enabled: [PROBE], requireApproval: [PROBE] });
  await recordToolApprovalRequested(t, session, PROBE, { input: X, origin: 'baseline', lane: 'app', askId: 'ask-1' });
  const asked = await rowOf(t, session);
  if (!asked) throw new Error('fixture: an ask is pending');
  expect((await resolveToolApproval(t, session, PROBE, 'approved', owner, asked.requestedAt, 'call')).ok).toBe(true);
}
const runFor = (session: string): RunRecord => ({ runId: `r-${session}`, workflowId: 'claim.chat', tenantId: T, status: 'running', inputs: { credentialRef: 'managed:openwop-free' }, metadata: { actingUserId: OWNER, chatSessionId: session }, configurable: {}, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
function chatTurn(session: string, run: RunRecord = runFor(session), stored?: Storage) {
  return runConversationAgentToolTurn({ run, ...(stored ? { storage: stored } : {}), agent: AGENT, systemPrompt: 'sp', history: [{ role: 'user', content: 'go' }], runId: run.runId, nodeId: 'gate', conversationId: `${run.runId}:gate:0`, policyResolver: { resolveForRun: async () => [] }, turnMessageId: `turn-${n++}` });
}

describe('ADR 0834 — a one-call approval is claimed before its call runs', () => {
  it('1. two turns that both read one approval: one claim wins, the other neither runs nor settles', async () => {
    const s = `s-${n++}`; await approved(T, s, OWNER);
    const grants = [0, 1].map(async () => makeApprovalGrant(await listToolApprovals(T, s), { singleUse: false, requireDigest: false }));
    const [a, b] = await Promise.all(grants);
    expect([a!.check(PROBE, 'baseline', X, 'k'), b!.check(PROBE, 'baseline', X, 'k')]).toEqual([true, true]); // both gates say yes
    const won = await Promise.all([a!.claimForRun('k'), b!.claimForRun('k')]);
    expect([...won].sort()).toEqual([false, true]);
    expect([a!, b!].map((g) => g.spentCalls?.().length)).toEqual(won.map((w) => (w ? 1 : 0)));
    expect(b!.check(PROBE, 'baseline', X, 'k2'), 'a lost approval is not tried again').toBe(false);
  });

  it('2. chat: while the model-made call runs, its approval is already gone, so a second turn cannot run it', async () => {
    process.env.OPENWOP_APPROVED_CALL_RUN = 'off'; // the model repeats the call itself
    const s = `s-${n++}`; await approved(T, s, OWNER);
    let left: unknown = 'not checked';
    duringRun = async () => {
      if (left !== 'not checked') return;
      left = await rowOf(T, s);
      script.rounds = [{ call: X }];
      await chatTurn(s); // another turn, started while the first one's call is running
    };
    script.rounds = [{ call: X }];
    const first = await chatTurn(s);
    expect(left).toBeUndefined();
    expect(ran).toEqual([X]);
    expect(first?.settledApprovals).toContainEqual({ askId: 'ask-1', toolName: PROBE, outcome: 'ran' });
  });

  it('3. chat: an approval withdrawn after the turn started does not run', async () => {
    process.env.OPENWOP_APPROVED_CALL_RUN = 'off';
    const s = `s-${n++}`; await approved(T, s, OWNER);
    script.rounds = [{ call: X, before: async () => { const r = await rowOf(T, s); expect((await revokeToolApproval(T, s, PROBE, r!.resolvedAt!)).ok).toBe(true); } }];
    const out = await chatTurn(s);
    expect(ran).toEqual([]);
    expect(out?.settledApprovals).toBeUndefined();
    expect(out?.events).toContainEqual(expect.objectContaining({ type: 'agent.toolReturned', status: 'forbidden', error: { code: 'approval_no_longer_available', message: APPROVAL_GONE_MESSAGE } }));
    expect(script.seen.at(-1)).toContain(APPROVAL_GONE_MESSAGE);
  });

  it('3b. a ledger that cannot answer does not let the call run', async () => {
    const s = `s-${n++}`; await approved(T, s, OWNER);
    const g = makeApprovalGrant(await listToolApprovals(T, s), { singleUse: false, requireDigest: false });
    expect(g.check(PROBE, 'baseline', X, 'k')).toBe(true);
    const broken = vi.spyOn(DurableCollection.prototype, 'compareAndDelete').mockRejectedValueOnce(new Error('storage down'));
    try { expect(await g.claimForRun('k')).toBe(false); expect(broken).toHaveBeenCalledTimes(1); } finally { broken.mockRestore(); }
  });

  it('4. a tool-wide approval is never taken out by a run', async () => {
    const s = `s-${n++}`; await approved(T, s, OWNER);
    const row = (await rowOf(T, s))!;
    const g = makeApprovalGrant([{ ...row, grain: 'conversation' }], { singleUse: false, requireDigest: false });
    expect(g.check(PROBE, 'baseline', X, 'k')).toBe(true);
    expect(await g.claimForRun('k')).toBe(true);
    expect((await rowOf(T, s))?.status).toBe('approved');
  });

  it('5. voice: two calls at once on one approval run it once', async () => {
    const s = `s-${n++}`; await approved(T, s, OWNER);
    const voice = (sessionId: string) => executeRealtimeToolCall({ tenantId: T, agentId: AGENT.agentId, sessionId, name: PROBE, args: X, actingUserId: OWNER, conversationId: s });
    let left: unknown = 'not checked'; let second: Awaited<ReturnType<typeof voice>> | undefined;
    duringRun = async () => { if (left !== 'not checked') return; left = await rowOf(T, s); second = await voice('v-2'); };
    expect((await voice('v-1')).status).toBe('ok');
    expect(left).toBeUndefined();
    expect(second?.status).toBe('requires_approval');
    expect(ran).toEqual([X]);
  });

  it.each([['the host runs the approved call', undefined], ['the model repeats it', 'off']] as const)('8. a colleague\'s message does not use up an approval for something private to the owner (%s)', async (_how, mode) => {
    const rounds = (): Round[] => (mode ? [{ call: X }] : []);
    const settled = { askId: 'ask-1', toolName: PROBE, outcome: 'ran' };
    if (mode) process.env.OPENWOP_APPROVED_CALL_RUN = mode;
    refusal = 'owner-first'; probe.ownerCheckFirst = true;
    const s = `s-${n++}`; await approved(T, s, OWNER);
    const before = await rowOf(T, s);
    script.rounds = rounds();
    const colleague = await withTurnStarter(true, () => chatTurn(s));
    expect(script.seen.at(-1)).toContain(NOT_OWNER_HINT);
    expect(colleague?.settledApprovals, 'the card stays open').toBeUndefined();
    expect(await rowOf(T, s)).toEqual(before);
    script.rounds = rounds();
    const owner = await withTurnStarter(false, () => chatTurn(s));
    expect(ran).toEqual([X]);
    expect(owner?.settledApprovals).toContainEqual(settled);
    expect(await rowOf(T, s)).toBeUndefined();
    // Control: what is shared runs on the colleague's message and uses the approval, as before.
    refusal = 'none';
    const shared = `s-${n++}`; await approved(T, shared, OWNER);
    script.rounds = rounds();
    expect((await withTurnStarter(true, () => chatTurn(shared)))?.settledApprovals).toContainEqual(settled);
    expect(await rowOf(T, shared)).toBeUndefined();
  });

  it.each([
    ['the tool changed something before the owner check refused it', 'write-then-owner', false, [X]],
    ['the tool does not say its owner check comes first', 'owner-first', false, []],
    ['the not-found was not the owner check\'s', 'missing', true, []],
  ] as const)('8b. a colleague\'s message uses the approval up when %s', async (_why, how, checksFirst, did) => {
    refusal = how;
    if (checksFirst) probe.ownerCheckFirst = true;
    const s = `s-${n++}`; await approved(T, s, OWNER);
    await withTurnStarter(true, () => chatTurn(s));
    expect(script.seen.at(-1), 'the agent is told the same either way').toContain(NOT_OWNER_HINT);
    expect(ran).toEqual(did);
    expect(await rowOf(T, s)).toBeUndefined();
    refusal = 'none';
    await withTurnStarter(false, () => chatTurn(s));
    expect(ran, 'the owner\'s next message does not run it again').toEqual(did);
  });
});

describe('ADR 0787 D5 — a turn\'s own stamps keep what landed on the run since the turn read it', () => {
  it('9. a mark made after the turn read its run survives the tool-scope stamp and the firewall stamp', async () => {
    const s = `s-${n++}`; await approved(T, s, OWNER); // restricts the tools, so the scope is stamped
    await setCapabilityRules(T, [], 'skip', undefined, { mode: 'enforce', defaultDenyVerdict: 'require-approval' });
    try {
      const run = runFor(s);
      await storage.insertRun(run);
      const read = await storage.getRun(run.runId);
      if (!read) throw new Error('fixture: the run is stored');
      await markClosedByOther(storage, run); // another request, after this turn's read
      await chatTurn(s, read, storage);
      const stored = (await storage.getRun(run.runId))?.metadata;
      expect(stored).toHaveProperty([CAPABILITY_SCOPE_KEY]);
      expect(stored).toHaveProperty([CAPABILITY_FIREWALL_KEY]);
      expect(stored?.[STARTED_BY_OTHER_KEY]).toBe(true);
    } finally { await setCapabilityRules(T, [], 'skip'); }
  });
});

describe('ADR 1156 — a turn whose reply fails still says what ran', () => {
  const H = { 'content-type': 'application/json', authorization: 'Bearer dev-token' };
  interface Ev { type?: string; payload?: Record<string, unknown> }
  const api = async <R>(path: string, body?: unknown): Promise<{ status: number; body: R }> => {
    const res = await fetch(`${BASE}${path}`, { headers: H, ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) });
    return { status: res.status, body: JSON.parse((await res.text()) || '{}') as R };
  };
  const events = async (runId: string, type: string): Promise<Array<Record<string, unknown>>> =>
    ((await api<{ events?: Ev[] }>(`/runs/${runId}/events/poll?fromSeq=0&limit=1000`)).body.events ?? []).filter((e) => e.type === type).map((e) => e.payload ?? {});
  const agentTurns = async (runId: string) => (await events(runId, 'conversation.exchanged')).filter((p) => (p.turn as { role?: string }).role === 'agent');
  const say = async (runId: string, content: string) => {
    const r = await api(`/runs/${runId}/interrupts/gate`, { resumeValue: { operation: 'exchange', turn: { content, to: AGENT.agentId } } });
    expect(r.status, JSON.stringify(r.body).slice(0, 300)).toBe(200);
  };

  /** A chat whose owner has approved X on its card. */
  async function approvedChat(): Promise<{ runId: string; tenantId: string; session: string }> {
    const workflowId = `adr1156.reply-failed-${n++}`; const session = `s-${n++}`;
    await api('/host/openwop-app/workflows', { workflowId, nodes: [{ nodeId: 'gate', typeId: 'core.conversationGate', config: { prompt: 'x' } }], edges: [] });
    const { runId } = (await api<{ runId: string }>('/runs', { workflowId, inputs: {}, tenantId: '_anon' })).body;
    await vi.waitFor(async () => { expect((await api<{ status: string }>(`/runs/${runId}`)).body.status).toMatch(/^waiting/); }, { timeout: 5000, interval: 20 });
    const id = runId.split('/').at(-1) ?? runId; // the wire id may carry the tenant segment
    const run = await storage.getRun(id);
    if (!run) throw new Error('fixture: the run is stored');
    await storage.updateRun(id, { metadata: { ...run.metadata, chatSessionId: session } });
    const owner = run.metadata?.['actingUserId']; // the caller, as the host stamped it
    if (typeof owner !== 'string') throw new Error('fixture: the run has an acting user');
    await approved(run.tenantId, session, owner);
    return { runId, tenantId: run.tenantId, session };
  }
  const NOTE = unreportedCallsNote([{ askId: 'ask-1', toolName: PROBE }]);

  it('6. the model fails after the approved call ran: the card says ran, and the next turn is told once', async () => {
    const c = await approvedChat();
    script.rounds = [{ fail: true }];
    await say(c.runId, 'go on');
    await vi.waitFor(async () => { expect(await events(c.runId, 'openwop-app.ai.message-error')).toHaveLength(1); }, { timeout: 8000, interval: 25 });
    expect(ran).toEqual([X]);
    expect(await events(c.runId, TOOL_APPROVAL_SETTLED_EVENT)).toEqual([expect.objectContaining({ askId: 'ask-1', toolName: PROBE, outcome: 'ran', replyFailed: true })]);
    expect(await agentTurns(c.runId)).toEqual([]);

    script.seen = [];
    await say(c.runId, 'go on');
    await vi.waitFor(async () => { expect(await agentTurns(c.runId)).toHaveLength(1); }, { timeout: 8000, interval: 25 });
    expect(script.seen[0]).toContain(NOTE);
    expect(NOTE).not.toContain(X.to); // tool id only, never the arguments
    expect(ran, 'the retry does not run it again').toEqual([X]);

    script.seen = [];
    await say(c.runId, 'thanks');
    await vi.waitFor(async () => { expect(await agentTurns(c.runId)).toHaveLength(2); }, { timeout: 8000, interval: 25 });
    expect(script.seen[0], 'told once').not.toContain('[Already done:');
  });

  it('7. the deadline passes after the approved call ran: the card still says ran', async () => {
    process.env.OPENWOP_CONVERSATION_TURN_DEADLINE_MS = '300';
    const c = await approvedChat();
    script.rounds = [{ text: 'too late', delayMs: 900 }];
    await say(c.runId, 'go on');
    await vi.waitFor(async () => { expect(await events(c.runId, TOOL_APPROVAL_SETTLED_EVENT)).toHaveLength(1); }, { timeout: 8000, interval: 25 });
    expect(await events(c.runId, TOOL_APPROVAL_SETTLED_EVENT)).toEqual([expect.objectContaining({ askId: 'ask-1', outcome: 'ran', replyFailed: true })]);
    expect(await agentTurns(c.runId), 'the late reply is still discarded').toEqual([]);
  });
});
