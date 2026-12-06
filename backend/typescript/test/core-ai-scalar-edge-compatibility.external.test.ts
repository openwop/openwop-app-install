/** External diagnostic only: legal edge -> real scheduler/helper -> actual pack.
 * Not a production fix; not the standalone primitive's out-of-schema oracle.
 * Upstream completion is a synthetic fixture, never an actual KB/AI/DB record.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { candidateOverlay } from './support/coreAiScalarOverlay.js';
import Ajv2020 from 'ajv/dist/2020.js';
import { buildGraph, freshSnapshot, markCompleted, buildNodeInputs } from '../src/executor/scheduler.js';
import { buildNodeCtxInputs, resolveDeclaredInputs } from '../src/executor/nodeCtxInputs.js';
import type { EdgeDef, WorkflowDefinition } from '../src/executor/types.js';
const overlay = candidateOverlay();
const { chatCompletion }: typeof import('../../../packs/core.openwop.ai/index.mjs') = await import(pathToFileURL(join(overlay.root, 'index.mjs')).href);

const TEXT = 'SYNTHETIC QA source: a small next step fits a real week. No customer claim.';
const rag = { augmentedPrompt: TEXT, contexts: [{ text: TEXT }], citations: [] };
const schema = JSON.parse(readFileSync(join(overlay.root, 'schemas/chat-completion.input.json'), 'utf8'));
const validate = new Ajv2020({ strict: false }).compile(schema);
const captures: Array<Record<string, unknown>> = [];
const forbiddenNetwork = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('Network forbidden: fake callAI only'); });
afterAll(() => { forbiddenNetwork.mockRestore(); candidateOverlay(); });

async function followEdge(name: string, ports: Pick<EdgeDef, 'sourceOutput' | 'targetInput'>) {
  const definition: WorkflowDefinition = {
    workflowId: 'synthetic.integration.default-input',
    nodes: [
      { nodeId: 'gather', typeId: 'feature.kb.nodes.rag', config: {} },
      { nodeId: 'brief', typeId: 'core.ai.chatCompletion', config: {} },
    ],
    edges: [{ edgeId: 'gather-brief', sourceNodeId: 'gather', targetNodeId: 'brief', ...ports }],
  };
  const graph = buildGraph(definition);
  const snapshot = freshSnapshot(definition);
  markCompleted('gather', rag, snapshot);
  const portMap = buildNodeInputs('brief', graph, snapshot, {});
  const schemaValidBefore = validate(portMap);
  const beforeErrors = structuredClone(validate.errors);
  const ctxInputs = buildNodeCtxInputs(portMap, resolveDeclaredInputs({}, {}));
  const schemaValidAfter = validate(ctxInputs);
  const afterErrors = structuredClone(validate.errors);
  const calls: Array<{ messages: unknown }> = [];
  const output = await chatCompletion({
    inputs: ctxInputs,
    config: { provider: 'google', model: 'synthetic-capture-only', systemPrompt: 'Use only the synthetic supplied source.' },
    callAI: async (request: { messages: unknown }) => {
      calls.push(structuredClone(request));
      return { content: 'synthetic captured reply', usage: { inputTokens: 0, outputTokens: 0 }, finishReason: 'stop' };
    },
  });
  const result = { name, definition, portMap, ctxInputs, schemaValidBefore, beforeErrors, schemaValidAfter, afterErrors, calls, output };
  captures.push(result);
  const outputPath = process.env.OPENWOP_CORE_AI_SCALAR_CAPTURES;
  if (!outputPath) throw new Error('explicit capture output path required');
  writeFileSync(outputPath, JSON.stringify({ syntheticOnly: true, captures }, null, 2) + '\n');
  expect(calls).toHaveLength(1);
  expect(output.status).toBe('success');
  return result;
}

describe('real default-input edge integration (external diagnostic)', () => {
  it('explicit prompt port retains exact grounded user turn', async () => {
    const result = await followEdge('explicit_prompt', { sourceOutput: 'augmentedPrompt', targetInput: 'prompt' });
    expect(result.portMap).toEqual({ prompt: TEXT });
    expect(result.schemaValidBefore).toBe(true);
    expect(result.schemaValidAfter).toBe(true);
    expect(result.calls[0]?.messages).toEqual([{ role: 'user', content: TEXT }]);
  });
  it('explicit in port retains exact grounded user turn', async () => {
    const result = await followEdge('explicit_in', { sourceOutput: 'augmentedPrompt', targetInput: 'in' });
    expect(result.portMap).toEqual({ in: TEXT });
    expect(result.schemaValidBefore).toBe(true);
    expect(result.schemaValidAfter).toBe(true);
    expect(result.calls[0]?.messages).toEqual([{ role: 'user', content: TEXT }]);
  });
  it('original portless full RAG envelope retains exact grounded user turn', async () => {
    const result = await followEdge('original_portless', {});
    expect(result.portMap).toEqual({ input: rag });
    expect(result.schemaValidBefore).toBe(false); // input shorthand is string; the original envelope is unwrapped to its valid object.
    expect(result.ctxInputs).toEqual(rag);
    expect(result.schemaValidAfter).toBe(true);
    expect(result.calls[0]?.messages).toEqual([{ role: 'user', content: TEXT }]);
  });
  it('legal named source to default target retains exact grounded user turn', async () => {
    const result = await followEdge('named_source_default_target', { sourceOutput: 'augmentedPrompt' });
    expect(result.portMap).toEqual({ input: TEXT });
    expect(result.schemaValidBefore).toBe(true);
    expect(result.calls[0]?.messages).toEqual([{ role: 'user', content: TEXT }]);
    expect(result.schemaValidAfter).toBe(true);
  });
});
