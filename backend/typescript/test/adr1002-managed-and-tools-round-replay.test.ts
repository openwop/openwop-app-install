/**
 * ADR 1002 — managed `callAI` and BOTH tools rounds (managed + BYOK) record to the
 * invocation log, and a replay fork is served from it instead of calling the model.
 *
 * Before: `callAIManaged` short-circuited past the log ("managed dispatch is for
 * ad-hoc chat, not workflow runs"), and `callAIWithTools` was "NOT cached" on either
 * tier. A replay of an agent node with tools therefore called the model live: a
 * non-deterministic replay that spent the tenant's managed budget.
 *
 * Every provider here is a vi.mock. `fetch` is stubbed to THROW, so a stray live
 * call fails the test rather than reaching a network.
 *
 * D4: agent TOOL results are recorded and served too, so a replay fork makes zero
 * live model calls AND zero tool executions. The witness's read tool answers
 * differently on the replay, so it cannot pass on byte-identity luck.
 *
 * Sabotage-witnessed (2026-10-28):
 * - P1 (model lane): `viaReplayLane`'s replay read removed → 4 red. The read
 *   made unconditional → the B1 revisit case red. That plus `attempt` dropped
 *   from the key → the retry case red too.
 * - P2 (tool lane): the wrapper executing on replay → 8 red. A replay miss
 *   executing → 4 red. Either tenant check removed → its mismatch case red.
 *   The scrub removed → the scrub case red.
 * Re-witnessed 2026-11-03 (w81): the provider.usage re-emit removed, the model
 * tenant check removed, a malformed record served, the 1 MB cap removed, the
 * invocation_log rows left behind by deleteRun or by deleteAllTenantData, a digest
 * blind to messages, and the ADR 1012 search guard removed (managed or BYOK) each
 * red their case. The retry case is witnessed only as a held pair, because a
 * live run never reads the log: HOLD a retry attempt (> 1) to read its own run's
 * log as if replaying, then drop `attempt` from the cache key, and the retry is
 * served the attempt-1 record instead of calling the provider. "a replay whose request DIVERGED" overlaps the control
 * in context-economy-conversation-cache-replay (both protected; human ask).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiToolCallRequest } from '../src/executor/types.js';

const TOOL_NAME = 'demo_read';
const SEND_TOOL = 'demo_send';
const WRITE_TOOL = 'demo_write';
const TOOL_RESULT = 'TOOL_RESULT';

/** Round 1 asks for three tools; once a tool result is in the history, it answers. */
function scriptedRound(messages: unknown): { text: string; toolUses: Array<{ id: string; name: string; input: Record<string, unknown> }> } {
  return JSON.stringify(messages).includes(TOOL_RESULT)
    ? { text: 'The answer is 42.', toolUses: [] }
    : { text: '', toolUses: [
      { id: 'tu-1', name: TOOL_NAME, input: { q: 'meaning' } },
      { id: 'tu-2', name: SEND_TOOL, input: { to: 'a@example.com' } },
      { id: 'tu-3', name: WRITE_TOOL, input: { title: 'Follow up' } },
    ] };
}

const managedRound = vi.fn(async (req: { messages: unknown }) => ({ ...scriptedRound(req.messages), inputTokens: 10, outputTokens: 3 }));
const managedChat = vi.fn(async (_req: unknown) => ({
  provider: 'openwop-free', model: 'openwop-free', completion: 'managed reply', usage: { inputTokens: 7, outputTokens: 2 }, finishReason: 'stop',
}));
const anthropicRound = vi.fn(async (req: { messages: unknown }) => ({ ...scriptedRound(req.messages), inputTokens: 20, outputTokens: 4, finishReason: 'end_turn' }));

vi.mock('../src/providers/managedProvider.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/providers/managedProvider.js')>();
  return { ...original, dispatchManagedToolsRound: managedRound, dispatchManagedChat: managedChat };
});
vi.mock('../src/providers/dispatchAnthropicTools.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/providers/dispatchAnthropicTools.js')>();
  return { ...original, dispatchAnthropicToolsRound: anthropicRound };
});

type Adapter = ReturnType<typeof import('../src/aiProviders/aiProvidersHost.js')['createAiProvidersAdapter']>;
let createAdapter: typeof import('../src/aiProviders/aiProvidersHost.js')['createAiProvidersAdapter'];
let beginNodeActivity: typeof import('../src/host/effectIdentity.js')['beginNodeActivity'];
let logicalInvocationId: typeof import('../src/host/effectIdentity.js')['logicalInvocationId'];
let peekNodeActivityOrdinal: typeof import('../src/host/effectIdentity.js')['peekNodeActivityOrdinal'];
let runChatToolLoop: typeof import('../src/host/agentDispatch.js')['runChatToolLoop'];
let runWithEffectContext: typeof import('../src/host/runEffectContext.js')['runWithEffectContext'];
let assertEffectAllowed: typeof import('../src/host/runEffectContext.js')['assertEffectAllowed'];
let ReplayEffectError: typeof import('../src/host/runEffectContext.js')['ReplayEffectError'];
let LeaseLostError: typeof import('../src/host/runEffectContext.js')['LeaseLostError'];
let replayTools: typeof import('../src/host/replayToolResults.js');
let lastReplayLaneKey: typeof import('../src/aiProviders/aiProvidersHost.js')['__lastReplayLaneKeyForTests'];
let invocationLog: () => ReturnType<typeof import('../src/executor/invocationLog.js')['getInvocationLog']>;
let policyResolver: import('../src/host/index.js').HostAdapterSuite['providerPolicyResolver'];
let storage: import('../src/storage/storage.js').Storage;
let app: Awaited<ReturnType<typeof import('../src/index.js')['createApp']>>;

const NODE = 'agent';
const TENANT = 'host-shared';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  const { createApp } = await import('../src/index.js');
  ({ createAiProvidersAdapter: createAdapter, __lastReplayLaneKeyForTests: lastReplayLaneKey } = await import('../src/aiProviders/aiProvidersHost.js'));
  ({ beginNodeActivity, logicalInvocationId, peekNodeActivityOrdinal } = await import('../src/host/effectIdentity.js'));
  ({ runChatToolLoop } = await import('../src/host/agentDispatch.js'));
  ({ runWithEffectContext, assertEffectAllowed, ReplayEffectError, LeaseLostError } = await import('../src/host/runEffectContext.js'));
  replayTools = await import('../src/host/replayToolResults.js');
  const { getInvocationLog } = await import('../src/executor/invocationLog.js');
  invocationLog = getInvocationLog;
  app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 't', serviceVersion: '0', enableConsoleTracer: false });
  policyResolver = (app.locals.hostSuite as import('../src/host/index.js').HostAdapterSuite).providerPolicyResolver;
  storage = app.locals.storage as import('../src/storage/storage.js').Storage;
}, 120_000);

afterAll(async () => {
  await (app.locals.storage as { close: () => Promise<void> }).close();
});

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  managedRound.mockClear();
  managedChat.mockClear();
  anthropicRound.mockClear();
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ADR 1002 test: no live network call is allowed'));
  return () => fetchSpy.mockRestore();
});

interface Lane { adapter: Adapter; usage: unknown[]; runId: string; tenantId: string; replayFrom?: string }
function lane(runId: string, opts: { attempt?: number; replayFrom?: string; byok?: boolean; tenantId?: string } = {}): Lane {
  const usage: unknown[] = [];
  const tenantId = opts.tenantId ?? TENANT;
  const adapter = createAdapter({
    runId, nodeId: NODE, tenantId, attempt: opts.attempt ?? 1,
    secrets: opts.byok ? { anthropic: 'sk-test' } : {},
    policyResolver,
    ...(opts.replayFrom ? { replayInvocationsFromRunId: opts.replayFrom } : {}),
    emit: async (type: string, payload: unknown) => {
      if (type === 'provider.usage') usage.push(payload);
      return { eventId: `e-${usage.length}`, sequence: usage.length };
    },
  });
  return { adapter, usage, runId, tenantId, ...(opts.replayFrom ? { replayFrom: opts.replayFrom } : {}) };
}

/** The run-effect context the executor builds for a node (`executor.ts`, ADR 0531 + ADR 1002 D4). */
function inNode<T>(l: Lane, fn: () => Promise<T>, attempt = 1): Promise<T> {
  return runWithEffectContext({
    runId: l.runId, replaying: Boolean(l.replayFrom), nodeId: NODE, tenantId: l.tenantId, attempt,
    ...(l.replayFrom ? { replaySourceRunId: l.replayFrom } : {}),
  }, fn);
}

/** Mock tools: a READ whose live answer changes, a GUARDED effect, and an
 *  UNGUARDED durable write. Each counts its real executions. */
let worldState = 0;
const writeStore: string[] = [];
function mockTools() {
  const read = vi.fn(async (_i: Record<string, unknown>) => ({ content: `${TOOL_RESULT} read state=${worldState}` }));
  const send = vi.fn(async (_i: Record<string, unknown>) => {
    assertEffectAllowed('email', 'demo_send');
    return { content: `${TOOL_RESULT} sent` };
  });
  const write = vi.fn(async (i: Record<string, unknown>) => {
    writeStore.push(String(i.title));
    return { content: `${TOOL_RESULT} wrote card-${writeStore.length}` };
  });
  const raw = vi.fn(async (call: { name: string; input: Record<string, unknown> }) =>
    call.name === TOOL_NAME ? read(call.input) : call.name === SEND_TOOL ? send(call.input) : write(call.input));
  return { read, send, write, raw };
}

const TOOL_DEFS = [TOOL_NAME, SEND_TOOL, WRITE_TOOL].map((name) => ({
  def: { name, description: `${name} tool`, inputSchema: { type: 'object', properties: {} } },
  validate: () => ({ ok: true }),
}));

/** One agent turn the way `agentRunnerNode` composes it: node entry, the run-effect
 *  context, the replay guard around executeTool AND the model round, the shared loop. */
async function agentTurn(l: Lane, byok: boolean, attempt = 1) {
  beginNodeActivity(l.runId, NODE, attempt);
  const tools = mockTools();
  const out = await inNode(l, () => {
    const guard = replayTools.createReplayToolGuard(tools.raw);
    return runChatToolLoop(
    {
      provider: byok ? 'anthropic' : 'openwop-free',
      model: byok ? 'claude-sonnet-4-5' : 'openwop-free',
      credentialRef: byok ? 'anthropic' : 'managed:openwop-free',
      systemPrompt: 'You answer questions.',
      messages: [{ role: 'user', content: 'What is the meaning of life?' }],
      tools: TOOL_DEFS,
      agentId: 'demo-agent',
      persona: 'Demo',
      // ADR 1009 P2b — the demo tools are the workspace's own; the untrusted-write
      // hold has its own cases (adr1009-approval-trust) and is not this file's subject.
      toolOrigin: (): 'workspace' => 'workspace',
    },
    { callAIWithTools: guard.guardModelRound(l.adapter.callAIWithTools), executeTool: guard.executeTool },
  ); }, attempt);
  return { out, tools };
}

const TOOLS_REQ: AiToolCallRequest = {
  provider: 'openwop-free', model: 'openwop-free', credentialRef: 'managed:openwop-free',
  messages: [{ role: 'user', content: 'Same question every visit.' }],
  tools: [{ name: TOOL_NAME, description: 'Look a thing up', inputSchema: { type: 'object' } }],
};

describe.each([
  ['managed', false, () => managedRound],
  ['BYOK', true, () => anthropicRound],
] as const)('ADR 1002 — %s agent node, 2 rounds, 3 tools', (label, byok, provider) => {
  it('a live run calls the provider every round and executes every tool', async () => {
    const before = writeStore.length;
    const { out, tools } = await agentTurn(lane(`run-src-${label}`, { byok }), byok);
    expect(out.error).toBeUndefined();
    expect(out.finalText).toBe('The answer is 42.');
    expect(provider()).toHaveBeenCalledTimes(2);
    expect(tools.read).toHaveBeenCalledTimes(1);
    expect(tools.send).toHaveBeenCalledTimes(1);
    expect(tools.write).toHaveBeenCalledTimes(1);
    expect(writeStore.length).toBe(before + 1);
  });

  it('a replay fork makes ZERO live model calls AND ZERO tool executions, even though the read tool\'s live answer changed', async () => {
    const source = lane(`run-src2-${label}`, { byok });
    const live = await agentTurn(source, byok);
    expect(provider()).toHaveBeenCalledTimes(2);
    provider().mockClear();
    worldState += 1; // the read tool would now answer differently
    const writesBefore = writeStore.length;

    const forkLane = lane(`run-fork-${label}`, { byok, replayFrom: source.runId });
    const replay = await agentTurn(forkLane, byok);

    expect(provider()).toHaveBeenCalledTimes(0);
    expect(replay.tools.raw).toHaveBeenCalledTimes(0);
    expect(writeStore.length).toBe(writesBefore);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(replay.out.error).toBeUndefined();
    expect(replay.out.finalText).toBe(live.out.finalText);
    // RFC 0041 §C — the served rounds emit the SOURCE's payloads verbatim.
    expect(forkLane.usage).toEqual(source.usage);
    expect(source.usage).toHaveLength(2);

    // A fork of the fork replays from its parent (copy-on-read), still zero of both.
    const fork2 = await agentTurn(lane(`run-fork2-${label}`, { byok, replayFrom: forkLane.runId }), byok);
    expect(provider()).toHaveBeenCalledTimes(0);
    expect(fork2.tools.raw).toHaveBeenCalledTimes(0);
  });
});

describe('ADR 1002 D4 — tool results on the replay lane', () => {
  const call = { name: WRITE_TOOL, input: { title: 'unrecorded' }, callId: 'c1' };

  it('an UNRECORDED call on a replay returns replay_source_missing and does not execute', async () => {
    const fork = lane('run-unrec-fork', { replayFrom: 'run-that-never-ran' });
    const tools = mockTools();
    beginNodeActivity(fork.runId, NODE, 1);
    const out = await inNode(fork, () => replayTools.createReplayToolGuard(tools.raw).executeTool(call));
    expect(out).toMatchObject({ isError: true, errorCode: 'replay_source_missing' });
    expect(tools.raw).not.toHaveBeenCalled();
  });

  // RFC 0256 §D (ADR 1011 phase 2f): over the cap the record is the digest plus a
  // truncation marker, never the result. Before, nothing was recorded at all.
  it('a result over the 1 MB cap is recorded as its digest with a truncation marker, and its replay fails closed', async () => {
    const src = lane('run-big-src');
    const big = vi.fn(async () => ({ content: 'x'.repeat(replayTools.MAX_RECORDED_TOOL_RESULT_BYTES + 1) }));
    beginNodeActivity(src.runId, NODE, 1);
    await inNode(src, () => replayTools.createReplayToolGuard(big).executeTool(call));
    const invocationId = logicalInvocationId({ tenantId: TENANT, runId: src.runId, nodeId: NODE, logicalInvocationOrdinal: 0, providerKey: replayTools.toolCallKey(call.name, call.input) });
    const rec = await invocationLog().get({ runId: src.runId, nodeId: NODE, attempt: 1, invocationId }) as Record<string, unknown>;
    expect(rec).toMatchObject({ outcome: 'truncated', tenantId: TENANT, truncated: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    expect((rec.truncated as { bytes: number }).bytes).toBeGreaterThan(replayTools.MAX_RECORDED_TOOL_RESULT_BYTES);
    expect(rec).not.toHaveProperty('result');
    const fork = lane('run-big-fork', { replayFrom: src.runId });
    beginNodeActivity(fork.runId, NODE, 1);
    const out = await inNode(fork, () => replayTools.createReplayToolGuard(big).executeTool(call));
    expect(out).toMatchObject({ errorCode: 'replay_source_missing' });
    expect(big).toHaveBeenCalledTimes(1);
  });

  it('a recorded tool result is scrubbed of credential shapes like the model records', async () => {
    const src = lane('run-scrub-src');
    const leaky = vi.fn(async () => ({ content: `key sk-ant-${'a'.repeat(30)} end` }));
    beginNodeActivity(src.runId, NODE, 1);
    await inNode(src, () => replayTools.createReplayToolGuard(leaky).executeTool(call));
    const invocationId = logicalInvocationId({ tenantId: TENANT, runId: src.runId, nodeId: NODE, logicalInvocationOrdinal: 0, providerKey: replayTools.toolCallKey(call.name, call.input) });
    const rec = await invocationLog().get({ runId: src.runId, nodeId: NODE, attempt: 1, invocationId }) as { result: { content: string } };
    expect(rec.result.content).toContain('<<redacted:credential-shape>>');
    expect(rec.result.content).not.toContain('sk-ant-');
  });

  // RFC 0256 §D (ADR 1011 phase 2f): a record failure fails the node unless the tool
  // is deterministic; a tool with no declared replayPolicy counts as non-deterministic.
  // Sabotage witnessed: restoring the best-effort `.catch` (warn and go on) reds this.
  it('a failed record fails the node before the next model round, except for a deterministic tool', async () => {
    const putSpy = vi.spyOn(storage, 'putInvocation').mockRejectedValue(new Error('storage down'));
    try {
      const policyOf = (name: string) => (name === TOOL_NAME ? 'deterministic' as const : undefined);
      const det = lane('run-recfail-det');
      beginNodeActivity(det.runId, NODE, 1);
      const detGuard = replayTools.createReplayToolGuard(mockTools().raw, { replayPolicyOf: policyOf });
      await inNode(det, () => detGuard.executeTool({ name: TOOL_NAME, input: { q: 'x' }, callId: 'd1' }));
      expect(detGuard.miss()).toBeNull();

      const nd = lane('run-recfail-nd');
      beginNodeActivity(nd.runId, NODE, 1);
      const guard = replayTools.createReplayToolGuard(mockTools().raw, { replayPolicyOf: policyOf });
      const round = vi.fn(async () => ({ content: 'next' }));
      const out = await inNode(nd, () => guard.executeTool(call));
      expect(out).toMatchObject({ content: expect.stringContaining(TOOL_RESULT) });
      expect(guard.miss()).toMatchObject({ code: 'tool_result_record_failed', tool: WRITE_TOOL });
      await expect(inNode(nd, () => guard.guardModelRound(round)())).rejects.toThrow(/could not be recorded/);
      expect(round).not.toHaveBeenCalled();
      expect(replayTools.replayMissFailure(guard.miss()!)).toMatchObject({ status: 'failure', retryable: false, error: { code: 'tool_result_record_failed' } });
    } finally {
      putSpy.mockRestore();
    }
  });
});

describe('ADR 1002 — privacy: records stay in the tenant and die with the run', () => {
  const call = { name: WRITE_TOOL, input: { title: 'private' }, callId: 'c1' };
  const plain = { provider: 'openwop-free', model: 'openwop-free', credentialRef: 'managed:openwop-free', messages: [{ role: 'user' as const, content: 'Private question.' }] };

  async function recordSource(src: Lane): Promise<NonNullable<ReturnType<typeof lastReplayLaneKey>>> {
    const now = new Date().toISOString();
    await storage.insertRun({ runId: src.runId, workflowId: 'wf', tenantId: src.tenantId, status: 'completed', inputs: null, metadata: {}, configurable: {}, createdAt: now, updatedAt: now });
    beginNodeActivity(src.runId, NODE, 1);
    await inNode(src, () => replayTools.createReplayToolGuard(mockTools().raw).executeTool(call));
    await src.adapter.callAI(plain);
    const key = lastReplayLaneKey();
    if (!key) throw new Error('Privacy source did not reach its real model identity');
    expect(key).toMatchObject({ runId: src.runId, nodeId: NODE, attempt: 1 });
    expect(await invocationLog().get(key)).toMatchObject({ tenantId: src.tenantId, content: 'managed reply' });
    return structuredClone(key);
  }
  /** Replays the same real calls; a model-source miss must refuse, never dispatch. */
  async function replayAgainst(src: Lane, forkId: string): Promise<{
    tool: unknown; modelCalls: number; modelError: unknown; modelRecord: unknown;
  }> {
    const fork = lane(forkId, { replayFrom: src.runId, tenantId: src.tenantId });
    const tools = mockTools();
    managedChat.mockClear();
    beginNodeActivity(fork.runId, NODE, 1);
    const tool = await inNode(fork, () => replayTools.createReplayToolGuard(tools.raw).executeTool(call));
    expect(tools.raw).not.toHaveBeenCalled();
    let modelError: unknown = null;
    try { await fork.adapter.callAI(plain); } catch (error) { modelError = error; }
    const key = lastReplayLaneKey();
    if (!key) throw new Error('Privacy replay did not reach its real model identity');
    expect(key).toMatchObject({ runId: forkId, nodeId: NODE, attempt: 1 });
    return { tool, modelCalls: managedChat.mock.calls.length, modelError, modelRecord: await invocationLog().get(key) };
  }

  it('control: an undeleted source is served (tool result, zero model calls)', async () => {
    const src = lane('run-priv-keep', { tenantId: 'user:priv-keep' });
    await recordSource(src);
    const r = await replayAgainst(src, 'run-priv-keep-fork');
    expect(r.tool).toMatchObject({ content: expect.stringContaining('wrote card') });
    expect(r.modelCalls).toBe(0);
    expect(r.modelError).toBeNull();
    expect(r.modelRecord).toMatchObject({ tenantId: src.tenantId, content: 'managed reply' });
  });

  it('deleteRun removes the tool and model records', async () => {
    const src = lane('run-priv-del', { tenantId: 'user:priv-del' });
    const sourceModelKey = await recordSource(src);
    expect(await storage.deleteRun(src.runId)).toBe(true);
    expect(await invocationLog().get(sourceModelKey)).toBeNull();
    const r = await replayAgainst(src, 'run-priv-del-fork');
    expect(r.tool).toMatchObject({ errorCode: 'replay_source_missing' });
    expect(r.modelError).toBeInstanceOf(ReplayEffectError);
    expect(r.modelError).toMatchObject({ code: 'replay_source_missing', effectKind: 'network-egress' });
    expect(r.modelCalls).toBe(0);
    expect(r.modelRecord).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('tenant erasure (deleteAllTenantData) removes the tool and model records', async () => {
    const src = lane('run-priv-erase', { tenantId: 'user:priv-erase' });
    const sourceModelKey = await recordSource(src);
    await storage.deleteAllTenantData(src.tenantId);
    expect(await invocationLog().get(sourceModelKey)).toBeNull();
    const r = await replayAgainst(src, 'run-priv-erase-fork');
    expect(r.tool).toMatchObject({ errorCode: 'replay_source_missing' });
    expect(r.modelError).toBeInstanceOf(ReplayEffectError);
    expect(r.modelError).toMatchObject({ code: 'replay_source_missing', effectKind: 'network-egress' });
    expect(r.modelCalls).toBe(0);
    expect(r.modelRecord).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a tool record stamped with ANOTHER tenant is refused (replay_tenant_mismatch) and never copied', async () => {
    const tenantB = 'user:tenant-b';
    const src = 'run-xt-src';
    const invocationId = logicalInvocationId({ tenantId: tenantB, runId: src, nodeId: NODE, logicalInvocationOrdinal: 0, providerKey: replayTools.toolCallKey(call.name, call.input) });
    await invocationLog().put({ runId: src, nodeId: NODE, attempt: 1, invocationId }, { kind: 'openwop-app.tool-result', tenantId: 'user:tenant-a', outcome: 'returned', result: { content: 'tenant A secret' } });
    const fork = lane('run-xt-fork', { replayFrom: src, tenantId: tenantB });
    const tools = mockTools();
    beginNodeActivity(fork.runId, NODE, 1);
    const out = await inNode(fork, () => replayTools.createReplayToolGuard(tools.raw).executeTool(call));
    expect(out).toMatchObject({ isError: true, errorCode: 'replay_tenant_mismatch' });
    expect(JSON.stringify(out)).not.toContain('tenant A secret');
    expect(tools.raw).not.toHaveBeenCalled();
    const forkKey = logicalInvocationId({ tenantId: tenantB, runId: fork.runId, nodeId: NODE, logicalInvocationOrdinal: 0, providerKey: replayTools.toolCallKey(call.name, call.input) });
    expect(await invocationLog().get({ runId: fork.runId, nodeId: NODE, attempt: 1, invocationId: forkKey })).toBeNull();
  });

  // Records written before ADR 0148's 2026-12-25 correction carry `cacheHit: true` for
  // prefix reuse. The host no longer sets it, but a replay repeats what was recorded.
  it('an older record that carries cacheHit replays its usage payload unchanged', async () => {
    const src = lane('run-old-usage-src');
    beginNodeActivity(src.runId, NODE, 1);
    await src.adapter.callAI(plain);
    const key = lastReplayLaneKey()!;
    const rec = await invocationLog().get(key) as Record<string, unknown>;
    const oldUsage = { ...(rec.providerUsage as Record<string, unknown>), cacheHit: true, cacheReadTokens: 900 };
    await invocationLog().put(key, { ...rec, providerUsage: oldUsage });
    managedChat.mockClear();
    const fork = lane('run-old-usage-fork', { replayFrom: src.runId });
    beginNodeActivity(fork.runId, NODE, 1);
    await fork.adapter.callAI(plain);
    expect(managedChat).not.toHaveBeenCalled();
    expect(fork.usage).toStrictEqual([oldUsage]);
  });

  it('a model record stamped with ANOTHER tenant is refused and nothing is dispatched', async () => {
    const tenantB = 'user:tenant-b2';
    const src = lane('run-xtm-src', { tenantId: tenantB });
    beginNodeActivity(src.runId, NODE, 1);
    await src.adapter.callAI(plain);
    const key = lastReplayLaneKey()!;
    const rec = await invocationLog().get(key) as Record<string, unknown>;
    await invocationLog().put(key, { ...rec, tenantId: 'user:tenant-a' });
    managedChat.mockClear();
    const fork = lane('run-xtm-fork', { replayFrom: src.runId, tenantId: tenantB });
    beginNodeActivity(fork.runId, NODE, 1);
    await expect(fork.adapter.callAI(plain)).rejects.toThrow(/replay_tenant_mismatch/);
    expect(managedChat).not.toHaveBeenCalled();
  });
});

describe('ADR 1002 — live-run behaviour is unchanged', () => {
  // CHANGED DELIBERATELY 2026-12-22 (ADR 1011 P2g, design D5, user decision (b)):
  // this case used to say only "calls the provider twice". RFC 0256 §D now serves a
  // same-attempt re-entry from the run's own record when, and only when, it is a
  // lease-reclaim RECOVERY (`RunEffectContext.recovery`). A loop revisit, a HITL,
  // pause or approval resume carries no recovery and stays live, as before.
  it('B1: a live loop revisiting the node at the SAME attempt with an IDENTICAL request calls the provider twice; a reclaim recovery is served', async () => {
    // beginNodeActivity rewinds the ordinal to 0 on re-entry, so every visit
    // computes the same identity. A revisit is live; only a recovery reads its own record.
    const runId = 'run-revisit';
    const l = lane(runId);
    const { adapter } = l;
    beginNodeActivity(runId, NODE, 1);
    const first = await inNode(l, () => adapter.callAIWithTools(TOOLS_REQ));
    beginNodeActivity(runId, NODE, 1);
    const second = await inNode(l, () => adapter.callAIWithTools(TOOLS_REQ));
    expect(managedRound).toHaveBeenCalledTimes(2);
    for (const r of [first, second]) expect(r.toolCalls?.map((t) => t.name)).toEqual([TOOL_NAME, SEND_TOOL, WRITE_TOOL]);
    beginNodeActivity(runId, NODE, 1);
    const recovered = await runWithEffectContext({ runId, replaying: false, nodeId: NODE, tenantId: TENANT, attempt: 1, recovery: { active: true } }, () => adapter.callAIWithTools(TOOLS_REQ));
    expect(managedRound, 'a reclaim recovery called the provider instead of serving its own record').toHaveBeenCalledTimes(2);
    expect(recovered.toolCalls).toEqual(second.toolCalls);

    beginNodeActivity(runId, NODE, 1);
    const chat1 = await adapter.callAI({ provider: 'openwop-free', model: 'openwop-free', credentialRef: 'managed:openwop-free', messages: [{ role: 'user', content: 'hi' }] });
    beginNodeActivity(runId, NODE, 1);
    const chat2 = await adapter.callAI({ provider: 'openwop-free', model: 'openwop-free', credentialRef: 'managed:openwop-free', messages: [{ role: 'user', content: 'hi' }] });
    expect(managedChat).toHaveBeenCalledTimes(2);
    expect([chat1.content, chat2.content]).toEqual(['managed reply', 'managed reply']);
  });

  it('a retry (new attempt) calls the provider again', async () => {
    const runId = 'run-retry';
    beginNodeActivity(runId, NODE, 1);
    await lane(runId, { attempt: 1 }).adapter.callAIWithTools(TOOLS_REQ);
    beginNodeActivity(runId, NODE, 2);
    const retried = await lane(runId, { attempt: 2 }).adapter.callAIWithTools(TOOLS_REQ);
    expect(managedRound).toHaveBeenCalledTimes(2);
    expect(retried.toolCalls?.map((t) => t.name)).toEqual([TOOL_NAME, SEND_TOOL, WRITE_TOOL]);
  });
});

// RFC 0256 §D (ADR 1011 P2g) — same-attempt recovery after a lease reclaim, through the
// real loop, the real guard and the real model-round lane. The crash is the fixture's:
// the call is dispatched, then `LeaseLostError` is thrown before its result is
// recorded. The recovering turn gets a fresh guard, fresh tools and a fresh loop
// (nothing of the cut-off one's memory), and a recovery context the executor gives
// only to a lease reclaim.
// Sabotage witnessed: re-running an in-doubt call whatever its replayPolicy (the
// `policy !== 'deterministic' && policy !== 'idempotent'` branch off) reds the first
// case: the write runs a second time.
describe('RFC 0256 §D — same-attempt recovery after a lease reclaim', () => {
  const policyOf = (name: string) => (name === TOOL_NAME ? 'deterministic' as const : undefined);
  async function turn(l: Lane, o: { crashAfter?: number; recovering?: boolean }) {
    beginNodeActivity(l.runId, NODE, 1);
    const tools = mockTools();
    let dispatched = 0;
    const dispatch = async (call: { name: string; input: Record<string, unknown>; callId?: string }) => {
      const at = dispatched++;
      const out = await tools.raw(call);
      if (at === o.crashAfter) throw new LeaseLostError(l.runId, 'dispatch');
      return out;
    };
    const guard = replayTools.createReplayToolGuard(dispatch, { replayPolicyOf: policyOf });
    const out = await runWithEffectContext({
      runId: l.runId, replaying: false, nodeId: NODE, tenantId: l.tenantId, attempt: 1,
      ...(o.recovering ? { recovery: { active: true } } : {}),
    }, () => runChatToolLoop(
      {
        provider: 'openwop-free', model: 'openwop-free', credentialRef: 'managed:openwop-free', systemPrompt: 'You answer questions.',
        messages: [{ role: 'user', content: 'What is the meaning of life?' }], tools: TOOL_DEFS, agentId: 'demo-agent', persona: 'Demo',
        toolOrigin: (): 'workspace' => 'workspace',
      },
      { callAIWithTools: guard.guardModelRound(l.adapter.callAIWithTools), executeTool: guard.executeTool },
    )).catch((err: unknown) => err);
    return { out, tools, guard };
  }
  const toolKey = (runId: string, ordinal: number, name: string, input: Record<string, unknown>) => ({
    runId, nodeId: NODE, attempt: 1,
    invocationId: logicalInvocationId({ tenantId: TENANT, runId, nodeId: NODE, logicalInvocationOrdinal: ordinal, providerKey: replayTools.toolCallKey(name, input) }),
  });

  it('a write in doubt fails tool_outcome_unknown, non-retryable; recorded calls and rounds are served, nothing runs twice', async () => {
    const l = lane('run-recover-indoubt');
    const writesBefore = writeStore.length;
    const cut = await turn(l, { crashAfter: 2 });
    expect(cut.out).toBeInstanceOf(LeaseLostError);
    expect(writeStore.length).toBe(writesBefore + 1); // dispatched
    // Condition 2: the cut-off execution wrote no late result for the call in doubt.
    expect(await invocationLog().get(toolKey(l.runId, 3, WRITE_TOOL, { title: 'Follow up' }))).toBeNull();
    expect(managedRound).toHaveBeenCalledTimes(1);

    const rec = await turn(l, { recovering: true });
    expect(managedRound, 'the recorded round was called again').toHaveBeenCalledTimes(1);
    expect(rec.tools.read, 'a recorded call ran again').not.toHaveBeenCalled();
    expect(rec.tools.send, 'a recorded call ran again').not.toHaveBeenCalled();
    expect(rec.tools.write, 'the write in doubt ran again').not.toHaveBeenCalled();
    expect(writeStore.length).toBe(writesBefore + 1);
    expect(rec.guard.miss()).toMatchObject({ code: 'tool_outcome_unknown', tool: WRITE_TOOL });
    expect(replayTools.replayMissFailure(rec.guard.miss()!)).toMatchObject({ status: 'failure', retryable: false, error: { code: 'tool_outcome_unknown' } });
  });

  it('a deterministic read in doubt re-runs, and the rest of the turn runs live once', async () => {
    const l = lane('run-recover-rerun');
    const writesBefore = writeStore.length;
    const cut = await turn(l, { crashAfter: 0 });
    expect(cut.out).toBeInstanceOf(LeaseLostError);
    expect(cut.tools.send).not.toHaveBeenCalled();
    const rec = await turn(l, { recovering: true });
    expect(rec.guard.miss()).toBeNull();
    expect(rec.tools.read, 'the deterministic read in doubt was not re-run').toHaveBeenCalledTimes(1);
    expect(rec.tools.send).toHaveBeenCalledTimes(1);
    expect(rec.tools.write).toHaveBeenCalledTimes(1);
    expect(writeStore.length).toBe(writesBefore + 1);
    // Round 1 served from its record; round 2 (after the results) live.
    expect(managedRound).toHaveBeenCalledTimes(2);
    expect((rec.out as { finalText?: string }).finalText).toBe('The answer is 42.');
  });

  it('control: the same re-entry WITHOUT a recovery (a revisit or a resume) runs everything live again', async () => {
    const l = lane('run-recover-control');
    await turn(l, { crashAfter: 2 });
    const again = await turn(l, {});
    expect(again.tools.read).toHaveBeenCalledTimes(1);
    expect(again.tools.write).toHaveBeenCalledTimes(1);
    expect(again.guard.miss()).toBeNull();
  });

  it('reclaimedOpenStarts: a start with no end and no open interrupt, at the attempt it was', async () => {
    const { reclaimedOpenStarts } = await import('../src/executor/executor.js');
    const ev = (type: string, nodeId?: string) => ({ type, ...(nodeId ? { nodeId } : {}) }) as unknown as import('../src/types.js').EventRecord;
    const open = reclaimedOpenStarts([
      ev('run.started'),
      ev('node.started', 'done'), ev('node.completed', 'done'),
      ev('node.started', 'cut'),
      ev('node.started', 'retry'), ev('node.failed', 'retry'), ev('node.started', 'retry'),
      ev('node.started', 'asking'), ev('interrupt.requested', 'asking'),
      ev('node.started', 'answered'), ev('interrupt.requested', 'answered'), ev('interrupt.resolved', 'answered'),
      ev('node.started', 'paused'), ev('node.suspended', 'paused'),
    ]);
    expect([...open.entries()].sort()).toEqual([['answered', 1], ['cut', 1], ['retry', 2]]);
  });

  it('only genuinely read-only builtins are labelled deterministic', async () => {
    const { builtinAgentTool, builtinAgentToolIds } = await import('../src/host/agentToolProvider.js');
    expect(builtinAgentTool('openwop:schema.lookup')?.replayPolicy).toBe('deterministic');
    expect(builtinAgentTool('openwop:knowledge.search')?.replayPolicy).toBe('deterministic');
    // Reads that reach outside the host, and every write, stay unlabelled (non-deterministic).
    expect(builtinAgentTool('openwop:ai.research.web')?.replayPolicy).toBeUndefined();
    expect(builtinAgentTool('openwop:core.openwop.http.fetch')?.replayPolicy).toBeUndefined();
    for (const id of builtinAgentToolIds()) {
      const t = builtinAgentTool(id)!;
      if (t.replayPolicy !== undefined) expect(t.effect, `${id} is labelled ${t.replayPolicy} but can write`).toBe('read');
    }
  });
});

describe('ADR 1002 — replay fidelity', () => {
  it('managed plain callAI: a replay fork is served, zero live calls', async () => {
    const req = { provider: 'openwop-free', model: 'openwop-free', credentialRef: 'managed:openwop-free', messages: [{ role: 'user' as const, content: 'Summarise.' }] };
    beginNodeActivity('run-plain-src', NODE, 1);
    const live = await lane('run-plain-src').adapter.callAI(req);
    beginNodeActivity('run-plain-fork', NODE, 1);
    const served = await lane('run-plain-fork', { replayFrom: 'run-plain-src' }).adapter.callAI(req);
    expect(managedChat).toHaveBeenCalledTimes(1);
    expect(served.content).toBe(live.content);
  });

  it('a recorded managed failure replays as the SAME failure (managedCode kept), then attempt 2 is served', async () => {
    const { ManagedProviderError } = await import('../src/providers/managedProvider.js');
    managedRound.mockImplementationOnce(async () => { throw new ManagedProviderError('daily_limit_reached', 'Daily limit reached'); });
    const src = 'run-fail-src';
    beginNodeActivity(src, NODE, 1);
    await expect(lane(src, { attempt: 1 }).adapter.callAIWithTools(TOOLS_REQ)).rejects.toMatchObject({ code: 'provider_rate_limited', details: { managedCode: 'daily_limit_reached' } });
    beginNodeActivity(src, NODE, 2);
    await lane(src, { attempt: 2 }).adapter.callAIWithTools(TOOLS_REQ);
    expect(managedRound).toHaveBeenCalledTimes(2);
    managedRound.mockClear();

    const fork = 'run-fail-fork';
    beginNodeActivity(fork, NODE, 1);
    await expect(lane(fork, { attempt: 1, replayFrom: src }).adapter.callAIWithTools(TOOLS_REQ)).rejects.toMatchObject({ code: 'provider_rate_limited', details: { managedCode: 'daily_limit_reached' } });
    beginNodeActivity(fork, NODE, 2);
    const served = await lane(fork, { attempt: 2, replayFrom: src }).adapter.callAIWithTools(TOOLS_REQ);
    expect(served.toolCalls?.map((t) => t.name)).toEqual([TOOL_NAME, SEND_TOOL, WRITE_TOOL]);
    expect(managedRound).toHaveBeenCalledTimes(0);
  });

  it('a replay whose request DIVERGED refuses the source miss without dispatch or a new provider record', async () => {
    beginNodeActivity('run-div-src', NODE, 1);
    await lane('run-div-src').adapter.callAIWithTools(TOOLS_REQ);
    const sourceKey = lastReplayLaneKey();
    if (!sourceKey) throw new Error('Divergence source did not reach its real model identity');
    const sourceRecord = await invocationLog().get(sourceKey);
    expect(managedRound).toHaveBeenCalledTimes(1);
    expect(sourceRecord).toMatchObject({ tenantId: TENANT, toolCalls: [{ name: TOOL_NAME }, { name: SEND_TOOL }, { name: WRITE_TOOL }] });
    const sourceRecipe = await invocationLog().llmCacheKey(sourceKey);
    managedRound.mockClear();
    beginNodeActivity('run-div-fork', NODE, 1);
    const refused = lane('run-div-fork', { replayFrom: 'run-div-src' }).adapter.callAIWithTools({ ...TOOLS_REQ, messages: [{ role: 'user', content: `${TOOL_RESULT} a different question.` }] });
    await expect(refused).rejects.toBeInstanceOf(ReplayEffectError);
    await expect(refused).rejects.toMatchObject({ code: 'replay_source_missing', effectKind: 'network-egress' });
    expect(managedRound).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    const forkKey = lastReplayLaneKey();
    if (!forkKey) throw new Error('Divergence replay did not reach its real model identity');
    expect(forkKey).toMatchObject({ runId: 'run-div-fork', nodeId: NODE, attempt: 1 });
    expect(await invocationLog().get(forkKey)).toBeNull();
    expect(await invocationLog().get(sourceKey)).toEqual(sourceRecord);
    expect(await invocationLog().llmCacheKey(sourceKey)).toBe(sourceRecipe);
  });
});

describe('ADR 1002 — recorded shapes are DECODED, never cast (fail closed on a mismatch)', () => {
  const plain = { provider: 'openwop-free', model: 'openwop-free', credentialRef: 'managed:openwop-free', messages: [{ role: 'user' as const, content: 'Decode me.' }] };

  it('a model record with a malformed shape is refused (replay_record_invalid) and nothing is dispatched', async () => {
    const src = lane('run-dec-src');
    beginNodeActivity(src.runId, NODE, 1);
    await src.adapter.callAI(plain);
    const key = lastReplayLaneKey()!;
    const rec = await invocationLog().get(key) as Record<string, unknown>;
    await invocationLog().put(key, { ...rec, content: 42 });
    managedChat.mockClear();
    const fork = lane('run-dec-fork', { replayFrom: src.runId });
    beginNodeActivity(fork.runId, NODE, 1);
    await expect(fork.adapter.callAI(plain)).rejects.toThrow(/replay_record_invalid/);
    expect(managedChat).not.toHaveBeenCalled();
  });

  it('a tool record with a malformed shape is a miss (replay_source_missing) and does not execute', async () => {
    const call = { name: WRITE_TOOL, input: { title: 'malformed' }, callId: 'c1' };
    const src = 'run-dec-tool-src';
    const invocationId = logicalInvocationId({ tenantId: TENANT, runId: src, nodeId: NODE, logicalInvocationOrdinal: 0, providerKey: replayTools.toolCallKey(call.name, call.input) });
    await invocationLog().put({ runId: src, nodeId: NODE, attempt: 1, invocationId }, { kind: 'openwop-app.tool-result', tenantId: TENANT, outcome: 'returned', result: { content: ['not', 'a', 'string'] } });
    const fork = lane('run-dec-tool-fork', { replayFrom: src });
    const tools = mockTools();
    beginNodeActivity(fork.runId, NODE, 1);
    const out = await inNode(fork, () => replayTools.createReplayToolGuard(tools.raw).executeTool(call));
    expect(out).toMatchObject({ isError: true, errorCode: 'replay_source_missing' });
    expect(tools.raw).not.toHaveBeenCalled();
  });
});

describe('ADR 1002 D4 — through the REAL agent-runner node and REAL write tools', () => {
  const AGENT = 'test.adr1002-filer';
  const NODE_TENANT = 'user:adr1002-node';
  const TODO_TOOL = 'openwop:kanban.add-todo';

  async function cardCount(tenantId: string): Promise<number> {
    const { listBoardsWithCards } = await import('../src/host/kanbanService.js');
    return (await listBoardsWithCards(tenantId)).reduce((n, b) => n + b.cards.length, 0);
  }

  /** Runs the agent-runner node for `runId`, the way the executor does (run-effect
   *  context + the run's adapter), with the model scripted to file one todo. */
  async function runNode(runId: string, replayFrom?: string, afterModelRound?: (request: AiToolCallRequest) => void) {
    const { default: agentRunnerNode } = await import('../src/host/agentRunnerNode.js');
    const { getAgentRegistry } = await import('../src/executor/agentRegistry.js');
    if (!getAgentRegistry().get?.(AGENT)) {
      getAgentRegistry().register({ agentId: AGENT, persona: 'Filer', modelClass: 'chat', systemPrompt: 'You file todos.', packName: 'test', packVersion: '0', toolAllowlist: [TODO_TOOL] });
    }
    managedRound.mockImplementation(async (req: { messages: unknown }) => (JSON.stringify(req.messages).includes('card')
      ? { text: 'Filed it.', toolUses: [], inputTokens: 5, outputTokens: 2 }
      : { text: '', toolUses: [{ id: 'tu-todo', name: TODO_TOOL, input: { title: 'Call the venue' } }], inputTokens: 5, outputTokens: 2 }));
    const l = lane(runId, { tenantId: NODE_TENANT, ...(replayFrom ? { replayFrom } : {}) });
    beginNodeActivity(runId, NODE, 1);
    const nodeCtx: import('../src/executor/types.js').NodeContext = {
      runId, nodeId: NODE, tenantId: NODE_TENANT, attempt: 1, secrets: {},
      inputs: { agentId: AGENT, task: 'File the venue call', credentialRef: 'managed:openwop-free' },
      config: { offerTools: [TODO_TOOL] }, configurable: {},
      actingUserId: 'user:adr1002-human',
      personalTenant: NODE_TENANT, // the run owner's own workspace: filing a todo needs workspace:write
      callAI: l.adapter.callAI,
      // Fixture-only observation/stop boundary AFTER the real adapter returns
      // and awaits its record write, BEFORE the loop receives that result.
      // Ordinary callers retain the original exact function binding.
      callAIWithTools: afterModelRound ? async (request: AiToolCallRequest) => {
        const result = await l.adapter.callAIWithTools(request);
        afterModelRound(request);
        return result;
      } : l.adapter.callAIWithTools,
      emit: async () => ({ eventId: 'e', sequence: 0 }),
    };
    return inNode(l, () => agentRunnerNode.execute(nodeCtx));
  }

  afterAll(() => { managedRound.mockReset(); managedRound.mockImplementation(async (req: { messages: unknown }) => ({ ...scriptedRound(req.messages), inputTokens: 10, outputTokens: 3 })); });

  it('live: the node files ONE card; a replay fork files ZERO and makes ZERO model calls', async () => {
    const before = await cardCount(NODE_TENANT);
    const live = await runNode('run-node-src');
    expect(live.status, JSON.stringify(live)).toBe('success');
    expect(managedRound).toHaveBeenCalledTimes(2);
    expect(await cardCount(NODE_TENANT)).toBe(before + 1);

    managedRound.mockClear();
    const replay = await runNode('run-node-fork', 'run-node-src');
    expect(replay.status, JSON.stringify(replay)).toBe('success');
    expect(managedRound).toHaveBeenCalledTimes(0);
    expect(await cardCount(NODE_TENANT)).toBe(before + 1);
  });

  it('an UNRECORDED tool call on a replay FAILS THE NODE with replay_source_missing and files nothing', async () => {
    const before = await cardCount(NODE_TENANT);
    const sourceId = 'run-node-model-only-source';
    const forkId = 'run-node-unrec';
    const stop = 'ADR1002 fixture stopped after persisted model round before tool execution';
    const sourceRequests: AiToolCallRequest[] = [];
    const source = await runNode(sourceId, undefined, (request) => {
      sourceRequests.push(structuredClone(request));
      throw new Error(stop);
    });
    // This is an intentionally FAILED direct-node producer, not a completed run:
    // the genuine first adapter round is persisted, but its tool ask never
    // reaches the actual loop/tool boundary.
    expect(source).toMatchObject({ status: 'failure', error: { code: 'provider_error', message: stop } });
    expect(sourceRequests).toHaveLength(1);
    expect(managedRound).toHaveBeenCalledTimes(1);
    expect(await cardCount(NODE_TENANT)).toBe(before);
    const sourceModelKey = lastReplayLaneKey();
    if (!sourceModelKey) throw new Error('Model-only source did not record an actual model identity');
    expect(sourceModelKey).toMatchObject({ runId: sourceId, nodeId: NODE, attempt: 1 });
    const sourceModelRecord = await invocationLog().get(sourceModelKey);
    expect(sourceModelRecord).toMatchObject({
      tenantId: NODE_TENANT,
      toolCalls: [{ id: 'tu-todo', name: TODO_TOOL, input: { title: 'Call the venue' } }],
    });
    const sourceRecipe = await invocationLog().llmCacheKey(sourceModelKey);
    const toolOrdinal = peekNodeActivityOrdinal(sourceId, NODE);
    expect(toolOrdinal, 'one genuine model round, before any tool allocation').toBe(1);
    const toolKey = (runId: string) => ({
      runId, nodeId: NODE, attempt: 1,
      invocationId: logicalInvocationId({
        tenantId: NODE_TENANT, runId, nodeId: NODE, logicalInvocationOrdinal: toolOrdinal,
        providerKey: replayTools.toolCallKey(TODO_TOOL, { title: 'Call the venue' }),
      }),
    });
    expect(await invocationLog().get(toolKey(sourceId)), 'the producer stopped before the real tool').toBeNull();

    managedRound.mockClear();
    const replayRequests: AiToolCallRequest[] = [];
    const out = await runNode(forkId, sourceId, (request) => { replayRequests.push(structuredClone(request)); });
    expect(out).toMatchObject({ status: 'failure', retryable: false, error: { code: 'replay_source_missing' } });
    expect(await cardCount(NODE_TENANT)).toBe(before);
    expect(replayRequests, 'the SAME actual model request was returned from the source record').toEqual(sourceRequests);
    expect(managedRound).toHaveBeenCalledTimes(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(peekNodeActivityOrdinal(forkId, NODE), 'the real missing-tool lookup consumed the next ordinal').toBe(toolOrdinal + 1);
    const forkModelKey = lastReplayLaneKey();
    if (!forkModelKey) throw new Error('Replay did not reach the actual first model lookup');
    expect(forkModelKey).toMatchObject({ runId: forkId, nodeId: NODE, attempt: 1 });
    expect(forkModelKey.invocationId).not.toBe(sourceModelKey.invocationId);
    expect(await invocationLog().get(forkModelKey), 'positive source model hit/copy, not an earlier model miss').toEqual(sourceModelRecord);
    expect(await invocationLog().llmCacheKey(forkModelKey)).toBe(sourceRecipe);
    expect(await invocationLog().get(toolKey(sourceId))).toBeNull();
    expect(await invocationLog().get(toolKey(forkId))).toBeNull();
    expect(await invocationLog().get(sourceModelKey)).toEqual(sourceModelRecord);
    expect(await invocationLog().llmCacheKey(sourceModelKey)).toBe(sourceRecipe);
  });

  it('tasks.schedule-followup + schedule-recurring: a replay fork creates ZERO new scheduler:job rows', async () => {
    // The agent-runner lane passes no conversationId, so there these tools refuse
    // before writing. This drives the real tools with a scope that DOES write (the
    // chat lane's), so the witness is not vacuous.
    const { createAgentToolProvider } = await import('../src/host/agentToolProvider.js');
    const { listJobsForSubject } = await import('../src/host/schedulingService.js');
    const SCHED_TENANT = 'user:adr1002-sched';
    const human = 'u-adr1002';
    const jobs = async (): Promise<number> => (await listJobsForSubject(SCHED_TENANT, { kind: 'user', id: human })).length;
    const calls = [
      { name: 'openwop:tasks.schedule-followup', input: { task: 'Check the venue reply', runAtISO: new Date(Date.now() + 3_600_000).toISOString() } },
      { name: 'openwop:tasks.schedule-recurring', input: { task: 'Morning check-in', cronExpr: '0 9 * * *', timezone: 'UTC' } },
    ];
    const turn = async (l: Lane) => {
      const provider = createAgentToolProvider({ tenantId: SCHED_TENANT, personalTenant: SCHED_TENANT, runId: l.runId, actingUserId: human, agentProfileId: 'host:iris', conversationId: 'conv-adr1002' });
      const raw = vi.fn(provider.executeTool);
      beginNodeActivity(l.runId, NODE, 1);
      const outs = await inNode(l, async () => {
        const guard = replayTools.createReplayToolGuard(raw);
        const r = [];
        for (const c of calls) r.push(await guard.executeTool(c));
        return r;
      });
      return { outs, raw };
    };
    const before = await jobs();
    const src = lane('run-sched-src', { tenantId: SCHED_TENANT });
    const live = await turn(src);
    expect(live.outs.every((o) => !o.isError), JSON.stringify(live.outs)).toBe(true);
    expect(await jobs()).toBe(before + 2);

    const replay = await turn(lane('run-sched-fork', { tenantId: SCHED_TENANT, replayFrom: src.runId }));
    expect(replay.raw).not.toHaveBeenCalled();
    expect(replay.outs).toEqual(live.outs);
    expect(await jobs()).toBe(before + 2);
  });
});

describe('ADR 1012 — a provider-executed search is suppressed at dispatch', () => {
  const inReplay = <T,>(replaying: boolean, fn: () => Promise<T>): Promise<T> =>
    runWithEffectContext({ runId: 'run-1012', replaying, nodeId: NODE, tenantId: TENANT, attempt: 1 }, fn);
  const SEARCH: AiToolCallRequest = { ...TOOLS_REQ, webSearch: true };

  it('control: the same round dispatches on a live run', async () => {
    const live = await inReplay(false, () => lane('run-1012-live').adapter.callAIWithTools(SEARCH));
    expect(managedRound).toHaveBeenCalledTimes(1);
    expect(live.toolCalls?.map((t) => t.name)).toEqual([TOOL_NAME, SEND_TOOL, WRITE_TOOL]);
  });

  it('a replay miss refuses the search round instead of calling the provider', async () => {
    await expect(inReplay(true, () => lane('run-1012-replay').adapter.callAIWithTools(SEARCH))).rejects.toMatchObject({ code: 'replay_source_missing' });
    expect(managedRound).not.toHaveBeenCalled();
  });

  it('a replay miss refuses a BYOK search round too', async () => {
    const req: AiToolCallRequest = { ...SEARCH, provider: 'anthropic', model: 'claude-sonnet-4-5', credentialRef: 'anthropic' };
    await inReplay(false, () => lane('run-1012-byok-live', { byok: true }).adapter.callAIWithTools(req));
    expect(anthropicRound).toHaveBeenCalledTimes(1);
    anthropicRound.mockClear();
    await expect(inReplay(true, () => lane('run-1012-byok', { byok: true }).adapter.callAIWithTools(req))).rejects.toMatchObject({ code: 'replay_source_missing' });
    expect(anthropicRound).not.toHaveBeenCalled();
  });

  it('a replay round with no search is not refused here', async () => {
    const plain = await inReplay(true, () => lane('run-1012-plain').adapter.callAIWithTools(TOOLS_REQ));
    expect(managedRound).toHaveBeenCalledTimes(1);
    expect(plain.toolCalls?.map((t) => t.name)).toEqual([TOOL_NAME, SEND_TOOL, WRITE_TOOL]);
  });
});
