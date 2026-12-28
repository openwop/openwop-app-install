/**
 * ADR 0911 (Book AI P19) — a provider refusal inside the structured-output
 * retry loop is reported as itself, not as "did not emit valid JSON".
 *
 * Drives the real adapter → `dispatchStructured` → `providers/dispatch.ts`
 * path with `fetch` stubbed, so the HTTP status is mapped by the production
 * `mapDispatchErrors` ladder, not by a test double.
 *
 * Tracker TST-BJQ. Red when (probe-witnessed, w65): a 429 is classified retryable;
 * the vendor excerpt keeps a Google key; the backoff stops doubling; the end-to-end
 * or the legacy loop reports an all-5xx run as anything but provider_unavailable;
 * either loop sends a request that timed out again; attempts the provider failed get
 * more than one call limit between them, or lose time the provider spent answering; or a refusal whose body never ends, or one
 * sent inside a 200 stream, is reported as a timeout.
 */

import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import http from 'node:http';
import { createApp } from '../src/index.js';
import { createAiProvidersAdapter, AiProviderError } from '../src/aiProviders/aiProvidersHost.js';
import { classifyProviderRefusal, describeProviderRefusal, providerRetryBackoffMs, PROVIDER_ERROR_RETRY_REASON } from '../src/aiProviders/providerRefusalRetry.js';
import type { ProviderPolicyResolver } from '../src/host/index.js';
import { retryDelayFromErrorBody, retryDelayFromResponse } from '../src/providers/dispatch.js';

const SCHEMA = { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } };

function sse(content: string): Response {
  const chunk = JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] });
  return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function status(code: number, body = 'upstream says no', headers: Record<string, string> = {}): Response {
  return new Response(body, { status: code, headers });
}

/** Stub fetch with a queue of responses; returns the call counter. */
function stubFetch(queue: Array<() => Response>): { calls: () => number } {
  let n = 0;
  vi.stubGlobal('fetch', () => {
    const next = queue[Math.min(n, queue.length - 1)]!;
    n++;
    return Promise.resolve(next());
  });
  return { calls: () => n };
}

function scope(emitted: Array<{ type: string; payload: Record<string, unknown> }>) {
  const policyResolver: ProviderPolicyResolver = { async resolveForRun() { return []; } };
  return {
    runId: 'r-0911', nodeId: 'n-0911', tenantId: 't-0911', attempt: 1,
    secrets: { openai: 'sk-test-0911-not-a-real-key' },
    policyResolver,
    emit: async (type: string, payload: unknown) => {
      emitted.push({ type, payload: payload as Record<string, unknown> });
      return { eventId: 'e', sequence: emitted.length };
    },
  };
}

const call = (emitted: Array<{ type: string; payload: Record<string, unknown> }>) =>
  createAiProvidersAdapter(scope(emitted)).callAI({
    provider: 'openai', model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }], responseSchema: SCHEMA,
  });

async function failure(p: Promise<unknown>): Promise<AiProviderError> {
  try { await p; } catch (err) {
    if (err instanceof AiProviderError) return err;
    throw err;
  }
  throw new Error('expected the call to fail');
}

// The adapter records each call in the invocation log, which `createApp`
// installs (same boot as test/ai-providers.test.ts).
let server: http.Server;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_INSTALL_PACKS = 'none';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

beforeEach(() => {
  process.env.OPENWOP_PROVIDER_RETRY_BACKOFF_MS = '0';
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.OPENWOP_PROVIDER_RETRY_BACKOFF_MS;
  delete process.env.OPENWOP_ENVELOPE_RELIABILITY_END_TO_END;
});

describe('ADR 0911 — end-to-end retry loop', () => {
  it('a 5xx is retried under its own reason, with the vendor text, and a later success returns data', async () => {
    const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const f = stubFetch([() => status(503, 'overloaded, try later'), () => sse('{"ok":true}')]);
    const res = await call(emitted);
    expect(res.data).toEqual({ ok: true });
    expect(f.calls()).toBe(2);
    const retries = emitted.filter((e) => e.type === 'envelope.retry.attempted');
    expect(retries).toHaveLength(1);
    expect(retries[0]!.payload.reason).toBe(PROVIDER_ERROR_RETRY_REASON);
    expect(retries[0]!.payload.reason).not.toBe('parse-error');
    expect(String(retries[0]!.payload.previousError)).toContain('provider_unavailable (HTTP 503)');
    expect(String(retries[0]!.payload.previousError)).toContain('overloaded, try later');
  });

  it('a 5xx on every attempt fails provider_unavailable, not envelope_invalid', async () => {
    const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const f = stubFetch([() => status(500)]);
    const err = await failure(call(emitted));
    expect(err).toBeInstanceOf(AiProviderError);
    expect(err.code).toBe('provider_unavailable');
    expect(f.calls()).toBe(3);
    const exhausted = emitted.find((e) => e.type === 'envelope.retry.exhausted');
    expect(exhausted?.payload.finalReason).toBe(PROVIDER_ERROR_RETRY_REASON);
    // The reformat fallback would only hit the same refusing provider.
    expect(emitted.some((e) => e.type === 'envelope.nlToFormat.engaged')).toBe(false);
  });

  it.each([[401, 'byok_required_but_unresolved'], [403, 'byok_required_but_unresolved'], [404, 'model_not_supported'], [400, 'invalid_request']])(
    'a %i is thrown as %s after ONE call, with no retry',
    async (code, expected) => {
      const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
      const f = stubFetch([() => status(code)]);
      const err = await failure(call(emitted));
      expect(err.code).toBe(expected);
      expect(f.calls()).toBe(1);
      expect(emitted.some((e) => e.type.startsWith('envelope.retry'))).toBe(false);
    },
  );

  it('a 429 is thrown as provider_rate_limited after the dispatch layer\'s own Retry-After retries, not retried again', async () => {
    const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const f = stubFetch([() => status(429, 'quota', { 'Retry-After': '0' })]);
    const err = await failure(call(emitted));
    expect(err.code).toBe('provider_rate_limited');
    // fetchWith429Retry makes 3; a second retry layer would make 9.
    expect(f.calls()).toBe(3);
    expect(emitted.some((e) => e.type.startsWith('envelope.retry'))).toBe(false);
  });

  // #7729 — Google puts its wait in the 429 BODY (google.rpc.RetryInfo), not in a
  // header. The retries ignored it and slept 1 s then 2 s, which a per-minute
  // limit has not cleared.
  it('#7729: a 429 with no Retry-After header takes its wait from the error body', { timeout: 15_000 }, async () => {
    const google429 = (delay: string): string => JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED',
      message: `Quota exceeded for metric generate_content_requests. Please retry in ${delay}.`,
      details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: delay }] } });
    expect(retryDelayFromErrorBody(google429('37s'))).toBe(37_000);
    expect(retryDelayFromErrorBody(google429('0.25s'))).toBe(250);
    expect(retryDelayFromErrorBody('{"error":{"message":"Please retry in 12.4s."}}')).toBe(12_400); // message only
    expect(retryDelayFromErrorBody('quota')).toBeNull();
    expect(retryDelayFromErrorBody('{"retryDelay":"soon"}')).toBeNull();

    // A zero wait in the body: three attempts with no sleep. On the old fallback
    // these three took 1 s + 2 s.
    const quick = stubFetch([() => status(429, google429('0s'))]);
    const started = Date.now();
    expect((await failure(call([]))).code).toBe('provider_rate_limited');
    expect(quick.calls()).toBe(3);
    expect(Date.now() - started).toBeLessThan(900);

    // The body read is bounded: a body that sends the hint and never ends (or a
    // huge one) answers within the refusal-body wait, and leaves the original readable.
    const stalled = new Response(new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode(google429('5s'))); }, // never closes
    }), { status: 429 });
    const readAt = Date.now();
    expect(await retryDelayFromResponse(stalled)).toBe(5_000);
    expect(Date.now() - readAt).toBeLessThan(4_000);
    expect(stalled.bodyUsed).toBe(false);
    void stalled.body?.cancel().catch(() => undefined);

    // A wait past the 60 s budget is not slept: ONE call, then the failure.
    // The old fallback never read it and made three.
    const long = stubFetch([() => status(429, google429('90s'))]);
    const err = await failure(call([]));
    expect(err.code).toBe('provider_rate_limited');
    expect(long.calls()).toBe(1);
    // The body is still there for the canonical error after being read for the wait.
    expect(String(err.details.upstreamMessage)).toContain('RESOURCE_EXHAUSTED');
  });

  it('a run whose LAST attempt was a parse failure still ends envelope_invalid', async () => {
    const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
    stubFetch([() => status(503), () => sse('{"ok": tru'), () => sse('not json at all {')]);
    const err = await failure(call(emitted));
    expect(err.code).toBe('envelope_invalid');
    const reasons = emitted.filter((e) => e.type === 'envelope.retry.attempted').map((e) => e.payload.reason);
    expect(reasons).toEqual([PROVIDER_ERROR_RETRY_REASON, 'parse-error']);
  });
});

describe('ADR 0911 — legacy loop (OPENWOP_ENVELOPE_RELIABILITY_END_TO_END=false)', () => {
  it('a 5xx on every attempt fails provider_unavailable', async () => {
    process.env.OPENWOP_ENVELOPE_RELIABILITY_END_TO_END = 'false';
    const f = stubFetch([() => status(502)]);
    const err = await failure(call([]));
    expect(err.code).toBe('provider_unavailable');
    expect(f.calls()).toBe(3);
  });

  it('a 401 is thrown after ONE call', async () => {
    process.env.OPENWOP_ENVELOPE_RELIABILITY_END_TO_END = 'false';
    const f = stubFetch([() => status(401)]);
    const err = await failure(call([]));
    expect(err.code).toBe('byok_required_but_unresolved');
    expect(f.calls()).toBe(1);
  });
});

describe('ADR 0911 — helpers', () => {
  const open = (text: string, code: number): Response => new Response(new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new TextEncoder().encode(text)); }, // never closes
  }), { status: code, headers: { 'content-type': 'text/event-stream' } });
  it.each(['true', 'false'])('a call that timed out is not sent again (end-to-end loop: %s)', async (endToEnd) => {
    process.env.OPENWOP_ENVELOPE_RELIABILITY_END_TO_END = endToEnd;
    let calls = 0;
    vi.stubGlobal('fetch', (_url: unknown, init?: RequestInit) => new Promise((_, reject) => {
      calls += 1;
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    }));
    const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const err = await failure(createAiProvidersAdapter({ ...scope(emitted), timeoutMs: 40 }).callAI({
      provider: 'openai', model: 'gpt-test', messages: [{ role: 'user', content: `slow ${endToEnd}` }], responseSchema: SCHEMA,
    }));
    expect(err.code).toBe('provider_timed_out');
    expect(calls).toBe(1);
    expect(emitted.some((e) => e.type.startsWith('envelope.retry'))).toBe(false);
  });

  // Prod 2026-12-23: two 120 s timeouts around whatever the log did not say.
  it.each(['true', 'false'])('attempts the provider failed share one call limit (end-to-end loop: %s)', async (endToEnd) => {
    process.env.OPENWOP_ENVELOPE_RELIABILITY_END_TO_END = endToEnd;
    let calls = 0;
    vi.stubGlobal('fetch', (_url: unknown, init?: RequestInit) => new Promise((resolve, reject) => {
      calls += 1;
      if (calls === 1) { setTimeout(() => resolve(status(503)), 600); return; }
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    }));
    const started = Date.now();
    const err = await failure(createAiProvidersAdapter({ ...scope([]), timeoutMs: 1_000 }).callAI({
      provider: 'openai', model: 'gpt-test', messages: [{ role: 'user', content: `shared ${endToEnd}` }], responseSchema: SCHEMA,
    }));
    expect(err.code).toBe('provider_timed_out');
    expect(calls).toBe(2);
    expect(Date.now() - started, 'the second attempt got a fresh limit').toBeLessThan(1_500);
  });

  // Limit 1 s: a bad answer after 700 ms and a 503, in either order, then a good answer after 600 ms.
  const bad: [number, () => Response] = [700, () => sse('{"ok": tru')];
  const down: [number, () => Response] = [0, () => status(503)];
  it.each([
    ['true', 'before', [bad, down]], ['false', 'before', [bad, down]],
    ['true', 'after', [down, bad]], ['false', 'after', [down, bad]],
  ] as const)('time in which the provider answered is not counted (end-to-end loop: %s, answer %s the 503)', async (endToEnd, order, first) => {
    process.env.OPENWOP_ENVELOPE_RELIABILITY_END_TO_END = endToEnd;
    const script: Array<readonly [number, () => Response]> = [...first, [600, () => sse('{"ok":true}')]];
    let calls = 0;
    vi.stubGlobal('fetch', (_url: unknown, init?: RequestInit) => new Promise((resolve, reject) => {
      const [ms, reply] = script[calls++]!;
      setTimeout(() => resolve(reply()), ms);
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    }));
    const res = await createAiProvidersAdapter({ ...scope([]), timeoutMs: 1_000 }).callAI({
      provider: 'openai', model: 'gpt-test', messages: [{ role: 'user', content: `answered ${endToEnd} ${order}` }], responseSchema: SCHEMA,
    });
    expect(res.data).toEqual({ ok: true });
    expect(calls).toBe(3);
  });

  it.each([
    ['openai', '{"error":{"message":"x","type":"server_error","code":null}}', 'provider_unavailable', 503],
    ['openai', '{"error":{"message":"x","type":"tokens","code":"rate_limit_exceeded"}}', 'provider_rate_limited', 429],
    ['openai', '{"error":{"message":"x","type":"invalid_request_error","code":null}}', 'invalid_request', 400],
    ['minimax', '{"error":{"message":"x","code":502}}', 'provider_unavailable', 502],
  ])('%s: the error %s inside a 200 stream that stays open is reported as %s', async (provider, body, code, http) => {
    stubFetch([() => open(`data: ${body}\n\n`, 200)]);
    const err = await failure(createAiProvidersAdapter({ ...scope([]), secrets: { [provider]: 'not-a-real-key' }, timeoutMs: 8_000 }).callAI({
      provider, model: 'm-test', messages: [{ role: 'user', content: body }], responseSchema: SCHEMA, retry: { maxAttempts: 1 },
    }));
    expect(err.code).toBe(code);
    expect(err.details.status).toBe(http);
  }, 12_000);

  it('no time left for the wait: the 5xx itself is reported, after one call', async () => {
    process.env.OPENWOP_PROVIDER_RETRY_BACKOFF_MS = '5000';
    const f = stubFetch([() => status(503)]);
    const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const err = await failure(createAiProvidersAdapter({ ...scope(emitted), timeoutMs: 1_000 }).callAI({
      provider: 'openai', model: 'gpt-test', messages: [{ role: 'user', content: 'no room' }], responseSchema: SCHEMA,
    }));
    expect(err.code).toBe('provider_unavailable');
    expect(f.calls()).toBe(1);
    expect(emitted.filter((e) => e.type === 'envelope.retry.exhausted').map((e) => e.payload.totalAttempts)).toEqual([1]);
  });

  const UNAVAILABLE = '{"error":{"code":503,"message":"high demand","status":"UNAVAILABLE"}}';
  it.each([
    ['a 503 whose body never ends', () => open(UNAVAILABLE, 503)],
    ['a 503 sent inside a 200 stream that stays open', () => open(`data: ${UNAVAILABLE}\n\n`, 200)],
  ])('google, %s: reported and logged as the 503 it is, not as a timeout', async (name, reply) => {
    const lines: string[] = [];
    const sink = ((chunk: unknown) => { lines.push(String(chunk)); return true; }) as never;
    const spies = [vi.spyOn(process.stdout, 'write').mockImplementation(sink), vi.spyOn(process.stderr, 'write').mockImplementation(sink)];
    let err: AiProviderError;
    try {
      stubFetch([reply]);
      err = await failure(createAiProvidersAdapter({ ...scope([]), secrets: { google: 'AIza-not-a-real-key' }, timeoutMs: 8_000 }).callAI({
        provider: 'google', model: 'gemini-3.5-flash', messages: [{ role: 'user', content: name }], responseSchema: SCHEMA, retry: { maxAttempts: 1 },
      }));
    } finally { for (const s of spies) s.mockRestore(); }
    expect(err.code).toBe('provider_unavailable');
    expect(err.details.status).toBe(503);
    const line = lines.join('').split('\n').find((l) => l.includes('"provider_call_failed"'));
    expect(JSON.parse(line!)).toMatchObject({ runId: 'r-0911', provider: 'google', model: 'gemini-3.5-flash', code: 'provider_unavailable', status: 503, providerCodes: ['UNAVAILABLE'] });
    expect(line).not.toContain('high demand');
  }, 12_000);

  it('classifies only provider refusal codes', () => {
    expect(classifyProviderRefusal(new AiProviderError('provider_unavailable', 'x'))).toBe('transient');
    expect(classifyProviderRefusal(new AiProviderError('provider_timed_out', 'x'))).toBe('fatal');
    expect(classifyProviderRefusal(new AiProviderError('provider_rate_limited', 'x'))).toBe('fatal');
    expect(classifyProviderRefusal(new AiProviderError('internal_error', 'x'))).toBeNull();
    expect(classifyProviderRefusal(new Error('boom'))).toBeNull();
  });

  it('the vendor excerpt is scrubbed and capped', () => {
    const upstream = `bad key AIzaSyA1234567890abcdefghijklmnopqrstu and sk-ant-${'x'.repeat(30)} at https://h/?key=SECRETVALUE ${'y'.repeat(400)}`;
    const text = describeProviderRefusal(
      new AiProviderError('provider_unavailable', 'Provider 5xx.', { status: 503, upstreamMessage: upstream }),
      (s) => s.replace(/sk-ant-[A-Za-z0-9_-]{20,}/g, 'sk-***'),
    );
    expect(text).not.toContain('AIzaSyA1234567890');
    expect(text).not.toContain('SECRETVALUE');
    expect(text).not.toContain('x'.repeat(30));
    expect(text.length).toBeLessThan(260);
  });

  it('backoff doubles from the base and caps; 0 disables', () => {
    process.env.OPENWOP_PROVIDER_RETRY_BACKOFF_MS = '1000';
    expect([1, 2, 3, 5].map(providerRetryBackoffMs)).toEqual([1000, 2000, 4000, 8000]);
    process.env.OPENWOP_PROVIDER_RETRY_BACKOFF_MS = '0';
    expect(providerRetryBackoffMs(3)).toBe(0);
  });
});
