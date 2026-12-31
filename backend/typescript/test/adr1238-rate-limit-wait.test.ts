/**
 * ADR 1238 — a 429 wait is visible and bounded.
 *
 * Prod 2026-12-16 (C6 smoke #3, run e4bdf909…): a Gemini turn failed at 120 s with
 * phase `awaiting_response`. That could have meant "Google never answered" or "we
 * slept through two 60 s Retry-After waits", because fetchWith429Retry logged
 * nothing. Waits were clamped one by one, so two of them filled the whole floor
 * and the person saw a timeout instead of the rate limit.
 *
 * Red when: a 429 is silent, a wait longer than the budget or the floor is slept
 * through, a cancel does not
 * end the wait, the give-up cause is masked as personal data, the provider's error body is lost on the early exit, or the log line
 * carries the credential, the prompt or the body.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.stubEnv('OPENWOP_PROVIDER_DISPATCH_TIMEOUT_MS', '120000');
const { dispatchChat, dispatchEmbeddings } = await import('../src/providers/dispatch.js');
const { withProviderWaits } = await import('../src/providers/providerWaits.js');
const { declarePiiFields } = await import('../src/host/dataClassification.js');
// Prod composes team-intent-ledger, which declares `reason` as personal data, so the
// logger hashes any field of that name. Declare it here too: a give-up logged under
// `reason` would read `pii_<hash>` and every reasonCode assertion below would fail.
declarePiiFields('test.adr1238', ['reason']);

const CREDENTIAL = 'synthetic-google-credential';
const PROMPT = 'how many workflows?';
const BODY = JSON.stringify({ error: { message: 'synthetic quota text', status: 'RESOURCE_EXHAUSTED' } });
type Line = Record<string, unknown>;
let lines: Line[] = [];
const capture = (chunk: unknown): boolean => {
  for (const l of String(chunk).split('\n')) { if (!l.trim()) continue; try { lines.push(JSON.parse(l) as Line); } catch { /* not a log line */ } }
  return true;
};
const limited = (retryAfter?: string) => new Response(BODY, { status: 429, headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter } });
const ok = () => new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'three' }] }, finishReason: 'STOP' }] })}\n\n`,
  { status: 200, headers: { 'content-type': 'text/event-stream' } });
const call = (signal?: AbortSignal) => dispatchChat({
  provider: 'google', model: 'gemini-3.8-flash', apiKey: CREDENTIAL,
  messages: [{ role: 'user', content: PROMPT }], maxTokens: 64,
  ...(signal ? { signal } : {}),
});
/** Settle `p` to its value or error while fake time runs, and report elapsed ms. */
const run = async (p: Promise<unknown>) => {
  const t0 = Date.now();
  const settled = p.then((v) => ({ value: v, error: undefined, ms: Date.now() - t0 }), (e: unknown) => ({ value: undefined, error: e as Error, ms: Date.now() - t0 }));
  await vi.runAllTimersAsync();
  return settled;
};
const waits = () => lines.filter((l) => l.msg === 'provider_rate_limited');

beforeEach(() => {
  vi.useFakeTimers();
  lines = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(capture as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture as never);
});
afterEach(() => {
  const all = JSON.stringify(lines);
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  for (const secret of [CREDENTIAL, PROMPT, 'synthetic quota text', 'googleapis.com']) expect(all).not.toContain(secret);
});

describe('ADR 1238 — a 429 wait is visible and bounded', () => {
  it('"come back in an hour" fails at once, as a rate limit with its body', async () => {
    const fetchMock = vi.fn(async () => limited('3600'));
    vi.stubGlobal('fetch', fetchMock);
    const out = await run(call());
    expect(out.error?.message).toMatch(/^google_429: .*RESOURCE_EXHAUSTED/);
    expect(out.ms).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(waits()).toHaveLength(1);
    expect(waits()[0]).toMatchObject({ provider: 'google', model: 'gemini-3.8-flash', status: 429, attempt: 1, retryAfterMs: 3_600_000, waitMs: 3_600_000, action: 'give_up', reasonCode: 'rate_limit_wait_over_budget' });
    expect(JSON.stringify(waits())).not.toContain('pii_');
  });

  it('reads an HTTP-date Retry-After without clamping it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => limited(new Date(Date.now() + 3_600_000).toUTCString())));
    const out = await run(call());
    expect(out.error?.message).toMatch(/^google_429: /);
    expect(waits()[0]!.retryAfterMs).toBeGreaterThan(3_590_000);
  });

  it('two 60 s waits end as a rate limit at 60 s, not a timeout at 120 s', async () => {
    const fetchMock = vi.fn(async () => limited('60'));
    vi.stubGlobal('fetch', fetchMock);
    const out = await run(call());
    expect(out.error?.message).toMatch(/^google_429: .*RESOURCE_EXHAUSTED/);
    expect(out.ms).toBe(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(waits().map((w) => w.action)).toEqual(['wait', 'give_up']);
    expect(lines.filter((l) => l.msg === 'provider_dispatch_timed_out')).toHaveLength(0);
  });

  it('a wait inside the budget but past the floor deadline is refused', async () => {
    // Google takes 100 s to say 429, so a 30 s wait would outlive the 120 s floor.
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { setTimeout(() => resolve(limited('30')), 100_000); }));
    vi.stubGlobal('fetch', fetchMock);
    const out = await run(call());
    expect(out.error?.message).toMatch(/^google_429: .*RESOURCE_EXHAUSTED/);
    expect(out.ms).toBe(100_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(waits()).toHaveLength(1);
    expect(waits()[0]).toMatchObject({ waitMs: 30_000, action: 'give_up', reasonCode: 'rate_limit_wait_past_deadline' });
  });

  it('a caller-supplied signal hides its deadline, so the wait budget alone bounds it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => limited('60')));
    const out = await run(call(new AbortController().signal));
    expect(out.error?.message).toMatch(/^google_429: /);
    expect(out.ms).toBe(60_000);
  });

  it('a cancel during the wait ends the call at once, with no second request', async () => {
    const fetchMock = vi.fn(async () => limited('30'));
    vi.stubGlobal('fetch', fetchMock);
    const caller = new AbortController();
    setTimeout(() => caller.abort(), 5_000);
    const out = await run(call(caller.signal));
    expect(out.error?.name).toBe('AbortError');
    expect(out.ms).toBe(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('control: a short Retry-After still waits, retries and succeeds', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(limited('2')).mockResolvedValueOnce(ok());
    vi.stubGlobal('fetch', fetchMock);
    const out = await run(call());
    expect((out.value as { completion: string }).completion).toBe('three');
    expect(out.ms).toBe(2_000);
    expect(waits()).toHaveLength(1);
    expect(waits()[0]).toMatchObject({ action: 'wait', waitMs: 2_000 });
  });

  it('a live turn is told of each wait it will sit through, not of a 1 s one or a wait that is refused (issue 7729)', async () => {
    const told: number[] = [];
    const turn = () => withProviderWaits((ms) => { told.push(ms); }, () => call());
    vi.stubGlobal('fetch', vi.fn(async () => limited('60')));
    await run(turn());
    expect(told, 'the second 60 s is refused, so only the first is told').toEqual([60_000]);
    told.length = 0;
    vi.stubGlobal('fetch', vi.fn(async () => limited()));
    await run(turn());
    expect(told, '1 s is over before it can be read').toEqual([2_000]);
  });

  it('control: no Retry-After backs off 1 s then 2 s, then gives up on the third 429', async () => {
    const fetchMock = vi.fn(async () => limited());
    vi.stubGlobal('fetch', fetchMock);
    const out = await run(call());
    expect(out.error?.message).toMatch(/^google_429: .*RESOURCE_EXHAUSTED/);
    expect(out.ms).toBe(3_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(waits().map((w) => [w.waitMs, w.action, w.reasonCode])).toEqual([[1000, 'wait', undefined], [2000, 'wait', undefined], [4000, 'give_up', 'rate_limit_attempts_exhausted']]);
    expect(waits()[0]).not.toHaveProperty('retryAfterMs');
  });

  it('an embeddings call is logged and bounded too', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => limited('3600')));
    const out = await run(dispatchEmbeddings({ provider: 'google', model: 'synthetic-embed', apiKey: CREDENTIAL, texts: [PROMPT], dimensions: 8 }));
    expect(out.error?.message).toMatch(/^google_429: /);
    expect(waits()[0]).toMatchObject({ provider: 'google', model: 'synthetic-embed', action: 'give_up' });
  });
});

describe('ADR 1238 — the floor log counts 429 waits', () => {
  it('a silent retry after a wait still says awaiting_response, with the wait beside it', async () => {
    // AbortSignal.timeout ignores fake timers, so drive the floor's signal by hand.
    const floor = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(floor.signal);
    let n = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (n++ === 0) return limited('5');
      return new Promise<never>((_, reject) => { init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)); });
    }));
    const settled = call().then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    floor.abort(new DOMException('floor', 'TimeoutError'));
    expect(await settled).toBeDefined();
    expect(lines.find((l) => l.msg === 'provider_dispatch_timed_out')).toMatchObject({ phase: 'awaiting_response', rateLimitWaits: 1, rateLimitWaitMs: 5_000 });
  });
});
