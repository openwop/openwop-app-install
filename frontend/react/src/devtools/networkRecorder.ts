/**
 * In-process network recorder for the sample app.
 *
 * Wraps `window.fetch` once at app boot and captures every backend
 * call (REST + SSE) into a bounded in-memory ring buffer. The
 * NetworkPanel component subscribes to the recorder and renders a
 * Chrome-DevTools-style list scoped to OpenWOP traffic — give users
 * a way to see the wire-shape behind the AI chat / builder / keys
 * pages without opening DevTools.
 *
 * Scope notes:
 * - Only captures requests routed through `fetch`. In **bearer-mode**,
 *   `subscribeToRun` routes through the SDK's `streamEvents()` which is
 *   fetch + ReadableStream, so the initial subscribe is captured (the
 *   long-lived stream's individual events are not surfaced through the
 *   fetch hook — they're observable separately via a `subscribeToRun`
 *   callback if a downstream component wires that in). In **cookie-mode**,
 *   the same `subscribeToRun` falls back to native `EventSource` (since
 *   the SDK's `streamEvents` doesn't expose a fetch-credentials option to
 *   carry `openwop.session`), and EventSource subscribes are NOT captured
 *   by this recorder — they bypass fetch entirely.
 * - Request bodies are recorded only when JSON-ish (avoids logging
 *   binary uploads). Response bodies are truncated to 16KB to keep
 *   localStorage / memory bounded.
 * - The buffer survives reload: the last `PERSIST_MAX` entries are
 *   mirrored to `sessionStorage` (throttled, quota-safe, response bodies
 *   re-truncated to `PERSIST_RESPONSE_BYTES`) and rehydrated on boot, so a
 *   hot-reload or accidental refresh doesn't wipe the record. It stays
 *   tab-scoped (sessionStorage, not localStorage) so it doesn't outlive the
 *   session or leak across tabs.
 *
 * Diagnostic capture (body buffering + sessionStorage mirror) is default-on in
 * dev, default-OFF in production. Request bodies are credential-redacted (see
 * redactRequestBody) for defense in depth. In production the wrapper still
 * installs a liveness-only tap (recordLastSuccess for the cold-start card) —
 * no bodies, no buffer, no sessionStorage. Enable full capture in prod with
 * VITE_ENABLE_NETWORK_RECORDER=1; leave window.fetch fully unmodified with
 * VITE_DISABLE_NETWORK_RECORDER=1.
 */

import { recordLastSuccess } from './lastSuccess.js';
import { config as backendConfig } from '../client/config.js';

const MAX_ENTRIES = 200;
const MAX_RESPONSE_BYTES = 16 * 1024;
const STORAGE_KEY = 'openwop.networkRecorder.v1';
const PERSIST_MAX = 50;
const PERSIST_RESPONSE_BYTES = 4 * 1024;
const PERSIST_SSE_EVENTS = 20;

export type NetworkEntryKind = 'rest' | 'sse';

export interface NetworkEntry {
  id: string;
  method: string;
  url: string;
  /** Origin-relative path for tighter UI rendering. */
  path: string;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  status?: number;
  ok?: boolean;
  kind: NetworkEntryKind;
  requestBody?: string;
  responseBody?: string;
  responseTruncated?: boolean;
  error?: string;
  /** For SSE entries, captured event deltas appear here in order. */
  sseEvents?: Array<{ at: number; data: string }>;
  /** The tap stopped RECORDING events at its per-entry cap. The stream itself runs on;
   *  its row still finishes when the stream really ends. */
  sseEventsTruncated?: boolean;
  /** How many captured events the sessionStorage mirror dropped (it keeps the FIRST
   *  `PERSIST_SSE_EVENTS`); only ever set on a row restored after a reload. */
  sseEventsDropped?: number;
  /** The page reloaded while this request was still open, so its end is unknown. */
  unfinishedAtReload?: boolean;
}

type Listener = (entries: readonly NetworkEntry[]) => void;

const entries: NetworkEntry[] = [];
const listeners = new Set<Listener>();
let installed = false;

let persistScheduled = false;

function canPersist(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return !!window.sessionStorage;
  } catch {
    return false; // access can throw under strict privacy settings
  }
}

/** Mirror the tail of the buffer to sessionStorage, coalescing the burst of
 *  push+update calls in one tick into a single write. Quota-safe: on failure
 *  it drops the persisted copy rather than throwing into the fetch hook. */
function schedulePersist(): void {
  if (persistScheduled || !canPersist()) return;
  persistScheduled = true;
  setTimeout(() => {
    persistScheduled = false;
    try {
      const trimmed = entries.slice(-PERSIST_MAX).map((e) => {
        const safe = redactEntryCredentials(e);
        let out = safe.responseBody && safe.responseBody.length > PERSIST_RESPONSE_BYTES
          ? { ...safe, responseBody: safe.responseBody.slice(0, PERSIST_RESPONSE_BYTES), responseTruncated: true }
          : safe;
        // The live timeline can hold 100 × 2 KB; the mirror keeps its FIRST events (the
        // panel's labels say "first N") and records how many it dropped, so a restored
        // row can say it is partial instead of silently shrinking.
        if (out.sseEvents && out.sseEvents.length > PERSIST_SSE_EVENTS) {
          out = { ...out, sseEvents: out.sseEvents.slice(0, PERSIST_SSE_EVENTS), sseEventsDropped: (out.sseEventsDropped ?? 0) + out.sseEvents.length - PERSIST_SSE_EVENTS };
        }
        return out;
      });
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
    } catch {
      // QuotaExceededError / serialization failure — discard the persisted
      // mirror; the in-memory buffer is the source of truth and is unaffected.
      try { window.sessionStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
    }
  }, 0);
}

/** Rehydrate the buffer from sessionStorage on boot. No-op if the buffer
 *  already has entries (don't clobber a live session) or the persisted state
 *  is absent/corrupt. Existing mirrors are retired, sanitized, then rewritten
 *  only when full capture is enabled; liveness/off modes do not read them. */
function hydrateFromStorage(): void {
  if (!canPersist() || entries.length > 0) return;
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    // Retire the old diagnostic mirror before exposing restored rows. Full capture
    // rewrites only sanitized rows through notify; storage failures remain best-effort.
    window.sessionStorage.removeItem(STORAGE_KEY);
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    for (const e of parsed as NetworkEntry[]) {
      if (!e || typeof e.id !== 'string' || typeof e.url !== 'string') continue;
      const safe = redactEntryCredentials({ ...e, path: typeof e.path === 'string' ? e.path : relativePath(e.url) });
      // A request still open when the page unloaded (an event stream usually is) has
      // no end we can know. Restored as-is it would read "still running" forever.
      entries.push(safe.finishedAt === undefined && safe.error === undefined ? { ...safe, unfinishedAtReload: true } : safe);
    }
  } catch {
    /* corrupt persisted state — ignore and start fresh */
  }
}

function notify(): void {
  const snapshot = entries.slice();
  for (const l of listeners) {
    try { l(snapshot); } catch { /* ignore listener errors */ }
  }
  schedulePersist();
}

function push(entry: NetworkEntry): void {
  entries.push(redactEntryCredentials(entry));
  if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
  notify();
}

function update(id: string, patch: Partial<NetworkEntry>): void {
  const idx = entries.findIndex((e) => e.id === id);
  if (idx < 0) return;
  entries[idx] = redactEntryCredentials({ ...entries[idx]!, ...patch });
  notify();
}

function relativePath(url: string): string {
  try {
    const u = new URL(url, window.location.origin);
    return u.pathname + (u.search || '');
  } catch {
    return url;
  }
}

function bodyToString(body: BodyInit | null | undefined): string | undefined {
  if (body == null) return undefined;
  if (typeof body === 'string') return body.slice(0, 8 * 1024);
  // FormData / Blob / URLSearchParams / ReadableStream: skip; the
  // recorder is intentionally JSON-leaning for the sample.
  return undefined;
}

/** Routes whose request body carries plaintext credential material and must
 *  NEVER enter the recorder buffer or its sessionStorage mirror
 *  (threat-model-secret-leakage). Matched against the origin-relative path;
 *  the optional `/api/` prefix covers the Firebase Hosting rewrite, and the
 *  optional `v1/` is kept although that twin is withdrawn (ADR 0812): this is a
 *  redaction list, so an extra spelling costs nothing. BOTH must match: this is a redaction ALLOWLIST, so a spelling it
 *  fails to recognise is plaintext credential material entering the recorder
 *  buffer — the failure is silent and in the unsafe direction. The SPA moved to
 *  `/host/openwop-app/…` in one pass and these regexes did NOT move with it,
 *  because they spell the path with escapes rather than as a literal; the
 *  redaction tests are what caught it. */
const SECRET_REQUEST_PATHS: readonly RegExp[] = [
  /^\/(?:api\/)?(?:v1\/)?host\/(?:openwop-app|sample)\/byok\/secrets(?:$|\/|\?)/,
];

/** Response paths whose body COULD carry credential material. The host's
 *  responses are designed never to echo secrets (e.g. `GET /byok/secrets`
 *  returns credential *refs*, never values), so this is defense in depth: if a
 *  route ever does, its whole response body is dropped from the buffer +
 *  sessionStorage mirror. With prod capture enabled (VITE_ENABLE_NETWORK_RECORDER),
 *  response bodies are mirrored too — so they get the same redaction discipline
 *  as request bodies, not a trust-the-backend assumption. */
const SECRET_RESPONSE_PATHS: readonly RegExp[] = [
  /^\/(?:api\/)?(?:v1\/)?host\/(?:openwop-app|sample)\/byok\/secrets(?:$|\/|\?)/,
];

/** Conservative field-name denylist applied to any *other* captured body —
 *  defense in depth if a new secret-bearing route is added without updating the
 *  path lists above. Applied to BOTH request and response bodies. */
const SECRET_FIELD_KEYS = new Set([
  'value', 'apikey', 'api_key', 'secret', 'password', 'privatekey', 'private_key', 'credential', 'token',
]);

/** Query names are decoded once, case-insensitively. Reuse the body vocabulary
 *  and cover the explicit OAuth credential spellings without treating every `key`
 *  or arbitrary short value as a secret. This changes diagnostics, never transport. */
const SECRET_QUERY_KEYS = new Set([
  ...SECRET_FIELD_KEYS, 'access_token', 'refresh_token', 'id_token', 'client_secret', 'authorization',
]);

/** Preserve benign query bytes/order/duplicates. A malformed encoded NAME has no
 *  safe classification, so discard its diagnostic value rather than echo it. The
 *  lexical pass also works on a URL inside plain error text without a URL-parse
 *  fallback that could return the original credential. This is not a universal
 *  secret detector for unknown names, path tokens or arbitrary prose. */
function redactCredentialQueries(text: string): { text: string; hasCredentialQuery: boolean } {
  let hasCredentialQuery = false;
  const redacted = text.replace(/([?&])([^=&#]*)(?:=[^&#]*)?/g, (field, separator: string, key: string) => {
    let sensitive: boolean;
    try {
      sensitive = SECRET_QUERY_KEYS.has(decodeURIComponent(key.replace(/\+/g, ' ')).toLowerCase());
    } catch {
      sensitive = true;
    }
    if (!sensitive) return field;
    hasCredentialQuery = true;
    return `${separator}${key}=[redacted]`;
  });
  return { text: redacted, hasCredentialQuery };
}

/** Scrub secret-named JSON string fields and recognized credential-query syntax
 *  inside diagnostic strings. Benign fields and non-JSON text are unchanged when
 *  neither predicate matches; opaque unlabelled values need request-level suppression. */
function scrubSecretFields(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === 'string') {
      const safe = redactCredentialQueries(parsed).text;
      return safe === parsed ? body : JSON.stringify(safe);
    }
    if (parsed && typeof parsed === 'object') {
      let touched = false;
      const scrub = (o: Record<string, unknown>): void => {
        for (const k of Object.keys(o)) {
          const v = o[k];
          if (SECRET_FIELD_KEYS.has(k.toLowerCase()) && typeof v === 'string') {
            o[k] = '[redacted]';
            touched = true;
          } else if (typeof v === 'string') {
            const safe = redactCredentialQueries(v).text;
            if (safe !== v) { o[k] = safe; touched = true; }
          } else if (v && typeof v === 'object') {
            scrub(v as Record<string, unknown>);
          }
        }
      };
      scrub(parsed as Record<string, unknown>);
      return touched ? JSON.stringify(parsed) : body;
    }
  } catch {
    /* Non-JSON diagnostics still need recognized credential-query redaction. */
  }
  return redactCredentialQueries(body).text;
}

/** Strip plaintext credential material from a captured request body before it
 *  is buffered/persisted. Route-level redaction is exact; the field-level pass
 *  is best-effort JSON scrubbing. Returns the (possibly redacted) string. */
export function redactRequestBody(path: string, body: string | undefined): string | undefined {
  if (body === undefined) return undefined;
  if (SECRET_REQUEST_PATHS.some((re) => re.test(path))) {
    return '[redacted: credential request body]';
  }
  return scrubSecretFields(body);
}

/** Strip plaintext credential material from a captured RESPONSE body before it
 *  is buffered/persisted (relevant once prod capture is enabled — the response
 *  mirror is no longer dev-only). Same shape as redactRequestBody. */
export function redactResponseBody(path: string, body: string | undefined): string | undefined {
  if (body === undefined) return undefined;
  if (SECRET_RESPONSE_PATHS.some((re) => re.test(path))) {
    return '[redacted: credential response body]';
  }
  return scrubSecretFields(body);
}

/** One recorder-owned boundary for live updates, subscriptions and old mirrors.
 *  Keep the native request/response/error with the caller; only diagnostics change. */
function redactEntryCredentials(entry: NetworkEntry): NetworkEntry {
  const url = redactCredentialQueries(entry.url);
  const path = redactCredentialQueries(entry.path);
  const credentialRequest = url.hasCredentialQuery || path.hasCredentialQuery;
  const error = typeof entry.error === 'string'
    ? (credentialRequest
      ? '[redacted: credential request error]'
      : redactCredentialQueries(entry.error).text)
    : undefined;
  const requestBody = typeof entry.requestBody === 'string'
    ? (credentialRequest ? '[redacted: credential request body]' : redactRequestBody(path.text, entry.requestBody))
    : undefined;
  const responseBody = typeof entry.responseBody === 'string'
    ? (credentialRequest ? '[redacted: credential response body]' : redactResponseBody(path.text, entry.responseBody))
    : undefined;
  // Old mirrors are loosely admitted: omit malformed known payload slots rather
  // than forwarding them through the entry spread. SSE keeps only real at/data
  // pairs; no synthetic timestamp/event is manufactured for a malformed row.
  const sseEvents = Array.isArray(entry.sseEvents)
    ? entry.sseEvents
      .filter((event) => event && typeof event === 'object' && typeof event.at === 'number' && Number.isFinite(event.at) && typeof event.data === 'string')
      .map((event) => ({ at: event.at, data: credentialRequest ? '[redacted: credential response body]' : (redactResponseBody(path.text, event.data) ?? event.data) }))
    : undefined;
  // exactOptionalPropertyTypes: an optional slot is omitted, never set to undefined.
  const { error: _e, requestBody: _q, responseBody: _r, sseEvents: _s, ...rest } = entry;
  return {
    ...rest,
    url: url.text,
    path: path.text,
    ...(error !== undefined ? { error } : {}),
    ...(requestBody !== undefined ? { requestBody } : {}),
    ...(responseBody !== undefined ? { responseBody } : {}),
    ...(sseEvents !== undefined ? { sseEvents } : {}),
  };
}

export type RecorderMode = 'off' | 'liveness' | 'full';

/** Resolve the recorder mode from the Vite env (pure, testable).
 *  - 'off'      → window.fetch left unmodified (legacy hard opt-out).
 *  - 'liveness' → wrap fetch but only recordLastSuccess (prod default).
 *  - 'full'     → buffer + body capture + sessionStorage mirror. */
export function recorderMode(env: Record<string, string | boolean | undefined>): RecorderMode {
  if (env.VITE_DISABLE_NETWORK_RECORDER === '1') return 'off';
  const isProd = env.PROD === true || env.PROD === 'true';
  if (isProd && env.VITE_ENABLE_NETWORK_RECORDER !== '1') return 'liveness';
  return 'full';
}

export function installNetworkRecorder(): void {
  if (installed) return;
  if (typeof window === 'undefined') return;
  // Diagnostic capture is DEV-default-on, PROD-default-OFF. The recorder
  // captures request/response bodies (now credential-redacted, see
  // redactRequestBody), but a debug tool that mirrors traffic to
  // sessionStorage has no business being on by default in a shipped build.
  // - dev: on unless VITE_DISABLE_NETWORK_RECORDER=1 (legacy opt-out).
  // - prod: off unless VITE_ENABLE_NETWORK_RECORDER=1 (explicit opt-in).
  const env = (typeof import.meta !== 'undefined'
    ? (import.meta as { env?: Record<string, string | boolean> }).env
    : undefined) ?? {};
  // Diagnostic CAPTURE (body buffering + sessionStorage mirror) is
  // dev-default-on / prod-default-off. But the fetch wrapper ALSO marks the
  // backend alive for the cold-start warm-window card (recordLastSuccess) —
  // a production feature. So in prod we still install a liveness-only tap
  // (no bodies, no buffer, no sessionStorage); full capture stays opt-in.
  const mode = recorderMode(env);
  if (mode === 'off') return; // legacy hard opt-out: unmodified fetch
  const captureEnabled = mode === 'full';
  installed = true;
  if (captureEnabled) {
    // Restore the prior session's tail so a reload/hot-reload keeps the record.
    hydrateFromStorage();
    if (entries.length > 0) notify();
  }
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    // Only record traffic to OUR backend. The path filter alone
    // wasn't enough — third-party APIs (Firebase Auth's
    // identitytoolkit.googleapis.com/v1/accounts:lookup, etc.) share
    // the `/v1/` prefix and were being captured. Constrain by ORIGIN
    // first: same-origin OR the configured backend baseUrl.
    const path = relativePath(url);
    // Which origin is it? The SPA's own origin serves pages AND (behind the
    // Hosting `/api` rewrite) the backend; a backend on its OWN origin (dev, or
    // an absolute `baseUrl`) serves nothing but the backend.
    const origin = (() => {
      try {
        const u = new URL(url, window.location.origin);
        if (u.origin === window.location.origin) return 'spa' as const;
        if (backendConfig.baseUrl) {
          try {
            if (u.origin === new URL(backendConfig.baseUrl).origin) return 'backend' as const;
          } catch { /* a relative or malformed baseUrl names no separate origin */ }
        }
        return null;
      } catch {
        return null;
      }
    })();
    // ADR 0812 — the backend is UNVERSIONED (`/runs`, `/host/openwop-app/…`); the
    // old `/v1/` test matched nothing once v1 was withdrawn, so a backend on its
    // own origin was silently never recorded. On the SPA's origin only the
    // `/api` rewrite and discovery are backend traffic.
    const isApiPath = origin === 'backend' || path.startsWith('/api/') || path.startsWith('/.well-known/openwop');
    if (origin === null || !isApiPath) {
      return nativeFetch(input, init);
    }

    // Liveness-only tap (prod default): record that the backend answered so the
    // cold-start card can predict warm/cold, WITHOUT buffering bodies or
    // persisting anything. 401/403 still count as "container alive".
    if (!captureEnabled) {
      const res = await nativeFetch(input, init);
      if (res.status > 0 && res.status < 500) recordLastSuccess(Date.now());
      return res;
    }

    const method = (init?.method ?? (typeof input !== 'string' && !(input instanceof URL) ? input.method : 'GET')).toUpperCase();
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const startedAt = Date.now();
    const requestBody = redactRequestBody(path, bodyToString(init?.body));
    const isSse = (init?.headers && new Headers(init.headers).get('accept')?.includes('text/event-stream')) === true
      || path.includes('/events') || path.includes(':stream');

    const entry: NetworkEntry = {
      id,
      method,
      url,
      path,
      startedAt,
      kind: isSse ? 'sse' : 'rest',
      ...(requestBody !== undefined ? { requestBody } : {}),
    };
    push(entry);

    try {
      const res = await nativeFetch(input, init);
      const finishedAt = Date.now();
      // CLNP-2(c) — a live event stream is decided by what the server SENT, not by
      // the path guess above (which also matches JSON `/events` lists). Only these
      // are tapped, and only these stay open: their row finishes when the STREAM
      // ends, not when the headers arrive.
      const streaming = res.body !== null && (res.headers.get('content-type') ?? '').includes('text/event-stream');
      // Clone the response to read the body without consuming it for
      // the caller. SSE responses are streams — don't clone-read those
      // (it'd block until the stream ends).
      let responseBody: string | undefined;
      let responseTruncated = false;
      if (!isSse && !streaming) {
        try {
          const clone = res.clone();
          const text = await clone.text();
          // Redact the FULL body before truncation (truncated JSON won't parse,
          // so a secret near the cut boundary would survive a scrub-after-slice).
          const redacted = redactResponseBody(path, text) ?? text;
          responseTruncated = redacted.length > MAX_RESPONSE_BYTES;
          responseBody = responseTruncated ? redacted.slice(0, MAX_RESPONSE_BYTES) : redacted;
        } catch {
          /* ignore read errors — the original response is unaffected */
        }
      }
      update(id, {
        ...(streaming ? { kind: 'sse' as const } : { finishedAt, durationMs: finishedAt - startedAt }),
        status: res.status,
        ok: res.ok,
        ...(responseBody !== undefined ? { responseBody } : {}),
        ...(responseTruncated ? { responseTruncated } : {}),
      });
      // Mark the BE as alive for the cold-start-card warm-window
      // prediction. A 2xx anywhere on the OpenWOP API surface is
      // sufficient evidence the container is up. 401/403 still count
      // as "container alive" (auth refused, but server responded).
      if (res.status > 0 && res.status < 500) {
        recordLastSuccess(finishedAt);
      }
      if (streaming) return await tapEventStream(res, id, path, startedAt);
      return res;
    } catch (err) {
      const finishedAt = Date.now();
      update(id, {
        finishedAt,
        durationMs: finishedAt - startedAt,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  };
}

export function listNetworkEntries(): readonly NetworkEntry[] {
  return entries;
}

export function clearNetworkEntries(): void {
  entries.length = 0;
  notify();
}

export function subscribeNetworkEntries(listener: Listener): () => void {
  listeners.add(listener);
  // Immediate snapshot so the consumer renders without waiting for
  // the next event.
  listener(entries.slice());
  return () => { listeners.delete(listener); };
}

/** Per-entry bounds on the SSE timeline: a run stream can emit thousands of events. */
const MAX_SSE_EVENTS = 100;
const MAX_SSE_EVENT_CHARS = 2048;

/** Append one SSE event onto the entry with this id. Returns `false` once the entry
 *  is full or gone (evicted from the ring buffer) — the tap then stops reading. It
 *  used to be an exported URL-matching helper with no caller (CLNP-2(c)); keyed by
 *  id now, because the recorder that owns the entry is also the one tapping it. */
function appendSseEvent(id: string, data: string): boolean {
  const idx = entries.findIndex((e) => e.id === id);
  if (idx < 0) return false;
  const e = entries[idx]!;
  const events = e.sseEvents ? [...e.sseEvents] : [];
  if (events.length >= MAX_SSE_EVENTS) return false;
  events.push({ at: Date.now(), data: data.length > MAX_SSE_EVENT_CHARS ? `${data.slice(0, MAX_SSE_EVENT_CHARS)}…` : data });
  const full = events.length >= MAX_SSE_EVENTS;
  entries[idx] = redactEntryCredentials({ ...e, sseEvents: events, ...(full ? { sseEventsTruncated: true } : {}) });
  notify();
  return !full;
}

/** Hand the caller the tapped stream and record its events. Lazy so the tap costs the
 *  production entry chunk nothing (it only ever runs with capture on). If the chunk
 *  fails to load, the row still closes and the caller still gets its response. */
async function tapEventStream(res: Response, id: string, path: string, startedAt: number): Promise<Response> {
  const close = (error?: string): void => {
    const at = Date.now();
    update(id, { finishedAt: at, durationMs: at - startedAt, ...(error ? { error } : {}) });
  };
  try {
    const { tapSseResponse } = await import('./sseCapture.js');
    return tapSseResponse(res, {
      // Event payloads are response bytes: the same credential redaction applies.
      onEvent: (data) => appendSseEvent(id, redactResponseBody(path, data) ?? data),
      onEnd: close,
    });
  } catch {
    close();
    return res;
  }
}
