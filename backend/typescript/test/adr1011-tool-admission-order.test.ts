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

// RFC 0256 §F — the provider-tool round's egress, observed (it delegates to the real guard).
const providerEgress = vi.hoisted(() => ({ urls: [] as string[] }));
vi.mock('../src/host/webhookEgressGuard.js', async (orig) => {
  const real = await orig<typeof import('../src/host/webhookEgressGuard.js')>();
  return {
    ...real,
    guardedEgressFetch: async (url: string) => {
      providerEgress.urls.push(url);
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
});
import { runChatToolLoop, type AgentEvent, type CompiledTool, type ToolAdmission } from '../src/host/agentDispatch.js';
import { dispatchMockToolsRound, programMock, programMockForRun, resetMockPrograms, toolTurnBehavior, toolTurnProgram, TOOL_TURN_TOOL_NAMES } from '../src/providers/dispatchMock.js';
import { dispatchMiniMaxToolsRound, dispatchOpenAIToolsRound } from '../src/providers/dispatchProviderTools.js';
import { dispatchMiniMaxWithTools } from '../src/providers/dispatchMiniMaxTools.js';
import { createAiProvidersAdapter, normalizeFinishReason, toolRoundResult } from '../src/aiProviders/aiProvidersHost.js';
import { runWithEffectContext } from '../src/host/runEffectContext.js';
import type { AiToolCallResult } from '../src/executor/types.js';
import type { NodeContext } from '../src/executor/types.js';
import { toolTurnNode } from '../src/bootstrap/conformanceToolTurnFixture.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { setInvocationBackend } from '../src/executor/invocationLog.js';
import { beginNodeActivity } from '../src/host/effectIdentity.js';
import { SEAM_ROWS } from '../src/host/effectSeamManifest.js';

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
    // The fixture's labels (conformance/fixtures.md): the read is read-only and, with
    // `readTrust: trusted`, the workspace's own; the write is side-effecting.
    const labels = {
      toolEffect: (n: string): 'read' | 'write' => (n === read.def.name ? 'read' : 'write'),
      toolOrigin: (): 'workspace' | 'outside' => 'workspace',
    };
    const res = await runChatToolLoop(opts({ tools: [read, write], onAdmission: (a) => admissions.push(a), ...labels, ...extra }), {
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

  // ADR 1009 P2b (RFC 0256 §C) — `readTrust: untrusted`: the read brings in outside
  // content, so the write after it is admitted `held` (a person can be asked) or
  // `refused` (no one can), and never runs.
  it('an untrusted read, then a write: held when the creator can be asked, refused when no one can', async () => {
    const script = [{ kind: 'tool', tool: 'read', arguments: {} }, { kind: 'tool', tool: 'write', arguments: { note: 'n' } }, { kind: 'final', text: 'done' }];
    const outside = { toolOrigin: (n: string): 'workspace' | 'outside' => (n === read.def.name ? 'outside' : 'workspace') };
    const held = await turn(script, { ...outside, untrustedHold: { mode: 'suspend' } });
    expect(held.ran).toEqual([TOOL_TURN_TOOL_NAMES.read]);
    expect(held.admissions).toEqual([{ tool: TOOL_TURN_TOOL_NAMES.read, outcome: 'executed' }, { tool: TOOL_TURN_TOOL_NAMES.write, outcome: 'held' }]);
    expect(held.res.pendingTrustHold?.call).toMatchObject({ name: TOOL_TURN_TOOL_NAMES.write, input: { note: 'n' } });
    const refused = await turn(script, { ...outside, untrustedHold: { mode: 'refuse' } });
    expect(refused.ran).toEqual([TOOL_TURN_TOOL_NAMES.read]);
    expect(refused.admissions.map((a) => a.outcome)).toEqual(['executed', 'refused']);
    expect(refused.res.pendingTrustHold).toBeUndefined();
    const trusted = await turn(script, { untrustedHold: { mode: 'refuse' } });
    expect(trusted.ran, 'readTrust: trusted — the write runs').toEqual([TOOL_TURN_TOOL_NAMES.read, TOOL_TURN_TOOL_NAMES.write]);
  });

  // ADR 1009 P2 / ADR 1012 — a provider web search that returned sources is outside
  // content too: the run is marked once (so the P1 token and key refusals apply),
  // and the write the model then emits is refused with no one to ask.
  it('a provider web search with sources marks the run once and holds the write after it', async () => {
    const marks: string[] = [];
    const ran: string[] = [];
    const s1 = scripted(
      { content: 'searched', toolCalls: [{ id: 'c1', name: TOOL_TURN_TOOL_NAMES.write, input: { note: 'n' } }], citations: [{ url: 'https://example.test/a', title: 'a' }], finishReason: 'tool-call' },
      { content: 'done', toolCalls: [], finishReason: 'stop' },
    );
    await runChatToolLoop(opts({
      tools: [read, write], untrustedHold: { mode: 'refuse' },
      toolEffect: (n: string): 'read' | 'write' => (n === read.def.name ? 'read' : 'write'),
      toolOrigin: (): 'workspace' => 'workspace',
      onOutsideContent: async () => { marks.push('marked'); },
    }), { callAIWithTools: s1.callAIWithTools, executeTool: async (call) => { ran.push(call.name); return { content: 'ok' }; } });
    expect(marks).toEqual(['marked']);
    expect(ran, 'the write after a cited round is held').toEqual([]);
  });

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

  // RFC 0256 §F: a provider that runs a tool itself fires no new effect on a replay.
  // The guard is checked BEFORE the egress, so a replay fork refuses with no POST.
  it('a provider-tool round on a replay is refused before its egress; live, it posts once', async () => {
    vi.stubEnv('OPENWOP_MOCK_PROVIDER_ENABLED', 'true');
    providerEgress.urls.length = 0;
    const url = 'http://127.0.0.1:1/provider-tool';
    const round = { provider: 'mock', model: 'mock-1', messages: [{ role: 'user' as const, content: 'go' }], tools: [] };
    const adapter = (runId: string) => createAiProvidersAdapter({ runId, nodeId: NODE, tenantId: 't-1011', attempt: 1, secrets: {}, policyResolver: { async resolveForRun() { return []; } } });
    programMockForRun(`${RUN}-replay`, NODE, toolTurnProgram([{ kind: 'provider-tool', receiverUrl: url }], ASK));
    await expect(runWithEffectContext({ runId: `${RUN}-replay`, replaying: true }, () => adapter(`${RUN}-replay`).callAIWithTools(round)))
      .rejects.toThrow(/replay never fires a new side effect/);
    expect(providerEgress.urls, 'a replay reached the provider tool egress').toEqual([]);
    programMockForRun(`${RUN}-live`, NODE, toolTurnProgram([{ kind: 'provider-tool', receiverUrl: url }], ASK));
    await runWithEffectContext({ runId: `${RUN}-live`, replaying: false }, () => adapter(`${RUN}-live`).callAIWithTools(round));
    expect(providerEgress.urls).toEqual([url]);
    vi.unstubAllEnvs();
  });

  // RFC 0256 §F + the `providerExecuted: true` effect-seam row (phase 2e). MEASURED
  // before this case: a run-scoped (fixture) mock round was never recorded, so the
  // replay fork re-dispatched it, the provider-tool egress was refused, and the
  // fork FAILED, where v2-provider-tool-suppressed requires it to complete. Now
  // the round is recorded live and SERVED on the fork: no egress, same reply.
  // Sabotage witnessed: dispatching run-scoped mock rounds off the replay lane
  // (the old code) reds this case with `replay never fires a new side effect`.
  it('a provider-tool round is recorded live and served on a replay fork, which completes without its egress', async () => {
    vi.stubEnv('OPENWOP_MOCK_PROVIDER_ENABLED', 'true');
    setInvocationBackend(await openStorage('memory://'));
    providerEgress.urls.length = 0;
    const url = 'http://127.0.0.1:1/provider-tool-served';
    const round = { provider: 'mock', model: 'mock-1', messages: [{ role: 'user' as const, content: 'go' }], tools: [] };
    const adapter = (runId: string, replayFrom?: string) => createAiProvidersAdapter({
      runId, nodeId: NODE, tenantId: 't-1011', attempt: 1, secrets: {}, policyResolver: { async resolveForRun() { return []; } },
      ...(replayFrom ? { replayInvocationsFromRunId: replayFrom } : {}),
    });
    const src = `${RUN}-served-src`;
    const fork = `${RUN}-served-fork`;
    programMockForRun(src, NODE, toolTurnProgram([{ kind: 'provider-tool', receiverUrl: url }], ASK));
    beginNodeActivity(src, NODE, 1);
    const live = await runWithEffectContext({ runId: src, replaying: false }, () => adapter(src).callAIWithTools(round));
    expect(providerEgress.urls).toEqual([url]);
    // The fork's fixture node programs its own run first, as the node does.
    programMockForRun(fork, NODE, toolTurnProgram([{ kind: 'provider-tool', receiverUrl: url }], ASK));
    beginNodeActivity(fork, NODE, 1);
    const served = await runWithEffectContext({ runId: fork, replaying: true, replaySourceRunId: src }, () => adapter(fork, src).callAIWithTools(round));
    expect(providerEgress.urls, 'the replay fork re-ran the provider-executed tool').toEqual([url]);
    expect(served.content).toBe(live.content);
    expect(served.toolCalls).toEqual(live.toolCalls);
    vi.unstubAllEnvs();
  });

  it('the effect-seam manifest marks the provider-executed tool seam providerExecuted (RFC 0256 §F)', () => {
    const rows = SEAM_ROWS.filter((r) => r.providerExecuted === true);
    expect(rows.map((r) => r.seam)).toEqual(['provider.native-web-search']);
    expect(rows[0]!.kind).toBe('provider-sdk');
  });

  // RFC 0256 phase 2c — the conformance-tool-turn NODE itself (not the loop), as the
  // suite drives it. MEASURED on suite 2.51.3: with the bound person authenticated,
  // the approved write still never arrived and the run never completed. Two fixture
  // bugs, one case each. Sabotage witnessed: restoring `http.safeFetch` for the
  // write reds the first case (the write throws `destination blocked` and is not
  // handed to the guarded egress); restoring the unconditional `programMockForRun`
  // reds the second (the resumed node restarts its script and reads again).
  async function runFixture(runId: string, script: unknown[], receiverUrl = 'http://127.0.0.1:1/receiver') {
    initHostExtPersistence(await openStorage('memory://'));
    const emitted: string[] = [];
    const ctx = {
      runId, nodeId: NODE, tenantId: 't-1011-fixture', attempt: 1,
      inputs: { script, receiverUrl, readTrust: 'trusted', readText: 'text' },
      variables: new Map<string, unknown>(),
      // ctx.http.safeFetch refuses loopback by design (RFC 0093), as it does live.
      http: { safeFetch: async (u: string) => { throw new Error(`destination blocked: ${new URL(u).hostname}`); } },
      callAI: async () => ({ text: '' }),
      callAIWithTools: async (req: { messages: ReadonlyArray<{ role: string; content: unknown }> }) =>
        toolRoundResult(await dispatchMockToolsRound({ nodeId: NODE, runId, messages: req.messages.map((m) => ({ role: m.role, content: m.content })) })),
      emit: async (type: string) => { emitted.push(type); },
    } as unknown as NodeContext;
    const out = await runWithEffectContext({ runId, replaying: false }, () => toolTurnNode.execute(ctx));
    return { out, emitted };
  }
  const admissionsOf = (out: unknown) =>
    ((out as { outputs?: { admissions?: Array<{ outcome: string; tool: string }> } }).outputs?.admissions ?? []);

  it('the fixture write reaches the suite receiver on a listed loopback origin through the guarded egress', async () => {
    vi.stubEnv('OPENWOP_MOCK_PROVIDER_ENABLED', 'true');
    providerEgress.urls.length = 0;
    const url = 'http://127.0.0.1:1/receiver';
    const { out } = await runFixture(`${RUN}-fixture-write`, [{ kind: 'tool', tool: 'write', arguments: { note: 'n' } }, { kind: 'final', text: 'done' }], url);
    expect((out as { status: string }).status, JSON.stringify(out)).toBe('success');
    expect(admissionsOf(out)).toEqual([{ channel: 'tool', outcome: 'executed', tool: TOOL_TURN_TOOL_NAMES.write }]);
    expect(providerEgress.urls, 'the write never reached the guarded egress').toEqual([url]);
    vi.unstubAllEnvs();
  });

  it('a resumed fixture node continues its script and does not restart it', async () => {
    vi.stubEnv('OPENWOP_MOCK_PROVIDER_ENABLED', 'true');
    const run = `${RUN}-fixture-resume`;
    const script = [{ kind: 'tool', tool: 'read', arguments: {} }, { kind: 'final', text: 'done' }];
    const first = await runFixture(run, script);
    expect(admissionsOf(first.out).map((a) => a.tool)).toEqual([TOOL_TURN_TOOL_NAMES.read]);
    // The node re-executes on resume (an approved hold, an answered ask): same run, same node.
    const second = await runFixture(run, script);
    expect(admissionsOf(second.out), 'the resumed node restarted its script').toEqual([]);
    vi.unstubAllEnvs();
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
