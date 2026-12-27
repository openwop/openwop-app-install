/**
 * ADR 1238 D2 — provider-side failures in a chat turn leave a log line.
 *
 * Prod 2026-12-09: a native-Google BYOK turn logged nothing at all. Red when:
 * the native Google round stops logging its counts-only `tools_round_outcome`,
 * a non-retried provider failure (e.g. `provider_timed_out`) is rethrown
 * without a line, or the tool loop's round catch returns the error unlogged.
 * Every line here is counts and codes only: never prompt, reply or key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchGoogleToolsRound } from '../src/providers/dispatchProviderTools.js';
import { withRateLimitRetry } from '../src/host/conversationToolLoop.js';
import { runChatToolLoop, type CompiledTool } from '../src/host/agentDispatch.js';
import { AiProviderError } from '../src/aiProviders/aiProvidersHost.js';
import type { AiToolCallRequest, AiToolCallResult } from '../src/executor/types.js';

type Line = Record<string, unknown>;
let lines: Line[] = [];
const capture = (chunk: unknown): boolean => {
  for (const l of String(chunk).split('\n')) {
    if (!l.trim()) continue;
    try { lines.push(JSON.parse(l) as Line); } catch { /* not a log line */ }
  }
  return true;
};
const PROMPT = 'private question about the merger';
const REPLY = 'private answer about the merger';
const API_KEY = 'AIza-synthetic-not-a-key';

beforeEach(() => {
  lines = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(capture as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture as never);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('ADR 1238 D2 — provider failure logging', () => {
  it('the native Google tool round logs a counts-only tools_round_outcome', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text: REPLY }, { functionCall: { name: 'read', args: {} } }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4 },
    }), { status: 200, headers: { 'content-type': 'application/json' } })));
    await dispatchGoogleToolsRound({
      model: 'gemini-2.5-flash', apiKey: API_KEY, maxTokens: 1024,
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: PROMPT }],
      tools: [{ name: 'read', description: 'read', inputSchema: { type: 'object' } }],
    } as Parameters<typeof dispatchGoogleToolsRound>[0]);
    const line = lines.find((l) => l.msg === 'tools_round_outcome' && l.provider === 'google');
    expect(line).toMatchObject({ finishReason: 'STOP', outputTokens: 4, structuredToolCalls: 1, maxTokens: 1024 });
    const all = JSON.stringify(lines);
    expect(all).not.toContain(PROMPT);
    expect(all).not.toContain(REPLY);
    expect(all).not.toContain(API_KEY);
  });

  it('a non-retried provider failure (provider_timed_out) is logged before it propagates', async () => {
    const req: AiToolCallRequest = { provider: 'google', model: 'gemini-2.5-flash', systemPrompt: PROMPT, messages: [], tools: [] };
    const call = vi.fn().mockRejectedValue(new AiProviderError('provider_timed_out', 'Provider call exceeded the configured timeout.', { provider: 'google' }));
    await expect(withRateLimitRetry(call, 1)(req)).rejects.toMatchObject({ code: 'provider_timed_out' });
    expect(call).toHaveBeenCalledTimes(1);
    expect(lines.find((l) => l.msg === 'provider_call_failed')).toMatchObject({ provider: 'google', model: 'gemini-2.5-flash', code: 'provider_timed_out' });
    expect(JSON.stringify(lines)).not.toContain(PROMPT);
  });

  it('a retried 503 names its provider and model on both lines (they could not be told from a fallback\'s)', async () => {
    const req: AiToolCallRequest = { provider: 'google', model: 'gemini-x', systemPrompt: PROMPT, messages: [], tools: [] };
    const call = vi.fn().mockRejectedValue(new AiProviderError('provider_unavailable', 'Provider 5xx.', { provider: 'google', status: 503 }));
    await expect(withRateLimitRetry(call, 1)(req)).rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(call).toHaveBeenCalledTimes(2);
    expect(lines.find((l) => l.msg === 'provider_unavailable_retrying_once')).toMatchObject({ provider: 'google', model: 'gemini-x' });
    expect(lines.find((l) => l.msg === 'provider_retry_failed')).toMatchObject({ provider: 'google', model: 'gemini-x' });
  });

  it('a non-retried 401 is logged without the upstream message (it can echo the key)', async () => {
    const req: AiToolCallRequest = { provider: 'google', model: 'gemini-2.5-flash', systemPrompt: 's', messages: [], tools: [] };
    const call = vi.fn().mockRejectedValue(new AiProviderError('byok_required_but_unresolved', 'Provider rejected credential.', { provider: 'google', status: 401, upstreamMessage: `API key not valid: ${API_KEY}` }));
    await expect(withRateLimitRetry(call, 1)(req)).rejects.toMatchObject({ code: 'byok_required_but_unresolved' });
    const line = lines.find((l) => l.msg === 'provider_call_failed');
    expect(line).toMatchObject({ provider: 'google', code: 'byok_required_but_unresolved', status: 401 });
    expect(line).not.toHaveProperty('upstreamMessage');
    expect(JSON.stringify(lines)).not.toContain(API_KEY);
  });

  it('the failure is logged even with the retry disabled (backoff 0)', async () => {
    const req: AiToolCallRequest = { provider: 'google', model: 'm', systemPrompt: 's', messages: [], tools: [] };
    const call = vi.fn().mockRejectedValue(new AiProviderError('provider_rate_limited', 'Provider rate-limited.', { status: 429 }));
    await expect(withRateLimitRetry(call, 0)(req)).rejects.toMatchObject({ code: 'provider_rate_limited' });
    expect(call).toHaveBeenCalledTimes(1);
    expect(lines.filter((l) => l.msg === 'provider_call_failed')).toHaveLength(1);
  });

  it('the chat tool loop logs the round that failed, with its code', async () => {
    const tool: CompiledTool = { def: { name: 'read', description: 'read', inputSchema: { type: 'object' } }, validate: () => ({ ok: true }) };
    const result = await runChatToolLoop(
      { provider: 'google', model: 'gemini-2.5-flash', credentialRef: 'google:k', systemPrompt: 'sys', messages: [{ role: 'user', content: PROMPT }], tools: [tool], agentId: 'agent-1', persona: 'Agent' },
      {
        callAIWithTools: async () => { throw Object.assign(new Error(`upstream said: ${PROMPT}`), { code: 'provider_timed_out' }); },
        executeTool: async () => ({ content: 'ok' }),
      },
    );
    expect(result.error?.code).toBe('provider_timed_out');
    expect(lines.find((l) => l.msg === 'tool_loop_round_failed')).toMatchObject({ agentId: 'agent-1', provider: 'google', model: 'gemini-2.5-flash', round: 1, code: 'provider_timed_out' });
    expect(JSON.stringify(lines)).not.toContain(PROMPT);
  });
});

// ── Folded from adr1238-abandoned-turn-rounds.test.ts (test-file cap) ──
describe('adr1238-abandoned-turn-rounds', () => {
/**
 * ADR 1238 D3 — an abandoned chat turn starts no further tool round.
 *
 * Prod 2026-12-20 (C6, run 67722606…): a Gemini agent turn passed its 170 s
 * deadline after round 2, and rounds 3 and 4 still started. The deadline had
 * already written the failure, and the abandoned flag was read only when a result
 * was recorded, so 2 of the turn's 5 provider calls bought nothing.
 *
 * Red when: the loop ignores the flag before a round, still runs a tool after it
 * is set, or stops without a log line; or when stopping drops a call held for
 * approval (the person would never be asked), or skips calls the person already
 * approved (their cards would settle "refused" with no reason).
 * Held and approved cases from the #7196 review (review lane).
 */

type Line = Record<string, unknown>;
let lines: Line[] = [];
const capture = (chunk: unknown): boolean => {
  for (const l of String(chunk).split('\n')) { if (!l.trim()) continue; try { lines.push(JSON.parse(l) as Line); } catch { /* not a log line */ } }
  return true;
};
beforeEach(() => {
  lines = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(capture as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture as never);
});
afterEach(() => { vi.restoreAllMocks(); });

const tool: CompiledTool = { def: { name: 'read', description: 'read', inputSchema: { type: 'object' } }, validate: () => ({ ok: true }) };
// ADR 1009 P2b — these fixture tools are the workspace's own (no label of their own), so the untrusted-write hold, which has its own cases (adr1009-approval-trust), does not apply.
const opts = { toolOrigin: (): 'workspace' => 'workspace', provider: 'google', model: 'gemini-3.8-flash', credentialRef: 'google:k', systemPrompt: 'sys', messages: [{ role: 'user' as const, content: 'q' }], tools: [tool], agentId: 'agent-1', persona: 'Agent' };
// The model asks for the same tool every round, as it did in the prod run.
const asksAgain = (n: number): AiToolCallResult => ({ toolCalls: [{ id: `c${n}`, name: 'read', input: { n } }], finishReason: 'tool-call' });

describe('ADR 1238 D3 — an abandoned turn stops the tool loop', () => {
  it('no model call or tool runs after the deadline fires mid-turn', async () => {
    let abandoned = false;
    let calls = 0;
    const callAIWithTools = vi.fn(async () => asksAgain(++calls));
    // The deadline fires while round 2's tool runs.
    const executeTool = vi.fn(async () => { if (executeTool.mock.calls.length === 2) abandoned = true; return { content: 'ok' }; });
    const result = await runChatToolLoop({ ...opts, maxRounds: 6, turnAbandoned: () => abandoned }, { callAIWithTools, executeTool });
    expect(callAIWithTools).toHaveBeenCalledTimes(2);
    expect(executeTool).toHaveBeenCalledTimes(2);
    expect(result.error?.code).toBe('turn_abandoned');
    expect(result.rounds).toBe(2);
    expect(lines.find((l) => l.msg === 'tool_loop_stopped_abandoned')).toMatchObject({ agentId: 'agent-1', provider: 'google', model: 'gemini-3.8-flash', round: 3, reasonCode: 'turn_deadline_exceeded' });
  });

  it('a turn abandoned before the loop starts makes no call at all', async () => {
    const callAIWithTools = vi.fn(async () => asksAgain(1));
    const executeTool = vi.fn(async () => ({ content: 'ok' }));
    const result = await runChatToolLoop({ ...opts, turnAbandoned: () => true }, { callAIWithTools, executeTool });
    expect(callAIWithTools).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
    expect(result.error?.code).toBe('turn_abandoned');
  });

  it('a call held for approval before the deadline is still returned, so the person is asked', async () => {
    let abandoned = false;
    const send: CompiledTool = { def: { name: 'send', description: 'send', inputSchema: { type: 'object' } }, validate: () => ({ ok: true }) };
    const callAIWithTools = vi.fn(async (): Promise<AiToolCallResult> => { abandoned = true; return { toolCalls: [{ id: 'c1', name: 'send', input: { to: 'x' } }], finishReason: 'tool-call' }; });
    const executeTool = vi.fn(async () => ({ content: 'ok' }));
    const result = await runChatToolLoop({
      ...opts, tools: [send], maxRounds: 4, turnAbandoned: () => abandoned,
      capabilityScope: { enabled: ['send'], requireApproval: ['send'] },
      approvalGrant: { check: () => false, claimForRun: async () => false },
    }, { callAIWithTools, executeTool });
    expect(callAIWithTools).toHaveBeenCalledTimes(1);
    expect(executeTool).not.toHaveBeenCalled();
    expect(result.error?.code).toBe('turn_abandoned');
    expect(result.pendingApprovals?.map((p) => p.toolName)).toEqual(['send']);
  });

  it('calls the person already approved still run; only the model round after them is skipped', async () => {
    const send: CompiledTool = { def: { name: 'send', description: 'send', inputSchema: { type: 'object' } }, validate: () => ({ ok: true }) };
    const callAIWithTools = vi.fn(async () => asksAgain(1));
    const executeTool = vi.fn(async () => ({ content: 'ok' }));
    const claimForRun = vi.fn(async () => true);
    const result = await runChatToolLoop({
      ...opts, tools: [send], turnAbandoned: () => true,
      approvedCalls: [{ id: 'approved:ask:send', name: 'send', input: { to: 'x' } }],
      capabilityScope: { enabled: ['send'], requireApproval: ['send'] },
      approvalGrant: { check: () => true, claimForRun },
    }, { callAIWithTools, executeTool });
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(result.events.filter((e) => e.type === 'agent.toolReturned')).toHaveLength(1);
    expect(callAIWithTools).not.toHaveBeenCalled();
    expect(result.error?.code).toBe('turn_abandoned');
  });

  it('control: without the flag the loop runs to its round limit', async () => {
    let calls = 0;
    const callAIWithTools = vi.fn(async () => asksAgain(++calls));
    const result = await runChatToolLoop({ ...opts, maxRounds: 4 }, { callAIWithTools, executeTool: async () => ({ content: 'ok' }) });
    expect(callAIWithTools).toHaveBeenCalledTimes(4);
    expect(result.error?.code).not.toBe('turn_abandoned');
  });
});
});
