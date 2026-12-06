/**
 * core.openwop.ai 1.6.0 — chatCompletion accepts a bare string input (ADR 0498 addendum,
 * 2026-11-08; rescued from Codex a966ea4ed0, approved for publication by David 2026-12-01).
 *
 * A named string edge (a RAG `augmentedPrompt`) into the default port reaches the node as
 * `{ input: TEXT }`, which the executor unwraps to the bare string. Through 1.5.2 the node
 * treated any non-object input as `{}`, so the grounded text never became a user turn.
 *
 * Reds if: the string branch is removed (the RAG case sends no user turn), it trims or
 * rewrites the text, it turns '' into a message, or it leaks into the shared `toMessages`
 * (the structuredOutput control).
 */
import { describe, expect, it } from 'vitest';
import { chatCompletion, structuredOutput } from '../../../packs/core.openwop.ai/index.mjs';
import { buildNodeCtxInputs } from '../src/executor/nodeCtxInputs.js';

type Req = { messages?: Array<{ role: string; content: string }>; systemPrompt?: string };

async function chatMessages(inputs: unknown, config: Record<string, unknown> = {}): Promise<{ calls: Req[]; status: string; code?: string }> {
  const calls: Req[] = [];
  const out = await chatCompletion({ config, inputs, callAI: async (req: Req) => { calls.push(req); return { content: 'ok' }; } } as never) as { status: string; error?: { code: string } };
  return { calls, status: out.status, ...(out.error ? { code: out.error.code } : {}) };
}

describe('core.ai.chatCompletion — scalar string input (pack 1.6.0)', () => {
  it('a named string edge into the default port becomes exactly one user turn (the RAG case)', async () => {
    const grounded = 'Answer using these sources:\n[1] Q3 revenue rose 12%.';
    const inputs = buildNodeCtxInputs({ input: grounded }, {});
    expect(inputs, 'the executor unwraps a lone default-port edge to the bare string').toBe(grounded);
    const { calls } = await chatMessages(inputs);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.messages).toEqual([{ role: 'user', content: grounded }]);
  });

  it('keeps the string exactly: leading/trailing and whitespace-only text are not trimmed', async () => {
    for (const text of ['  padded  \n', '\t \n']) {
      const { calls } = await chatMessages(text);
      expect(calls[0]!.messages).toEqual([{ role: 'user', content: text }]);
    }
  });

  it('the empty string is the existing empty case, exactly like an empty object', async () => {
    const fromString = await chatMessages('');
    const fromObject = await chatMessages({});
    expect(fromString).toEqual(fromObject);
    expect(fromString.status).toBe('failed');
    expect(fromString.code).toBe('invalid_inputs');
    // …and with a systemPrompt both take the same CC-CHAIN-6 fallback.
    const sp = { systemPrompt: 'Summarize {{params.topic}}.' };
    expect((await chatMessages('', sp)).calls).toEqual((await chatMessages({}, sp)).calls);
  });

  it('object inputs keep their existing precedence', async () => {
    const msgs = [{ role: 'user', content: 'from messages' }];
    expect((await chatMessages({ messages: msgs, prompt: 'ignored' })).calls[0]!.messages).toEqual(msgs);
    expect((await chatMessages({ prompt: 'from prompt' })).calls[0]!.messages).toEqual([{ role: 'user', content: 'from prompt' }]);
  });

  it('control: other nodes are unchanged (shared toMessages still treats a bare string as no input)', async () => {
    const calls: Req[] = [];
    await structuredOutput({
      config: { schema: { type: 'object', properties: { a: { type: 'string' } } } },
      inputs: 'a bare string',
      callAI: async (req: Req) => { calls.push(req); return { data: { a: 'x' } }; },
    } as never).catch(() => undefined);
    for (const c of calls) expect(c.messages ?? []).not.toContainEqual({ role: 'user', content: 'a bare string' });
  });
});
