/**
 * OpenAI + Google single-round tool-calling (TST-CWA-4; the ADR 0101 tool-round
 * fork, ADR 1001 no-tool turns). Mocks `fetch` with real `Response`s to verify
 * the request each provider receives and the parsing of tool-call responses into
 * the shared `ToolsRoundResult`.
 *
 * Red when (sabotage-witnessed, wave 69): tool-call arguments are not parsed, or
 * the tool type is not `function` ("sends function tools"); the non-ok error
 * drops `openai_<status>` ("throws on non-ok"); Gemini loses `systemInstruction`,
 * keeps the system turn inside `contents`, or drops `usageMetadata` token counts
 * ("maps system→systemInstruction").
 */

import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { dispatchOpenAIToolsRound, dispatchGoogleToolsRound } from '../src/providers/dispatchProviderTools.js';
import type { ToolsRoundRequest } from '../src/providers/dispatchAnthropicTools.js';
import { dispatchChat, resetGoogleThinkingShapeMemoForTests } from '../src/providers/dispatch.js';
import { dispatchAnthropicToolsRound } from '../src/providers/dispatchAnthropicTools.js';
import { noteServedModel, reportedModelFor, withServedModelReports, type ServedModelReport } from '../src/providers/servedModelReports.js';
import { runChatToolLoop, type CompiledTool } from '../src/host/agentDispatch.js';

const TOOL: ToolsRoundRequest['tools'][number] = {
  name: 'search',
  description: 'Search',
  inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
};

function baseReq(overrides: Partial<ToolsRoundRequest> = {}): ToolsRoundRequest {
  return {
    model: 'm',
    apiKey: 'k',
    messages: [
      { role: 'system', content: 'be terse' },
      { role: 'user', content: 'find x' },
    ],
    tools: [TOOL],
    ...overrides,
  };
}

interface Call { url: string; init: RequestInit }

function mockFetchOnce(jsonBody: unknown, status = 200): { calls: Call[] } {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(typeof jsonBody === 'string' ? jsonBody : JSON.stringify(jsonBody), { status, headers: { 'content-type': 'application/json' } });
  });
  return { calls };
}

afterEach(() => vi.unstubAllGlobals());

describe('OpenAI tool round (A3)', () => {
  it('sends function tools and parses tool_calls', async () => {
    const { calls } = mockFetchOnce({
      choices: [{ message: { content: 'ok', tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'search', arguments: '{"q":"x"}' } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 11, completion_tokens: 3 },
    });

    const res = await dispatchOpenAIToolsRound(baseReq());

    const body = JSON.parse(calls[0]!.init.body as string) as { tools: Array<{ type: string; function: { name: string } }> };
    const url = new URL(calls[0]!.url);
    expect(url.origin).toBe('https://api.openai.com');
    expect(url.pathname).toMatch(/^\/v\d+\/chat\/completions$/);
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer k');
    expect(body.tools).toHaveLength(1);
    expect(body.tools[0]!.type).toBe('function');
    expect(body.tools[0]!.function.name).toBe('search');
    expect(res.text).toBe('ok');
    expect(res.toolUses).toEqual([{ id: 'tc1', name: 'search', input: { q: 'x' } }]);
    expect(res.inputTokens).toBe(11);
    expect(res.outputTokens).toBe(3);
  });

  it('throws on non-ok', async () => {
    mockFetchOnce('rate', 429);
    await expect(dispatchOpenAIToolsRound(baseReq())).rejects.toThrow('openai_429: rate');
  });
});

describe('Google (Gemini) tool round (A3)', () => {
  it('maps system→systemInstruction, declares functions, parses functionCall', async () => {
    const { calls } = mockFetchOnce({
      candidates: [{ content: { parts: [{ text: 'sure' }, { functionCall: { name: 'search', args: { q: 'x' } } }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2 },
    });

    const res = await dispatchGoogleToolsRound(baseReq());

    const body = JSON.parse(calls[0]!.init.body as string) as {
      systemInstruction: { parts: Array<{ text: string }> };
      contents: unknown[];
      tools: Array<{ functionDeclarations: Array<{ name: string }> }>;
    };
    expect(calls[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/m:generateContent');
    expect((calls[0]!.init.headers as Record<string, string>)['x-goog-api-key']).toBe('k');
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'be terse' }] });
    // The system turn lives ONLY in systemInstruction — never also as a `user` content.
    expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'find x' }] }]);
    expect(body.tools[0]!.functionDeclarations[0]!.name).toBe('search');
    expect(res.text).toBe('sure');
    expect(res.toolUses).toEqual([{ id: 'gemini-search-0', name: 'search', input: { q: 'x' } }]);
    expect(res.inputTokens).toBe(7);
    expect(res.outputTokens).toBe(2);
  });
});

// A provider may answer a request for a deprecated model with a newer one. Only its
// answer says so, so every dispatcher reports the field its vendor uses.
describe('the model the provider says served the call', () => {
  const sse = (frames: unknown[]): string => frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('');
  async function reported(provider: string, body: unknown, call: () => Promise<unknown>): Promise<string | undefined> {
    mockFetchOnce(body);
    const reports: ServedModelReport[] = [];
    await withServedModelReports(reports, call);
    return reportedModelFor(reports, provider, 'm');
  }
  const chat = (provider: 'openai' | 'google' | 'anthropic') => () => dispatchChat({ provider, model: 'm', apiKey: 'k', messages: [{ role: 'user', content: 'hi' }] });

  it('tool rounds: OpenAI chat and Responses, Gemini, Anthropic', async () => {
    const openai = { model: 'served-o', choices: [{ message: { content: 'x' }, finish_reason: 'stop' }] };
    expect(await reported('openai', openai, () => dispatchOpenAIToolsRound(baseReq()))).toBe('served-o');
    const responses = { model: 'served-r', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'x' }] }] };
    expect(await reported('openai', responses, () => dispatchOpenAIToolsRound(baseReq({ webSearch: true })))).toBe('served-r');
    const gemini = { modelVersion: 'models/served-g', candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'STOP' }] };
    expect(await reported('google', gemini, () => dispatchGoogleToolsRound(baseReq()))).toBe('served-g');
    const anthropic = { model: 'served-a', content: [{ type: 'text', text: 'x' }], stop_reason: 'end_turn' };
    expect(await reported('anthropic', anthropic, () => dispatchAnthropicToolsRound(baseReq()))).toBe('served-a');
  });

  it('streamed replies: OpenAI, Gemini, Anthropic', async () => {
    const openai = sse([{ model: 'served-o', choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }] }]);
    expect(await reported('openai', openai, chat('openai'))).toBe('served-o');
    const gemini = sse([{ modelVersion: 'served-g', candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'STOP' }] }]);
    expect(await reported('google', gemini, chat('google'))).toBe('served-g');
    const anthropic = [
      { type: 'message_start', message: { model: 'served-a', usage: { input_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ].map((f) => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join('');
    expect(await reported('anthropic', anthropic, chat('anthropic'))).toBe('served-a');
  });

  it('keeps only an id-shaped value for exactly the model asked for, and nothing outside a scope', async () => {
    const reports: ServedModelReport[] = [];
    noteServedModel('google', 'm', 'outside');
    await withServedModelReports(reports, async () => {
      for (const junk of [undefined, null, 7, '', 'has spaces', '<b>x</b>', 'x'.repeat(200)]) noteServedModel('google', 'm', junk);
      noteServedModel('google', 'other-model', 'other');
      noteServedModel('openai', 'm', 'other-provider');
    });
    expect(reports).toHaveLength(2);
    expect(reportedModelFor(reports, 'google', 'm')).toBeUndefined();
  });
});

// ── Folded from c6-gemini-tool-round-thinking.test.ts (test-file cap) ──
describe('c6-gemini-tool-round-thinking', () => {
/**
 * C6 (2026-12-20) — the Google tool round uses the chat lane's thinking ladder, and a slow
 * round says where its time went.
 *
 * Live, run 67722606: five Gemini 3.8 Flash tool rounds of 51–68 s each, 48–56 visible
 * output tokens, and no thinkingConfig on the request. Only vendor HTTP is mocked; an
 * unmatched URL throws.
 *
 * Sabotage notes: dropping the thinkingConfig reds 1; never advancing the ladder reds 2;
 * retrying a 400 that is not INVALID_ARGUMENT reds 3; putting the error body in a native
 * error reds 4; dropping the new outcome fields reds 5; dropping `tool_call_returned` reds 7;
 * logging a fixed 4096 as maxTokens on the 8192 rung reds 2.
 */

type Line = Record<string, unknown>;
type Body = { generationConfig?: { maxOutputTokens?: number; thinkingConfig?: Record<string, unknown> } };
let lines: Line[] = [];
const capture = (chunk: unknown): boolean => {
  for (const l of String(chunk).split('\n')) { if (l.trim()) { try { lines.push(JSON.parse(l) as Line); } catch { /* not a log line */ } } }
  return true;
};
const PROMPT = 'private question about the merger';
const KEY = 'synthetic-not-a-provider-key';
const ok = () => new Response(JSON.stringify({
  candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'read', args: {} } }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 48, thoughtsTokenCount: 1200 },
}), { status: 200 });
const bad = (status: string, echo = '') => new Response(JSON.stringify({ error: { code: 400, status, message: `rejected ${echo}` } }), { status: 400 });

let bodies: Body[] = [];
function vendor(script: Array<() => Response>) {
  bodies = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).startsWith('https://generativelanguage.googleapis.com/')) throw new Error('unexpected network request');
    bodies.push(JSON.parse(String(init?.body)) as Body);
    const next = script.shift();
    if (!next) throw new Error('unexpected extra request');
    return next();
  }));
}
const round = (model: string, native = false) => dispatchGoogleToolsRound(
  { model, apiKey: KEY, messages: [{ role: 'user', content: PROMPT }], tools: [{ name: 'read', description: 'read', inputSchema: { type: 'object' } }] },
  native ? { contents: [{ role: 'user', parts: [{ text: PROMPT }] }], capture: () => undefined } : undefined,
);
const thinking = () => bodies.map((b) => b.generationConfig?.thinkingConfig ?? null);

beforeEach(() => {
  lines = []; resetGoogleThinkingShapeMemoForTests();
  vi.spyOn(process.stdout, 'write').mockImplementation(capture as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture as never);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('C6 — Google tool rounds and thinking', () => {
  it('1. a Gemini 3 tool round turns thinking off, as the chat lane does', async () => {
    vendor([ok]);
    await round('gemini-3.8-flash');
    expect(thinking()).toEqual([{ thinkingBudget: 0 }]);
  });

  it('2. a model that rejects a shape walks the ladder, and the shape it accepts is remembered', async () => {
    vendor([() => bad('INVALID_ARGUMENT'), () => bad('INVALID_ARGUMENT'), ok, ok]);
    await round('gemini-3.8-flash', true);
    expect(thinking()).toEqual([{ thinkingBudget: 0 }, { thinkingLevel: 'minimal' }, null]);
    expect(bodies[2]?.generationConfig?.maxOutputTokens).toBe(8192); // no config: room for thought
    expect(lines.find((l) => l.msg === 'tools_round_outcome')?.maxTokens).toBe(8192); // the log reports the cap sent
    expect(lines.filter((l) => l.msg === 'google_thinking_config_rejected_trying_next_shape').map((l) => l.next)).toEqual(['levelMinimal', 'none']);
    await round('gemini-3.8-flash', true);
    expect(thinking().at(-1)).toBeNull();
    expect(bodies).toHaveLength(4); // the next round goes straight to the accepted shape
  });

  it('3. a 400 that is not INVALID_ARGUMENT is not retried', async () => {
    vendor([() => bad('FAILED_PRECONDITION')]);
    await expect(round('gemini-3.8-flash')).rejects.toThrow(/google_400/);
    expect(bodies).toHaveLength(1);
  });

  it('4. a native rejection never repeats what Google sent back', async () => {
    vendor([() => bad('INVALID_ARGUMENT', PROMPT), () => bad('INVALID_ARGUMENT', PROMPT), () => bad('INVALID_ARGUMENT', PROMPT)]);
    const err = await round('gemini-3.8-flash', true).catch((e: unknown) => e);
    expect(String(err)).toBe('Error: google_400: native request failed');
    expect(JSON.stringify(lines)).not.toContain(PROMPT);
  });

  it('5. the round outcome says where the time went, in counts only', async () => {
    vendor([ok]);
    await round('gemini-3.8-flash', true);
    const line = lines.find((l) => l.msg === 'tools_round_outcome');
    expect(line).toMatchObject({ thoughtTokens: 1200, promptTokens: 900, outputTokens: 48, thinkingShape: 'budget0' });
    expect(typeof line?.fetchMs).toBe('number');
    expect(JSON.stringify(lines)).not.toContain(PROMPT); expect(JSON.stringify(lines)).not.toContain(KEY);
  });

  it('6. a model that does not think gets no thinkingConfig', async () => {
    vendor([ok]);
    await round('gemini-2.5-flash-lite');
    expect(thinking()).toEqual([null]);
  });

  it('7. each tool call logs its outcome, with the code but never the content', async () => {
    const tool: CompiledTool = { def: { name: 'read', description: 'read', inputSchema: { type: 'object' } }, validate: () => ({ ok: true }) };
    const script = [{ toolCalls: [{ id: '1', name: 'read', input: { q: 1 } }], finishReason: 'tool-call' as const }, { toolCalls: [{ id: '2', name: 'read', input: { q: 2 } }], finishReason: 'tool-call' as const }, { content: 'done', finishReason: 'stop' as const }];
    let n = 0;
    await runChatToolLoop(
      // ADR 1009 P2b — `read` is a read; labelled so, the untrusted-write hold does not apply.
      { provider: 'google', model: 'gemini-3.8-flash', credentialRef: 'google:synthetic', systemPrompt: 's', messages: [{ role: 'user', content: 'go' }], tools: [tool], agentId: 'a', persona: 'A', toolEffect: (): 'read' => 'read' },
      { callAIWithTools: async () => script.shift()!, executeTool: async () => (n++ === 0 ? { content: JSON.stringify({ code: 'invalid_input', message: PROMPT }), isError: true } : { content: 'rows' }) },
    );
    const got = lines.filter((l) => l.msg === 'tool_call_returned').map((l) => [l.toolName, l.status, l.code ?? null, l.round]);
    expect(got).toEqual([['read', 'error', expect.any(String), expect.any(Number)], ['read', 'ok', null, expect.any(Number)]]);
    expect(JSON.stringify(lines.filter((l) => l.msg === 'tool_call_returned'))).not.toContain(PROMPT);
  });
});
});
