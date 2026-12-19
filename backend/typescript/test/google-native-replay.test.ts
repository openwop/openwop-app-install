/** Private locator tests use real storage/adapter/Google encoder. Fetch is the only
 * model boundary mock. They do not advertise replay on direct-chat UI or enable
 * native workflow execution; existing run-lane replay-guard tests remain intact. */
import { createHash } from 'node:crypto';
import { canonicalize } from '../src/providers/llmCacheKey.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHostToolRoundSession, createAiProvidersAdapter, AiProviderError, type AdapterScope } from '../src/aiProviders/aiProvidersHost.js';
import { setInvocationBackend, type InvocationRecordKey } from '../src/executor/invocationLog.js';
import { beginNodeActivity, nextLogicalInvocationOrdinal } from '../src/host/effectIdentity.js';
import { openStorage, type Storage } from '../src/storage/index.js';
import type { AiToolCallRequest } from '../src/executor/types.js';
import { runChatToolLoop, type CompiledTool, type ChatToolLoopOpts } from '../src/host/agentDispatch.js';
import { makeApprovalGrant, type ToolApprovalRecord } from '../src/host/conversationTools/approvalLedger.js';
import { buildFirewallHook } from '../src/features/capability-firewall/firewallHook.js';

const MODEL = 'gemini-3.5-flash-lite';
const TENANT = 'private-native-replay';
const NODE = 'n';
let storage: Storage;
let originalPut: Storage['putInvocation'];
let counter = 0;
let writes: Array<{ key: InvocationRecordKey; value: unknown }>;
const req = (): AiToolCallRequest => ({ provider: 'google', model: MODEL, credentialRef: 'google:synthetic', messages: [{ role: 'user', content: 'read' }], tools: [] });
function scope(runId: string, source?: string, extra: Partial<AdapterScope> = {}): AdapterScope {
  return { runId, nodeId: NODE, tenantId: TENANT, attempt: 1, secrets: { 'google:synthetic': 'synthetic-only' }, policyResolver: { resolveForRun: async () => [] }, ...(source ? { replayInvocationsFromRunId: source } : {}), ...extra };
}
function network() {
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const target = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    if (target !== `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent` || init?.method !== 'POST') throw new Error('Unexpected network');
    return new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'same recorded answer' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 } }), { status: 200 });
  });
  vi.stubGlobal('fetch', fetch); return fetch;
}
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function locatorFor(runId: string, after = 0) {
  const found = writes.slice(after).find((r) => r.key.runId === runId && record(r.value) && r.value.kind === 'openwop-app.google-native-locator');
  if (!found || !record(found.value)) throw new Error('Missing actual locator');
  return { key: found.key, value: found.value };
}
function canonicalFor(runId: string, after = 0) {
  const found = writes.slice(after).find((r) => r.key.runId === runId && record(r.value) && r.value.kind !== 'openwop-app.google-native-locator');
  if (!found || !record(found.value)) throw new Error('Missing actual canonical record'); return { key: found.key, value: found.value };
}
async function liveNative(runId = `source-${++counter}`, ordinal = 0, extra: Partial<AdapterScope> = {}) {
  beginNodeActivity(runId, NODE, 1);
  for (let i = 0; i < ordinal; i++) nextLogicalInvocationOrdinal(runId, NODE, 1);
  const before = writes.length;
  const session = createHostToolRoundSession(scope(runId, undefined, extra));
  try { const result = await session.callAIWithTools(req()); return { runId, result, locator: locatorFor(runId, before), canonical: canonicalFor(runId, before) }; } finally { session.dispose(); }
}
async function replay(runId: string, source: string, request = req(), extra: Partial<AdapterScope> = {}) {
  beginNodeActivity(runId, NODE, extra.attempt ?? 1);
  const session = createHostToolRoundSession(scope(runId, source, extra));
  try { return await session.callAIWithTools(request); } finally { session.dispose(); }
}
async function liveLegacy(runId: string, ordinal = 0) {
  beginNodeActivity(runId, NODE, 1);
  for (let i = 0; i < ordinal; i++) nextLogicalInvocationOrdinal(runId, NODE, 1);
  const before = writes.length;
  const result = await createAiProvidersAdapter(scope(runId)).callAIWithTools(req());
  const row = writes.slice(before).find((r) => r.key.runId === runId);
  if (!row) throw new Error('Missing actual legacy write'); return { result, row };
}

beforeEach(async () => {
  storage = await openStorage('memory://'); setInvocationBackend(storage); writes = [];
  originalPut = storage.putInvocation.bind(storage);
  vi.spyOn(storage, 'putInvocation').mockImplementation(async (key, value, options) => {
    writes.push({ key: { ...key }, value: structuredClone(value) }); return originalPut(key, value, options);
  });
  network();
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await storage.close(); });

describe('private native invocation locator integrity', () => {
  it('records canonical first then locator at one ordinal, serves replay and preserves usage without fetch', async () => {
    const fetch = network(); const sourceUsage: Array<{ type: string; payload: unknown }> = [];
    const s = await liveNative(undefined, 0, { emit: async (type, payload) => { sourceUsage.push({ type, payload }); return { eventId: 'source-usage', sequence: 1 }; } });
    expect(sourceUsage).toHaveLength(1);
    expect(sourceUsage[0]).toMatchObject({ type: 'provider.usage', payload: { provider: 'google', model: MODEL, inputTokens: 3, outputTokens: 1 } });
    expect(s.canonical.value.providerUsage).toBeDefined();
    expect(s.canonical.value.providerUsage).toEqual(sourceUsage[0]?.payload);
    expect(s.result.usage).toEqual({ inputTokens: 3, outputTokens: 1 });
    expect(writes.slice(0, 2).map((r) => record(r.value) ? r.value.kind ?? 'canonical' : 'invalid')).toEqual(['canonical', 'openwop-app.google-native-locator']);
    expect(s.locator.value.logicalOrdinal).toBe(0); expect(s.locator.value.attempt).toBe(1);
    expect(nextLogicalInvocationOrdinal(s.runId, NODE, 1)).toBe(1); // alias did not allocate
    fetch.mockClear(); const usage: unknown[] = [];
    const result = await replay('fork', s.runId, req(), { emit: async (type, payload) => { usage.push({ type, payload }); return { eventId: 'e', sequence: 1 }; } });
    expect(result.content).toBe(s.result.content); expect(result.usage).toEqual(s.result.usage);
    expect(usage).toEqual([{ type: 'provider.usage', payload: s.canonical.value.providerUsage }]); expect(fetch).not.toHaveBeenCalled();
    expect(nextLogicalInvocationOrdinal('fork', NODE, 1)).toBe(1);
    expect(JSON.stringify(writes)).not.toContain('thoughtSignature');
  });

  it('does not invent a provider usage event when the recorded live scope had no emitter', async () => {
    const fetch = network(); const s = await liveNative();
    expect(s.canonical.value.providerUsage).toBeUndefined();
    expect(s.result.usage).toEqual({ inputTokens: 3, outputTokens: 1 });
    fetch.mockClear(); const usage: unknown[] = [];
    const result = await replay('unmetered-fork', s.runId, req(), { emit: async (type, payload) => { usage.push({ type, payload }); return { eventId: 'unused', sequence: 1 }; } });
    expect(result.content).toBe(s.result.content); expect(result.usage).toEqual(s.result.usage);
    expect(usage).toEqual([]); expect(fetch).not.toHaveBeenCalled();
    expect(nextLogicalInvocationOrdinal('unmetered-fork', NODE, 1)).toBe(1);
    expect(JSON.stringify(writes)).not.toContain('thoughtSignature');
  });

  it('copies canonical before alias and a fork of the fork replays zero provider calls', async () => {
    const fetch = network(); const s = await liveNative(); await replay('fork-one', s.runId);
    expect(writes.filter((r) => r.key.runId === 'fork-one').map((r) => record(r.value) ? r.value.kind ?? 'canonical' : 'invalid')).toEqual(['canonical', 'openwop-app.google-native-locator']);
    fetch.mockClear(); const result = await replay('fork-two', 'fork-one');
    expect(result.content).toBe('same recorded answer'); expect(fetch).not.toHaveBeenCalled();
    expect(locatorFor('fork-two').value.runId).toBe('fork-two');
  });

  it('preserves typed recorded provider failure rather than converting it to a result', async () => {
    const fetch = vi.fn(async () => new Response('busy', { status: 429 })); vi.stubGlobal('fetch', fetch);
    const id = `failed-${++counter}`; const session = createHostToolRoundSession(scope(id));
    let original: unknown;
    try { await session.callAIWithTools(req()); } catch (error) { original = error; } finally { session.dispose(); }
    expect(original).toBeInstanceOf(AiProviderError); expect(original).toMatchObject({ code: 'provider_rate_limited' });
    expect(locatorFor(id).value.recordOutcome).toBe('failure'); expect(canonicalFor(id).value.__openwopInvocationOutcome).toBe('failure');
    fetch.mockClear(); await expect(replay('failure-fork', id)).rejects.toMatchObject({ name: 'AiProviderError', code: 'provider_rate_limited' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('replays an existing generic failure envelope with its original Error family and name', async () => {
    const fetch = network(); const s = await liveNative();
    const failure = { __openwopInvocationOutcome: 'failure', kind: 'generic', name: 'TypeError', message: 'synthetic recorded generic failure', tenantId: TENANT };
    await storage.putInvocation(s.canonical.key, failure);
    await storage.putInvocation(s.locator.key, { ...s.locator.value, recordOutcome: 'failure', canonicalRecordSHA256: createHash('sha256').update(canonicalize(failure)).digest('hex') });
    fetch.mockClear(); let caught: unknown;
    try { await replay('generic-fork', s.runId); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(Error); expect(caught).not.toBeInstanceOf(AiProviderError);
    expect(caught).toMatchObject({ name: 'TypeError', message: 'synthetic recorded generic failure' }); expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['version', 'hash', 'tenant', 'attempt', 'ordinal', 'model', 'extra-field', 'outcome'] as const)('refuses a %s locator corruption without fetching', async (field) => {
    const fetch = network(); const s = await liveNative(); const changed = { ...s.locator.value };
    const patch: Record<string, unknown> = field === 'version' ? { version: 2 } : field === 'hash' ? { canonicalRecordSHA256: '0'.repeat(64) } : field === 'tenant' ? { tenantId: 'foreign' } : field === 'attempt' ? { attempt: 2 } : field === 'ordinal' ? { logicalOrdinal: 7 } : field === 'model' ? { model: 'different' } : field === 'extra-field' ? { rawParts: [] } : { recordOutcome: 'failure' };
    await storage.putInvocation(s.locator.key, { ...changed, ...patch }); fetch.mockClear();
    await expect(replay(`bad-${field}`, s.runId)).rejects.toMatchObject({ code: 'provider_unavailable' }); expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses missing canonical even when its valid locator exists', async () => {
    const fetch = network(); const s = await liveNative();
    const read = storage.getInvocation.bind(storage);
    vi.spyOn(storage, 'getInvocation').mockImplementation((key) => key.runId === s.runId && key.invocationId === s.canonical.key.invocationId ? Promise.resolve(null) : read(key));
    fetch.mockClear(); await expect(replay('no-canonical', s.runId)).rejects.toMatchObject({ code: 'provider_unavailable' }); expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a missing locator despite a retained canonical record instead of dispatching live', async () => {
    const fetch = network(); const s = await liveNative(); const read = storage.getInvocation.bind(storage);
    vi.spyOn(storage, 'getInvocation').mockImplementation((key) => key.runId === s.runId && key.invocationId === s.locator.key.invocationId ? Promise.resolve(null) : read(key));
    fetch.mockClear(); await expect(replay('no-locator', s.runId)).rejects.toMatchObject({ code: 'provider_unavailable' }); expect(fetch).not.toHaveBeenCalled();
  });

  it.each([{ label: 'false', value: false }, { label: 'zero', value: 0 }, { label: 'empty-string', value: '' }, { label: 'array', value: [] }, { label: 'malformed', value: { tenantId: TENANT, unexpected: true } }, { label: 'foreign', value: { tenantId: 'foreign', content: 'wrong' } }])('present invalid legacy refuses before valid alias fallback ($label)', async ({ value: bad }) => {
    const fetch = network(); const id = `both-${++counter}`; const legacy = await liveLegacy(id); await liveNative(id);
    await storage.putInvocation(legacy.row.key, bad); fetch.mockClear();
    await expect(replay(`refuse-${counter}`, id)).rejects.toMatchObject({ code: 'provider_unavailable' }); expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses conflicting valid formats in the same source origin', async () => {
    const fetch = network(); const id = `conflict-${++counter}`; await liveLegacy(id); await liveNative(id); fetch.mockClear();
    await expect(replay('conflict-fork', id)).rejects.toMatchObject({ code: 'provider_unavailable' }); expect(fetch).not.toHaveBeenCalled();
  });

  it('uses its own valid native pair before a different valid source legacy record', async () => {
    const fetch = network(); const own = await liveNative('own-native'); await liveLegacy('source-legacy'); fetch.mockClear();
    const read = vi.spyOn(storage, 'getInvocation'); const result = await replay(own.runId, 'source-legacy');
    expect(result.content).toBe(own.result.content); expect(fetch).not.toHaveBeenCalled();
    expect(read.mock.calls.some(([key]) => key.runId === 'source-legacy')).toBe(false);
  });

  // ADR 1002 — a legacy-pinned later miss is refused like every other replay miss:
  // genuine absence in BOTH formats is a missing source, never a live dispatch.
  // Sabotage-witnessed: restoring the legacy live-on-miss branch turns this red.
  it('a legacy-pinned later miss is refused, with native capture permanently off', async () => {
    const fetch = network(); const old = await liveLegacy('legacy-source'); fetch.mockClear();
    beginNodeActivity('legacy-fork', NODE, 1); const session = createHostToolRoundSession(scope('legacy-fork', 'legacy-source'));
    try {
      const first = await session.callAIWithTools(req()); expect(first.content).toBe(old.result.content); expect(fetch).not.toHaveBeenCalled();
      session.acceptModel(); // no opaque capture was needed to serve old record
      const before = writes.filter((r) => r.key.runId === 'legacy-fork').length;
      await expect(session.callAIWithTools({ ...req(), messages: [{ role: 'user', content: 'divergent legacy request' }] }))
        .rejects.toMatchObject({ code: 'replay_source_missing' });
      expect(fetch).not.toHaveBeenCalled();
      expect(before).toBe(1); // the copied legacy0 only
      expect(writes.filter((r) => r.key.runId === 'legacy-fork')).toHaveLength(1); // nothing recorded for the refused miss
      expect(writes.filter((r) => r.key.runId === 'legacy-fork').some((r) => record(r.value) && r.value.kind === 'openwop-app.google-native-locator')).toBe(false);
      expect(nextLogicalInvocationOrdinal('legacy-fork', NODE, 1)).toBe(2);
    } finally { session.dispose(); }
  });

  it('legacy-pinned valid own native-only metadata refuses before canonical read, dispatch or conflicting write', async () => {
    const fetch = network(); await liveLegacy('pin-source'); await liveLegacy('pin-source', 1); const own = await liveNative('pin-own', 1);
    beginNodeActivity('pin-own', NODE, 1); const session = createHostToolRoundSession(scope('pin-own', 'pin-source'));
    try {
      await session.callAIWithTools(req()); session.acceptModel();
      const reads = vi.spyOn(storage, 'getInvocation'); const before = writes.length; fetch.mockClear();
      await expect(session.callAIWithTools(req())).rejects.toMatchObject({ code: 'provider_unavailable' });
      expect(reads.mock.calls.some(([key]) => key.runId === 'pin-own' && key.invocationId === own.canonical.key.invocationId)).toBe(false);
      expect(reads.mock.calls.some(([key]) => key.runId === 'pin-source')).toBe(false);
      expect(fetch).not.toHaveBeenCalled(); expect(writes).toHaveLength(before); expect(nextLogicalInvocationOrdinal('pin-own', NODE, 1)).toBe(2);
    } finally { session.dispose(); }
  });

  it('legacy-pinned native-only metadata cannot self-create paired formats through live-on-miss', async () => {
    const fetch = network(); await liveLegacy('live-pin-source'); await liveNative('live-pin-source', 1); await liveNative('live-pin-own', 1);
    beginNodeActivity('live-pin-own', NODE, 1); const session = createHostToolRoundSession(scope('live-pin-own', 'live-pin-source'));
    try {
      await session.callAIWithTools(req()); session.acceptModel(); const before = writes.length; fetch.mockClear();
      await expect(session.callAIWithTools(req())).rejects.toMatchObject({ code: 'provider_unavailable' });
      expect(fetch).not.toHaveBeenCalled(); expect(writes).toHaveLength(before);
    } finally { session.dispose(); }
  });

  it.each(['malformed', 'foreign'] as const)('legacy pin refuses %s native-only metadata before any live miss', async (kind) => {
    const fetch = network(); await liveLegacy('bad-pin-source'); const own = await liveNative('bad-pin-own', 1);
    await storage.putInvocation(own.locator.key, kind === 'malformed' ? { ...own.locator.value, version: 2 } : { ...own.locator.value, tenantId: 'foreign' });
    beginNodeActivity('bad-pin-own', NODE, 1); const session = createHostToolRoundSession(scope('bad-pin-own', 'bad-pin-source'));
    try {
      await session.callAIWithTools(req()); session.acceptModel(); fetch.mockClear();
      await expect(session.callAIWithTools(req())).rejects.toMatchObject({ code: 'provider_unavailable' }); expect(fetch).not.toHaveBeenCalled();
    } finally { session.dispose(); }
  });

  it('legacy pin still refuses same-origin paired formats at a later ordinal', async () => {
    const fetch = network(); await liveLegacy('pair-pin-source'); await liveLegacy('pair-pin-own', 1); await liveNative('pair-pin-own', 1);
    beginNodeActivity('pair-pin-own', NODE, 1); const session = createHostToolRoundSession(scope('pair-pin-own', 'pair-pin-source'));
    try {
      await session.callAIWithTools(req()); session.acceptModel(); fetch.mockClear();
      await expect(session.callAIWithTools(req())).rejects.toMatchObject({ code: 'provider_unavailable' }); expect(fetch).not.toHaveBeenCalled();
    } finally { session.dispose(); }
  });

  // Rescue (2026-12-01): Codex wrote this when a public legacy replay miss still dispatched
  // live. Main's ADR 1002 (05e9a91b06) has since refused EVERY unrecorded replay provider
  // call, so both misses now refuse without dispatch; the private miss keeps its own code.
  it('a first private replay miss is strict, and the public legacy miss is refused too (ADR 1002)', async () => {
    const fetch = network(); await expect(replay('strict-first', 'absent-source')).rejects.toMatchObject({ code: 'provider_unavailable' }); expect(fetch).not.toHaveBeenCalled();
    await expect(createAiProvidersAdapter(scope('old-public', 'absent-source')).callAIWithTools(req())).rejects.toThrow(/no matching recorded AI invocation/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('lost canonical writes do not mask live success and cannot create a usable alias', async () => {
    const fetch = network(); const realPut = originalPut;
    vi.spyOn(storage, 'putInvocation').mockImplementation(async (key, value, options) => { if (record(value) && value.kind !== 'openwop-app.google-native-locator') throw new Error('owned injected write failure'); return realPut(key, value, options); });
    const id = `lost-write-${++counter}`; const session = createHostToolRoundSession(scope(id));
    try { expect((await session.callAIWithTools(req())).content).toBe('same recorded answer'); } finally { session.dispose(); }
    fetch.mockClear(); await expect(replay('lost-fork', id)).rejects.toMatchObject({ code: 'provider_unavailable' }); expect(fetch).not.toHaveBeenCalled();
  });

  it('lost alias write retains live success but strict replay cannot use its orphan canonical', async () => {
    const fetch = network(); const put = originalPut;
    vi.spyOn(storage, 'putInvocation').mockImplementation(async (key, value, options) => { if (record(value) && value.kind === 'openwop-app.google-native-locator') throw new Error('owned alias write failure'); return put(key, value, options); });
    const id = `alias-lost-${++counter}`; const session = createHostToolRoundSession(scope(id));
    try { expect((await session.callAIWithTools(req())).content).toBe('same recorded answer'); } finally { session.dispose(); }
    fetch.mockClear(); await expect(replay('alias-lost-fork', id)).rejects.toMatchObject({ code: 'provider_unavailable' }); expect(fetch).not.toHaveBeenCalled();
  });

  it('an invalid own legacy entry refuses before any valid source lookup', async () => {
    const fetch = network(); const own = await liveLegacy('bad-own'); const source = await liveNative('valid-source');
    await storage.putInvocation(own.row.key, false); const reads = vi.spyOn(storage, 'getInvocation'); fetch.mockClear();
    await expect(replay('bad-own', source.runId)).rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(reads.mock.calls.some(([key]) => key.runId === source.runId)).toBe(false); expect(fetch).not.toHaveBeenCalled();
  });

  it('a different exact attempt cannot replay an earlier attempt record', async () => {
    const fetch = network(); const source = await liveNative(); fetch.mockClear();
    await expect(replay('attempt-two', source.runId, req(), { attempt: 2 })).rejects.toMatchObject({ code: 'provider_unavailable' }); expect(fetch).not.toHaveBeenCalled();
  });

  it('fork copy failure cannot leave a valid own alias pointing to absent canonical', async () => {
    const fetch = network(); const s = await liveNative(); const put = originalPut;
    const copyWrites = vi.spyOn(storage, 'putInvocation').mockImplementation(async (key, value, options) => { if (key.runId === 'copy-lost') throw new Error('owned copy failure'); return put(key, value, options); });
    const result = await replay('copy-lost', s.runId); expect(result.content).toBe(s.result.content);
    const attempted = copyWrites.mock.calls.filter(([key]) => key.runId === 'copy-lost');
    expect(attempted).toHaveLength(1); // canonical copy attempted, alias NEVER attempted
    const first = attempted[0]; if (!first) throw new Error('Expected actual copy attempt');
    expect(first[1]).toEqual(s.canonical.value);
    expect(await storage.getInvocation(first[0])).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);

  });
});

// RFC 0260 §C (ADR 1142 D7/D8) — the native lane stores the recipe-2 key on the LLM
// records it writes, a locator (lane metadata) carries none, and a fork copies the
// source key verbatim and serves a source record only on an equal key.
// Sabotage-witnessed: dropping llmOpts from the canonical write, or skipping the D8
// match on the source canonical, turns these red.
describe('ADR 1142 recipe-2 key on the native lane', () => {
  const FLAG = 'OPENWOP_LLM_CACHE_KEY_RECIPE_2';
  let prior: string | undefined;
  beforeEach(() => { prior = process.env[FLAG]; process.env[FLAG] = 'true'; });
  afterEach(() => { if (prior === undefined) delete process.env[FLAG]; else process.env[FLAG] = prior; });

  it('the canonical record carries the key; the locator carries none', async () => {
    const s = await liveNative();
    const key = await storage.getInvocationLlmCacheKey(s.canonical.key);
    expect(key).toMatch(/^openwop-llm-key-2:[0-9a-f]{64}$/);
    expect(await storage.getInvocationLlmCacheKey(s.locator.key)).toBeNull();
  });

  // GET /runs/{id}/effects lists the call once: the keyed canonical row, never the
  // locator (lane metadata). Sabotage-witnessed: dropping the listing filter red.
  it('the run effects listing shows one keyed row per native call, not the locator', async () => {
    const s = await liveNative();
    const rows = await storage.listRunEffects(s.runId);
    expect(rows.map((r) => r.invocationId)).toEqual([s.canonical.key.invocationId]);
    expect(rows[0]?.llmCacheKey).toMatch(/^openwop-llm-key-2:[0-9a-f]{64}$/);
  });

  it('a fork copies the source key verbatim onto its own canonical copy', async () => {
    const fetch = network(); const s = await liveNative(); fetch.mockClear();
    const sourceKey = await storage.getInvocationLlmCacheKey(s.canonical.key);
    const before = writes.length;
    const served = await replay(`keyed-fork-${counter}`, s.runId);
    expect(served.content).toBe(s.result.content); expect(fetch).not.toHaveBeenCalled();
    const copy = writes.slice(before).find((r) => r.key.runId === `keyed-fork-${counter}` && record(r.value) && r.value.kind !== 'openwop-app.google-native-locator');
    if (!copy) throw new Error('Missing canonical copy');
    expect(await storage.getInvocationLlmCacheKey(copy.key)).toBe(sourceKey);
  });

  it('a source canonical under a different recipe-2 key is refused, not served', async () => {
    const fetch = network(); const s = await liveNative(); fetch.mockClear();
    await originalPut(s.canonical.key, s.canonical.value, { llmCacheKey: `openwop-llm-key-2:${'0'.repeat(64)}` });
    await expect(replay(`mismatch-fork-${counter}`, s.runId)).rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a legacy source record under a different recipe-2 key is a miss, refused', async () => {
    const fetch = network(); const id = `legacy-keyed-${++counter}`; const legacy = await liveLegacy(id); fetch.mockClear();
    await originalPut(legacy.row.key, legacy.row.value, { llmCacheKey: `openwop-llm-key-2:${'0'.repeat(64)}` });
    await expect(replay(`legacy-mismatch-${counter}`, id)).rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('ADR 1151 — a native-lane storage READ failure refuses as ai_replay_lookup_failed', () => {
  // viaReplayLane already says a storage outage is not "no matching record" (#6156).
  // The native lane let the raw storage error escape instead; each read it makes of
  // the replay source is covered here: the record/locator reads and the recipe-2 key read.
  for (const method of ['getInvocation', 'getInvocationLlmCacheKey'] as const) {
    it(`a failing ${method} refuses typed, logs one lookup_failed line, and never dispatches`, async () => {
      const fetch = network(); const s = await liveNative(); fetch.mockClear();
      const forkId = `lookup-failed-${method}`;
      const lines: string[] = [];
      const out = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; });
      const read = vi.spyOn(storage, method).mockRejectedValue(new Error('PRIVATE_NATIVE_STORAGE_READ'));
      let error: unknown; let reads = 0;
      try { await replay(forkId, s.runId); } catch (e) { error = e; } finally { reads = read.mock.calls.length; read.mockRestore(); out.mockRestore(); }
      expect(reads, `${method} was actually read (mockRestore clears the history, so it is counted first)`).toBeGreaterThan(0);
      expect(error).toMatchObject({ name: 'ReplayEffectError', code: 'replay_source_missing' });
      expect(String((error as Error).message)).not.toContain('PRIVATE_NATIVE_STORAGE_READ');
      const refusals = lines.filter((l) => l.includes('"reasonCode"')).map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(refusals.map((r) => r.reasonCode)).toEqual(['ai_replay_lookup_failed']);
      expect(JSON.stringify(refusals)).not.toContain('PRIVATE_NATIVE_STORAGE_READ');
      expect(fetch).not.toHaveBeenCalled();
      expect(writes.filter((r) => r.key.runId === forkId)).toEqual([]);
    });
  }
});


describe('private approval occurrence replay boundary', () => {
  it('fresh private namespaces change no public IDs, native request, recorded provider input or replay result', async () => {
    vi.stubEnv('OPENWOP_SESSION_SECRET', 'occurrence-replay-fixture-secret-at-least-32-characters');
    try {
      const source = `occurrence-source-${++counter}`; const fork = `occurrence-fork-${counter}`;
      const keys: string[] = []; const executed: Array<{ name: string; callId: string }> = [];
      const seen: unknown[] = [];
      const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const target = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        if (target !== `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent` || init?.method !== 'POST') throw new Error('Unexpected occurrence replay network');
        seen.push(JSON.parse(String(init.body)));
        if (seen.length === 1) return new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'read', id: 'public-provider-id', args: { q: 'exact' } }, thoughtSignature: 'fixture-signature' }] }, finishReason: 'STOP' }] }), { status: 200 });
        if (seen.length === 2) return new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'same approved result' }] }, finishReason: 'STOP' }] }), { status: 200 });
        throw new Error('Unexpected extra occurrence replay network');
      });
      vi.stubGlobal('fetch', fetch);
      const tool: CompiledTool = { def: { name: 'read', description: 'Owned replay probe', inputSchema: { type: 'object' } }, validate: () => ({ ok: true }) };
      async function invoke(runId: string, replaySource?: string) {
        beginNodeActivity(runId, NODE, 1);
        const session = createHostToolRoundSession(scope(runId, replaySource));
        const row: ToolApprovalRecord = { tenantId: TENANT, conversationId: 'occurrence-replay', toolName: 'read', status: 'approved', requestedAt: 'fixture', grain: 'conversation', origin: 'policy' };
        const actual = makeApprovalGrant([row], { singleUse: false, requireDigest: false });
        const grant = { check: (...args: Parameters<typeof actual.check>) => { keys.push(args[3]); return actual.check(...args); }, claimForRun: actual.claimForRun };
        const firewall = buildFirewallHook({ rules: [], requireApprovalTools: new Set(['read']), bypassApproval: false, grant });
        const options: ChatToolLoopOpts = { provider: 'google', model: MODEL, credentialRef: 'google:synthetic', systemPrompt: 'Owned fixture only.', messages: [{ role: 'user', content: 'read' }], tools: [tool], agentId: 'fixture', persona: 'Fixture', capabilityScope: { enabled: ['read'], requireApproval: ['read'] }, approvalGrant: grant, firewall };
        return runChatToolLoop(options, { callAIWithTools: session.callAIWithTools, toolRoundObserver: session, executeTool: async (call) => {
          const callId = call.callId;
          if (callId === undefined) throw new Error('Missing actual public tool call ID');
          executed.push({ name: call.name, callId });
          return { content: 'owned exact result' };
        } });
      }
      const live = await invoke(source); expect(fetch).toHaveBeenCalledTimes(2);
      fetch.mockClear(); const replayed = await invoke(fork, source);
      expect(fetch).not.toHaveBeenCalled();
      expect(replayed.finalText).toBe(live.finalText);
      expect(replayed.error).toEqual(live.error);
      expect(replayed.pendingApprovals).toEqual(live.pendingApprovals);
      const publicCalls = (result: typeof live) => result.events.flatMap((event) => {
        if (event.type === 'agent.toolCalled') return [{ type: String(event.type), name: event.toolName, callId: event.callId }];
        if (event.type === 'agent.toolReturned') return [{ type: String(event.type), name: event.toolName, callId: event.callId }];
        return [];
      });
      expect(publicCalls(replayed)).toEqual(publicCalls(live));
      expect(executed).toEqual([{ name: 'read', callId: 'gemini-read-0' }, { name: 'read', callId: 'gemini-read-0' }]);
      expect(keys).toHaveLength(4); expect(keys[0]).toBe(keys[1]); expect(keys[2]).toBe(keys[3]); expect(keys[0]).not.toBe(keys[2]);
      const publicAndRecorded = JSON.stringify({ seen, writes, live, replayed, executed });
      for (const key of keys) expect(publicAndRecorded).not.toContain(key);
      expect(JSON.stringify(seen)).toContain('public-provider-id');
    } finally { vi.unstubAllEnvs(); }
  });
});
