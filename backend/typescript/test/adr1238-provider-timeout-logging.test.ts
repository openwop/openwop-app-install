/**
 * ADR 1238 — a provider call that hits the adapter's timeout is logged.
 *
 * Prod 2026-12-14 (C6 smoke, run 3bd382bf…): a Google BYOK call never answered;
 * `runWithTimeout` aborted it at 120 s and the only trace was the chat turn's
 * `internal_error`. Nothing said the provider timed out, so whether the call
 * reached the provider could not be told from the logs.
 *
 * Red when: the timeout is silent, or the line carries anything but ids and codes
 * (the credential or the upstream text).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Storage } from '../src/storage/index.js';
import type { AiToolCallRequest } from '../src/executor/types.js';

const anthropicRound = vi.fn();
vi.mock('../src/providers/dispatchAnthropicTools.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/providers/dispatchAnthropicTools.js')>();
  return { ...original, dispatchAnthropicToolsRound: anthropicRound };
});

const { createAiProvidersAdapter } = await import('../src/aiProviders/aiProvidersHost.js');
const { setInvocationBackend } = await import('../src/executor/invocationLog.js');
const { beginNodeActivity } = await import('../src/host/effectIdentity.js');
const { openStorage } = await import('../src/storage/index.js');

const CREDENTIAL = 'synthetic-anthropic-credential';
const UPSTREAM_TEXT = 'partial upstream body about the user';
let storage: Storage;
type Line = Record<string, unknown>;
let lines: Line[] = [];
const capture = (chunk: unknown): boolean => {
  for (const l of String(chunk).split('\n')) { if (!l.trim()) continue; try { lines.push(JSON.parse(l) as Line); } catch { /* not a log line */ } }
  return true;
};
const req = (): AiToolCallRequest => ({ provider: 'anthropic', model: 'claude-sonnet-4-5', credentialRef: 'anthropic', messages: [{ role: 'user', content: 'read' }], tools: [] });

beforeEach(async () => {
  storage = await openStorage('memory://'); setInvocationBackend(storage); lines = [];
  anthropicRound.mockReset();
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ADR 1238 test: no live network call is allowed'); }));
  vi.spyOn(process.stdout, 'write').mockImplementation(capture as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture as never);
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await storage.close(); });

describe('ADR 1238 — the provider timeout is logged', () => {
  it('a round that outlives timeoutMs logs provider_call_timed_out with ids and codes only', async () => {
    // A provider that never answers until the adapter aborts it.
    anthropicRound.mockImplementationOnce((r: { signal?: AbortSignal }) => new Promise((_, reject) => {
      r.signal?.addEventListener('abort', () => reject(new Error(UPSTREAM_TEXT)));
    }));
    const runId = 'provider-timeout';
    beginNodeActivity(runId, 'n', 1);
    const adapter = createAiProvidersAdapter({
      runId, nodeId: 'n', tenantId: 'adr1238-provider-timeout', attempt: 1, secrets: { anthropic: CREDENTIAL },
      policyResolver: { resolveForRun: async () => [] }, timeoutMs: 50,
    });
    await expect(adapter.callAIWithTools(req())).rejects.toMatchObject({ code: 'provider_timed_out' });
    const timedOut = lines.filter((l) => l.msg === 'provider_call_timed_out');
    expect(timedOut).toHaveLength(1);
    expect(timedOut[0]).toMatchObject({ runId, nodeId: 'n', attempt: 1, timeoutMs: 50, code: 'provider_timed_out' });
    const all = JSON.stringify(lines);
    expect(all).not.toContain(CREDENTIAL);
    expect(all).not.toContain(UPSTREAM_TEXT);
  });

  it('control: a round that answers in time logs no timeout', async () => {
    anthropicRound.mockResolvedValueOnce({ text: 'ok', toolUses: [], inputTokens: 1, outputTokens: 1, finishReason: 'end_turn' });
    const runId = 'provider-in-time';
    beginNodeActivity(runId, 'n', 1);
    const adapter = createAiProvidersAdapter({
      runId, nodeId: 'n', tenantId: 'adr1238-provider-timeout', attempt: 1, secrets: { anthropic: CREDENTIAL },
      policyResolver: { resolveForRun: async () => [] }, timeoutMs: 5_000,
    });
    await adapter.callAIWithTools(req());
    expect(lines.filter((l) => l.msg === 'provider_call_timed_out')).toHaveLength(0);
  });
});
