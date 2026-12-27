/**
 * managedProvider — server-held key, sign-in gating, per-tenant daily
 * token cap. The underlying provider stays hidden behind the user-
 * facing id ('openwop-free').
 *
 * Covers:
 *   1. Bootstrap reads MINIMAX_API_KEY → encrypts → writes to byok_secrets.
 *   2. Bootstrap is idempotent (same env value = no re-write).
 *   3. Bootstrap rotates when env value changes.
 *   4. Anonymous tenants (`anon:*`) get `sign_in_required` when the wall is
 *      on (OPENWOP_MANAGED_ANON_SIGNIN_REQUIRED=true / posture `auth`); the
 *      default demo posture lets them through (mocked transport).
 *   5. Daily cap enforced once a tenant reaches OPENWOP_MANAGED_DAILY_TOKEN_CAP.
 *   5b. Global ceiling (OPENWOP_MANAGED_GLOBAL_DAILY_TOKEN_CAP) refuses a
 *       FRESH tenant once cross-tenant usage hits the cap; off when unset.
 *   6. Missing managed key → `managed_unavailable`.
 *   7. Happy path: signed-in tenant under cap → dispatch succeeds and
 *      usage is incremented. Result uses USER-FACING provider/model ids
 *      (underlying `minimax` / `MiniMax-M2` MUST NOT appear on the result).
 *   8. MMXC-1 / ADR 0611 — the per-tenant cache-scope sentinel leads the system
 *      prompt; ADR 0786 D6 + ADR 0821 D2 — the prepaid draw discounts cached
 *      reads past the free allowance while the cap rail keeps full weight.
 *   9. ADR 1011 — a managed tools round hands the tool loop the provider's stop
 *      reason and marks a call whose arguments are not a JSON object, never
 *      running it on `{}` as if complete.
 *
 * The two `daily_limit_reached` refusals (per-tenant cap, global ceiling) and the
 * two `managed_unavailable` ones share a code, so each case asserts the message
 * only its own guard writes. Sabotage-witnessed (w120): each gate, the usage and
 * global-bucket writes, the user-facing id rewrite, the default/env/caller system
 * prompt rules, the cache-scope sentinel, the D6 weighting, the readiness probe and
 * both tools-round pass-throughs.
 *
 * Hermetic: `fetch` fails closed in every case (a broken gate can never reach the
 * live MiniMax API), Date is faked to one UTC day, and every env key a case sets
 * is restored after it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStorage } from '../src/storage/index.js';
import { resetCachedMasterKey } from '../src/byok/encryption.js';
import {
  __resetManagedProviderForTests,
  _clearManagedCacheForTests,
  GLOBAL_USAGE_TENANT,
  bootstrapManagedProvider,
  configureManagedProvider,
  dispatchManagedChat,
  dispatchManagedToolsRound,
  eraseSubjectManagedUsage,
  getManagedProviderStatuses,
  isManagedCredentialRef,
  managedProviderIdFromRef,
} from '../src/providers/managedProvider.js';
import type { Storage } from '../src/storage/storage.js';
import { setManagedBalanceProvider } from '../src/host/managedBalanceHook.js';

// Deterministic master key so encrypt/decrypt is stable across the run.
const TEST_MASTER_KEY = 'a'.repeat(64);
/** The one UTC day every case runs on (Date is faked per case). */
const DAY = '2026-06-15';
/** Every env key a case sets, snapshotted at load and restored after EVERY case. */
const ENV_KEYS = [
  'OPENWOP_BYOK_ENCRYPTION_KEY',
  'OPENWOP_MANAGED_DAILY_TOKEN_CAP',
  'MINIMAX_API_KEY',
  'OPENWOP_MANAGED_ANON_SIGNIN_REQUIRED',
  'OPENWOP_MANAGED_GLOBAL_DAILY_TOKEN_CAP',
  'OPENWOP_MANAGED_SYSTEM_PROMPT',
] as const;
const ENV_AT_LOAD: Record<string, string | undefined> = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

let storage: Storage;

async function freshSetup(): Promise<void> {
  storage = await openStorage('memory://');
  configureManagedProvider({ storage, dataDir: mkdtempSync(join(tmpdir(), 'owp-managed-')) });
  _clearManagedCacheForTests();
  resetCachedMasterKey();
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 5, 15, 12) });
  process.env.OPENWOP_BYOK_ENCRYPTION_KEY = TEST_MASTER_KEY;
  process.env.OPENWOP_MANAGED_DAILY_TOKEN_CAP = '100';
  delete process.env.MINIMAX_API_KEY;
  // Fail CLOSED on the network. A gate that broke would otherwise dispatch to the
  // live MiniMax API with a fake key; each case's own `mock…Once` answers first.
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('managed-provider.test: unexpected network call'));
  await freshSetup();
});

afterEach(async () => {
  await storage.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const k of ENV_KEYS) {
    const v = ENV_AT_LOAD[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('isManagedCredentialRef / managedProviderIdFromRef', () => {
  it('detects managed prefix', () => {
    expect(isManagedCredentialRef('managed:openwop-free')).toBe(true);
    expect(isManagedCredentialRef('byok:anthropic:123')).toBe(false);
    expect(isManagedCredentialRef(undefined)).toBe(false);
    expect(isManagedCredentialRef(null)).toBe(false);
  });

  it('strips prefix to user-facing id', () => {
    expect(managedProviderIdFromRef('managed:openwop-free')).toBe('openwop-free');
  });
});

describe('bootstrapManagedProvider', () => {
  it('no-ops when env key absent', async () => {
    await bootstrapManagedProvider();
    expect(await storage.getEncryptedSecret('managed:openwop-free')).toBeNull();
  });

  it('seeds the encrypted key when env is set', async () => {
    process.env.MINIMAX_API_KEY = 'sk-test-1';
    await bootstrapManagedProvider();
    const enc = await storage.getEncryptedSecret('managed:openwop-free');
    expect(enc).toBeTruthy();
    // Cipher text MUST NOT contain the plaintext.
    expect(enc).not.toContain('sk-test-1');
  });

  it('is idempotent when env value unchanged', async () => {
    process.env.MINIMAX_API_KEY = 'sk-stable';
    await bootstrapManagedProvider();
    const first = await storage.getEncryptedSecret('managed:openwop-free');
    expect(first, 'precondition: the first bootstrap wrote a row').toBeTruthy();
    _clearManagedCacheForTests();
    await bootstrapManagedProvider();
    const second = await storage.getEncryptedSecret('managed:openwop-free');
    // Same plaintext → bootstrap detected unchanged → row NOT overwritten.
    expect(second).toBe(first);
  });

  it('rotates when env value changes', async () => {
    process.env.MINIMAX_API_KEY = 'sk-original';
    await bootstrapManagedProvider();
    const first = await storage.getEncryptedSecret('managed:openwop-free');

    process.env.MINIMAX_API_KEY = 'sk-rotated';
    _clearManagedCacheForTests();
    await bootstrapManagedProvider();
    const second = await storage.getEncryptedSecret('managed:openwop-free');
    // Different plaintext → rotation → cipher row replaced.
    expect(second).not.toBe(first);
    expect(second).not.toContain('sk-rotated');
    // The sealed value must round-trip to the NEW key, not merely differ.
    mockMiniMaxSseOnce('ok', 1, 1);
    await dispatchManagedChat({ userFacingProvider: 'openwop-free', tenantId: 'user:rotated', messages: [{ role: 'user', content: 'hi' }] });
    const init = vi.mocked(globalThis.fetch).mock.calls.at(-1)?.[1];
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer sk-rotated');
  });
});

describe('dispatchManagedChat — gating', () => {
  // The sign-in wall is posture-derived since the deploy-posture work:
  // ON when OPENWOP_MANAGED_ANON_SIGNIN_REQUIRED=true (or posture `auth`),
  // OFF in the demo postures. (This test originally asserted an
  // unconditional wall and was left failing — AND hitting the live MiniMax
  // API — when the default flipped; both posture branches are now pinned
  // deterministically.)
  it('rejects anonymous tenants with sign_in_required when the wall is on', async () => {
    process.env.MINIMAX_API_KEY = 'sk-test';
    process.env.OPENWOP_MANAGED_ANON_SIGNIN_REQUIRED = 'true';
    try {
      await bootstrapManagedProvider();

      await expect(
        dispatchManagedChat({
          userFacingProvider: 'openwop-free',
          tenantId: 'anon:abc',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ).rejects.toMatchObject({ code: 'sign_in_required' });
    } finally {
      delete process.env.OPENWOP_MANAGED_ANON_SIGNIN_REQUIRED;
    }
  });

  it('default demo posture lets anonymous tenants past the sign-in gate', async () => {
    process.env.MINIMAX_API_KEY = 'sk-test';
    await bootstrapManagedProvider();
    mockMiniMaxSseOnce('anon ok', 1, 1);

    const result = await dispatchManagedChat({
      userFacingProvider: 'openwop-free',
      tenantId: 'anon:abc',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(result.completion).toBe('anon ok');
  });

  it('rejects when no managed key seeded', async () => {
    await expect(
      dispatchManagedChat({
        userFacingProvider: 'openwop-free',
        tenantId: 'user:alice',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toMatchObject({ code: 'managed_unavailable', message: 'Free tier is temporarily unavailable. Try again later or bring your own key.' });
  });

  it('rejects unknown user-facing provider id', async () => {
    process.env.MINIMAX_API_KEY = 'sk-test';
    await bootstrapManagedProvider();

    await expect(
      dispatchManagedChat({
        userFacingProvider: 'nope-not-a-provider',
        tenantId: 'user:alice',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toMatchObject({ code: 'managed_unknown' });
  });

  it('rejects when daily cap already reached', async () => {
    process.env.MINIMAX_API_KEY = 'sk-test';
    await bootstrapManagedProvider();

    // Pre-seed usage at the cap (cap is 100 for the test env).
    const date = DAY;
    await storage.incrementManagedUsage('user:alice', 'openwop-free', date, 60, 40);

    await expect(
      dispatchManagedChat({
        userFacingProvider: 'openwop-free',
        tenantId: 'user:alice',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toMatchObject({ code: 'daily_limit_reached', message: 'Daily limit reached (100 tokens). Resets at 00:00 UTC.' });
  });

  it('global ceiling rejects a FRESH tenant once cross-tenant usage hits the cap', async () => {
    // The per-tenant cap is evadable on cookie-per-visitor deploys (every
    // fresh cookie jar = a fresh anon tenant). The global ceiling is the
    // operator's spend backstop: pre-seed the reserved bucket at the cap and
    // a brand-new tenant must still be refused.
    process.env.MINIMAX_API_KEY = 'sk-test';
    process.env.OPENWOP_MANAGED_GLOBAL_DAILY_TOKEN_CAP = '500';
    try {
      await bootstrapManagedProvider();
      const date = DAY;
      await storage.incrementManagedUsage(GLOBAL_USAGE_TENANT, 'openwop-free', date, 300, 200);

      await expect(
        dispatchManagedChat({
          userFacingProvider: 'openwop-free',
          tenantId: 'user:fresh-never-seen',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ).rejects.toMatchObject({ code: 'daily_limit_reached', message: 'The free tier is at capacity for today. Resets at 00:00 UTC — or bring your own key.' });
    } finally {
      delete process.env.OPENWOP_MANAGED_GLOBAL_DAILY_TOKEN_CAP;
    }
  });

  it('global ceiling is disabled when the env var is unset', async () => {
    // Same pre-seeded global bucket, no cap configured → the per-tenant cap
    // is the only gate, and this fresh tenant is under it (managed key absent
    // would be the next failure, so expect managed_unavailable NOT
    // daily_limit_reached after clearing the key).
    process.env.MINIMAX_API_KEY = 'sk-test';
    await bootstrapManagedProvider();
    const date = DAY;
    await storage.incrementManagedUsage(GLOBAL_USAGE_TENANT, 'openwop-free', date, 9_000_000, 0);

    // No OPENWOP_MANAGED_GLOBAL_DAILY_TOKEN_CAP set → dispatch proceeds past
    // both cap checks (it will fail later on the mocked transport only if we
    // let it run — mock a tiny success instead).
    mockMiniMaxSseOnce('ok', 1, 1);
    const result = await dispatchManagedChat({
      userFacingProvider: 'openwop-free',
      tenantId: 'user:fresh-2',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(result.completion).toBe('ok');
  });
});

/** SSE mock shared with the happy-path block below (hoisted here so the
 *  global-ceiling-disabled test can dispatch end-to-end). */
function mockMiniMaxSseOnce(completion: string, inputTokens: number, outputTokens: number): void {
  const chunks = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: completion } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ finish_reason: 'stop' }], usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens } })}\n\n`,
    `data: [DONE]\n\n`,
  ];
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
  );
}

describe('dispatchManagedChat — happy path', () => {
  it('routes through the underlying provider but returns user-facing ids', async () => {
    process.env.MINIMAX_API_KEY = 'sk-happy';
    await bootstrapManagedProvider();
    mockMiniMaxSseOnce('hello there', 7, 3);

    const result = await dispatchManagedChat({
      userFacingProvider: 'openwop-free',
      tenantId: 'user:alice',
      messages: [{ role: 'user', content: 'say hi' }],
    });

    expect(result.completion).toBe('hello there');
    expect(result.provider).toBe('openwop-free'); // user-facing, NOT 'minimax'
    expect(result.model).toBe('openwop-free');    // user-facing, NOT 'MiniMax-M2'
    expect(result.usage).toEqual({ inputTokens: 7, outputTokens: 3 });
  });

  it('increments per-tenant usage after a successful dispatch', async () => {
    process.env.MINIMAX_API_KEY = 'sk-happy';
    await bootstrapManagedProvider();
    mockMiniMaxSseOnce('ok', 5, 11);

    await dispatchManagedChat({
      userFacingProvider: 'openwop-free',
      tenantId: 'user:alice',
      messages: [{ role: 'user', content: 'hi' }],
    });

    const date = DAY;
    const usage = await storage.getManagedUsage('user:alice', 'openwop-free', date);
    expect(usage).toEqual({ inputTokens: 5, outputTokens: 11 });
    // The reserved global bucket accrues in lockstep (spend backstop history
    // exists even before the operator enables the ceiling).
    const globalUsage = await storage.getManagedUsage(GLOBAL_USAGE_TENANT, 'openwop-free', date);
    expect(globalUsage).toEqual({ inputTokens: 5, outputTokens: 11 });
  });

  it('underlying provider name does NOT appear in the returned result fields', async () => {
    // Belt-and-suspenders: scan the entire result object for the literal
    // string "minimax" — any leak would indicate the underlying id slipped
    // past the rewrite at the dispatchManagedChat boundary.
    process.env.MINIMAX_API_KEY = 'sk-test';
    await bootstrapManagedProvider();
    mockMiniMaxSseOnce('greetings', 2, 1);

    const result = await dispatchManagedChat({
      userFacingProvider: 'openwop-free',
      tenantId: 'user:alice',
      messages: [{ role: 'user', content: 'hi' }],
    });

    const serialized = JSON.stringify(result).toLowerCase();
    expect(serialized).not.toContain('minimax');
  });
});

describe('dispatchManagedChat — system prompt injection', () => {
  /** Capture the request body sent to MiniMax so we can inspect the
   *  messages[] array for system-prompt injection. */
  function captureRequestBody(): { body: () => Record<string, unknown> | null } {
    const captured: { current: Record<string, unknown> | null } = { current: null };
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
      try {
        captured.current = JSON.parse(String((init as RequestInit | undefined)?.body ?? '{}'));
      } catch {
        captured.current = null;
      }
      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`));
          controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`));
          controller.enqueue(enc.encode(`data: [DONE]\n\n`));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    return { body: () => captured.current };
  }

  it('injects the default system prompt when no system message is present', async () => {
    process.env.MINIMAX_API_KEY = 'sk-test';
    delete process.env.OPENWOP_MANAGED_SYSTEM_PROMPT;
    await bootstrapManagedProvider();
    const cap = captureRequestBody();

    await dispatchManagedChat({
      userFacingProvider: 'openwop-free',
      tenantId: 'user:alice',
      messages: [{ role: 'user', content: 'hi' }],
    });

    const sent = cap.body();
    expect(sent).toBeTruthy();
    const messages = sent!.messages as Array<{ role: string; content: string }>;
    expect(messages[0]?.role).toBe('system');
    // A default grounding prompt is injected, and it is brand-NEUTRAL: a
    // white-label deploy that doesn't set OPENWOP_MANAGED_SYSTEM_PROMPT must
    // not leak a product name. The branded variant is supplied via that env
    // var (covered by the override test below).
    expect(messages[0]?.content).toMatch(/helpful AI assistant/i);
    expect(messages[0]?.content).not.toMatch(/OpenWOP/i);
    expect(messages[1]?.role).toBe('user');
  });

  it('preserves a caller-supplied system message (no override)', async () => {
    process.env.MINIMAX_API_KEY = 'sk-test';
    await bootstrapManagedProvider();
    const cap = captureRequestBody();

    await dispatchManagedChat({
      userFacingProvider: 'openwop-free',
      tenantId: 'user:alice',
      messages: [
        { role: 'system', content: 'You are a pirate.' },
        { role: 'user', content: 'hi' },
      ],
    });

    const sent = cap.body();
    const messages = sent!.messages as Array<{ role: string; content: string }>;
    expect(messages).toHaveLength(2);
    expect(messages[0]?.role).toBe('system');
    // The caller's system prompt is PRESERVED (not overridden) — it is merely
    // led by the MMXC-1 / ADR 0611 per-tenant cache-scope sentinel (cross-tenant
    // prefix-cache isolation on the shared managed key).
    expect(messages[0]?.content).toContain('You are a pirate.');
    expect(messages[0]?.content).toMatch(/^\[cache-scope [0-9a-f]{16}\] /);
  });

  it('honors OPENWOP_MANAGED_SYSTEM_PROMPT env override', async () => {
    process.env.MINIMAX_API_KEY = 'sk-test';
    process.env.OPENWOP_MANAGED_SYSTEM_PROMPT = 'CUSTOM OPERATOR PROMPT';
    await bootstrapManagedProvider();
    const cap = captureRequestBody();

    await dispatchManagedChat({
      userFacingProvider: 'openwop-free',
      tenantId: 'user:alice',
      messages: [{ role: 'user', content: 'hi' }],
    });

    const sent = cap.body();
    const messages = sent!.messages as Array<{ role: string; content: string }>;
    expect(messages[0]?.role).toBe('system');
    // The operator override is HONORED — led by the MMXC-1 / ADR 0611 per-tenant
    // cache-scope sentinel (which is brand-neutral, so the white-label
    // no-product-name guarantee above still holds).
    expect(messages[0]?.content).toContain('CUSTOM OPERATOR PROMPT');
    expect(messages[0]?.content).toMatch(/^\[cache-scope [0-9a-f]{16}\] /);

    delete process.env.OPENWOP_MANAGED_SYSTEM_PROMPT;
  });

  it('strips <think> blocks from the MiniMax response', async () => {
    process.env.MINIMAX_API_KEY = 'sk-test';
    delete process.env.OPENWOP_MANAGED_SYSTEM_PROMPT;
    await bootstrapManagedProvider();

    // Synthesize an SSE response with an inline think block.
    const enc = new TextEncoder();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '<think>scratchpad</think>' } }] })}\n\n`));
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'visible answer' } }] })}\n\n`));
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 5 } })}\n\n`));
            controller.enqueue(enc.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
    );

    const result = await dispatchManagedChat({
      userFacingProvider: 'openwop-free',
      tenantId: 'user:alice',
      messages: [{ role: 'user', content: 'hi' }],
    });

    // Visible answer should be the only content the caller sees.
    expect(result.completion).toBe('visible answer');
    expect(result.completion).not.toContain('think');
    expect(result.completion).not.toContain('scratchpad');
  });
});

describe('getManagedProviderStatuses — readiness probe', () => {
  it('reports openwop-free as NOT ready when no key is seeded', async () => {
    // No MINIMAX_API_KEY (deleted in beforeEach) → key never seeded.
    // This is the silent-degrade regression: tier advertised, key absent.
    const statuses = await getManagedProviderStatuses();
    const free = statuses.find((s) => s.providerId === 'openwop-free');
    expect(free).toBeTruthy();
    expect(free!.ready).toBe(false);
    // Detail names the env var an operator must set, so the readiness
    // payload is self-explanatory at deploy time.
    expect(free!.detail).toContain('MINIMAX_API_KEY');
  });

  it('reports openwop-free as ready once the key is seeded', async () => {
    process.env.MINIMAX_API_KEY = 'sk-ready';
    await bootstrapManagedProvider();

    const statuses = await getManagedProviderStatuses();
    const free = statuses.find((s) => s.providerId === 'openwop-free');
    expect(free!.ready).toBe(true);
    expect(free!.detail).toBe('');
  });

  it('only reports providers advertised as managed in providers.json', async () => {
    const statuses = await getManagedProviderStatuses();
    // providers.json advertises exactly one managed tier today.
    expect(statuses.map((s) => s.providerId)).toEqual(['openwop-free']);
  });
});

describe('ADR 0786 D6 — the PREPAID draw discounts cached reads; the cap bucket does not', () => {
  it('draws (uncached + cached×weight + output) from the balance, records full weight against the cap', async () => {
    process.env.MINIMAX_API_KEY = 'sk-d6';
    await bootstrapManagedProvider();
    // ADR 0821 D2 (G1) — the balance is now the LAST payer: a call inside the free
    // daily allowance draws nothing. Spend the allowance first (cap is 100 in this
    // file) so the whole call is past it and the draw shows D6's weighting exactly.
    await storage.incrementManagedUsage('user:d6', 'openwop-free', DAY, 100, 0);
    const chunks = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 800 } } })}\n\n`,
      `data: [DONE]\n\n`,
    ];
    const body = new ReadableStream<Uint8Array>({
      start(controller) { const enc = new TextEncoder(); for (const c of chunks) controller.enqueue(enc.encode(c)); controller.close(); },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const draws: number[] = [];
    setManagedBalanceProvider({ available: async () => 1_000_000, draw: async (_t, n) => { draws.push(n); return n; } });
    try {
      await dispatchManagedChat({ userFacingProvider: 'openwop-free', tenantId: 'user:d6', messages: [{ role: 'user', content: 'hi' }] });
    } finally {
      setManagedBalanceProvider(null);
    }
    // MiniMax: cached is a SUBSET of prompt tokens → (1000−800) + 800×0.2 + 100.
    expect(draws).toEqual([200 + 160 + 100]);
    const usage = await storage.getManagedUsage('user:d6', 'openwop-free', DAY);
    expect(usage.inputTokens + usage.outputTokens).toBe(100 + 1100); // the cap rail keeps full weight
  });
});

describe('dispatchManagedToolsRound (ADR 1011)', () => {
  it('passes the stop reason and the invalid-arguments mark to the tool loop', async () => {
    process.env.MINIMAX_API_KEY = 'sk-test';
    await bootstrapManagedProvider();
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(new Response(JSON.stringify({
      choices: [{ message: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'send', arguments: '{"to":"a' } }] }, finish_reason: 'length' }],
    }), { status: 200 }));
    const round = await dispatchManagedToolsRound({
      userFacingProvider: 'openwop-free', tenantId: 'user:tools', featureId: 'chat',
      messages: [{ role: 'user', content: 'go' }],
      tools: [{ name: 'send', description: 'd', inputSchema: { type: 'object' } }],
    });
    expect(round.finishReason).toBe('length');
    // Exact: the truncated arguments are NOT partially parsed into the input.
    expect(round.toolUses).toEqual([{ id: 'c1', name: 'send', input: {}, argumentsInvalid: true }]);
  });
});

describe('__resetManagedProviderForTests (ADR 1237 P2)', () => {
  it('drops the configured storage, so a later file in a warm worker never reads a closed one', async () => {
    const erase = (): Promise<void> => eraseSubjectManagedUsage('ws:warm', 'user:warm');
    await expect(erase()).resolves.toBeUndefined();
    const closed = await openStorage('memory://');
    configureManagedProvider({ storage: closed, dataDir: mkdtempSync(join(tmpdir(), 'owp-managed-')) });
    await closed.close();
    await expect(erase(), 'the leak: a closed storage is still used').rejects.toThrow(/not open/);
    __resetManagedProviderForTests();
    await expect(erase()).resolves.toBeUndefined();
  });
});
