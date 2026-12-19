/**
 * ADR 1212 P-A3 — the speech-provider descriptors are the ONE list.
 *
 *  - every descriptor id is a dispatch arm of `callSpeechSynthesizer`, and every
 *    arm is a descriptor (read from the source: the arms are a ternary chain, a
 *    MiniMax default, and the mock branch);
 *  - `SPEECH_PROVIDERS` / `MANAGED_SPEECH_PROVIDERS` are DERIVED from the
 *    descriptors, not re-typed;
 *  - every BYOK speech provider is a credential provider (the ref ladder can
 *    attribute `elevenlabs:main` to ElevenLabs);
 *  - `GET /host/openwop-app/speech/providers` serves the descriptors, and the
 *    test-only mock only under the test seam.
 *
 * Sabotage witnesses (run 2026-12-03; each reddened the named case, then was
 * restored):
 *  - add `{ id: 'higgsfield', … }` to the descriptors with no dispatch arm →
 *    "descriptor ids = dispatch arms" goes red;
 *  - re-type `SPEECH_PROVIDERS` as a literal list → "derived, not re-typed" goes red;
 *  - serve the mock unconditionally → "mock only under the test seam" goes red.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import type { Server } from 'node:http';
import { CREDENTIAL_PROVIDERS } from '../src/aiProviders/aiProvidersHost.js';
import { MANAGED_SPEECH_PROVIDER_IDS, SPEECH_PROVIDER_DESCRIPTORS, SPEECH_PROVIDER_IDS } from '../src/providers/speechProviders.js';
import { registerSpeechProviderRoutes, SPEECH_PROVIDERS_PATH } from '../src/routes/speechProviders.js';

const HOST_SRC = readFileSync(join(__dirname, '..', 'src', 'aiProviders', 'aiProvidersHost.ts'), 'utf8');

/** The body of `callSpeechSynthesizer`, up to the next top-level function. */
function synthesizerBody(): string {
  const start = HOST_SRC.indexOf('async function callSpeechSynthesizer(');
  expect(start, 'callSpeechSynthesizer found').toBeGreaterThan(0);
  const end = HOST_SRC.indexOf('\n}\n', start);
  return HOST_SRC.slice(start, end);
}

describe('ADR 1212 P-A3 — one speech-provider list', () => {
  it('descriptor ids = the dispatch arms of callSpeechSynthesizer', () => {
    const body = synthesizerBody();
    const chain = body.slice(body.indexOf('const dispatchFor ='), body.indexOf(';', body.indexOf('const dispatchFor =')));
    const arms = new Set([...chain.matchAll(/provider === '([a-z0-9-]+)'/g)].map((m) => m[1]));
    // The chain's final `: dispatchSpeechMiniMax` is the MiniMax arm.
    expect(chain).toMatch(/:\s*dispatchSpeechMiniMax\s*$/);
    arms.add('minimax');
    // The conformance mock is its own branch above the chain.
    expect(body).toMatch(/provider === 'mock' && mockProviderEnabled\(\)/);
    arms.add('mock');
    expect([...arms].sort()).toEqual([...SPEECH_PROVIDER_IDS].sort());
  });

  it('SPEECH_PROVIDERS and MANAGED_SPEECH_PROVIDERS are derived, not re-typed', () => {
    expect(HOST_SRC).toMatch(/const SPEECH_PROVIDERS: readonly string\[\] = SPEECH_PROVIDER_IDS;/);
    expect(HOST_SRC).toMatch(/const MANAGED_SPEECH_PROVIDERS: readonly string\[\] = MANAGED_SPEECH_PROVIDER_IDS;/);
    expect(MANAGED_SPEECH_PROVIDER_IDS).toEqual(['minimax', 'mock']);
  });

  it('every BYOK speech provider is a credential provider; the mock is not', () => {
    for (const d of SPEECH_PROVIDER_DESCRIPTORS.filter((x) => x.byok)) expect(CREDENTIAL_PROVIDERS, d.id).toContain(d.id);
    expect(CREDENTIAL_PROVIDERS).not.toContain('mock');
  });

  it('ids are unique and every BYOK provider names where to get a key', () => {
    expect(new Set(SPEECH_PROVIDER_IDS).size).toBe(SPEECH_PROVIDER_IDS.length);
    for (const d of SPEECH_PROVIDER_DESCRIPTORS.filter((x) => x.byok)) expect(d.apiKeyConsoleUrl, d.id).toMatch(/^https:\/\//);
  });
});

describe('ADR 1212 P-A3 — GET /host/openwop-app/speech/providers', () => {
  let server: Server;
  let base = '';
  beforeAll(async () => {
    const app = express();
    registerSpeechProviderRoutes(app);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', r));
    const a = server.address();
    base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
  });
  afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });
  afterEach(() => { vi.unstubAllEnvs(); });

  async function ids(): Promise<string[]> {
    const res = await fetch(`${base}${SPEECH_PROVIDERS_PATH}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { providers: Array<{ id: string }> };
    return body.providers.map((p) => p.id);
  }

  it('serves the descriptors; the mock only under the test seam', async () => {
    vi.stubEnv('OPENWOP_MOCK_PROVIDER_ENABLED', 'false');
    expect(await ids()).toEqual(['minimax', 'openai', 'google', 'elevenlabs']);
    vi.stubEnv('OPENWOP_MOCK_PROVIDER_ENABLED', 'true');
    expect(await ids()).toContain('mock');
  });
});
