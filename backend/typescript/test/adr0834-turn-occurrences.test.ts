/**
 * ADR 0834 (corrections 2026-12-15 / 2026-12-16) — one approval, one actual call, whatever id
 * the provider gives it, and one turn across a model fallback. Real loop, grant, firewall and
 * OpenAI dispatcher; only vendor HTTP and the ledger row are fixtures.
 *
 * Sabotage notes: keying the gates by `call.id` reds 1; starting `firewallSeen` empty on a
 * carried attempt reds 2; a fresh round budget reds 3; dropping the earned rounds (`roundsLeft`) reds 3b; a fresh repeat guard reds 4.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runChatToolLoop, type ChatToolLoopOpts, type CompiledTool } from '../src/host/agentDispatch.js';
import { listToolApprovals, makeApprovalGrant, recordToolApprovalRequested, resolveToolApproval } from '../src/host/conversationTools/approvalLedger.js';
import { dispatchOpenAIToolsRound } from '../src/providers/dispatchProviderTools.js';
import { registerToolResultTransform, __resetToolResultTransform } from '../src/host/toolResultTransform.js';
import { initHostExtPersistence, __resetHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import type { ChatMessage } from '../src/providers/dispatch.js';

const tool = (name: string): CompiledTool => ({ def: { name, description: name, inputSchema: { type: 'object' } }, validate: () => ({ ok: true }) });
// ADR 1009 P2b — these fixture tools are the workspace's own (no label of their own), so the untrusted-write hold, which has its own cases (adr1009-approval-trust), does not apply.
const base: ChatToolLoopOpts = { toolOrigin: (): 'workspace' => 'workspace', provider: 'openai', model: 'fixture', credentialRef: 'openai:synthetic', systemPrompt: 'Fixture.', messages: [{ role: 'user', content: 'Go.' }], tools: [tool('read'), tool('send')], agentId: 'a', persona: 'A' };
afterEach(() => { __resetHostExtPersistence(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('ADR 0834 — call occurrences within a turn', () => {
  it('1. an OpenAI call with no call_id gets the repeating id `openai-<tool>`, and still needs its own approval', async () => {
    vi.stubEnv('OPENWOP_SESSION_SECRET', 'occurrence-fixture-session-secret-at-least-32-characters');
    const X = { q: 'first' }; const Y = { ...X }; // same arguments, so only the private key tells the calls apart
    const rounds = [X, Y, null];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      if (new URL(String(url)).origin !== 'https://api.openai.com') throw new Error('Unexpected network request');
      const args = rounds.shift();
      const output = args ? [{ type: 'function_call', name: 'read', arguments: JSON.stringify(args) }] : [{ type: 'message', content: [{ type: 'output_text', text: 'Waiting.' }] }];
      return new Response(JSON.stringify({ output }), { status: 200 });
    }));
    // A stored approval: the loop takes it out of the ledger before the call runs.
    initHostExtPersistence(await openStorage('memory://'));
    await recordToolApprovalRequested('t', 'c', 'read', { input: X, origin: 'baseline' });
    const [asked] = await listToolApprovals('t', 'c');
    expect((await resolveToolApproval('t', 'c', 'read', 'approved', 'owner', asked!.requestedAt, 'call')).ok).toBe(true);
    const rows = await listToolApprovals('t', 'c');
    const ran: unknown[] = [];
    const result = await runChatToolLoop(
      { ...base, capabilityScope: { enabled: ['read'], requireApproval: ['read'] }, approvalGrant: makeApprovalGrant(rows, { singleUse: false, requireDigest: false }) },
      {
        callAIWithTools: async (r) => {
          const messages: ChatMessage[] = r.messages.map((m) => ({ role: m.role, content: typeof m.content === 'string' ? m.content : '' }));
          const out = await dispatchOpenAIToolsRound({ apiKey: 'synthetic-not-a-provider-key', model: r.model, messages, tools: r.tools, webSearch: true });
          return out.toolUses.length ? { toolCalls: out.toolUses, finishReason: 'tool-call' } : { content: out.text, finishReason: 'stop' };
        },
        executeTool: async (c) => { ran.push(c.input); return { content: 'ok' }; },
      },
    );
    expect(result.events.filter((e) => e.type === 'agent.toolReturned').map((e) => [e.callId, e.status])).toEqual([['openai-read', 'ok'], ['openai-read', 'forbidden']]);
    expect(ran).toEqual([X]);
    expect(result.pendingApprovals).toEqual([expect.objectContaining({ toolName: 'read', input: Y })]);
  });

  it('2. an attempt that continues a failed one shows the firewall the tools the first one ran', async () => {
    const fail = Object.assign(new Error('gone'), { code: 'model_not_supported' });
    const script = [{ id: '1', name: 'read', input: {} }, fail];
    const first = await runChatToolLoop(base, {
      callAIWithTools: async () => { const s = script.shift()!; if (s instanceof Error) throw s; return { toolCalls: [s], finishReason: 'tool-call' }; },
      executeTool: async () => ({ content: 'secret rows' }),
    });
    expect(first.error?.code).toBe('model_not_supported');
    const seen: Array<readonly string[]> = [];
    const next = [{ toolCalls: [{ id: '1', name: 'send', input: {} }], finishReason: 'tool-call' as const }, { content: 'done', finishReason: 'stop' as const }];
    const second = await runChatToolLoop(
      { ...base, ...(first.carry ? { carried: first.carry } : {}), firewall: { evaluate: (s) => { seen.push([...s]); return { decision: 'allow' }; } } },
      { callAIWithTools: async (r) => { if (next.length === 2) expect(JSON.stringify(r.messages)).toContain('secret rows'); return next.shift()!; }, executeTool: async () => ({ content: 'sent' }) },
    );
    expect(second.finalText).toBe('done');
    expect(seen).toEqual([['read']]);
  });

  /** One read in the first attempt, then its model fails. */
  async function failedAfterOneRead() {
    let n = 0;
    const first = await runChatToolLoop({ ...base, maxRounds: 2, toolEffect: () => 'read' }, {
      callAIWithTools: async () => { if (n++ > 0) throw Object.assign(new Error('gone'), { code: 'model_not_supported' }); return { toolCalls: [{ id: '1', name: 'read', input: { q: 1 } }], finishReason: 'tool-call' }; },
      executeTool: async () => ({ content: 'rows' }),
    });
    if (!first.carry) throw new Error('fixture: the failed attempt carries its state');
    return first.carry;
  }

  it('3. the turn keeps one round budget across the switch', async () => {
    const carried = await failedAfterOneRead();
    const ask = vi.fn(async () => ({ toolCalls: [{ id: '1', name: 'send', input: {} }], finishReason: 'tool-call' as const }));
    const second = await runChatToolLoop({ ...base, maxRounds: 2, carried }, { callAIWithTools: ask, executeTool: async () => ({ content: 'sent' }) });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(second.rounds).toBe(2);
    expect(second.error?.code).toBe('tool_rounds_exhausted');
  });

  it('3b. rounds a tool earned in the first attempt are kept by the next model', async () => {
    let n = 0;
    const first = await runChatToolLoop({ ...base, maxRounds: 2 }, {
      callAIWithTools: async () => {
        n += 1;
        if (n === 1) return { toolCalls: [{ id: '1', name: 'read', input: {} }], finishReason: 'tool-call' };
        if (n === 2) return { content: 'Stopping early.', finishReason: 'stop' };
        throw Object.assign(new Error('gone'), { code: 'model_not_supported' });
      },
      executeTool: async () => ({ content: 'rows', continueTurn: 'Two items are left.' }),
    });
    // Both ordinary rounds are used; the unfinished work earned the rest.
    expect(first.carry?.rounds).toBe(2);
    expect(first.carry?.roundsLeft).toBeGreaterThan(1);
    if (!first.carry) throw new Error('fixture: the failed attempt carries its state');
    const rounds = [{ toolCalls: [{ id: '1', name: 'send', input: {} }], finishReason: 'tool-call' as const }, { content: 'All done.', finishReason: 'stop' as const }];
    const second = await runChatToolLoop({ ...base, maxRounds: 2, carried: first.carry }, { callAIWithTools: async () => rounds.shift()!, executeTool: async () => ({ content: 'sent', continueTurn: null }) }); // the work is finished
    expect(second.error).toBeUndefined();
    expect(second.finalText).toBe('All done.');
  });

  it('4. a call that already succeeded is not run again by the next model', async () => {
    const carried = await failedAfterOneRead();
    const execute = vi.fn(async () => ({ content: 'rows' }));
    await runChatToolLoop({ ...base, maxRounds: 2, carried, toolEffect: () => 'read' }, { callAIWithTools: async () => ({ toolCalls: [{ id: '1', name: 'read', input: { q: 1 } }], finishReason: 'tool-call' }), executeTool: execute });
    expect(execute).not.toHaveBeenCalled();
  });

  it('5. the next model gets the shortened result, never the raw one', async () => {
    registerToolResultTransform(() => 'short form');
    try {
      let n = 0;
      const first = await runChatToolLoop({ ...base, compaction: { mode: 'lossy' } }, {
        callAIWithTools: async () => { if (n++ > 0) throw Object.assign(new Error('gone'), { code: 'model_not_supported' }); return { toolCalls: [{ id: '1', name: 'read', input: {} }], finishReason: 'tool-call' }; },
        executeTool: async () => ({ content: 'raw long rows' }),
      });
      const text = JSON.stringify(first.carry?.messages);
      expect(text).toContain('short form'); expect(text).not.toContain('raw long rows');
    } finally { __resetToolResultTransform(); }
  });
});
