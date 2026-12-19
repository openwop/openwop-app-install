import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import {
  redactRequestBody, redactResponseBody, recorderMode, installNetworkRecorder, listNetworkEntries, subscribeNetworkEntries, clearNetworkEntries,
  type NetworkEntry,
} from '../networkRecorder.js';

/**
 * Guards the threat-model-secret-leakage invariant for the in-app network
 * recorder (ADR 0196 Gate B — the inspector shows raw bodies): plaintext credential
 * material submitted through `fetch` must never be buffered or mirrored to
 * sessionStorage. Two layers are witnessed:
 *   - the pure redactors — the route-level drop is asserted EXACTLY (a `not.toContain`
 *     was masked by the field scrub, which also removes a `value` field), and the
 *     field-level scrub on any other route;
 *   - the capture-time WIRING — the real `installNetworkRecorder` over a stubbed
 *     `fetch`: request bodies, response bodies and SSE event payloads reach the
 *     buffer and its sessionStorage mirror redacted.
 * DTC-4: recognized credential query values are removed from captured diagnostic
 * URLs and echoes, including restored mirror rows. The original fetch request,
 * response and error remain with their caller; source tests use closed fixtures.
 *
 * Sabotage that turns it red: un-anchoring/narrowing the BYOK route regexes, dropping
 * a name from SECRET_FIELD_KEYS, or calling the raw body instead of
 * redactRequestBody / redactResponseBody at the three capture sites.
 */
describe('networkRecorder redaction (threat-model-secret-leakage)', () => {
  const SECRET = 'sk-live-PLAINTEXT-KEY-do-not-store';

  it('drops the BYOK secrets POST body entirely', () => {
    const body = JSON.stringify({ credentialRef: 'openai:default', value: SECRET });
    const out = redactRequestBody('/host/openwop-app/byok/secrets', body);
    expect(out).toBe('[redacted: credential request body]');
    expect(out).not.toContain(SECRET);
  });

  it('redacts the same route behind the /api Firebase rewrite', () => {
    const body = JSON.stringify({ credentialRef: 'x', value: SECRET });
    expect(redactRequestBody('/api/host/openwop-app/byok/secrets', body)).toBe('[redacted: credential request body]');
  });

  it('redacts the DELETE-by-ref subpath form too', () => {
    const body = JSON.stringify({ value: SECRET });
    expect(redactRequestBody('/host/openwop-app/byok/secrets/openai:default', body)).toBe('[redacted: credential request body]');
  });

  it('scrubs secret-named fields on unknown routes (defense in depth)', () => {
    const body = JSON.stringify({ apiKey: SECRET, nested: { password: SECRET }, harmless: 1 });
    const out = redactRequestBody('/v1/runs', body)!;
    expect(out).not.toContain(SECRET);
    expect(out).toContain('harmless');
    expect(out).toContain('[redacted]');
  });

  it('leaves non-secret bodies untouched', () => {
    const body = JSON.stringify({ workflow: 'demo', input: { q: 'hi' } });
    expect(redactRequestBody('/v1/runs', body)).toBe(body);
  });

  it('passes through undefined / non-JSON bodies unchanged', () => {
    expect(redactRequestBody('/v1/runs', undefined)).toBeUndefined();
    expect(redactRequestBody('/v1/runs', 'not json')).toBe('not json');
  });

  // Response bodies are mirrored to sessionStorage once prod capture is enabled
  // (VITE_ENABLE_NETWORK_RECORDER), so they get the same redaction discipline.
  it('drops the BYOK secrets response body entirely (route-level)', () => {
    const body = JSON.stringify({ credentialRefs: ['openai:default'] });
    expect(redactResponseBody('/host/openwop-app/byok/secrets', body)).toBe('[redacted: credential response body]');
    expect(redactResponseBody('/api/host/openwop-app/byok/secrets', body)).toBe('[redacted: credential response body]');
  });

  it('scrubs secret-named fields in a response body (defense in depth)', () => {
    const body = JSON.stringify({ ok: true, token: SECRET, nested: { apiKey: SECRET }, harmless: 1 });
    const out = redactResponseBody('/host/openwop-app/connections/x', body)!;
    expect(out).not.toContain(SECRET);
    expect(out).toContain('harmless');
    expect(out).toContain('[redacted]');
  });

  it('leaves benign + non-JSON response bodies untouched', () => {
    const body = JSON.stringify({ runId: 'r-1', status: 'running' });
    expect(redactResponseBody('/v1/runs/r-1', body)).toBe(body);
    expect(redactResponseBody('/v1/runs', undefined)).toBeUndefined();
    expect(redactResponseBody('/v1/runs', 'not json')).toBe('not json');
  });
});

describe('capture-time redaction (the real recorder wrapper)', () => {
  const SECRET = 'sk-live-WIRED-KEY-do-not-store';
  const INVITE = 'inv-tok-PLAINTEXT-do-not-store';
  const STORAGE_KEY = 'openwop.networkRecorder.v1';
  const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

  const LEGACY_SECRET = 'dtc4-legacy-query-fixture';
  const legacyPath = `/api/runs/dtc4-legacy?token=${LEGACY_SECRET}&q=kept`;
  const MALFORMED_SECRET = 'dtc4-malformed-known-payload-fixture';
  const malformedPath = `/api/runs/dtc4-hydrated-malformed?token=${MALFORMED_SECRET}&q=kept`;
  const malformedContainerPath = `/api/runs/dtc4-hydrated-container?token=${MALFORMED_SECRET}&q=kept`;
  let mirrorBeforeCapture: string | null | undefined;
  let mirrorImmediatelyAfterInstall: string | null | undefined;
  const transport = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url.includes('/byok/secrets')) return json({ credentialRefs: ['openai:default'] });
    if (url.includes('/connections/')) return json({ ok: true, token: SECRET, harmless: 1 });
    if (url.includes('/events')) {
      const body = new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new TextEncoder().encode(`data: {"token":"${SECRET}","harmless":1}\n\n`)); c.close(); },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return json({ ok: true });
  });
  beforeAll(() => {
    mirrorBeforeCapture = window.sessionStorage.getItem(STORAGE_KEY);
    // A legacy serialized diagnostic fixture, not evidence of an old writer run.
    const url = window.location.origin + legacyPath;
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify([{
      id: 'dtc4-legacy', method: 'GET', url, path: legacyPath, startedAt: 1,
      finishedAt: 2, kind: 'rest', status: 200, ok: true,
      error: `legacy failure echoes ${LEGACY_SECRET}`,
      requestBody: JSON.stringify({ next: url }), responseBody: JSON.stringify({ next: url }),
      sseEvents: [{ at: 2, data: JSON.stringify({ next: url }) }],
    }, {
      id: 'dtc4-hydrated-malformed', method: 'GET',
      url: window.location.origin + malformedPath, path: malformedPath, startedAt: 1,
      finishedAt: 3, kind: 'sse', status: 200, ok: true,
      requestBody: { message: MALFORMED_SECRET }, responseBody: [{ message: MALFORMED_SECRET }],
      error: { message: MALFORMED_SECRET },
      sseEvents: [
        { at: 3, data: MALFORMED_SECRET },
        { at: 3, data: { message: MALFORMED_SECRET } },
        { at: { message: MALFORMED_SECRET }, data: 'invalid timestamp' },
        MALFORMED_SECRET, null,
      ],
    }, {
      id: 'dtc4-hydrated-container', method: 'GET',
      url: window.location.origin + malformedContainerPath, path: malformedContainerPath, startedAt: 1,
      finishedAt: 4, kind: 'sse', status: 200, ok: true,
      requestBody: [{ message: MALFORMED_SECRET }], responseBody: { message: MALFORMED_SECRET },
      error: [MALFORMED_SECRET], sseEvents: { data: MALFORMED_SECRET },
    }]));
    vi.stubGlobal('fetch', transport);
    installNetworkRecorder();
    mirrorImmediatelyAfterInstall = window.sessionStorage.getItem(STORAGE_KEY);
  });
  afterAll(async () => {
    if (mirrorBeforeCapture === undefined) return;
    try {
      // Drive the real coalesced writer to completion before restoring prior data.
      clearNetworkEntries();
      await vi.waitFor(() => expect(window.sessionStorage.getItem(STORAGE_KEY)).toBe('[]'));
    } finally {
      if (mirrorBeforeCapture === null) window.sessionStorage.removeItem(STORAGE_KEY);
      else window.sessionStorage.setItem(STORAGE_KEY, mirrorBeforeCapture);
    }
  });

  const entry = (path: string) => listNetworkEntries().find((e) => e.path === path);
  /** Positive control first (the mirror holds THIS row), then the leak check. */
  async function mirrorHoldsRedacted(pathFragment: string, secret: string): Promise<void> {
    await vi.waitFor(() => expect(window.sessionStorage.getItem(STORAGE_KEY) ?? '').toContain(pathFragment));
    expect(window.sessionStorage.getItem(STORAGE_KEY)).not.toContain(secret);
  }

  it('a BYOK secrets POST body is buffered as the route-level marker, never the plaintext', async () => {
    await window.fetch('/api/host/openwop-app/byok/secrets', {
      method: 'POST', body: JSON.stringify({ credentialRef: 'openai:default', value: SECRET }),
    });
    const e = entry('/api/host/openwop-app/byok/secrets');
    expect(e?.requestBody).toBe('[redacted: credential request body]');
    expect(e?.responseBody).toBe('[redacted: credential response body]');
    await mirrorHoldsRedacted('/api/host/openwop-app/byok/secrets', SECRET);
  });

  it('a secret-named field in a captured RESPONSE body is scrubbed in the buffer and the mirror', async () => {
    await window.fetch('/api/host/openwop-app/connections/x');
    const body = entry('/api/host/openwop-app/connections/x')?.responseBody ?? '';
    expect(body).toContain('harmless');
    expect(body).toContain('[redacted]');
    expect(body).not.toContain(SECRET);
    await mirrorHoldsRedacted('/api/host/openwop-app/connections/x', SECRET);
  });

  it('a secret-named field in an SSE event payload is scrubbed before it reaches the timeline', async () => {
    const res = await window.fetch('/api/runs/r-sec/events');
    await res.text();
    await vi.waitFor(() => expect(entry('/api/runs/r-sec/events')?.finishedAt).toBeTypeOf('number'));
    const events = entry('/api/runs/r-sec/events')?.sseEvents ?? [];
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toContain('harmless');
    expect(events[0]!.data).not.toContain(SECRET);
    await mirrorHoldsRedacted('/api/runs/r-sec/events', SECRET);
  });

  function capturedRow(prefix: string): NetworkEntry {
    const rows = listNetworkEntries().filter((row) => row.path.startsWith(prefix));
    expect(rows, 'fixture: exactly one full-capture row reached the public list').toHaveLength(1);
    const row = rows[0];
    if (!row) throw new Error('fixture: the recorder did not capture the request');
    return row;
  }
  function expectForwarded(input: RequestInfo | URL, init?: RequestInit): void {
    const call = transport.mock.calls.at(-1);
    if (!call) throw new Error('fixture: native fetch was not reached');
    expect(call[0], 'the native input object/string is preserved').toBe(input);
    expect(call[1], 'the native init object is preserved').toBe(init);
  }

  // DTC-4: reach one actual captured invite request before the privacy oracle.
  it('DTC-4: a credential in the URL query (invite preview ?token=) is not buffered or mirrored', async () => {
    const input = `/api/host/openwop-app/orgs/invitations/preview?token=${INVITE}`;
    const response = await window.fetch(input);
    expect(response.status, 'fixture: the closed transport answered').toBe(200);
    expectForwarded(input);
    const rows = listNetworkEntries().filter((e) => e.path.startsWith('/api/host/openwop-app/orgs/invitations/preview'));
    expect(rows).toHaveLength(1);
    if (!rows[0]) throw new Error('fixture: the invite request did not reach capture');
    await mirrorHoldsRedacted('/invitations/preview', INVITE);
    expect(rows[0]!.url).not.toContain(INVITE);
    expect(rows[0]!.path).not.toContain(INVITE);
  });

  it('redacts duplicate, encoded and case-varied credential query names without mutating a URL transport', async () => {
    const prefix = '/api/runs/dtc4-duplicates';
    const raw = `${window.location.origin}${prefix}?token=first%26credential&%54oKeN=second-credential&api%5Fkey=third-credential&access_token=fourth-credential&q=kept%2Bvalue&token=fifth-credential`;
    const input = new URL(raw);
    const init: RequestInit = { headers: { 'x-dtc4': 'closed' } };
    const snapshots: Array<readonly NetworkEntry[]> = [];
    const unsubscribe = subscribeNetworkEntries((rows) => snapshots.push(rows));
    try {
      const response = await window.fetch(input, init);
      expect(response.status).toBe(200);
      expectForwarded(input, init);
      expect(input.href, 'no transport URL/searchParams mutation').toBe(raw);
      const row = capturedRow(prefix);
      await mirrorHoldsRedacted(prefix, 'first%26credential');
      const safe = `${prefix}?token=[redacted]&%54oKeN=[redacted]&api%5Fkey=[redacted]&access_token=[redacted]&q=kept%2Bvalue&token=[redacted]`;
      expect(row.url).toBe(window.location.origin + safe);
      expect(row.path).toBe(safe);
      expect(snapshots.some((rows) => rows.some((entry) => entry.path.startsWith(prefix))), 'subscription actually received this request').toBe(true);
      for (const value of ['first%26credential', 'second-credential', 'third-credential', 'fourth-credential', 'fifth-credential']) {
        expect(JSON.stringify(row)).not.toContain(value);
        expect(JSON.stringify(snapshots)).not.toContain(value);
        expect(window.sessionStorage.getItem(STORAGE_KEY)).not.toContain(value);
      }
    } finally { unsubscribe(); }
  });

  it('does not echo a value whose query name has malformed encoding, while the native request is unchanged', async () => {
    const prefix = '/api/runs/dtc4-malformed';
    const input = `${prefix}?to%ZZken=malformed-query-fixture&q=keep`;
    const response = await window.fetch(input);
    expect(response.status).toBe(200);
    expectForwarded(input);
    const row = capturedRow(prefix);
    await mirrorHoldsRedacted(prefix, 'malformed-query-fixture');
    expect(row.url).toBe(`${prefix}?to%ZZken=[redacted]&q=keep`);
    expect(row.path).toBe(`${prefix}?to%ZZken=[redacted]&q=keep`);
  });

  it('preserves benign query bytes and a Request/init transport in actual full capture', async () => {
    const path = '/api/runs/dtc4-benign?q=A%2BB+word&limit=2&filter%5Bkind%5D=note';
    const input = new Request(window.location.origin + path);
    const init: RequestInit = { cache: 'no-store' };
    const response = await window.fetch(input, init);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expectForwarded(input, init);
    const row = capturedRow('/api/runs/dtc4-benign');
    await vi.waitFor(() => expect(window.sessionStorage.getItem(STORAGE_KEY) ?? '').toContain('dtc4-benign'));
    expect(row.url).toBe(input.url);
    expect(row.path).toBe(path);
    expect(row.responseBody).toBe(JSON.stringify({ ok: true }));
  });

  it('keeps the original fetch rejection with its caller and redacts its diagnostic credential echo', async () => {
    const prefix = '/api/runs/dtc4-error';
    const secret = 'dtc4-error-query-fixture';
    const input = `${prefix}?token=${secret}&q=keep`;
    const failure = new Error(`native failure echoes ${secret} without a query label`);
    transport.mockRejectedValueOnce(failure);
    await expect(window.fetch(input)).rejects.toBe(failure);
    expectForwarded(input);
    const row = capturedRow(prefix);
    await mirrorHoldsRedacted(prefix, secret);
    expect(row.error).toBe('[redacted: credential request error]');
    expect(JSON.stringify(row)).not.toContain(secret);
  });

  it('redacts query credentials echoed inside captured JSON without changing request or response bodies in transport', async () => {
    const prefix = '/api/runs/dtc4-body-echo';
    const secret = 'dtc4-body-query-fixture';
    const echo = `/api/next?token=${secret}&q=keep`;
    const init: RequestInit = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ next: echo }) };
    transport.mockResolvedValueOnce(json({ next: echo, harmless: 'dtc4-body-positive' }));
    const response = await window.fetch(prefix, init);
    expect(response.status).toBe(200);
    expect(await response.json(), 'the caller receives the unchanged native payload').toEqual({ next: echo, harmless: 'dtc4-body-positive' });
    expectForwarded(prefix, init);
    expect(init.body).toBe(JSON.stringify({ next: echo }));
    const row = capturedRow(prefix);
    await mirrorHoldsRedacted('dtc4-body-positive', secret);
    const safe = '/api/next?token=[redacted]&q=keep';
    expect(row.requestBody).toBe(JSON.stringify({ next: safe }));
    expect(row.responseBody).toBe(JSON.stringify({ next: safe, harmless: 'dtc4-body-positive' }));
  });

  it('redacts an echoed SSE query credential in list and mirror while forwarding the original frame bytes', async () => {
    const input = '/api/runs/dtc4-sse/events';
    const secret = 'dtc4-sse-query-fixture';
    const next = `/api/next?api_key=${secret}&q=keep`;
    const frame = `data: ${JSON.stringify({ event: 'dtc4-sse-payload', next })}\n\n`;
    transport.mockResolvedValueOnce(new Response(frame, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const response = await window.fetch(input);
    expect(response.status).toBe(200);
    expect(await response.text(), 'recording does not change caller stream bytes').toBe(frame);
    expectForwarded(input);
    const row = capturedRow(input);
    expect(row.kind).toBe('sse');
    expect(row.finishedAt, 'the actual stream ended').toBeTypeOf('number');
    expect(row.sseEvents, 'the actual SSE parser captured one event').toHaveLength(1);
    const event = row.sseEvents?.[0];
    if (!event) throw new Error('fixture: no actual captured SSE event');
    await mirrorHoldsRedacted('dtc4-sse-payload', secret);
    expect(event.data).toBe(JSON.stringify({ event: 'dtc4-sse-payload', next: '/api/next?api_key=[redacted]&q=keep' }));
  });

  it('drops opaque credential echoes from captured request and response fields of a credential-query request only', async () => {
    const prefix = '/api/runs/dtc4-opaque-body';
    const secret = 'dtc4-opaque-query-fixture';
    const input = `${prefix}?token=${secret}&q=keep`;
    const init: RequestInit = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: secret }) };
    transport.mockResolvedValueOnce(json({ message: secret, positive: 'dtc4-opaque-positive' }));
    const response = await window.fetch(input, init);
    expect(response.status).toBe(200);
    expect(await response.json(), 'the native response remains unredacted for its caller').toEqual({ message: secret, positive: 'dtc4-opaque-positive' });
    expectForwarded(input, init);
    expect(init.body).toBe(JSON.stringify({ message: secret }));
    const row = capturedRow(prefix);
    await mirrorHoldsRedacted(prefix, secret);
    expect(row.requestBody).toBe('[redacted: credential request body]');
    expect(row.responseBody).toBe('[redacted: credential response body]');
  });

  it('drops an opaque captured SSE echo on a credential-query request without changing its stream', async () => {
    const prefix = '/api/runs/dtc4-opaque-sse/events';
    const secret = 'dtc4-opaque-sse-fixture';
    const input = `${prefix}?token=${secret}`;
    const frame = `data: ${secret}\n\n`;
    transport.mockResolvedValueOnce(new Response(frame, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const snapshots: Array<readonly NetworkEntry[]> = [];
    const unsubscribe = subscribeNetworkEntries((rows) => snapshots.push(rows));
    try {
      const response = await window.fetch(input);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(frame);
      expectForwarded(input);
      const row = capturedRow(prefix);
      expect(row.kind).toBe('sse');
      expect(row.finishedAt).toBeTypeOf('number');
      expect(row.sseEvents).toHaveLength(1);
      const event = row.sseEvents?.[0];
      if (!event) throw new Error('fixture: no actual captured opaque SSE event');
      await vi.waitFor(() => expect(window.sessionStorage.getItem(STORAGE_KEY) ?? '').toContain(JSON.stringify(event)));
      await mirrorHoldsRedacted(prefix, secret);
      expect(event.data).toBe('[redacted: credential response body]');
      expect(snapshots.some((rows) => rows.some((entry) => entry.id === row.id && entry.sseEvents?.length === 1)), 'subscription reached an actual event before or at stream close').toBe(true);
      expect(JSON.stringify(snapshots), 'even transient event snapshots are sanitized').not.toContain(secret);
    } finally { unsubscribe(); }
  });

  it('sanitizes legacy mirror rows before list/subscription exposure and rewrites only the sanitized diagnostic copy', async () => {
    const row = capturedRow('/api/runs/dtc4-legacy');
    const snapshots: Array<readonly NetworkEntry[]> = [];
    const unsubscribe = subscribeNetworkEntries((rows) => snapshots.push(rows));
    try {
      expect(row.id).toBe('dtc4-legacy');
      expect(snapshots.some((rows) => rows.some((entry) => entry.id === row.id)), 'immediate subscription readback reached the legacy row').toBe(true);
      await mirrorHoldsRedacted('dtc4-legacy', LEGACY_SECRET);
      expect(JSON.stringify(row)).not.toContain(LEGACY_SECRET);
      expect(JSON.stringify(snapshots)).not.toContain(LEGACY_SECRET);
      expect(mirrorImmediatelyAfterInstall ?? '').not.toContain(LEGACY_SECRET);
      expect(row.path).toBe('/api/runs/dtc4-legacy?token=[redacted]&q=kept');
      expect(row.error).toBe('[redacted: credential request error]');
      expect(row.finishedAt).toBe(2);
      expect(row.unfinishedAtReload).toBeUndefined();
    } finally { unsubscribe(); }
  });

  it('omits malformed known legacy payload slots before real list, subscription and mirror readback', async () => {
    const row = capturedRow('/api/runs/dtc4-hydrated-malformed');
    const container = capturedRow('/api/runs/dtc4-hydrated-container');
    const snapshots: Array<readonly NetworkEntry[]> = [];
    const unsubscribe = subscribeNetworkEntries((rows) => snapshots.push(rows));
    try {
      expect(row.id).toBe('dtc4-hydrated-malformed');
      expect(container.id).toBe('dtc4-hydrated-container');
      for (const entry of [row, container]) {
        expect(entry.method).toBe('GET');
        expect(entry.status).toBe(200);
        expect(snapshots.some((rows) => rows.some((snapshot) => snapshot.id === entry.id)), 'subscription actually reached each hydrated row').toBe(true);
        await vi.waitFor(() => expect(window.sessionStorage.getItem(STORAGE_KEY) ?? '').toContain(entry.id));
      }
      // Actual rows/subscription/mirror exist before this semantic privacy oracle.
      expect(JSON.stringify(row)).not.toContain(MALFORMED_SECRET);
      expect(JSON.stringify(container)).not.toContain(MALFORMED_SECRET);
      expect(JSON.stringify(snapshots)).not.toContain(MALFORMED_SECRET);
      expect(window.sessionStorage.getItem(STORAGE_KEY)).not.toContain(MALFORMED_SECRET);
      expect(mirrorImmediatelyAfterInstall ?? '').not.toContain(MALFORMED_SECRET);
      for (const entry of [row, container]) {
        expect(entry.requestBody).toBeUndefined();
        expect(entry.responseBody).toBeUndefined();
        expect(entry.error).toBeUndefined();
        expect(entry.path).toContain('token=[redacted]&q=kept');
      }
      expect(row.finishedAt).toBe(3);
      expect(row.sseEvents).toEqual([{ at: 3, data: '[redacted: credential response body]' }]);
      expect(container.finishedAt).toBe(4);
      expect(container.sseEvents).toBeUndefined();
    } finally { unsubscribe(); }
  });

});

describe('recorderMode (prod keeps the cold-start liveness tap)', () => {
  it('dev → full capture', () => {
    expect(recorderMode({ PROD: false })).toBe('full');
  });
  it('prod without opt-in → liveness only (NOT off — preserves recordLastSuccess)', () => {
    expect(recorderMode({ PROD: true })).toBe('liveness');
  });
  it('prod with opt-in → full capture', () => {
    expect(recorderMode({ PROD: true, VITE_ENABLE_NETWORK_RECORDER: '1' })).toBe('full');
  });
  it('hard opt-out → off (unmodified fetch) regardless of env', () => {
    expect(recorderMode({ PROD: false, VITE_DISABLE_NETWORK_RECORDER: '1' })).toBe('off');
    expect(recorderMode({ PROD: true, VITE_DISABLE_NETWORK_RECORDER: '1' })).toBe('off');
  });
});
