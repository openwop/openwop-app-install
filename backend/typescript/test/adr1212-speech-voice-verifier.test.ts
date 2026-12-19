/**
 * ADR 1212 P-A1 — `verifySpeechVoice`, the one host voice verifier.
 *
 * Every ElevenLabs answer goes through a stubbed `fetch` (no real API, no real
 * key). What is pinned:
 *  - only a 200 carrying the requested voice is `verified`;
 *  - 404 (and a 400 whose detail says `voice_not_found`) is `not_found`;
 *  - 401 / 403 / 429 / 422 / 5xx / network error / timeout / abort / an
 *    unreadable 200 are `unverifiable` with a reason, NEVER `not_found`;
 *  - a voice id with `/`, `?`, `#`, `%`, whitespace or a dot segment is refused
 *    before any fetch;
 *  - the key is sent as `xi-api-key` and never appears in a thrown message or log;
 *  - `unverifiable` is never cached, `verified` and `not_found` are;
 *  - the closed-set providers answer from the resolver sets with no network.
 *
 * Sabotage witnesses (run 2026-12-03; each reddened the named cases, then was restored):
 *  - map 403 to `not_found` in `classifyElevenLabsVoiceResponse` → "403 is
 *    key_lacks_scope" and "no failure is ever not_found" go red;
 *  - cache `unverifiable` (TTL > 0 in `cachePut`) → "unverifiable is never
 *    cached" goes red;
 *  - drop the `voice_id === requested` check → "a 200 naming another voice" goes red.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiProviderError, type AdapterScope } from '../src/aiProviders/aiProvidersHost.js';
import {
  classifyElevenLabsVoiceResponse,
  resetSpeechVoiceCacheForTests,
  verifySpeechVoice,
} from '../src/providers/speechVoices.js';

const KEY = 'test-only-elevenlabs-key-not-real';
const REF = 'elevenlabs:main';
const VOICE = '21m00Tcm4TlvDq8ikWAM';

type Reply = { status: number; body?: string } | 'network' | 'timeout' | 'hang';

let calls: Array<{ url: string; key: string | null }> = [];
const OK_REPLY: Reply = { status: 200, body: JSON.stringify({ voice_id: VOICE, name: 'Rachel', category: 'premade' }) };
let reply: Reply = OK_REPLY;

function scope(secrets: Record<string, string> = { [REF]: KEY }, tenantId = 'org:verifier'): AdapterScope {
  return {
    runId: 'voice-lookup', nodeId: 'voice-lookup', tenantId, attempt: 1, secrets,
    policyResolver: { resolveForRun: async () => [] },
  };
}

beforeEach(() => {
  calls = [];
  reply = OK_REPLY;
  resetSpeechVoiceCacheForTests();
  vi.stubEnv('ELEVENLABS_BASE_URL', 'https://elevenlabs.test');
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, key: new Headers(init?.headers).get('xi-api-key') });
    if (reply === 'network') throw new TypeError('fetch failed');
    if (reply === 'timeout') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    if (reply === 'hang') {
      return await new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        const fail = () => reject(signal?.reason ?? new DOMException('aborted', 'AbortError'));
        // Like the real fetch: an already-aborted signal rejects at once.
        if (signal?.aborted) { fail(); return; }
        signal?.addEventListener('abort', fail);
      });
    }
    return new Response(reply.body ?? '', { status: reply.status, headers: { 'content-type': 'application/json' } });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('ADR 1212 P-A1 — ElevenLabs arm', () => {
  it('200 with the requested voice → verified, key sent as xi-api-key to /v1/voices/{id}', async () => {
    const v = await verifySpeechVoice(scope(), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF });
    expect(v).toEqual({ status: 'verified', voice: { id: VOICE, name: 'Rachel', category: 'premade' } });
    expect(calls).toEqual([{ url: `https://elevenlabs.test/v1/voices/${VOICE}`, key: KEY }]);
  });

  it('404 → not_found', async () => {
    reply = { status: 404, body: '{"detail":"Not Found"}' };
    expect(await verifySpeechVoice(scope(), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF })).toEqual({ status: 'not_found' });
  });

  it('400 with detail.status voice_not_found → not_found; any other 400 → unverifiable', () => {
    expect(classifyElevenLabsVoiceResponse(400, '{"detail":{"status":"voice_not_found","message":"x"}}', VOICE)).toEqual({ status: 'not_found' });
    expect(classifyElevenLabsVoiceResponse(400, '{"detail":{"status":"invalid_uid"}}', VOICE)).toEqual({ status: 'unverifiable', reason: 'upstream_error' });
  });

  it('403 is key_lacks_scope (a scoped key proves nothing about the voice)', async () => {
    reply = { status: 403, body: '{"detail":{"status":"missing_permissions"}}' };
    expect(await verifySpeechVoice(scope(), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF }))
      .toEqual({ status: 'unverifiable', reason: 'key_lacks_scope' });
  });

  it('no failure is ever not_found and never verified', () => {
    const cases: Array<[number, string | null, string]> = [
      [401, '{}', 'key_invalid'], [403, '{}', 'key_lacks_scope'], [429, '{}', 'rate_limited'],
      [422, '{"detail":[{"msg":"bad"}]}', 'upstream_error'], [500, 'oops', 'upstream_error'],
      [502, '', 'upstream_error'], [503, null, 'upstream_error'], [302, '', 'upstream_error'],
    ];
    for (const [status, body, reason] of cases) {
      expect(classifyElevenLabsVoiceResponse(status, body, VOICE), `status ${status}`).toEqual({ status: 'unverifiable', reason });
    }
  });

  it('a 200 that cannot be read, or names another voice, is unverifiable — never verified', () => {
    expect(classifyElevenLabsVoiceResponse(200, 'not json', VOICE)).toEqual({ status: 'unverifiable', reason: 'upstream_error' });
    expect(classifyElevenLabsVoiceResponse(200, null, VOICE)).toEqual({ status: 'unverifiable', reason: 'upstream_error' });
    expect(classifyElevenLabsVoiceResponse(200, '{"voice_id":"someone-else"}', VOICE)).toEqual({ status: 'unverifiable', reason: 'upstream_error' });
    expect(classifyElevenLabsVoiceResponse(200, '{}', VOICE)).toEqual({ status: 'unverifiable', reason: 'upstream_error' });
  });

  it('network error → upstream_error; timeout → timeout; a real hang is cut at timeoutMs', async () => {
    reply = 'network';
    expect(await verifySpeechVoice(scope(), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF })).toEqual({ status: 'unverifiable', reason: 'upstream_error' });
    reply = 'timeout';
    expect(await verifySpeechVoice(scope(), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF })).toEqual({ status: 'unverifiable', reason: 'timeout' });
    reply = 'hang';
    expect(await verifySpeechVoice(scope(), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF }, { timeoutMs: 30 })).toEqual({ status: 'unverifiable', reason: 'timeout' });
  });

  it('a caller abort is a timeout-class unverifiable, not a not_found', async () => {
    reply = 'hang';
    const ac = new AbortController();
    const p = verifySpeechVoice(scope(), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF }, { signal: ac.signal });
    ac.abort();
    expect(await p).toEqual({ status: 'unverifiable', reason: 'timeout' });
  });

  it('refuses an unsafe voice id before any fetch', async () => {
    for (const bad of ['', 'a/b', 'a?b', 'a#b', 'a b', 'a\tb', '%2e%2e', '..', '.', 'x'.repeat(129)]) {
      await expect(verifySpeechVoice(scope(), { provider: 'elevenlabs', voiceId: bad, credentialRef: REF }), JSON.stringify(bad))
        .rejects.toMatchObject({ code: 'invalid_request' });
    }
    expect(calls).toHaveLength(0);
  });

  it('a missing key is a typed byok_required, listing ref names only — and no fetch', async () => {
    const err = await verifySpeechVoice(scope({ 'openai:main': 'sk-test-openai-value' }), { provider: 'elevenlabs', voiceId: VOICE })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiProviderError);
    expect((err as AiProviderError).code).toBe('byok_required');
    expect(JSON.stringify(err) + (err as Error).message).not.toContain('sk-test-openai-value');
    expect(calls).toHaveLength(0);
  });

  it('an explicit ref named for another vendor is refused before any fetch', async () => {
    const err = await verifySpeechVoice(scope({ 'google:main': 'g-test' }), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: 'google:main' })
      .catch((e: unknown) => e);
    expect((err as AiProviderError).code).toBe('byok_required_but_unresolved');
    expect((err as AiProviderError).details).toMatchObject({ reason: 'explicit_ref_wrong_provider' });
    expect(calls).toHaveLength(0);
  });

  it('a policy-disabled provider cannot be probed', async () => {
    const s: AdapterScope = { ...scope(), policyResolver: { resolveForRun: async () => [{ provider: 'elevenlabs', mode: 'disabled' as const }] } };
    await expect(verifySpeechVoice(s, { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF })).rejects.toMatchObject({ code: 'provider_policy_denied' });
    expect(calls).toHaveLength(0);
  });

  it('a managed ref is refused, never resolved to a platform key', async () => {
    await expect(verifySpeechVoice(scope(), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: 'managed:free' })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(calls).toHaveLength(0);
  });

  it('the key never appears in a log line', async () => {
    const lines: string[] = [];
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(console, 'info')]
      .map((s) => s.mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); }));
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; });
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; });
    try {
      for (const r of [{ status: 401 }, { status: 500, body: 'boom' }, 'network', 'timeout'] as Reply[]) {
        reply = r;
        await verifySpeechVoice(scope(), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF });
      }
    } finally {
      for (const s of spies) s.mockRestore();
      writeSpy.mockRestore(); errSpy.mockRestore();
    }
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain(KEY);
    expect(lines.join('\n')).not.toContain(VOICE);
  });
});

describe('ADR 1212 P-A1 — cache', () => {
  it('verified is cached (one fetch for two checks); a different tenant is not served it', async () => {
    await verifySpeechVoice(scope(), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF });
    await verifySpeechVoice(scope(), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF });
    expect(calls).toHaveLength(1);
    await verifySpeechVoice(scope(undefined, 'org:other'), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF });
    expect(calls).toHaveLength(2);
  });

  it('not_found expires after 60 s; verified after 10 min', async () => {
    let t = 1_000_000;
    reply = { status: 404 };
    await verifySpeechVoice(scope(), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF }, { now: () => t });
    t += 59_000;
    await verifySpeechVoice(scope(), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF }, { now: () => t });
    expect(calls).toHaveLength(1);
    t += 2_000;
    await verifySpeechVoice(scope(), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF }, { now: () => t });
    expect(calls).toHaveLength(2);
  });

  it('unverifiable is never cached', async () => {
    for (const r of [{ status: 401 }, { status: 403 }, { status: 429 }, { status: 503 }, 'network', 'timeout'] as Reply[]) {
      reply = r;
      const before = calls.length;
      await verifySpeechVoice(scope(), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF });
      await verifySpeechVoice(scope(), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF });
      expect(calls.length - before, JSON.stringify(r)).toBe(2);
    }
  });

  it('a cached answer never skips authorization', async () => {
    await verifySpeechVoice(scope(), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF });
    // Same tenant, the ref is gone from this caller's secrets: refused, not served from cache.
    await expect(verifySpeechVoice(scope({}), { provider: 'elevenlabs', voiceId: VOICE, credentialRef: REF })).rejects.toMatchObject({ code: 'byok_required_but_unresolved' });
  });
});

describe('ADR 1212 P-A1 — closed-set and other arms', () => {
  it('openai / google / minimax answer from the resolver sets, with no network and no key', async () => {
    const s = scope({});
    expect(await verifySpeechVoice(s, { provider: 'openai', voiceId: 'alloy' })).toEqual({ status: 'verified', voice: { id: 'alloy' } });
    expect(await verifySpeechVoice(s, { provider: 'openai', voiceId: 'Rachel' })).toEqual({ status: 'not_found' });
    expect(await verifySpeechVoice(s, { provider: 'google', voiceId: 'Kore' })).toEqual({ status: 'verified', voice: { id: 'Kore' } });
    expect(await verifySpeechVoice(s, { provider: 'minimax', voiceId: 'host:narrator' })).toEqual({ status: 'not_found' });
    expect(calls).toHaveLength(0);
  });

  it('an unrouted provider is speech_synthesis_unsupported (higgsfield is not wired)', async () => {
    await expect(verifySpeechVoice(scope(), { provider: 'higgsfield', voiceId: 'v1' })).rejects.toMatchObject({ code: 'speech_synthesis_unsupported' });
    await expect(verifySpeechVoice(scope(), { provider: 'anthropic', voiceId: 'v1' })).rejects.toMatchObject({ code: 'speech_synthesis_unsupported' });
  });

  it('mock is verified only under the test seam', async () => {
    vi.stubEnv('OPENWOP_MOCK_PROVIDER_ENABLED', 'false');
    await expect(verifySpeechVoice(scope(), { provider: 'mock', voiceId: 'v1' })).rejects.toMatchObject({ code: 'speech_synthesis_unsupported' });
    vi.stubEnv('OPENWOP_MOCK_PROVIDER_ENABLED', 'true');
    expect(await verifySpeechVoice(scope(), { provider: 'mock', voiceId: 'v1' })).toEqual({ status: 'verified', voice: { id: 'v1' } });
  });
});
