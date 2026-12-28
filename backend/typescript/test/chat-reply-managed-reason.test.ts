/**
 * A chat turn the managed free tier refuses carries the machine-readable cause as
 * `details.reason` (the field the chat keys its error card on — the tool-turn path's
 * ADR 0482 convention), instead of a bare `internal_error`.
 *
 * Found on prod 2026-10-08 right after the anon-chat fix (#4579): with
 * OPENWOP_MANAGED_ANON_SIGNIN_REQUIRED=true an anonymous turn failed "Sign in to use
 * the free tier" but reached the SPA as `internal_error` with no reason, so the card
 * said "Something went wrong" and offered no Sign in button.
 *
 * `aiProvidersHost` folds the managed code into a canonical AiProviderError code and
 * keeps the original in `details.managedCode`, while the chat reply path sees the RAW
 * ManagedProviderError (MEASURED). The first draft read only one shape; the HTTP legs
 * below are what caught it — the unit legs alone passed.
 *
 * Tracker TST-CEC-6. Red when (w67g3, witnessed): the exchange drops `reason`
 * from the thrown details; `managedTierReason` stops reading a raw
 * ManagedProviderError's code; it reads a folded error's `code` instead of
 * `details.managedCode`.
 * Ceilings: `anonTurn` polls for the gate interrupt (no hook to await); the
 * `managed_unavailable` leg relies on the test environment holding no managed
 * provider key, which `resolveProviderKey` reads from the host secret store —
 * the asserted message ("Free tier …") shows which refusal was reached.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { createApp } from '../src/index.js';
import { projectBoundId } from '../src/host/boundIdProjection.js';
import { failedTurnReason, managedTierReason } from '../src/host/conversationExchange.js';
import { AiProviderError } from '../src/aiProviders/aiProvidersHost.js';
import { ManagedProviderError, _clearManagedCacheForTests, bootstrapManagedProvider, configureManagedProvider } from '../src/providers/managedProvider.js';
import { getAgentRegistry } from '../src/executor/agentRegistry.js';
import { setSecret } from '../src/byok/secretResolver.js';
import { resetCachedMasterKey } from '../src/byok/encryption.js';
import type { Storage } from '../src/storage/storage.js';

describe('failedTurnReason (unit)', () => {
  it('passes a provider failure through on the user\'s own key, and as an outage of the free tier behind it', () => {
    for (const code of ['provider_rate_limited', 'provider_unavailable', 'provider_timed_out']) {
      expect(failedTurnReason(code, false)).toBe(code);
      expect(failedTurnReason(code, true)).toBe('managed_unavailable');
    }
    expect(failedTurnReason('daily_limit_reached', true)).toBe('daily_limit_reached');
    expect([failedTurnReason('invalid_request', false), failedTurnReason('provider_auth_failed', false), failedTurnReason(undefined, false)]).toEqual([undefined, undefined, undefined]);
  });
});

describe('managedTierReason (unit)', () => {
  it('reads the managed code from details.managedCode, never the folded err.code', () => {
    expect(managedTierReason(new AiProviderError('byok_required', 'Sign in to use the free tier.', { managedCode: 'sign_in_required' }))).toBe('sign_in_required');
    expect(managedTierReason(new AiProviderError('provider_rate_limited', 'Daily limit', { managedCode: 'daily_limit_reached' }))).toBe('daily_limit_reached');
    expect(managedTierReason(new AiProviderError('provider_unavailable', 'Free tier unavailable', { managedCode: 'managed_unavailable' }))).toBe('managed_unavailable');
  });
  it('also reads a RAW ManagedProviderError (what the chat reply path actually throws)', () => {
    expect(managedTierReason(new ManagedProviderError('sign_in_required', 'Sign in to use the free tier.'))).toBe('sign_in_required');
  });
  it('is undefined for a refused request and for a tier not offered here: the message says what to do, and it is no outage', () => {
    expect(managedTierReason(new ManagedProviderError('managed_request_refused', 'x', { reason: 'attachment' }))).toBeUndefined();
    expect(managedTierReason(new ManagedProviderError('managed_not_offered', 'x'))).toBeUndefined();
    expect(managedTierReason(new ManagedProviderError('managed_unavailable', 'x', { reason: 'timeout' }))).toBe('managed_unavailable');
  });
  it('is undefined for anything else', () => {
    expect(managedTierReason(new AiProviderError('provider_rate_limited', 'minimax 429'))).toBeUndefined();
    expect(managedTierReason(Object.assign(new Error('x'), { code: 'sign_in_required' }))).toBeUndefined();
    expect(managedTierReason(null)).toBeUndefined();
  });
});

let server: http.Server;
let base = '';
let storage: Storage;
const saved = { cookies: process.env.OPENWOP_AUTH_DISABLE_COOKIES, signin: process.env.OPENWOP_MANAGED_ANON_SIGNIN_REQUIRED };

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  server = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 120_000);
afterAll(async () => {
  if (saved.cookies === undefined) delete process.env.OPENWOP_AUTH_DISABLE_COOKIES; else process.env.OPENWOP_AUTH_DISABLE_COOKIES = saved.cookies;
  if (saved.signin === undefined) delete process.env.OPENWOP_MANAGED_ANON_SIGNIN_REQUIRED; else process.env.OPENWOP_MANAGED_ANON_SIGNIN_REQUIRED = saved.signin;
  await new Promise<void>((r) => server.close(() => r()));
});

/** The SPA's anonymous chat turn (see anon-chat-owner-resolve.test.ts); returns the turn's status + body. */
interface TurnError { error?: string; message?: string; details?: { reason?: string } }
async function anonTurn(to?: string, ownKey?: { provider: string; model: string; credentialRef: string }): Promise<{ status: number; body: TurnError; runId: string }> {
  const me = await fetch(`${base}/host/openwop-app/users/me`);
  const cookie = (me.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const v2 = { cookie, 'OpenWOP-Version': '2', 'content-type': 'application/json', accept: 'application/json' };
  const sess = await fetch(`${base}/host/openwop-app/chat/sessions`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ title: 't' }) });
  const { sessionId } = (await sess.json()) as { sessionId: string };
  const run = await fetch(`${base}/runs`, { method: 'POST', headers: v2, body: JSON.stringify({ workflowId: 'openwop-app.conversation', inputs: ownKey ?? {}, metadata: { chatSessionId: sessionId } }) });
  const bound = ((await run.json()) as { runId: string }).runId;
  const bare = bound.slice(bound.lastIndexOf('/') + 1);
  if (ownKey) await setSecret(ownKey.credentialRef, 'sk-own-key', { tenantId: (await storage.getRun(bare))!.tenantId });
  for (let i = 0; i < 100; i++) {
    const l = await fetch(`${base}/host/openwop-app/runs/${encodeURIComponent(bare)}/interrupts`, { headers: { cookie } });
    const b = (await l.json()) as { interrupts?: Array<{ nodeId: string }> } | Array<{ nodeId: string }>;
    if ((Array.isArray(b) ? b : (b.interrupts ?? [])).some((x) => x.nodeId === 'gate')) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const res = await fetch(`${base}/runs/${projectBoundId(bound)}/interrupts/gate`, { method: 'POST', headers: v2, body: JSON.stringify({ resumeValue: { operation: 'exchange', turn: { content: 'hello', ...(to ? { to } : {}) } } }) });
  return { status: res.status, body: (await res.json()) as TurnError, runId: bare };
}

describe('the chat turn carries the managed refusal as details.reason (HTTP, real managed path)', () => {
  it('sign-in required for anonymous visitors → details.reason sign_in_required', async () => {
    process.env.OPENWOP_MANAGED_ANON_SIGNIN_REQUIRED = 'true';
    const r = await anonTurn();
    expect(r.body.details?.reason, JSON.stringify(r.body)).toBe('sign_in_required');
    expect(r.status).toBe(502);
    expect(r.body.error).toBe('internal_error');
    expect(r.body.message).toContain('Sign in to use the free tier.');
  });

  it('no free tier configured → details.reason managed_unavailable', async () => {
    process.env.OPENWOP_MANAGED_ANON_SIGNIN_REQUIRED = 'false';
    const r = await anonTurn();
    expect(r.body.details?.reason, JSON.stringify(r.body)).toBe('managed_unavailable');
    expect(r.status).toBe(502);
    expect(r.body.error).toBe('internal_error');
    expect(r.body.message).toContain('Free tier');
  });

  it('its provider answers 503 → the reply and the run event name only the free tier', async () => {
    vi.stubEnv('OPENWOP_MANAGED_ANON_SIGNIN_REQUIRED', 'false');
    vi.stubEnv('OPENWOP_BYOK_ENCRYPTION_KEY', 'a'.repeat(64));
    vi.stubEnv('MINIMAX_API_KEY', 'sk-reason');
    vi.stubEnv('OPENWOP_PROVIDER_429_RETRY_MS', '1');
    resetCachedMasterKey();
    _clearManagedCacheForTests();
    await bootstrapManagedProvider();
    const real = globalThis.fetch;
    let upstream = 0;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).startsWith(base)) return real(input, init);
      upstream++;
      return new Response('MiniMax-M3 is overloaded', { status: 503 });
    });
    const named = /minimax|overloaded/i;
    try {
      const reply = await anonTurn();
      expect(reply.body.message, JSON.stringify(reply.body)).toContain('The free tier could not answer right now.');
      expect(reply.body.details?.reason).toBe('managed_unavailable');
      expect(JSON.stringify(reply.body)).not.toMatch(named);
      expect(upstream, 'the provider was really called').toBeGreaterThan(0);

      vi.stubEnv('OPENWOP_CONVERSATION_EXCHANGE_ASYNC', 'true');
      const { runId } = await anonTurn();
      const failed = await vi.waitFor(async () => {
        const ev = (await storage.listEvents(runId)).find((e) => e.type === 'openwop-app.ai.message-error');
        expect(ev).toBeDefined();
        return ev;
      }, { timeout: 5000, interval: 25 });
      expect(failed?.payload).toMatchObject({ reason: 'managed_unavailable', message: expect.stringContaining('The free tier could not answer right now.') });
      expect(JSON.stringify(failed)).not.toMatch(named);
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
      resetCachedMasterKey();
      _clearManagedCacheForTests();
    }
  });

  describe.each([
    ['plain reply', undefined, 'Conversation reply failed: '],
    ['tool loop', 'test.managed-reason-answerer', 'Agent tool turn failed: '],
  ] as const)('%s', (_lane, to, prefix) => {
    const real = globalThis.fetch; // before any spy: one test sends two turns
    let upstream = 0;
    /** The failure as the run event the chat's card is drawn from. */
    const failedTurn = async (status: number, ownKey?: Parameters<typeof anonTurn>[1]): Promise<Record<string, unknown>> => {
      upstream = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (String(input).startsWith(base)) return real(input, init);
        upstream++;
        return new Response('MiniMax-M3 says no', { status, headers: { 'retry-after': '0' } });
      });
      const { runId } = await anonTurn(to, ownKey);
      return vi.waitFor(async () => {
        const ev = (await storage.listEvents(runId)).find((e) => e.type === 'openwop-app.ai.message-error');
        expect(ev).toBeDefined();
        return ev!.payload as Record<string, unknown>;
      }, { timeout: 5000, interval: 25 });
    };

    beforeEach(async () => {
      getAgentRegistry().register({
        agentId: 'test.managed-reason-answerer', persona: 'Answerer', modelClass: 'chat',
        systemPrompt: 'You answer.', toolAllowlist: [], packName: 'core.openwop.test', packVersion: '0',
      });
      vi.stubEnv('OPENWOP_CONVERSATION_EXCHANGE_ASYNC', 'true');
      vi.stubEnv('OPENWOP_MANAGED_ANON_SIGNIN_REQUIRED', 'false');
      vi.stubEnv('OPENWOP_BYOK_ENCRYPTION_KEY', 'a'.repeat(64));
      vi.stubEnv('MINIMAX_API_KEY', 'sk-reason');
      vi.stubEnv('OPENWOP_PROVIDER_429_RETRY_MS', '1');
      resetCachedMasterKey();
      _clearManagedCacheForTests();
      await bootstrapManagedProvider();
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      resetCachedMasterKey();
      _clearManagedCacheForTests();
    });

    it('a refused request says its own sentence, with no outage reason', async () => {
      const failed = await failedTurn(400);
      expect(failed.message).toContain(`${prefix}The free tier could not take this request. Try a shorter message, or add your own API key.`);
      expect(failed).not.toHaveProperty('reason');
      expect(upstream, 'sent once').toBe(1);
    });

    it('a free tier not configured here says so, with no outage reason', async () => {
      configureManagedProvider({ storage: undefined as never, dataDir: tmpdir() });
      try {
        const failed = await failedTurn(200);
        expect(failed.message).toBe(`${prefix}Free tier not configured on this server.`);
        expect(failed).not.toHaveProperty('reason');
        expect(upstream).toBe(0);
      } finally {
        configureManagedProvider({ storage, dataDir: tmpdir() });
      }
    });

    it('a call refused before it was made is not listed as called; one that was made is named in the text, on the tool lane', async () => {
      vi.stubEnv('OPENWOP_MANAGED_ANON_SIGNIN_REQUIRED', 'true');
      const refused = await failedTurn(503);
      expect(refused).toMatchObject({ reason: 'sign_in_required', message: `${prefix}Sign in to use the free tier.` });
      expect(refused).not.toHaveProperty('modelsCalled');
      expect(upstream).toBe(0);

      vi.stubEnv('OPENWOP_MANAGED_ANON_SIGNIN_REQUIRED', 'false');
      const made = await failedTurn(503);
      expect(made.reason).toBe('managed_unavailable');
      // The tool lane's text names the tier. Neither lane lists it as a model called:
      // its model is not exposed.
      expect(made.message).toBe(`${prefix}The free tier could not answer right now. Try again in a minute, or add your own API key.${to ? ' (openwop-free/openwop-free)' : ''}`);
      expect(made).not.toHaveProperty('modelsCalled');
      expect(upstream).toBeGreaterThan(0);
    });

    // Issue 7729 — three chats on one shared key all said "Something went wrong".
    it('a rate limit names its cause: the user\'s own key, or the free tier behind it', async () => {
      const own = await failedTurn(429, { provider: 'openai', model: 'gpt-5.4-mini', credentialRef: 'byok:openai' });
      expect(upstream, 'the provider was really called').toBeGreaterThan(0);
      if (to) expect(own.reason, JSON.stringify(own)).toBe('provider_rate_limited');
      // The plain lane keeps the provider's own marker, which the card already reads.
      else expect(own.message).toContain('openai_429:');
      vi.restoreAllMocks();
      expect((await failedTurn(429)).reason).toBe('managed_unavailable');
    });
  });
});
