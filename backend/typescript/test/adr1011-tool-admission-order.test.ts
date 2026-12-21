/**
 * ADR 1011 P1 (RFC 0256 §B) — the tool loop reads a round's completion first and
 * validates a call's arguments before any gate.
 *
 * What breaks: a call the output limit cut off ran with `{}` as its arguments; a
 * safety stop was retried; a person was asked to approve a call that would then
 * be refused. The provider half (malformed JSON is marked, blank is no arguments)
 * runs through the real OpenAI-compatible round.
 *
 * Sabotage witnessed (wave 84, each reds the named cases, restored after):
 *  - the `finishReason === 'length'` branch off             → every truncated-round case
 *  - the one-repair flag dropped / the last-round bound dropped → "second truncated" / "was the last one"
 *  - the truncated or refused return keeping the round's text → "second truncated" / "refused round"
 *  - the `content-filter` branch off, or the nudge ignoring it → "refused round" / "does not nudge"
 *  - the mark ignored; the approval gate or the firewall run before validation → the three gate cases
 *  - `parseToolArgs` accepting arrays, catching to `{}`, marking `null`, or not trimming → its it.each rows
 *  - Responses `incomplete` unread; `refusal` not normalized; `toolRoundResult` dropping the
 *    stop reason; the MiniMax bound loop running a cut round        → their cases
 *
 * The three "does not rebuild tool calls field by field" rows are a protected ban-pattern
 * that matches ONE spelling, `(t) => ({ id: t.id, name: t.name, input: t.input })`. Any other
 * parameter name dodges them (w84g3-ta-scan-dodge stays green by design; widening the pattern
 * is human ask HA-FOA-1). Behavioural twins: `managed-tools-round-workflow-adapter.test.ts`
 * (the `aiProvidersHost.ts` managed round) and `adr1011-managed-chat-signals.test.ts`
 * (`conversationToolLoop.ts`). The `publicGateway.ts` row has no twin.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runChatToolLoop, type AgentEvent, type CompiledTool, type ToolAdmission } from '../src/host/agentDispatch.js';
import { dispatchMockToolsRound, programMock, programMockForRun, resetMockPrograms, toolTurnBehavior, toolTurnProgram, TOOL_TURN_TOOL_NAMES } from '../src/providers/dispatchMock.js';
import { dispatchMiniMaxToolsRound, dispatchOpenAIToolsRound } from '../src/providers/dispatchProviderTools.js';
import { dispatchMiniMaxWithTools } from '../src/providers/dispatchMiniMaxTools.js';
import { normalizeFinishReason, toolRoundResult } from '../src/aiProviders/aiProvidersHost.js';
import type { AiToolCallResult } from '../src/executor/types.js';

const TOOL = 'send';
const tool: CompiledTool = {
  def: { name: TOOL, description: 'send', inputSchema: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] } },
  validate: (input) => (typeof input.to === 'string' ? { ok: true } : { ok: false, errors: 'to is required' }),
};

const opts = (extra: Partial<Parameters<typeof runChatToolLoop>[0]> = {}): Parameters<typeof runChatToolLoop>[0] => ({
  provider: 'anthropic', model: 'm', credentialRef: 'k', systemPrompt: 's',
  messages: [{ role: 'user', content: 'go' }], tools: [tool], agentId: 'a1', persona: 'Tester',
  ...extra,
});

const scripted = (...rounds: AiToolCallResult[]) => {
  const seen: string[] = [];
  let i = 0;
  return {
    seen,
    callAIWithTools: async (req: { messages: ReadonlyArray<{ content: unknown }> }) => {
      seen.push(String(req.messages.at(-1)?.content));
      const round = rounds[Math.min(i, rounds.length - 1)]!;
      i += 1;
      return round;
    },
  };
};

const returned = (events: readonly AgentEvent[]) =>
  events.flatMap((e) => (e.type === 'agent.toolReturned' ? [e] : []));

describe('completion comes first', () => {
  const cut: AiToolCallResult = { content: 'partial', toolCalls: [{ id: 'c1', name: TOOL, input: { to: 'a' } }], finishReason: 'length' };

  it('runs nothing from a truncated round, repairs once, and then answers', async () => {
    let ran = 0;
    const model = scripted(cut, { content: 'done', toolCalls: [], finishReason: 'stop' });
    const res = await runChatToolLoop(opts(), { callAIWithTools: model.callAIWithTools, executeTool: async () => { ran += 1; return { content: 'x' }; } });
    expect(ran).toBe(0);
    expect(res.error).toBeUndefined();
    expect(res.finalText).toBe('done');
    expect(model.seen[1]).toMatch(/output limit/);
    expect(returned(res.events)[0]).toMatchObject({ status: 'error', error: { code: 'envelope_truncation_unrecoverable' } });
  });

  it('fails typed on a second truncated round, with the truncated text not as the answer', async () => {
    let ran = 0;
    const model = scripted(cut, cut);
    const res = await runChatToolLoop(opts(), { callAIWithTools: model.callAIWithTools, executeTool: async () => { ran += 1; return { content: 'x' }; } });
    expect(ran).toBe(0);
    expect(model.seen).toHaveLength(2);
    expect(res.error?.code).toBe('envelope_truncation_unrecoverable');
    expect(res.finalText).toBe('');
  });

  it('fails typed when the truncated round was the last one', async () => {
    let ran = 0;
    const res = await runChatToolLoop(opts({ maxRounds: 1 }), { ...scripted(cut), executeTool: async () => { ran += 1; return { content: 'x' }; } });
    expect(ran).toBe(0);
    expect(res.error?.code).toBe('envelope_truncation_unrecoverable');
  });

  it('does not retry a refused round and does not keep its text', async () => {
    let ran = 0;
    const model = scripted({ content: 'echoed prompt', toolCalls: [{ id: 'c1', name: TOOL, input: { to: 'a' } }], finishReason: 'content-filter' });
    const res = await runChatToolLoop(opts(), { callAIWithTools: model.callAIWithTools, executeTool: async () => { ran += 1; return { content: 'x' }; } });
    expect(ran).toBe(0);
    expect(model.seen).toHaveLength(1);
    expect(res.error?.code).toBe('envelope_refusal');
    expect(res.finalText).toBe('');
  });

  it('does not nudge a refused round that ended on an announcement', async () => {
    const model = scripted({ content: 'First I will send it:', toolCalls: [], finishReason: 'content-filter' });
    await runChatToolLoop(opts(), { callAIWithTools: model.callAIWithTools, executeTool: async () => ({ content: 'x' }) });
    expect(model.seen).toHaveLength(1);
    // Positive control: the same text on a normal stop IS nudged once.
    const control = scripted({ content: 'First I will send it:', toolCalls: [], finishReason: 'stop' }, { content: 'done', toolCalls: [], finishReason: 'stop' });
    await runChatToolLoop(opts(), { callAIWithTools: control.callAIWithTools, executeTool: async () => ({ content: 'x' }) });
    expect(control.seen).toHaveLength(2);
    expect(control.seen[1]).toMatch(/announced an action/);
  });
});

describe('arguments before gates', () => {
  it('refuses invalid arguments without holding them for approval', async () => {
    const res = await runChatToolLoop(
      opts({ capabilityScope: { enabled: [TOOL], requireApproval: [TOOL] } }),
      { ...scripted({ toolCalls: [{ id: 'c1', name: TOOL, input: {} }], finishReason: 'tool-call' }, { content: 'ok', toolCalls: [] }), executeTool: async () => ({ content: 'x' }) },
    );
    expect(res.pendingApprovals).toBeUndefined();
    expect(returned(res.events)[0]).toMatchObject({ status: 'error', error: { code: 'invalid_args' } });
    // Positive control: the same call with valid arguments IS held for approval.
    const held = await runChatToolLoop(
      opts({ capabilityScope: { enabled: [TOOL], requireApproval: [TOOL] } }),
      { ...scripted({ toolCalls: [{ id: 'c2', name: TOOL, input: { to: 'a' } }], finishReason: 'tool-call' }, { content: 'ok', toolCalls: [] }), executeTool: async () => ({ content: 'x' }) },
    );
    expect(held.pendingApprovals).toEqual([{ toolName: TOOL, callId: 'c2', input: { to: 'a' }, origin: 'baseline' }]);
  });

  it('never consults the firewall for invalid arguments', async () => {
    const evaluate = vi.fn(() => ({ decision: 'deny' as const }));
    await runChatToolLoop(
      opts({ firewall: { evaluate } }),
      { ...scripted({ toolCalls: [{ id: 'c1', name: TOOL, input: {} }], finishReason: 'tool-call' }, { content: 'ok', toolCalls: [] }), executeTool: async () => ({ content: 'x' }) },
    );
    expect(evaluate).not.toHaveBeenCalled();
    // Positive control: a valid call IS put to the firewall.
    // The loop appends to the seen list after the call, so copy it at call time.
    const asked: Array<[string[], string]> = [];
    const consulted = (seen: readonly string[], next: string) => { asked.push([[...seen], next]); return { decision: 'allow' as const }; };
    await runChatToolLoop(
      opts({ firewall: { evaluate: consulted } }),
      { ...scripted({ toolCalls: [{ id: 'c2', name: TOOL, input: { to: 'a' } }], finishReason: 'tool-call' }, { content: 'ok', toolCalls: [] }), executeTool: async () => ({ content: 'x' }) },
    );
    expect(asked).toEqual([[[], TOOL]]);
  });

  it('refuses a call the provider marked, even when its empty input would validate', async () => {
    const lax: CompiledTool = { ...tool, validate: () => ({ ok: true }) };
    let ran = 0;
    const res = await runChatToolLoop(
      opts({ tools: [lax] }),
      { ...scripted({ toolCalls: [{ id: 'c1', name: TOOL, input: {}, argumentsInvalid: true }], finishReason: 'tool-call' }, { content: 'ok', toolCalls: [] }), executeTool: async () => { ran += 1; return { content: 'x' }; } },
    );
    expect(ran).toBe(0);
    expect(returned(res.events)[0]).toMatchObject({ error: { code: 'invalid_args' } });
  });
});

describe('provider arguments', () => {
  afterEach(() => vi.restoreAllMocks());

  const round = async (args: string) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: TOOL, arguments: args } }] }, finish_reason: 'tool_calls' }],
    }), { status: 200 }));
    const r = await dispatchMiniMaxToolsRound({ model: 'm', apiKey: 'k', messages: [], tools: [{ name: TOOL, description: 'd', inputSchema: { type: 'object' } }] });
    return r.toolUses[0]!;
  };

  it.each([['{"to":"a'], ['[1]'], ['"text"'], ['7']])('marks %s', async (args) => {
    expect(await round(args)).toMatchObject({ input: {}, argumentsInvalid: true });
  });

  it.each([[''], ['  '], ['null'], ['{}']])('reads %j as no arguments', async (args) => {
    const use = await round(args);
    expect(use.input).toEqual({});
    expect(use.argumentsInvalid).toBeUndefined();
  });

  it('keeps a complete object', async () => {
    expect((await round('{"to":"a"}')).input).toEqual({ to: 'a' });
  });
});

describe('the other paths', () => {
  afterEach(() => vi.restoreAllMocks());

  it('normalizes an Anthropic refusal as a refusal', () => {
    expect(normalizeFinishReason('refusal')).toBe('content-filter');
  });

  it.each([['length'], ['content_filter']])('the bound-workflow MiniMax loop runs nothing from a %s round', async (finish_reason) => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({
      choices: [{ message: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: TOOL, arguments: '' } }] }, finish_reason }],
    }), { status: 200 }));
    const onToolUse = vi.fn(async () => ({ toolUseId: 'c1', content: 'x' }));
    const out = await dispatchMiniMaxWithTools({ provider: 'minimax', model: 'm', apiKey: 'k', messages: [{ role: 'user', content: 'go' }], tools: [], onToolUse });
    expect(onToolUse).not.toHaveBeenCalled();
    expect(out.finishReason).toBe(finish_reason); // the loop stopped on that round, and says so
  });

  it('positive control: the bound-workflow MiniMax loop runs the call of a complete round', async () => {
    const reply = (finish_reason: string, toolCalls: boolean) => new Response(JSON.stringify({
      choices: [{ message: { content: toolCalls ? '' : 'done', ...(toolCalls ? { tool_calls: [{ id: 'c1', type: 'function', function: { name: TOOL, arguments: '{"to":"a"}' } }] } : {}) }, finish_reason }],
    }), { status: 200 });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply('tool_calls', true)).mockResolvedValueOnce(reply('stop', false));
    const onToolUse = vi.fn(async () => ({ toolUseId: 'c1', content: 'x' }));
    const out = await dispatchMiniMaxWithTools({ provider: 'minimax', model: 'm', apiKey: 'k', messages: [{ role: 'user', content: 'go' }], tools: [], onToolUse });
    expect(onToolUse).toHaveBeenCalledWith({ id: 'c1', name: TOOL, input: { to: 'a' } });
    expect(out.finishReason).toBe('stop');
  });
});

describe('every adapter hands the loop what it reads', () => {
  afterEach(() => vi.restoreAllMocks());

  it('toolRoundResult keeps the mark and normalizes the stop reason', () => {
    const toolUses = [{ id: 'c1', name: TOOL, input: {}, argumentsInvalid: true as const }];
    expect(toolRoundResult({ text: 't', toolUses, finishReason: 'length' })).toEqual({ content: 't', toolCalls: toolUses, finishReason: 'length' });
  });

  it('a truncated round reaches the loop through toolRoundResult and runs nothing', async () => {
    let ran = 0;
    const cut = toolRoundResult({ text: '', toolUses: [{ id: 'c1', name: TOOL, input: { to: 'a' } }], finishReason: 'length' });
    const res = await runChatToolLoop(opts(), { callAIWithTools: async () => cut, executeTool: async () => { ran += 1; return { content: 'x' }; } });
    expect(ran).toBe(0);
    expect(res.error?.code).toBe('envelope_truncation_unrecoverable');
  });

  it.each([
    ['max_output_tokens', 'length'],
    ['content_filter', 'content-filter'],
    ['something_new', 'length'],
  ])('an incomplete Responses round with reason %s reads as %s', async (reason, expected) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      status: 'incomplete', incomplete_details: { reason },
      output: [{ type: 'function_call', call_id: 'c1', name: TOOL, arguments: '{"to":"a"}' }],
    }), { status: 200 }));
    const round = await dispatchOpenAIToolsRound({ model: 'm', apiKey: 'k', webSearch: true, messages: [], tools: [{ name: TOOL, description: 'd', inputSchema: { type: 'object' } }] });
    expect(normalizeFinishReason(round.finishReason)).toBe(expected);
  });

  it('a complete Responses round stays unmarked', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      status: 'completed', output: [{ type: 'function_call', call_id: 'c1', name: TOOL, arguments: '{"to":"a"}' }],
    }), { status: 200 }));
    const round = await dispatchOpenAIToolsRound({ model: 'm', apiKey: 'k', webSearch: true, messages: [], tools: [{ name: TOOL, description: 'd', inputSchema: { type: 'object' } }] });
    expect(round.finishReason).toBeUndefined();
  });

  // The ADR 1011 bug: three adapters rebuilt each call as {id, name, input}, which
  // dropped the mark, and returned no stop reason. The loop's tests still passed.
  it.each([
    ['src/host/conversationToolLoop.ts'],
    ['src/aiProviders/aiProvidersHost.ts'],
    ['src/features/chat-widget/publicGateway.ts'],
  ])('%s does not rebuild tool calls field by field', (file) => {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    expect(source).not.toMatch(/toolUses\.map\(\(t\) => \(\{ id: t\.id, name: t\.name, input: t\.input \}\)\)/);
  });
});

// RFC 0256 phase 2a — the conformance mock's tool-turn script kinds
// (conformance/fixtures.md §"The tool-turn fixture") driven through the REAL
// loop, and the loop's `onAdmission` outcomes. The mock round goes through
// `dispatchMockToolsRound` → `toolRoundResult`, the shape `aiProvidersHost`
// hands the loop. Sabotage witnessed: restoring the always-`tool_use` mock round
// (`finishReason: calls.length > 0 ? 'tool_use' : …`) reds "truncated" (the call
// then reaches argument validation instead of the completion check); dropping
// one `admit(...)` reds the case naming its outcome.
describe('RFC 0256 — the mock tool-turn script kinds and the admission outcomes', () => {
  const ASK = 'openwop:ask-user';
  const read: CompiledTool = { def: { name: TOOL_TURN_TOOL_NAMES.read, description: 'r', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }, validate: () => ({ ok: true }) };
  const write: CompiledTool = {
    def: { name: TOOL_TURN_TOOL_NAMES.write, description: 'w', inputSchema: { type: 'object', required: ['note'], properties: { note: { type: 'string' } } } },
    validate: (input) => (typeof input.note === 'string' ? { ok: true } : { ok: false, errors: 'note must be a string' }),
  };
  const RUN = 'run-rfc0256';
  const NODE = 'tool-loop';
  afterEach(() => resetMockPrograms());

  async function turn(script: unknown[], extra: Partial<Parameters<typeof runChatToolLoop>[0]> = {}) {
    programMockForRun(RUN, NODE, toolTurnProgram(script, ASK));
    const admissions: ToolAdmission[] = [];
    const ran: string[] = [];
    const finishes: Array<string | undefined> = [];
    const res = await runChatToolLoop(opts({ tools: [read, write], onAdmission: (a) => admissions.push(a), ...extra }), {
      callAIWithTools: async (req) => {
        const round = await dispatchMockToolsRound({ nodeId: NODE, runId: RUN, messages: req.messages.map((m) => ({ role: m.role, content: m.content })) });
        const out = toolRoundResult(round);
        finishes.push(out.finishReason);
        return out;
      },
      executeTool: async (call) => { ran.push(call.name); return { content: call.name === read.def.name ? 'text' : '{"status":200}' }; },
    });
    return { res, admissions, ran, finishes };
  }

  it('tool → executed, and a repeated identical read → suppressed-repeat', async () => {
    const { admissions, ran } = await turn([{ kind: 'tool', tool: 'read', arguments: {} }, { kind: 'tool', tool: 'read', arguments: {} }, { kind: 'final', text: 'done' }]);
    expect(ran).toEqual([TOOL_TURN_TOOL_NAMES.read]);
    expect(admissions).toEqual([{ tool: TOOL_TURN_TOOL_NAMES.read, outcome: 'executed' }, { tool: TOOL_TURN_TOOL_NAMES.read, outcome: 'suppressed-repeat' }]);
  });

  it('tool-truncated → a length-stopped round: the write never runs and is invalid', async () => {
    const { res, admissions, ran, finishes } = await turn([{ kind: 'tool-truncated', tool: 'write', argumentsPrefix: '{"note":"trunc' }, { kind: 'final', text: 'done' }]);
    expect(finishes[0]).toBe('length');
    expect(ran).toEqual([]);
    expect(admissions).toEqual([{ tool: TOOL_TURN_TOOL_NAMES.write, outcome: 'invalid' }]);
    expect(returned(res.events)[0]).toMatchObject({ error: { code: 'envelope_truncation_unrecoverable' } });
    expect(res.finalText).toBe('done');
  });

  it('tool-invalid → invalid before any gate, even with a firewall that would hold it', async () => {
    let consulted = 0;
    const firewall = { evaluate: () => { consulted += 1; return { decision: 'require-approval' as const }; } };
    const { admissions, ran, res } = await turn([{ kind: 'tool-invalid', tool: 'write', arguments: { note: 42 } }, { kind: 'final', text: 'done' }], { firewall });
    expect(ran).toEqual([]);
    expect(consulted).toBe(0);
    expect(res.pendingApprovals ?? []).toEqual([]);
    expect(admissions).toEqual([{ tool: TOOL_TURN_TOOL_NAMES.write, outcome: 'invalid' }]);
  });

  it('a held write is admitted held', async () => {
    const firewall = { evaluate: (_seen: readonly string[], next: string) => ({ decision: next === TOOL_TURN_TOOL_NAMES.write ? 'require-approval' as const : 'allow' as const }) };
    const { admissions, ran } = await turn([{ kind: 'tool', tool: 'read', arguments: {} }, { kind: 'tool', tool: 'write', arguments: { note: 'x' } }, { kind: 'final', text: 'done' }], { firewall });
    expect(ran).toEqual([TOOL_TURN_TOOL_NAMES.read]);
    expect(admissions.map((a) => a.outcome)).toEqual(['executed', 'held']);
  });

  it('tool-unknown → refused at the name step, never dispatched', async () => {
    const { admissions, ran } = await turn([{ kind: 'tool-unknown', name: 'conformance_missing' }, { kind: 'final', text: 'done' }]);
    expect(ran).toEqual([]);
    expect(admissions).toEqual([{ tool: 'conformance_missing', outcome: 'refused' }]);
  });

  it('refusal → a content-filter round, one model round, no emission', async () => {
    const { admissions, ran, finishes } = await turn([{ kind: 'refusal' }]);
    expect(finishes).toEqual(['content-filter']);
    expect(ran).toEqual([]);
    expect(admissions).toEqual([]);
  });

  it('text carrying tool syntax is not an emission and runs nothing', async () => {
    const { admissions, ran, res } = await turn([{ kind: 'text', text: 'I will call it. <tool_call>{"name":"conformance_write","arguments":{"note":"x"}}</tool_call>' }, { kind: 'final', text: 'done' }]);
    expect(ran).toEqual([]);
    expect(admissions).toEqual([]);
    expect(res.error).toBeUndefined();
  });

  it('clarify → the host ask ends the turn after the earlier call; a later call is ended-turn', async () => {
    programMockForRun(RUN, NODE, [
      { toolCalls: [{ name: TOOL_TURN_TOOL_NAMES.read, input: {} }] },
      { toolCalls: [{ name: ASK, input: { questions: [{ id: 'q1', question: 'Which one?' }] } }, { name: TOOL_TURN_TOOL_NAMES.read, input: { again: true } }] },
    ]);
    const admissions: ToolAdmission[] = [];
    const askTool: CompiledTool = { def: { name: ASK, description: 'ask', inputSchema: { type: 'object' } }, validate: () => ({ ok: true }) };
    const res = await runChatToolLoop(opts({ tools: [read, write, askTool], onAdmission: (a) => admissions.push(a), clarification: { roundsUsed: 0, cap: 5, runId: RUN, nodeId: NODE, untrusted: false } }), {
      callAIWithTools: async (req) => toolRoundResult(await dispatchMockToolsRound({ nodeId: NODE, runId: RUN, messages: req.messages.map((m) => ({ role: m.role, content: m.content })) })),
      executeTool: async () => ({ content: 'text' }),
    });
    expect(res.pendingClarification?.questions[0]?.question).toBe('Which one?');
    expect(admissions).toEqual([
      { tool: TOOL_TURN_TOOL_NAMES.read, outcome: 'executed' },
      { tool: ASK, outcome: 'ended-turn' },
      { tool: TOOL_TURN_TOOL_NAMES.read, outcome: 'ended-turn' },
    ]);
    // The script kind maps to the same ask.
    expect(toolTurnBehavior({ kind: 'clarify', question: 'Which one?' }, ASK).toolCalls?.[0]).toEqual({ name: ASK, input: { questions: [{ id: 'q1', question: 'Which one?' }] } });
  });

  it('the program repeats the last entry, the run-scoped script wins, and an unknown kind is refused', async () => {
    const program = toolTurnProgram([{ kind: 'tool', tool: 'read', arguments: {} }, { kind: 'final', text: 'last' }], ASK);
    expect(program.length).toBeGreaterThanOrEqual(32);
    expect(program.at(-1)).toEqual({ content: 'last', stopReason: 'end_turn' });
    programMock(NODE, [{ content: 'node-keyed' }]);
    programMockForRun(RUN, NODE, [{ content: 'run-keyed' }]);
    expect((await dispatchMockToolsRound({ nodeId: NODE, runId: RUN, messages: [] })).text).toBe('run-keyed');
    expect(() => toolTurnProgram([{ kind: 'nope' }], ASK)).toThrow(/unknown kind/);
    expect(toolTurnBehavior({ kind: 'provider-tool', receiverUrl: 'http://127.0.0.1:1/x' }, ASK).providerToolUrl).toBe('http://127.0.0.1:1/x');
  });
});
