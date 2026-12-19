/**
 * ADR 1212 P-A2 — `GET /host/openwop-app/speech/voices/verify`, the voice
 * lookup as a host-extension preflight (outside runs).
 *
 * The route is mounted on a bare express app with a stub principal middleware,
 * and the BYOK store is a per-tenant in-memory map (`vi.mock` of
 * `byok/secretResolver`), so what is pinned is the route's own authorization:
 *  - an anonymous principal is refused 401 before anything is read;
 *  - a ref another tenant holds is not this caller's (refused, no fetch);
 *  - a ref named for another vendor is refused BEFORE its value is read;
 *  - a reserved ref (`connection:`) is refused by the user-named-ref door;
 *  - no ref at all → `byok_required`, whose body names refs only, never values;
 *  - the happy path returns exactly the verifier's verdict.
 *
 * Sabotage witnesses (run 2026-12-03; each reddened the named cases, then was
 * restored):
 *  - drop `signedIn` from the route → "anonymous is refused" goes red;
 *  - read the explicit ref before the `explicitRefNamesOtherProvider` check in
 *    `lookupSecrets` → "a ref named for another vendor is never read" goes red.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'node:http';

const store = new Map<string, Map<string, string>>();
const reads: Array<{ tenantId: string | undefined; ref: string }> = [];

vi.mock('../src/byok/secretResolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/byok/secretResolver.js')>();
  return {
    ...actual,
    resolveSecret: async (ref: string, scope?: { tenantId?: string }) => {
      reads.push({ tenantId: scope?.tenantId, ref });
      return store.get(scope?.tenantId ?? '')?.get(ref) ?? null;
    },
    listSecretRefs: async (scope?: { tenantId?: string }) => [...(store.get(scope?.tenantId ?? '')?.keys() ?? [])],
  };
});

const { registerSpeechRoutes, SPEECH_VOICE_VERIFY_PATH } = await import('../src/routes/speech.js');
const { resetSpeechVoiceCacheForTests } = await import('../src/providers/speechVoices.js');

const KEY = 'test-only-elevenlabs-key-not-real';
const OTHER_KEY = 'test-only-google-key-not-real';
const VOICE = '21m00Tcm4TlvDq8ikWAM';

let server: Server;
let base = '';
const realFetch = globalThis.fetch;
let upstream: Array<{ url: string; key: string | null }> = [];

beforeAll(async () => {
  const app = express();
  // Stub principal: `x-test-tenant` signs in as that tenant; `x-test-anon` is an anon session.
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (req.header('x-test-anon') === '1') {
      req.anonymousPrincipal = true;
      req.tenantId = 'anon:visitor';
    } else {
      const t = req.header('x-test-tenant');
      if (t) { req.tenantId = t; req.principal = { principalId: `user:${t}`, tenants: [t], token: 'test-token' }; }
    }
    next();
  });
  registerSpeechRoutes(app, { hostSuite: { providerPolicyResolver: { resolveForRun: async () => [] } } as never });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  const a = server.address();
  base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
});
afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });

beforeEach(() => {
  store.clear();
  reads.length = 0;
  upstream = [];
  resetSpeechVoiceCacheForTests();
  vi.stubEnv('ELEVENLABS_BASE_URL', 'https://elevenlabs.test');
  // Only the upstream ElevenLabs call is stubbed; the test's own requests to the
  // local server go through the real fetch.
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = String(input instanceof globalThis.Request ? input.url : input);
    if (url.startsWith(base)) return realFetch(input, init);
    upstream.push({ url, key: new Headers(init?.headers).get('xi-api-key') });
    return new Response(JSON.stringify({ voice_id: VOICE, name: 'Rachel', category: 'premade' }), { status: 200 });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

function put(tenantId: string, ref: string, value: string): void {
  if (!store.has(tenantId)) store.set(tenantId, new Map());
  store.get(tenantId)!.set(ref, value);
}

async function verify(query: Record<string, string>, headers: Record<string, string>): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  const res = await realFetch(`${base}${SPEECH_VOICE_VERIFY_PATH}?${new URLSearchParams(query).toString()}`, { headers });
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text) as Record<string, unknown>, text };
}

describe('ADR 1212 P-A2 — the voice verify route', () => {
  it('a signed-in caller with their own ElevenLabs ref gets the verifier verdict', async () => {
    put('org:a', 'elevenlabs:main', KEY);
    const r = await verify({ provider: 'elevenlabs', voiceId: VOICE, credentialRef: 'elevenlabs:main' }, { 'x-test-tenant': 'org:a' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'verified', voice: { id: VOICE, name: 'Rachel', category: 'premade' } });
    expect(upstream).toEqual([{ url: `https://elevenlabs.test/v1/voices/${VOICE}`, key: KEY }]);
  });

  it('with no ref named, the ladder picks the caller\'s own elevenlabs ref', async () => {
    put('org:a', 'elevenlabs:main', KEY);
    const r = await verify({ provider: 'elevenlabs', voiceId: VOICE }, { 'x-test-tenant': 'org:a' });
    expect(r.status).toBe(200);
    expect(r.body['status']).toBe('verified');
  });

  it('anonymous is refused 401, and nothing is read', async () => {
    const r = await verify({ provider: 'elevenlabs', voiceId: VOICE, credentialRef: 'elevenlabs:main' }, { 'x-test-anon': '1' });
    expect(r.status).toBe(401);
    expect((r.body['details'] as { reason?: string }).reason).toBe('anonymous_principal_refused');
    expect(reads).toHaveLength(0);
    expect(upstream).toHaveLength(0);
  });

  it('a ref another tenant holds is not this caller\'s: refused, no fetch', async () => {
    put('org:a', 'elevenlabs:main', KEY);
    const r = await verify({ provider: 'elevenlabs', voiceId: VOICE, credentialRef: 'elevenlabs:main' }, { 'x-test-tenant': 'org:b' });
    expect(r.status).toBe(400);
    expect(r.body['error']).toBe('byok_required_but_unresolved');
    expect(reads.every((x) => x.tenantId === 'org:b')).toBe(true);
    expect(r.text).not.toContain(KEY);
    expect(upstream).toHaveLength(0);
  });

  it('a ref named for another vendor is never read, and is refused by name', async () => {
    put('org:a', 'google:main', OTHER_KEY);
    const r = await verify({ provider: 'elevenlabs', voiceId: VOICE, credentialRef: 'google:main' }, { 'x-test-tenant': 'org:a' });
    expect(r.status).toBe(400);
    expect(r.body['error']).toBe('byok_required_but_unresolved');
    expect((r.body['details'] as { reason?: string }).reason).toBe('explicit_ref_wrong_provider');
    expect(reads.map((x) => x.ref)).not.toContain('google:main');
    expect(r.text).not.toContain(OTHER_KEY);
    expect(upstream).toHaveLength(0);
  });

  it('a reserved ref is refused by the user-named-ref door', async () => {
    put('org:a', 'connection:elevenlabs', KEY);
    const r = await verify({ provider: 'elevenlabs', voiceId: VOICE, credentialRef: 'connection:elevenlabs' }, { 'x-test-tenant': 'org:a' });
    expect(r.status).toBe(403);
    expect(r.body['error']).toBe('credential_ref_reserved');
    expect(upstream).toHaveLength(0);
  });

  it('no key at all → byok_required, naming refs only, never values', async () => {
    put('org:a', 'openai:main', OTHER_KEY);
    const r = await verify({ provider: 'elevenlabs', voiceId: VOICE }, { 'x-test-tenant': 'org:a' });
    expect(r.status).toBe(400);
    expect(r.body['error']).toBe('byok_required');
    expect(r.text).not.toContain(OTHER_KEY);
    expect(upstream).toHaveLength(0);
  });

  it('missing provider / voiceId and an unsafe voice id are 400 invalid_request before any read', async () => {
    put('org:a', 'elevenlabs:main', KEY);
    const queries: Array<Record<string, string>> = [{ voiceId: VOICE }, { provider: 'elevenlabs' }, { provider: 'elevenlabs', voiceId: '../v1', credentialRef: 'elevenlabs:main' }];
    for (const q of queries) {
      const r = await verify(q, { 'x-test-tenant': 'org:a' });
      expect(r.status, JSON.stringify(q)).toBe(400);
      expect(r.body['error']).toBe('invalid_request');
    }
    expect(upstream).toHaveLength(0);
  });
});
