/**
 * ADR 1238 D3 on the REPLAY lane (`viaReplayLane`): the path every non-Google
 * BYOK tools round takes. adr1238-native-round-deadline.test.ts covers the native
 * Google lane only, so the replay lane's two `skipRecordForAbandonedTurn` sites
 * (failure and result) had no test (review block on #6711 @adcb3b832f).
 *
 * Red when: a provider result or failure that arrives AFTER the turn deadline is
 * still written to the invocation log, so a replay would serve an outcome the
 * original turn never had (ADR 1002/1151). The control case proves the same
 * failure IS recorded and served when the turn was not abandoned, so the
 * abandoned cases cannot pass vacuously.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InvocationRecordKey } from '../src/executor/invocationLog.js';
import type { Storage } from '../src/storage/index.js';
import type { AiToolCallRequest } from '../src/executor/types.js';

const anthropicRound = vi.fn();
vi.mock('../src/providers/dispatchAnthropicTools.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/providers/dispatchAnthropicTools.js')>();
  return { ...original, dispatchAnthropicToolsRound: anthropicRound };
});

const { createAiProvidersAdapter, AiProviderError } = await import('../src/aiProviders/aiProvidersHost.js');
type AdapterScope = import('../src/aiProviders/aiProvidersHost.js').AdapterScope;
const { setInvocationBackend } = await import('../src/executor/invocationLog.js');
const { beginNodeActivity } = await import('../src/host/effectIdentity.js');
const { openStorage } = await import('../src/storage/index.js');
const { runBackgroundTurn, TURN_DEADLINE_REASON } = await import('../src/host/exchange/backgroundTurn.js');

const TENANT = 'adr1238-replay-lane-deadline';
const NODE = 'n';
const CREDENTIAL = 'synthetic-anthropic-credential';
let storage: Storage;
let writes: Array<{ key: InvocationRecordKey; value: unknown }>;
type Line = Record<string, unknown>;
let lines: Line[] = [];
const capture = (chunk: unknown): boolean => {
  for (const l of String(chunk).split('\n')) { if (!l.trim()) continue; try { lines.push(JSON.parse(l) as Line); } catch { /* not a log line */ } }
  return true;
};
const req = (): AiToolCallRequest => ({ provider: 'anthropic', model: 'claude-sonnet-4-5', credentialRef: 'anthropic', messages: [{ role: 'user', content: 'read' }], tools: [] });
const scope = (runId: string, source?: string): AdapterScope => ({
  runId, nodeId: NODE, tenantId: TENANT, attempt: 1, secrets: { anthropic: CREDENTIAL },
  policyResolver: { resolveForRun: async () => [] }, ...(source ? { replayInvocationsFromRunId: source } : {}),
});
const answer = { text: 'late answer', toolUses: [], inputTokens: 3, outputTokens: 1, finishReason: 'end_turn' };
const upstreamDown = () => new AiProviderError('provider_unavailable', 'Provider 5xx.', { provider: 'anthropic', status: 503 });

/** Runs one tools round under a 100 ms turn deadline; the round settles only when
 *  the test calls `settle`, after the deadline has fired. */
async function lateRound(runId: string, settle: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => void) {
  let resolve!: (v: unknown) => void; let reject!: (e: unknown) => void;
  anthropicRound.mockImplementationOnce(() => new Promise((res, rej) => { resolve = res; reject = rej; }));
  beginNodeActivity(runId, NODE, 1);
  const writeErrorEvent = vi.fn(async () => {});
  let late: Promise<unknown> | undefined;
  await runBackgroundTurn(
    { runId, conversationId: `${runId}:gate:0`, turnIndex: 1, provider: 'anthropic', model: 'claude-sonnet-4-5', toolAgent: true },
    { writeErrorEvent, release: async () => {}, deadlineMs: 100 },
    async (guard) => {
      // The adapter the chat loop uses for every non-Google provider (conversationToolLoop).
      late = createAiProvidersAdapter({ ...scope(runId), turnAbandoned: guard.abandoned }).callAIWithTools(req());
      await late;
    },
  );
  expect(writeErrorEvent).toHaveBeenCalledWith(expect.objectContaining({ reason: TURN_DEADLINE_REASON }));
  settle(resolve, reject); // the provider settles now, after the deadline
  await late!.catch(() => undefined);
}

async function replayOf(source: string) {
  const replayRun = `${source}-replay`;
  beginNodeActivity(replayRun, NODE, 1);
  return createAiProvidersAdapter(scope(replayRun, source)).callAIWithTools(req()).then(() => null, (err: unknown) => err);
}

beforeEach(async () => {
  storage = await openStorage('memory://'); setInvocationBackend(storage); writes = []; lines = [];
  const realPut = storage.putInvocation.bind(storage);
  vi.spyOn(storage, 'putInvocation').mockImplementation(async (key, value, options) => {
    writes.push({ key: { ...key }, value: structuredClone(value) }); return realPut(key, value, options);
  });
  anthropicRound.mockReset();
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ADR 1238 test: no live network call is allowed'); }));
  vi.spyOn(process.stdout, 'write').mockImplementation(capture as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture as never);
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await storage.close(); });

describe('ADR 1238 — the deadline on a non-Google BYOK tools round (replay lane)', () => {
  it('control: a failure in a turn that was NOT abandoned is recorded, and a replay serves it', async () => {
    anthropicRound.mockRejectedValueOnce(upstreamDown());
    const runId = 'replay-lane-control';
    beginNodeActivity(runId, NODE, 1);
    await expect(createAiProvidersAdapter({ ...scope(runId), turnAbandoned: () => false }).callAIWithTools(req())).rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(writes.filter((w) => w.key.runId === runId)).toHaveLength(1);
    expect(await replayOf(runId)).toMatchObject({ code: 'provider_unavailable' });
    expect(anthropicRound).toHaveBeenCalledTimes(1);
  });

  it('a provider result that arrives after the deadline is NOT recorded, so a replay refuses', async () => {
    const runId = 'replay-lane-late-result';
    await lateRound(runId, (resolve) => resolve(answer));
    expect(writes.filter((w) => w.key.runId === runId)).toEqual([]);
    expect(lines.find((l) => l.msg === 'invocation_record_skipped_abandoned')).toMatchObject({ runId, outcome: 'result' });
    expect(await replayOf(runId)).toMatchObject({ code: 'replay_source_missing' });
    expect(anthropicRound).toHaveBeenCalledTimes(1); // the replay never dispatched
    expect(JSON.stringify(lines)).not.toContain(CREDENTIAL);
  });

  it('a provider failure that arrives after the deadline is NOT recorded, so a replay refuses', async () => {
    const runId = 'replay-lane-late-failure';
    await lateRound(runId, (_resolve, reject) => reject(upstreamDown()));
    expect(writes.filter((w) => w.key.runId === runId)).toEqual([]);
    expect(lines.find((l) => l.msg === 'invocation_record_skipped_abandoned')).toMatchObject({ runId, outcome: 'failure' });
    expect(await replayOf(runId)).toMatchObject({ code: 'replay_source_missing' });
    expect(anthropicRound).toHaveBeenCalledTimes(1);
  });
});
