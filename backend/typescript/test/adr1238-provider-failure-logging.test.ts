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
import type { AiToolCallRequest } from '../src/executor/types.js';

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
