/**
 * ADR 1212 H1 — the speech effect ledger: a real-run speech call rides the
 * Layer-2 invocation claim (ADR 0618, `invocation_claim`) and the invocation log,
 * so a node retry never pays for the same audio twice.
 *
 * The provider is ElevenLabs behind a stubbed `fetch` (no real API, no real key);
 * storage is the real `memory://` backend, so the claim and the record go
 * through the same statements production runs. Pinned:
 *  - a recorded success is SERVED to the retry: zero provider calls, same asset;
 *  - an unknown outcome (timeout, network error, 5xx) keeps the claim, and the
 *    retry is `speech_synthesis_failed` / `outcome_unknown` with ZERO calls;
 *  - a provider refusal (4xx) releases the claim, and the retry dispatches;
 *  - two concurrent attempts at one logical call dispatch ONCE;
 *  - a second deliberate call in the same node (the next ordinal) dispatches;
 *  - a recorded asset that has expired from Media is synthesized again, once,
 *    under a re-issue identity derived from the expired record; two resumers
 *    racing on that record dispatch exactly ONE extra call; a re-issued asset
 *    that expires in turn chains one more hop;
 *  - an ad-hoc scope (no `durableEffects`) keeps today's behaviour;
 *  - the stored speech asset carries an `aiOrigin` stamp;
 *  - the speech effect record holds no key and no narration text.
 *
 * Sabotage witnesses (run 2026-12-03; each reddened the named cases, then was
 * restored):
 *  - make the record decoder return null (no recorded success is ever read) →
 *    "a recorded success is served" and "an expired asset is synthesized again,
 *    once" go red. (Dropping only the FIRST read stays green on the served case:
 *    the claim then fails and the post-claim re-read serves it. That re-read is
 *    deliberate, for a holder that recorded between the read and the claim.);
 *  - release the claim on ANY failure, not only a refusal → "a timeout keeps
 *    the claim" and "a 5xx is an unknown outcome" go red;
 *  - let a stale claim be taken over (`staleAfterMs: 0`) → "a timeout keeps the
 *    claim" goes red;
 *  - drop the `aiOrigin` stamp → "the stored asset carries aiOrigin" goes red;
 *  - restore the old expiry path (release the old claim, then claim the SAME
 *    identity) → "two resumers on an expired record dispatch one extra call"
 *    goes red with 3 calls: the second resumer's unconditional release deletes
 *    the first one's live claim and both pay (review-lane finding, 2026-12-04);
 *  - spread the dispatch arguments (API key and text) into the record before
 *    the put → "the speech effect record holds no key" goes red.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { openStorage } from '../src/storage/index.js';
import { getInvocationLog, setInvocationBackend } from '../src/executor/invocationLog.js';
import { AiProviderError, createAiProvidersAdapter, type AdapterScope } from '../src/aiProviders/aiProvidersHost.js';
import { beginNodeActivity } from '../src/host/effectIdentity.js';
import { resolveMediaAsset } from '../src/host/inMemorySurfaces.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';

const KEY = 'test-only-elevenlabs-key-not-real';
const REF = 'elevenlabs:main';
const MP3 = Buffer.from('ID3-test-audio-bytes');

type Reply = 'ok' | 'hang' | 'network' | { status: number };
let reply: Reply = 'ok';
let calls = 0;
let gate: Promise<void> | null = null;

let storage: Awaited<ReturnType<typeof openStorage>>;
beforeAll(async () => {
  storage = await openStorage('memory://');
  setInvocationBackend(storage);
  initHostExtPersistence(storage);
});

beforeEach(() => {
  reply = 'ok';
  calls = 0;
  gate = null;
  vi.stubEnv('ELEVENLABS_BASE_URL', 'https://elevenlabs.test');
  vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    calls += 1;
    if (gate) await gate;
    if (reply === 'network') throw new TypeError('fetch failed');
    if (reply === 'hang') {
      return await new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        const fail = () => reject(signal?.reason ?? new DOMException('aborted', 'AbortError'));
        if (signal?.aborted) { fail(); return; }
        signal?.addEventListener('abort', fail);
      });
    }
    if (reply !== 'ok') return new Response('{"detail":"nope"}', { status: reply.status });
    return new Response(MP3, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function runScope(runId: string, attempt: number, extra: Partial<AdapterScope> = {}): AdapterScope {
  return {
    runId, nodeId: 'narrate', tenantId: 'org:h1', attempt,
    secrets: { [REF]: KEY },
    policyResolver: { resolveForRun: async () => [] },
    durableEffects: true,
    ...extra,
  };
}

/** One node attempt: rewind the ordinal as the executor does, then speak. */
async function attempt(runId: string, n: number, text = 'Hello from slide one.', extra: Partial<AdapterScope> = {}) {
  beginNodeActivity(runId, 'narrate', n);
  return createAiProvidersAdapter(runScope(runId, n, extra)).callSpeechSynthesizer({
    provider: 'elevenlabs', credentialRef: REF, voiceId: '21m00Tcm4TlvDq8ikWAM', text,
  });
}

async function failure(p: Promise<unknown>): Promise<AiProviderError> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(AiProviderError);
  return err as AiProviderError;
}

describe('ADR 1212 H1 — speech effect ledger', () => {
  it('a recorded success is served to the retry: zero provider calls, the same asset', async () => {
    const run = `run-${randomUUID()}`;
    const first = await attempt(run, 1);
    expect(calls).toBe(1);
    const retry = await attempt(run, 2);
    expect(calls).toBe(1);
    expect(retry.audio.url).toBe(first.audio.url);
    expect(retry.usage).toEqual(first.usage);
  });

  it('a timeout keeps the claim: the retry is outcome_unknown and calls nothing', async () => {
    const run = `run-${randomUUID()}`;
    reply = 'hang';
    const timedOut = await failure(attempt(run, 1, undefined, { timeoutMs: 30 }));
    expect(timedOut.code).toBe('provider_timed_out');
    expect(calls).toBe(1);
    reply = 'ok';
    const retry = await failure(attempt(run, 2));
    expect(retry.code).toBe('speech_synthesis_failed');
    expect(retry.details).toMatchObject({ reason: 'outcome_unknown', provider: 'elevenlabs' });
    expect(calls).toBe(1);
  });

  it('a network error and a 5xx are unknown outcomes too', async () => {
    for (const r of ['network', { status: 502 }] as Reply[]) {
      const run = `run-${randomUUID()}`;
      reply = r;
      calls = 0;
      await failure(attempt(run, 1));
      reply = 'ok';
      const retry = await failure(attempt(run, 2));
      expect(retry.details, JSON.stringify(r)).toMatchObject({ reason: 'outcome_unknown' });
      expect(calls, JSON.stringify(r)).toBe(1);
    }
  });

  it('a 4xx refusal releases the claim: the retry dispatches', async () => {
    const run = `run-${randomUUID()}`;
    reply = { status: 401 };
    const refused = await failure(attempt(run, 1));
    expect(refused.code).toBe('speech_synthesis_failed');
    expect(refused.details?.['reason']).toBeUndefined();
    reply = 'ok';
    const retry = await attempt(run, 2);
    expect(retry.audio.url).toMatch(/\/assets\//);
    expect(calls).toBe(2);
  });

  it('two concurrent attempts at one logical call dispatch once', async () => {
    const run = `run-${randomUUID()}`;
    let open!: () => void;
    gate = new Promise<void>((r) => { open = r; });
    beginNodeActivity(run, 'narrate', 1);
    const a = createAiProvidersAdapter(runScope(run, 1)).callSpeechSynthesizer({ provider: 'elevenlabs', credentialRef: REF, voiceId: 'v', text: 'same' });
    // A second executor (another instance) on the same logical effect.
    const b = createAiProvidersAdapter(runScope(run, 2)).callSpeechSynthesizer({ provider: 'elevenlabs', credentialRef: REF, voiceId: 'v', text: 'same' });
    const label = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => String((e as AiProviderError).details?.['reason']));
    // The winner is parked at the provider (the gate); the loser settles first.
    const loser = await Promise.race([label(a), label(b)]);
    expect(loser).toBe('outcome_unknown');
    open();
    const outcomes = (await Promise.all([label(a), label(b)])).sort();
    expect(outcomes).toEqual(['ok', 'outcome_unknown']);
    expect(calls).toBe(1);
  });

  it('the next deliberate call in the same node is a new logical call and dispatches', async () => {
    const run = `run-${randomUUID()}`;
    beginNodeActivity(run, 'narrate', 1);
    const adapter = createAiProvidersAdapter(runScope(run, 1));
    const req = { provider: 'elevenlabs', credentialRef: REF, voiceId: 'v', text: 'repeat me' } as const;
    await adapter.callSpeechSynthesizer(req);
    await adapter.callSpeechSynthesizer(req);
    expect(calls).toBe(2);
  });

  it('a recorded asset that has expired from Media is synthesized again, once', async () => {
    const run = `run-${randomUUID()}`;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));
    const first = await attempt(run, 1);
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
    const later = await attempt(run, 1);
    expect(calls).toBe(2);
    expect(later.audio.url).not.toBe(first.audio.url);
    // ...and that new record is now the one a retry is served.
    await attempt(run, 2);
    expect(calls).toBe(2);
  });

  it('two resumers on an expired record dispatch exactly one extra call', async () => {
    const run = `run-${randomUUID()}`;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));
    await attempt(run, 1);
    expect(calls).toBe(1);
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
    let open!: () => void;
    gate = new Promise<void>((r) => { open = r; });
    const label = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => String((e as AiProviderError).details?.['reason']));
    // Resumer A takes the re-issue claim and parks at the provider...
    beginNodeActivity(run, 'narrate', 1);
    const a = label(createAiProvidersAdapter(runScope(run, 1)).callSpeechSynthesizer({ provider: 'elevenlabs', credentialRef: REF, voiceId: '21m00Tcm4TlvDq8ikWAM', text: 'Hello from slide one.' }));
    await vi.waitFor(() => expect(calls).toBe(2));
    // ...then resumer B reads the same expired record (A has not recorded yet).
    beginNodeActivity(run, 'narrate', 2);
    let bSettled = false;
    const b = label(createAiProvidersAdapter(runScope(run, 2)).callSpeechSynthesizer({ provider: 'elevenlabs', credentialRef: REF, voiceId: '21m00Tcm4TlvDq8ikWAM', text: 'Hello from slide one.' }))
      .finally(() => { bSettled = true; });
    try {
      // B either settles (refused) or reaches the provider (a third call). Wait
      // for whichever comes first, then pin it: B must not have dispatched.
      await vi.waitFor(() => expect(bSettled || calls > 2).toBe(true));
      expect(calls).toBe(2);
      expect(await b).toBe('outcome_unknown');
    } finally {
      open();
    }
    expect(await a).toBe('ok');
    expect(calls).toBe(2);
  });

  it('a re-issued asset that expires in turn is synthesized once more, then served', async () => {
    const run = `run-${randomUUID()}`;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));
    await attempt(run, 1);
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
    await attempt(run, 1);
    vi.setSystemTime(new Date('2026-12-03T14:00:00Z'));
    const third = await attempt(run, 1);
    expect(calls).toBe(3);
    const retry = await attempt(run, 2);
    expect(calls).toBe(3);
    expect(retry.audio.url).toBe(third.audio.url);
  });

  it('an ad-hoc scope (no durableEffects) keeps today\'s behaviour: every call dispatches', async () => {
    const run = `voice:${randomUUID()}`;
    await attempt(run, 1, undefined, { durableEffects: undefined });
    await attempt(run, 2, undefined, { durableEffects: undefined });
    expect(calls).toBe(2);
  });

  it('H1: the speech effect record holds no key', async () => {
    const run = `run-${randomUUID()}`;
    const text = 'Private narration for slide nine.';
    const put = vi.spyOn(storage, 'putInvocation');
    try {
      await attempt(run, 1, text);
      const key = put.mock.calls.map((c) => c[0]).find((k) => k.runId === run);
      expect(key).toBeTruthy();
      const record = await getInvocationLog().latest({ runId: key!.runId, nodeId: key!.nodeId, invocationId: key!.invocationId });
      expect(record).toMatchObject({ kind: 'speech-synthesis', v: 1, tenantId: 'org:h1' });
      const json = JSON.stringify(record);
      expect(json).not.toContain(KEY);
      expect(json).not.toContain(text);
    } finally {
      put.mockRestore();
    }
  });

  it('the stored speech asset carries an aiOrigin stamp (no text in clear)', async () => {
    const run = `run-${randomUUID()}`;
    const r = await attempt(run, 1, 'Narration text.');
    const token = /\/assets\/([A-Za-z0-9_-]+)\/?$/.exec(r.audio.url ?? '')?.[1];
    expect(token).toBeTruthy();
    const asset = await resolveMediaAsset(token!);
    expect(asset?.aiOrigin).toMatchObject({ provider: 'elevenlabs', op: 'text-to-speech', runId: run, nodeId: 'narrate' });
    expect(asset?.aiOrigin?.promptHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(asset?.aiOrigin)).not.toContain('Narration text.');
  });
});
