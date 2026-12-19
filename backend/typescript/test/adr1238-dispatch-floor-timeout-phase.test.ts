/**
 * ADR 1238 — when dispatchChat's default timeout floor fires, the log says where
 * the call stalled.
 *
 * Prod 2026-12-14 (C6 smoke #2, run 3bd382bf…, after #6810): a chat-lane Gemini
 * turn failed at 120 s with only "The operation was aborted due to timeout". The
 * chat lane calls dispatchChat with no signal, so the floor in providers/dispatch.ts
 * aborted it. aiProvidersHost was not involved, so provider_call_timed_out never
 * fired, and dispatchGoogle logs nothing until its stream ends. Nothing told
 * "Google never answered" apart from "Google answered, then the stream stalled".
 *
 * Red when: the floor fires silently, the phase is wrong, or the line carries the
 * credential or model output.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.stubEnv('OPENWOP_PROVIDER_DISPATCH_TIMEOUT_MS', '80');
const { dispatchChat } = await import('../src/providers/dispatch.js');

const CREDENTIAL = 'synthetic-google-credential';
const MODEL_TEXT = 'partial model text about the user';
type Line = Record<string, unknown>;
let lines: Line[] = [];
const capture = (chunk: unknown): boolean => {
  for (const l of String(chunk).split('\n')) { if (!l.trim()) continue; try { lines.push(JSON.parse(l) as Line); } catch { /* not a log line */ } }
  return true;
};
const call = (signal?: AbortSignal) => dispatchChat({
  provider: 'google', model: 'gemini-3.8-flash', apiKey: CREDENTIAL,
  messages: [{ role: 'user', content: 'how many workflows?' }], maxTokens: 64,
  ...(signal ? { signal } : {}),
});

/** A fetch that rejects when the request's signal aborts, like undici. */
const abortable = (init: RequestInit | undefined, onAbort: () => void = () => {}) => new Promise<never>((_, reject) => {
  init?.signal?.addEventListener('abort', () => { onAbort(); reject(init.signal!.reason); });
});

/** A 200 SSE response that sends `events` and then never closes until aborted. */
const stalledStream = (init: RequestInit | undefined, events: string[]): Response => {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const e of events) controller.enqueue(enc.encode(`data: ${e}\n\n`));
      init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason));
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

beforeEach(() => {
  lines = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(capture as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture as never);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const timedOut = () => lines.filter((l) => l.msg === 'provider_dispatch_timed_out');
const noSecrets = () => {
  const all = JSON.stringify(lines);
  expect(all).not.toContain(CREDENTIAL);
  expect(all).not.toContain(MODEL_TEXT);
};

describe('ADR 1238 — the dispatch floor logs where the call stalled', () => {
  it('no response at all → phase awaiting_response', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => abortable(init)));
    await expect(call()).rejects.toThrow();
    expect(timedOut()).toHaveLength(1);
    expect(timedOut()[0]).toMatchObject({ provider: 'google', model: 'gemini-3.8-flash', timeoutMs: 80, phase: 'awaiting_response', chunks: 0, code: 'provider_timed_out' });
    expect(timedOut()[0]).not.toHaveProperty('status');
    noSecrets();
  });

  it('200 with no stream events → phase awaiting_first_chunk', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => stalledStream(init, [])));
    await expect(call()).rejects.toThrow();
    expect(timedOut()).toHaveLength(1);
    expect(timedOut()[0]).toMatchObject({ phase: 'awaiting_first_chunk', status: 200, chunks: 0 });
    expect(typeof timedOut()[0]!.msToResponse).toBe('number');
    noSecrets();
  });

  it('a stream that stalls mid-reply → phase streaming, with the chunk count', async () => {
    const chunk = JSON.stringify({ candidates: [{ content: { parts: [{ text: MODEL_TEXT }] } }] });
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => stalledStream(init, [chunk, chunk])));
    await expect(call()).rejects.toThrow();
    expect(timedOut()).toHaveLength(1);
    expect(timedOut()[0]).toMatchObject({ phase: 'streaming', status: 200, chunks: 2 });
    expect(typeof timedOut()[0]!.msSinceLastChunk).toBe('number');
    noSecrets();
  });

  it('control: a caller-supplied signal owns its deadline, so the floor logs nothing', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => abortable(init)));
    await expect(call(AbortSignal.timeout(30))).rejects.toThrow();
    expect(timedOut()).toHaveLength(0);
  });

  it('control: a reply that finishes in time logs nothing', async () => {
    const done = JSON.stringify({ candidates: [{ content: { parts: [{ text: 'three' }] }, finishReason: 'STOP' }] });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`data: ${done}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } })));
    const out = await call();
    expect(out.completion).toBe('three');
    expect(timedOut()).toHaveLength(0);
  });
});
