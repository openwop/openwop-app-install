/**
 * ADR 1238 D3 on the native Google lane: a round whose invocation-log read never
 * settles. The provider call itself returns, so its 120 s abort-only timeout
 * never fires; only the turn deadline's real race (a timer, not an abort) can
 * end the turn. Prod 2026-12-09 matched this shape: about a dozen pg-bounded
 * invocation-log steps sit around the native call, none under a deadline.
 *
 * Red when: the deadline stops racing the work (the turn never settles), the
 * step lines stop naming where the round stalled, the deadline's failure lands
 * in the invocation log as a replayable record, or a provider answer that
 * arrives AFTER the deadline is still recorded (result + locator), so a replay
 * would serve a success the original turn never had (ADR 1002/1151; review
 * blocker on #6711). Also pins the replay served/refused lines.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHostToolRoundSession, AiProviderError, type AdapterScope } from '../src/aiProviders/aiProvidersHost.js';
import { setInvocationBackend, type InvocationRecordKey } from '../src/executor/invocationLog.js';
import { beginNodeActivity } from '../src/host/effectIdentity.js';
import { openStorage, type Storage } from '../src/storage/index.js';
import { runBackgroundTurn, TURN_DEADLINE_REASON } from '../src/host/exchange/backgroundTurn.js';
import type { AiToolCallRequest } from '../src/executor/types.js';

const MODEL = 'gemini-3.5-flash-lite';
const TENANT = 'adr1238-native-deadline';
const NODE = 'n';
let storage: Storage;
let writes: Array<{ key: InvocationRecordKey; value: unknown }>;
let realPut: Storage['putInvocation'];
type Line = Record<string, unknown>;
let lines: Line[] = [];
const capture = (chunk: unknown): boolean => {
  for (const l of String(chunk).split('\n')) { if (!l.trim()) continue; try { lines.push(JSON.parse(l) as Line); } catch { /* not a log line */ } }
  return true;
};
const req = (): AiToolCallRequest => ({ provider: 'google', model: MODEL, credentialRef: 'google:synthetic', messages: [{ role: 'user', content: 'read' }], tools: [] });
const scope = (runId: string, source?: string): AdapterScope => ({
  runId, nodeId: NODE, tenantId: TENANT, attempt: 1, secrets: { 'google:synthetic': 'synthetic-only' },
  policyResolver: { resolveForRun: async () => [] }, ...(source ? { replayInvocationsFromRunId: source } : {}),
});
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  storage = await openStorage('memory://'); setInvocationBackend(storage); writes = []; lines = [];
  realPut = storage.putInvocation.bind(storage);
  vi.spyOn(storage, 'putInvocation').mockImplementation(async (key, value, options) => {
    writes.push({ key: { ...key }, value: structuredClone(value) }); return realPut(key, value, options);
  });
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'live answer' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 } }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(process.stdout, 'write').mockImplementation(capture as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture as never);
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await storage.close(); });

describe('ADR 1238 — the deadline on a stalled native Google round', () => {
  it('a never-settling invocation-log read is ended by the deadline: typed failure, claim released, the stalled step named', async () => {
    // The round's post-dispatch read-back never settles (a wedged pg pool).
    const originalGet = storage.getInvocation.bind(storage);
    const stall = vi.spyOn(storage, 'getInvocation').mockImplementation(() => new Promise(() => {}));
    const runId = 'native-stall-1';
    beginNodeActivity(runId, NODE, 1);
    const session = createHostToolRoundSession(scope(runId));
    const writeErrorEvent = vi.fn(async () => {});
    const release = vi.fn(async () => {});

    await runBackgroundTurn(
      { runId, conversationId: `${runId}:gate:0`, turnIndex: 1, provider: 'google', model: MODEL, toolAgent: true },
      { writeErrorEvent, release, deadlineMs: 150 },
      async (guard) => { await session.callAIWithTools(req()); guard.beginCommit(); },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(writeErrorEvent).toHaveBeenCalledWith({ code: 'internal_error', message: expect.any(String), reason: TURN_DEADLINE_REASON });
    expect(release).toHaveBeenCalledTimes(1);
    const msgs = lines.map((l) => l.msg);
    expect(msgs).toContain('native_round_started');
    expect(msgs).toContain('native_round_dispatched');
    expect(msgs).not.toContain('native_round_recorded'); // the stalled step, by its absence
    expect(msgs).toContain('chat_turn_deadline_exceeded');
    // The step lines are ids and counts: never the key, the prompt or the reply.
    const all = JSON.stringify(lines);
    for (const secret of ['synthetic-only', 'live answer']) expect(all).not.toContain(secret);

    // ADR 1002 — the deadline's failure is NOT an invocation record. The only
    // write is the real provider result; nothing failure-tagged, nothing naming
    // the deadline, and (the read-back never finished) no locator.
    for (const w of writes.filter((x) => x.key.runId === runId)) {
      expect(JSON.stringify(w.value)).not.toContain(TURN_DEADLINE_REASON);
      // `__openwopInvocationOutcome` is the host's failure tag (INVOCATION_FAILURE_TAG).
      expect(isObj(w.value) && '__openwopInvocationOutcome' in w.value).toBe(false);
      expect(isObj(w.value) && w.value.kind === 'openwop-app.google-native-locator').toBe(false);
    }

    // A replay of that run refuses rather than serving anything, and never calls
    // the provider.
    stall.mockImplementation(originalGet);
    const replayRun = 'native-stall-replay';
    beginNodeActivity(replayRun, NODE, 1);
    const replay = createHostToolRoundSession(scope(replayRun, runId));
    try {
      await expect(replay.callAIWithTools(req())).rejects.toBeInstanceOf(AiProviderError);
    } finally { replay.dispose(); session.dispose(); }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a provider answer that arrives after the deadline is NOT recorded, so a replay refuses', async () => {
    let answer!: () => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => {
      answer = () => resolve(new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'late answer' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 } }), { status: 200 }));
    }));
    const runId = 'native-late-1';
    beginNodeActivity(runId, NODE, 1);
    const writeErrorEvent = vi.fn(async () => {});
    let late: Promise<unknown> | undefined;
    let session: ReturnType<typeof createHostToolRoundSession> | undefined;
    await runBackgroundTurn(
      { runId, conversationId: `${runId}:gate:0`, turnIndex: 1, provider: 'google', model: MODEL, toolAgent: true },
      { writeErrorEvent, release: async () => {}, deadlineMs: 100 },
      async (guard) => {
        session = createHostToolRoundSession({ ...scope(runId), turnAbandoned: guard.abandoned });
        late = session.callAIWithTools(req());
        await late;
      },
    );
    expect(writeErrorEvent).toHaveBeenCalledWith(expect.objectContaining({ reason: TURN_DEADLINE_REASON }));
    // The provider answers now, after the deadline.
    answer();
    await late!.catch(() => undefined);
    session!.dispose();
    expect(writes.filter((w) => w.key.runId === runId)).toEqual([]); // no result, no locator
    expect(lines.find((l) => l.msg === 'native_round_record_skipped_abandoned')).toMatchObject({ runId, outcome: 'result' });
    expect(lines.map((l) => l.msg)).not.toContain('native_round_recorded');

    const replayRun = 'native-late-replay';
    beginNodeActivity(replayRun, NODE, 1);
    const replay = createHostToolRoundSession(scope(replayRun, runId));
    try { await expect(replay.callAIWithTools(req())).rejects.toBeInstanceOf(AiProviderError); } finally { replay.dispose(); }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lines.find((l) => l.msg === 'native_replay_refused')).toMatchObject({ runId: replayRun, refusal: 'native_record_invalid' });
  });

  it('a replay of a recorded round logs native_replay_served with its source and format', async () => {
    const runId = 'native-served-1';
    beginNodeActivity(runId, NODE, 1);
    const live = createHostToolRoundSession(scope(runId));
    try { await live.callAIWithTools(req()); } finally { live.dispose(); }
    const replayRun = 'native-served-replay';
    beginNodeActivity(replayRun, NODE, 1);
    const replay = createHostToolRoundSession(scope(replayRun, runId));
    try { await replay.callAIWithTools(req()); } finally { replay.dispose(); }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lines.find((l) => l.msg === 'native_replay_served')).toMatchObject({ runId: replayRun, source: 'source_run', format: 'native' });
  });

  it('a deadline that fires during the record writes stops before the locator, so a replay refuses', async () => {
    // The canonical put is slow: the deadline fires while it is in flight.
    let releasePut!: () => void;
    const gate = new Promise<void>((r) => { releasePut = r; });
    vi.mocked(storage.putInvocation).mockImplementation(async (key, value, options) => {
      writes.push({ key: { ...key }, value: structuredClone(value) });
      await gate;
      return realPut(key, value, options);
    });
    const runId = 'native-mid-record-1';
    beginNodeActivity(runId, NODE, 1);
    let late: Promise<unknown> | undefined;
    let session: ReturnType<typeof createHostToolRoundSession> | undefined;
    await runBackgroundTurn(
      { runId, conversationId: `${runId}:gate:0`, turnIndex: 1, provider: 'google', model: MODEL, toolAgent: true },
      { writeErrorEvent: async () => {}, release: async () => {}, deadlineMs: 100 },
      async (guard) => {
        session = createHostToolRoundSession({ ...scope(runId), turnAbandoned: guard.abandoned });
        late = session.callAIWithTools(req());
        await late;
      },
    );
    releasePut();
    await late!.catch(() => undefined);
    session!.dispose();
    const mine = writes.filter((w) => w.key.runId === runId);
    expect(mine.some((w) => isObj(w.value) && w.value.kind === 'openwop-app.google-native-locator')).toBe(false);
    expect(lines.find((l) => l.msg === 'native_round_record_skipped_abandoned')).toMatchObject({ runId, step: 'locator' });
    const replayRun = 'native-mid-record-replay';
    beginNodeActivity(replayRun, NODE, 1);
    const replay = createHostToolRoundSession(scope(replayRun, runId));
    try { await expect(replay.callAIWithTools(req())).rejects.toBeInstanceOf(AiProviderError); } finally { replay.dispose(); }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
