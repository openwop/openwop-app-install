/**
 * AI provider dispatchers. Sample-grade — raw fetch to provider REST,
 * zero SDK deps. Two providers wired: Anthropic + OpenAI. Adding a
 * third = adding a row to PROVIDERS + a dispatcher function.
 *
 * Production deployers swap for the published `core.openwop.ai` pack
 * (which handles retries, error normalization, structured-output
 * envelopes, etc.) — see `core.openwop.ai/index.mjs`.
 */

import { OFFICE_MARKER_MIME } from './officeMarkerMime.js';
import { fetch as undiciFetch } from 'undici';
import { parseRefusal, type RefusalSignal } from '@openwop/openwop';
import { ThinkBlockSplitter } from './thinkBlockSplitter.js';
import { dispatchMock } from './dispatchMock.js';
import { uploadAndWaitActive, deleteGeminiFile } from './geminiFileApi.js';
// RFC 0108 / ADR 0121 — the `compat` provider's base URL is operator/tenant-supplied
// (untrusted), so it rides the same SSRF egress guard the webhook/connector paths use.
import { isDeniedWebhookHost, webhookEgressDispatcher, webhookPrivateEgressAllowed } from '../host/webhookEgressGuard.js';
import { contextEconomy } from '../host/contextEconomy.js';
import { createLogger } from '../observability/logger.js';
import { isLoopbackHttpUrl } from '../aiProviders/copilotSubscription.js';
import { cacheableAnthropicSystem, extractAnthropicCacheTokens } from './promptCaching.js';
import { isAdaptiveThinkingOnly } from './catalog.js';
import type { LogReasonCode } from '../observability/logReasonCodes.js';
import { toGeminiSchema, geminiSchemaViolations } from './geminiSchema.js';
import { noteServedModel } from './servedModelReports.js';
import { noteProviderWait } from './providerWaits.js';

const log = createLogger('providers.dispatch');

/** Decoded audio above this (≈15 MiB) goes through the Gemini File API rather than inline
 *  (keeps the inline request under Gemini's ~20 MiB limit). ADR 0111. */
const GEMINI_INLINE_AUDIO_LIMIT = 15 * 1024 * 1024;
/** Hard ceiling on a single audio part we'll hold in memory to upload (defence before the
 *  KB-side cap lands in Phase 2). */
const GEMINI_MAX_AUDIO_BYTES = 200 * 1024 * 1024;
const decodedBytesOf = (b64: string): number => Math.floor((b64.length * 3) / 4);

export type ProviderId = 'anthropic' | 'openai' | 'google' | 'minimax' | 'compat' | 'copilot' | 'mock';

/** A single piece of content within a message. Mirrors the FE shape
 *  in src/chat/types.ts. `image`/`file` parts carry inline `dataBase64`
 *  by the time they reach a dispatcher — the chat-responder node resolves
 *  any host-`url` reference to bytes BEFORE dispatch (replay-safe + works
 *  for providers that can't fetch a relative host URL). */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'audio'; mimeType: string; dataBase64: string; durationSeconds?: number }
  | { type: 'image'; mimeType: string; dataBase64?: string; url?: string; alt?: string }
  | { type: 'file'; mimeType: string; dataBase64?: string; url?: string; name?: string };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | readonly ContentPart[];
}

export interface DispatchRequest {
  provider: ProviderId;
  model: string;
  apiKey: string;
  messages: readonly ChatMessage[];
  maxTokens?: number;
  /** ADR 1142 D4 — set only for a provider whose adapter forwards it
   *  (`providers/llmCacheKey2.ts` `SENT_PARAMS`): today the conformance mock.
   *  The recipe-2 key hashes exactly these, so a real provider never receives
   *  a field its key does not name, or the reverse. */
  temperature?: number;
  stopSequences?: string[];
  /** Enable provider-native web search for this turn. */
  webSearch?: boolean;
  /** ADR 0912 (Book AI P22) — the JSON Schema a structured-output call must
   *  match. When set, Google is asked for `application/json` with a native
   *  `responseSchema` (the Gemini projection), and OpenAI for
   *  `response_format: json_schema`. Each falls back one rung on a 400 that
   *  names an invalid argument (Google: schema → mime only; OpenAI:
   *  json_schema → json_object → none), so a schema a vendor cannot take still
   *  gets the prompt hint the caller already sent. Other providers ignore it.
   *  The caller still validates the reply; this only makes a valid one likelier. */
  jsonSchema?: unknown;
  /** `compat` provider ONLY (RFC 0108 / ADR 0121): the per-connection OpenAI-
   *  compatible endpoint base URL (e.g. `http://ollama.internal:11434/v1`).
   *  Operator/tenant configuration resolved from the connection at dispatch
   *  time — it MUST NOT be serialized into any run event, error envelope, log,
   *  or discovery output (RFC 0108 §A.3/§D `self-hosted-endpoint-no-disclosure`). */
  baseUrl?: string;
  /** RFC 0116 — opaque prompt-prefix cache scope. The HOST assembles this from
   *  the run's `(tenant, cachePrefixId)`; dispatch stays tenant-agnostic and only
   *  forwards it to `cacheableAnthropicSystem`, which namespaces the cached
   *  prefix bytes for cross-tenant isolation. A cost hint only — never affects
   *  the recorded envelope or inputTokens/outputTokens (replay-invariant), and
   *  never derived from secret material (BYOK). */
  cachePrefixScope?: { tenant: string; cachePrefixId: string };
  /** Called for each streaming token chunk (text delta). */
  onDelta?: (delta: string) => void | Promise<void>;
  /** Called for each reasoning-content chunk emitted by reasoning models
   *  (e.g. MiniMax-M2.7 `<think>...</think>` blocks, Anthropic extended-
   *  thinking `thinking_delta` blocks, Gemini 2.5 `thought` parts).
   *  `delta` carries the new chunk of the currently-open block (live-
   *  streaming UX); empty when nothing new arrived this push.
   *  Providers / models that don't emit a reasoning channel never
   *  call this. */
  onReasoningDelta?: (delta: string) => void | Promise<void>;
  /** Called once per CLOSED reasoning block with the complete contents.
   *  Callers emit one `agent.reasoned` event per call. Fires AFTER all
   *  the block's `onReasoningDelta` calls. */
  onReasoningBlock?: (block: string) => void | Promise<void>;
  /** Resolved per-run reasoning verbosity (per `capabilities.md` §"agents
   *  reasoning"). Dispatchers use this to decide whether to opt into a
   *  provider's server-side thinking surface (Anthropic `thinking`
   *  parameter, Gemini `thinkingConfig`, etc.). When `'off'`, dispatchers
   *  MUST NOT enable thinking even if the model supports it — saves
   *  tokens and avoids surfacing reasoning the operator suppressed. */
  reasoningVerbosity?: 'summary' | 'full' | 'off';
  /** Optional abort signal so callers (e.g., the aiProviders host
   *  adapter's per-call timeout) can hard-abort the underlying fetch
   *  instead of leaving it dangling. */
  signal?: AbortSignal;
}

/** A normalized citation surfaced from a provider's web-search tool result. */
export interface Citation {
  title?: string;
  url: string;
  snippet?: string;
}

export interface DispatchResult {
  provider: ProviderId;
  model: string;
  completion: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    /** ADR 0148 A2 — prompt-cache token split for THIS call (0/absent when
     *  caching is off). On the BYOK/aiProvidersHost path the emit site forwards
     *  this to the RFC 0026/0116 `provider.usage` event
     *  (`cacheReadTokens`, an RFC-accepted field), so this is honest usage
     *  reporting, not an un-gated advert. NOTE the cross-provider semantics
     *  differ: Anthropic's `cache_read_input_tokens` is DISJOINT from
     *  `inputTokens`; OpenAI/MiniMax's `cached_tokens` is a SUBSET of
     *  `prompt_tokens`. A consumer MUST NOT blindly sum `inputTokens +
     *  cacheReadTokens` across providers. */
    cachedReadTokens?: number;
    cacheWriteTokens?: number;
  };
  /** Provider-reported reason the stream stopped, when known.
   *  Gemini: STOP | MAX_TOKENS | SAFETY | RECITATION | OTHER
   *  OpenAI: stop | length | content_filter | tool_calls
   *  Anthropic: end_turn | max_tokens | stop_sequence | tool_use
   */
  finishReason?: string;
  /** Provider-side block reason (Gemini's `promptFeedback.blockReason`). */
  blockReason?: string;
  /** Safety category that tripped (Gemini's `safetyRatings[].category` of any blocked rating). */
  safetyCategory?: string;
  /** Normalized refusal signal per RFC 0032 §B.3, computed by routing a synthetic
   *  provider-shape response through `@openwop/openwop`'s `parseRefusal()` helper
   *  at the end of streaming. `undefined` means no refusal detected; a non-null
   *  signal means the caller MUST route through `envelope.refusal` emission +
   *  fail the node with `error.code = "envelope_refusal"` per RFC 0033 §F.
   *  refusalText (when set) MUST be passed through BYOK / prompt-content redaction
   *  before persistence per SECURITY/invariants.yaml §envelope-refusal-no-prompt-leak. */
  refusal?: RefusalSignal;
  /** Normalized citations from a web-search-enabled turn. Empty when search wasn't used. */
  citations?: readonly Citation[];
  /** ADR 0912 — how a `jsonSchema` request was honoured: `schema` (Google
   *  native responseSchema), `mime` (Google JSON mode only), `json_schema` /
   *  `json_object` (OpenAI), or `prompt` (no native mode; the prompt hint). */
  structuredMode?: 'schema' | 'mime' | 'json_schema' | 'json_object' | 'tool' | 'prompt';
}

/**
 * Hard ceiling for a single provider call when the caller supplies no signal
 * of its own. The production path (aiProvidersHost) wraps each call in a 120s
 * timeout, but a DIRECT `dispatchChat` caller without a signal would otherwise
 * hang until Node's socket default (INT-4). Overridable via
 * `OPENWOP_PROVIDER_DISPATCH_TIMEOUT_MS`.
 */
const DEFAULT_DISPATCH_TIMEOUT_MS = (() => {
  const raw = process.env.OPENWOP_PROVIDER_DISPATCH_TIMEOUT_MS;
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 120_000;
})();

/** The output budget sent when the caller names none, and the one for a model that
 *  may think inside it. */
const DEFAULT_OUTPUT_TOKENS = 4096;
const REASONING_OUTPUT_TOKENS = 8192;

/** The most a call without `maxTokens` or a reasoning setting may have been given:
 *  what a retry after a cut-off reply grows from. */
export function defaultOutputBudget(provider: string, model: string): number {
  return provider === 'google' && googleThinkingPlan(model, false).isReasoningModel ? REASONING_OUTPUT_TOKENS : DEFAULT_OUTPUT_TOKENS;
}

/** Max provider-error body bytes surfaced in a thrown Error (INT-5 — was
 *  inconsistent: 300 for anthropic/openai/minimax, 500 for google). */
const ERR_BODY_MAX = 500;

/** A code-shaped value: `RESOURCE_EXHAUSTED`, `rate_limit_error`. Anything
 *  else (a message, a URL, a key) is never collected. */
const PROVIDER_CODE_SHAPE = /^(?:[A-Z][A-Z0-9_]{2,63}|[a-z][a-z0-9_]{2,63})$/;
const PROVIDER_CODE_SCAN_MAX = 64 * 1024;

/** The `status`/`reason`/`type`/`code` values of a provider error body that look
 *  like codes, at most 4. Read from the WHOLE body: Google's 429 puts a long
 *  quota `message` before `"status": "RESOURCE_EXHAUSTED"`, so the truncated
 *  error message alone lost the code (ADR 0945, prod run 2026-10-29). Callers
 *  must still scrub before recording. */
export function providerErrorCodes(text: string): string[] {
  const codes = new Set<string>();
  for (const m of text.slice(0, PROVIDER_CODE_SCAN_MAX).matchAll(/"(?:status|reason|type|code)"\s*:\s*"([^"]{1,80})"/g)) {
    if (PROVIDER_CODE_SHAPE.test(m[1]!)) codes.add(m[1]!);
    if (codes.size >= 4) break;
  }
  return [...codes];
}

/** A provider HTTP failure. `providerCodes` comes from the full body; the
 *  message keeps only its first ERR_BODY_MAX bytes. */
export interface ProviderHttpError extends Error { providerCodes?: readonly string[] }

/** How long a refusal's body may take. The status is already known; a body that
 *  never ends used to hold the call until its deadline, which reported a 5xx as a
 *  timeout with no status. */
const ERR_BODY_WAIT_MS = 2_000;

/** What arrives of a refusal's body within `ERR_BODY_WAIT_MS`. Never throws. */
async function readErrorBody(res: { body?: ReadableStream<Uint8Array> | null; text(): Promise<string> }): Promise<string> {
  if (!res.body) return res.text().catch(() => '');
  let text = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reader = res.body.getReader();
    const late = new Promise<{ value?: undefined; done: true }>((resolve) => { timer = setTimeout(() => resolve({ done: true }), ERR_BODY_WAIT_MS); });
    const decoder = new TextDecoder();
    try {
      while (text.length < PROVIDER_CODE_SCAN_MAX) {
        const { value, done } = await Promise.race([reader.read(), late]);
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  } catch { /* already read, or cut: the status is what matters */ } finally { clearTimeout(timer); }
  return text;
}

/** Build a consistent provider HTTP error, truncated uniformly. */
async function providerHttpError(provider: string, res: { status: number; body?: ReadableStream<Uint8Array> | null; text(): Promise<string> }): Promise<ProviderHttpError> {
  const body = await readErrorBody(res);
  return Object.assign(new Error(`${provider}_${res.status}: ${body.slice(0, ERR_BODY_MAX)}`),
    { providerCodes: providerErrorCodes(body) });
}

/** A failure sent as an `error` value inside a 200 stream. It is the same refusal as
 *  the HTTP one and nothing follows it; skipping it waited for a reply that was not
 *  coming. OpenAI-shaped errors often have a word where Google has the status. */
function throwStreamedError(provider: string, data: string): void {
  if (!data.includes('"error"')) return;
  let error: unknown;
  try { error = (JSON.parse(data) as { error?: unknown } | null)?.error; } catch { return; }
  if (!error) return;
  const { code, type, status } = (typeof error === 'object' ? error : {}) as { code?: unknown; type?: unknown; status?: unknown };
  const words = `${String(code)} ${String(type)}`;
  const http = [code, status].map(Number).find((n) => n >= 400 && n <= 599)
    ?? (/rate_limit|quota/.test(words) ? 429 : /invalid_request|context_length/.test(words) ? 400 : 503);
  throw Object.assign(new Error(`${provider}_${http}: ${data.slice(0, ERR_BODY_MAX)}`), { providerCodes: providerErrorCodes(data) });
}

/** ADR 1026 — a stream that closed before the provider's terminal signal. The
 *  provider stopped sending (a cut connection, a server-side 5xx mid-stream),
 *  so the text received is a fragment, not a reply. Thrown instead of returning
 *  it; `aiProvidersHost.mapDispatchErrors` maps it to the retryable
 *  `provider_unavailable`. */
export interface ProviderStreamIncompleteError extends Error { streamIncomplete: true }

export function isStreamIncompleteError(err: unknown): err is ProviderStreamIncompleteError {
  return err instanceof Error && (err as Partial<ProviderStreamIncompleteError>).streamIncomplete === true;
}

/** Log, then build, the stream-incomplete failure. `streamError` is the type of
 *  an in-band error event the provider sent before closing, when it sent one. */
function streamIncomplete(
  provider: ProviderId,
  model: string,
  facts: { chunkCount: number; completionLength: number; outputTokens?: number; streamError?: string },
): ProviderStreamIncompleteError {
  log.warn('provider_stream_incomplete', { provider, model, ...facts });
  const detail = facts.streamError ? ` (stream error: ${facts.streamError})` : '';
  return Object.assign(new Error(`${provider}_stream_incomplete: stream ended without a finish reason${detail}`),
    { streamIncomplete: true as const });
}

/** How far one dispatch got: counts and timings only, never content. Read when
 *  its deadline fires, so the log says WHERE the call stalled. C6 smoke
 *  2026-12-14: a chat-lane Gemini turn died at 120 s with only "The operation was
 *  aborted due to timeout", and dispatchGoogle logs nothing until its stream
 *  ends. `rateLimitWaits` keeps "awaiting_response" honest: that phase also covers
 *  time slept on 429s. */
interface DispatchProgress {
  startedAt: number; headersAt?: number; status?: number; chunks: number; lastChunkAt?: number;
  rateLimitWaits: number; rateLimitWaitMs: number;
  /** How the schema was last sent, when the call has one. */
  structuredMode?: DispatchResult['structuredMode'];
  /** Set only when the default floor guards the call: a caller's own signal does
   *  not expose its deadline. */
  floorEndsAt?: number;
}
const dispatchProgress = new WeakMap<DispatchRequest, DispatchProgress>();
/** The same record by abort signal: what the owner of a caller-supplied signal has. */
const progressBySignal = new WeakMap<AbortSignal, DispatchProgress>();

/** One stream event arrived. */
function noteStreamChunk(req: DispatchRequest): void {
  const p = dispatchProgress.get(req);
  if (p) { p.chunks += 1; p.lastChunkAt = Date.now(); }
}

/** How this attempt asks for the schema (a refused mode is sent again in another). */
function noteStructuredMode(req: DispatchRequest, mode: DispatchResult['structuredMode']): void {
  const p = dispatchProgress.get(req);
  if (p && req.jsonSchema !== undefined) p.structuredMode = mode;
}

/** Where a dispatch was when its deadline fired: codes and numbers only. */
function progressFacts(progress: DispatchProgress): Record<string, string | number> {
  return {
    phase: progress.headersAt === undefined ? 'awaiting_response' : progress.chunks === 0 ? 'awaiting_first_chunk' : 'streaming',
    ...(progress.structuredMode ? { structuredMode: progress.structuredMode } : {}),
    ...(progress.headersAt !== undefined ? { msToResponse: progress.headersAt - progress.startedAt } : {}),
    ...(progress.status !== undefined ? { status: progress.status } : {}),
    chunks: progress.chunks,
    rateLimitWaits: progress.rateLimitWaits,
    rateLimitWaitMs: progress.rateLimitWaitMs,
    ...(progress.lastChunkAt !== undefined ? { msSinceLastChunk: Date.now() - progress.lastChunkAt } : {}),
  };
}

/** The facts for a call that brought its own signal, for the owner of that signal
 *  to log (aiProvidersHost `provider_call_timed_out`). Undefined when no chat
 *  dispatch used it (media, tool rounds). */
export function dispatchProgressFacts(signal: AbortSignal): Record<string, string | number> | undefined {
  const progress = progressBySignal.get(signal);
  return progress ? progressFacts(progress) : undefined;
}

export async function dispatchChat(reqIn: DispatchRequest): Promise<DispatchResult> {
  // When the caller passed a signal it carries the caller's own deadline /
  // cancellation, and the caller logs it. Otherwise apply a default timeout floor
  // so an unguarded caller can't hang forever, and log here when it fires.
  const signal = reqIn.signal ?? AbortSignal.timeout(DEFAULT_DISPATCH_TIMEOUT_MS);
  const req: DispatchRequest = { ...reqIn, signal };
  const startedAt = Date.now();
  const progress: DispatchProgress = {
    startedAt, chunks: 0, rateLimitWaits: 0, rateLimitWaitMs: 0,
    ...(req.jsonSchema !== undefined ? { structuredMode: 'prompt' as const } : {}),
    ...(reqIn.signal ? {} : { floorEndsAt: startedAt + DEFAULT_DISPATCH_TIMEOUT_MS }),
  };
  dispatchProgress.set(req, progress);
  progressBySignal.set(signal, progress);
  try {
    return await routeDispatch(req);
  } catch (err) {
    if (!reqIn.signal && signal.aborted) {
      log.warn('provider_dispatch_timed_out', {
        provider: req.provider,
        model: req.model,
        timeoutMs: DEFAULT_DISPATCH_TIMEOUT_MS,
        ...progressFacts(progress),
        code: 'provider_timed_out',
      });
    }
    throw err;
  }
}

function routeDispatch(req: DispatchRequest): Promise<DispatchResult> {
  switch (req.provider) {
    case 'anthropic':
      return dispatchAnthropic(req);
    case 'openai':
      return dispatchOpenAI(req);
    case 'google':
      return dispatchGoogle(req);
    case 'minimax':
      return dispatchMiniMax(req);
    case 'compat':
      return dispatchCompat(req);
    case 'copilot':
      return dispatchCopilotSidecar(req);
    case 'mock':
      // Conformance-only provider — see `dispatchMock.ts`. Reachable when a node
      // passed `provider: 'mock'`. In the enterprise (auth) posture this is
      // rejected upstream by `assertProviderSupported` (aiProvidersHost.ts,
      // LEAK-4); demo/dev/conformance still route here so the fixtures run.
      return dispatchMock(req);
    default: {
      const exhaustive: never = req.provider;
      throw new Error(`Unknown provider: ${exhaustive as string}`);
    }
  }
}

/** Cap on per-call retry attempts under 429 rate-limit responses. Three
 *  total attempts (one initial + up to two retries) matches the chat-
 *  improvements plan §2B.3 — high enough to clear the transient bucket-
 *  refill spikes most providers exhibit, low enough that a hard-blocked
 *  caller doesn't sit in a backoff loop for tens of seconds. */
const RATE_LIMIT_MAX_ATTEMPTS = 3;

/** The most time ONE request may spend asleep on 429s, summed over its retries.
 *  Summed, not per wait: two 60 s waits fill a 120 s call timeout, so the caller
 *  saw "aborted due to timeout" instead of the rate limit. */
const RATE_LIMIT_WAIT_BUDGET_MS = 60_000;

/** Parse `Retry-After` (seconds OR HTTP-date per RFC 9110 §10.2.3).
 *  Returns the provider's own wait in ms, unclamped, so the caller can tell
 *  "back in a second" from "back in an hour"; null on bad/missing headers so
 *  callers fall back to exponential backoff. */
function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed) * 1000;
    return Number.isSafeInteger(ms) ? ms : Number.MAX_SAFE_INTEGER;
  }
  const epoch = Date.parse(trimmed);
  if (!Number.isFinite(epoch)) return null;
  return Math.max(0, epoch - Date.now());
}

/**
 * The wait a provider put in a 429's BODY, in ms, or null (#7729).
 *
 * Google sends no `Retry-After` header. Its wait is in the error body, as a
 * `google.rpc.RetryInfo` detail (`"retryDelay": "37s"`) and in the message
 * ("Please retry in 37.2s."). Without it the retries below fell back to 1 s
 * then 2 s, which a per-minute limit has not cleared, so three chats on one
 * shared key failed together. Pure; unclamped like `parseRetryAfterMs` (the
 * caller applies the wait budget).
 */
export function retryDelayFromErrorBody(body: string): number | null {
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body) ?? /\bretry in (\d+(?:\.\d+)?)\s*s\b/i.exec(body);
  if (!m) return null;
  const ms = Math.ceil(Number(m[1]) * 1000);
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
}

/** Read a 429's body for `retryDelayFromErrorBody` without consuming it: the
 *  caller still reads `res` to build the canonical error. Bounded like every
 *  refusal body (`readErrorBody`: `ERR_BODY_WAIT_MS` and the scan cap), because
 *  the endpoint may be a tenant's own (`compat`) and a body that never ends or
 *  never stops must not hold the call. Never throws. */
export async function retryDelayFromResponse(res: Response): Promise<number | null> {
  try {
    return retryDelayFromErrorBody(await readErrorBody(res.clone()));
  } catch { return null; }
}

/** Cancellable sleep that aborts on the upstream signal so the per-call
 *  AbortController can still terminate the turn mid-backoff. */
async function delayAbortable(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) return;
  return new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Wrap a fetch thunk with 429 backoff. Returns the FIRST non-429
 *  response, OR a 429 response with its body unread (the caller's `res.ok`
 *  check then throws the canonical `<provider>_429: <body>` error). Honors the
 *  upstream `Retry-After` header when present, else the wait in the error body
 *  (`retryDelayFromErrorBody`); falls back to exponential backoff (1s → 2s).
 *
 *  Per chat-improvements plan §2B.3 — caps retries at 3 attempts so a
 *  hard-blocked caller surfaces the failure promptly instead of
 *  silently absorbing the limit. For the same reason a wait is refused when it
 *  would overrun `RATE_LIMIT_WAIT_BUDGET_MS`, or the default floor's deadline
 *  when that floor guards the call. A caller's own signal does not expose its
 *  deadline, so there the budget alone applies.
 *
 *  Every 429 is logged: timings and counts only, never the body, URL or headers. */
async function fetchWith429Retry(
  thunk: () => Promise<Response>,
  signal: AbortSignal | undefined,
  target: { provider: string; model: string; req?: DispatchRequest },
): Promise<Response> {
  const progress = target.req ? dispatchProgress.get(target.req) : undefined;
  let waitedMs = 0;
  /** The provider answered. A refused request that is sent again starts over. */
  const answered = (res: Response): Response => {
    if (progress) { progress.headersAt = Date.now(); progress.status = res.status; }
    return res;
  };
  if (progress) { delete progress.headersAt; delete progress.status; }
  for (let attempt = 1; ; attempt++) {
    const res = await thunk();
    if (res.status !== 429) return answered(res);
    // The header first; else the wait the provider wrote in the body (#7729).
    // The last attempt waits for nothing, so its body is not read here. The time a
    // body read takes counts against the wait budget.
    const readStarted = Date.now();
    const retryAfterMs = parseRetryAfterMs(res.headers.get('Retry-After'))
      ?? (attempt < RATE_LIMIT_MAX_ATTEMPTS ? await retryDelayFromResponse(res) : null);
    waitedMs += Date.now() - readStarted;
    const waitMs = retryAfterMs ?? 1000 * Math.pow(2, attempt - 1);
    const floorLeftMs = progress?.floorEndsAt !== undefined ? progress.floorEndsAt - Date.now() : Infinity;
    const giveUp: LogReasonCode | undefined = attempt >= RATE_LIMIT_MAX_ATTEMPTS ? 'rate_limit_attempts_exhausted'
      : waitedMs + waitMs > RATE_LIMIT_WAIT_BUDGET_MS ? 'rate_limit_wait_over_budget'
        : waitMs >= floorLeftMs ? 'rate_limit_wait_past_deadline' : undefined;
    log.warn('provider_rate_limited', {
      provider: target.provider,
      model: target.model,
      status: 429,
      attempt,
      waitMs,
      ...(retryAfterMs !== null ? { retryAfterMs } : {}),
      action: giveUp ? 'give_up' : 'wait',
      ...(giveUp ? { reasonCode: giveUp } : {}), // not `reason`: the PII mask hashes that name (ADR 0900 D2)
    });
    if (giveUp) return answered(res);
    waitedMs += waitMs;
    if (progress) { progress.rateLimitWaits += 1; progress.rateLimitWaitMs += waitMs; }
    // Drain the body before sleeping so the underlying socket can be
    // reused on retry (Undici/Node fetch otherwise holds the chunk).
    try { await res.body?.cancel(); } catch { /* */ }
    noteProviderWait(waitMs);
    await delayAbortable(waitMs, signal);
  }
}

// ── Anthropic Messages API ────────────────────────────────────────────
// https://docs.anthropic.com/en/api/messages-streaming

async function dispatchAnthropic(req: DispatchRequest): Promise<DispatchResult> {
  // Anthropic carries the system prompt as a top-level field, not in messages[].
  const systemMessage = req.messages.find((m) => m.role === 'system');
  const conversation = req.messages.filter((m) => m.role !== 'system');

  // Claude extended thinking. Opt-in via the `thinking` request
  // parameter — costs extra output tokens (the budget caps the spend).
  //
  // Default is 'off' so callers that don't explicitly request reasoning
  // (e.g. `aiProvidersHost.ts:dispatchPlain` from a workflow pack's
  // `ctx.callAI`) don't see a surprise bill regression. The chat-
  // responder's BYOK branch passes `reasoningVerbosity: 'full'` when
  // the run doesn't override, so the "Try it free" / BYOK chat surface
  // still gets thinking by default.
  //
  // Per https://docs.anthropic.com/en/docs/build-with-claude/extended-thinking.
  // Regex matches the Claude 4 family today (claude-{opus,sonnet,haiku}-4*).
  //
  // ADAPTIVE-ONLY MODELS (Claude Opus 5.5, Fable 5.1 — `adaptiveThinkingOnly`
  // in providers.json) think on every request and REJECT the manual
  // `{type:"enabled", budget_tokens}` shape with a 400 ("thinking.type.enabled is
  // not supported for this model"). For them the request omits `thinking`, which
  // the docs define as equivalent to `{type:"adaptive"}`; the output floor below
  // still rises because the model spends output tokens thinking either way.
  // https://platform.claude.com/docs/en/models/opus-5-5/whats-new-opus-5-5
  const wantsThinking = (req.reasoningVerbosity ?? 'off') !== 'off';
  const adaptiveOnly = isAdaptiveThinkingOnly('anthropic', req.model);
  const thinkingEnabled =
    wantsThinking && !adaptiveOnly && /^claude-(?:opus|sonnet|haiku)-[4-9]/.test(req.model);
  const thinkingBudget = 4000;

  // ADR 0148 A2 — cache the stable system-prompt prefix (this path carries no
  // tools, so the breakpoint is the system block). Volatile `messages[]` stay
  // uncached. Off ⇒ plain string, byte-identical to the prior request.
  const cachedSystem = cacheableAnthropicSystem(
    systemMessage ? contentToText(systemMessage.content, 'Anthropic') : undefined,
    contextEconomy().providerCache,
    // CEC-2 / RFC 0116 §43 — forward the (tenant, cachePrefixId) scope so the
    // plain-chat path namespaces its cached prefix per tenant too (the tools
    // path already does). Without this the host-set scope is silently dropped.
    req.cachePrefixScope,
  );

  // ADR 0912 follow-up (Book AI P22, Anthropic arm) — native structured output
  // as ONE forced tool call whose `input_schema` IS the response schema; the
  // tool's input is the reply. Anthropic refuses a forced `tool_choice` while
  // thinking is on, and adaptive-only models always think, so those keep the
  // prompt hint; a 400 naming tool_choice/tools also falls back to it.
  let forceTool = req.jsonSchema !== undefined && isObjectSchema(req.jsonSchema) && !thinkingEnabled && !adaptiveOnly && !req.webSearch;
  const RESPOND_TOOL = 'respond';
  const sendMessages = (withManualThinking: boolean) => { noteStructuredMode(req, forceTool ? 'tool' : 'prompt'); return fetchWith429Retry(() => fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': req.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: req.model,
      // Thinking consumes the same output-tokens bucket; raise the floor so
      // visible text still has room — for an adaptive-only model too.
      max_tokens: req.maxTokens ?? (withManualThinking || (wantsThinking && adaptiveOnly) ? REASONING_OUTPUT_TOKENS : DEFAULT_OUTPUT_TOKENS),
      stream: true,
      ...(cachedSystem !== undefined ? { system: cachedSystem } : {}),
      messages: conversation.map((m) => ({ role: m.role, content: contentToAnthropicBlocks(m.content) })),
      ...(withManualThinking ? { thinking: { type: 'enabled', budget_tokens: thinkingBudget } } : {}),
      ...(forceTool ? {
        tools: [{ name: RESPOND_TOOL, description: 'Return your complete answer as this tool\'s input.', input_schema: req.jsonSchema }],
        tool_choice: { type: 'tool', name: RESPOND_TOOL, disable_parallel_tool_use: true },
      } : {}),
    }),
    ...(req.signal ? { signal: req.signal } : {}),
  }), req.signal, { provider: 'anthropic', model: req.model, req }); };
  let res = await sendMessages(thinkingEnabled);
  if (!res.ok && forceTool && res.status === 400) {
    const body = await readErrorBody(res);
    if (/tool_choice|tools|input_schema/i.test(body)) {
      log.warn('anthropic_forced_tool_refused_retrying_prompt', { model: req.model });
      forceTool = false;
      res = await sendMessages(thinkingEnabled);
    } else {
      throw await providerHttpError('anthropic', { status: res.status, text: async () => body });
    }
  }
  if (!res.ok && thinkingEnabled && res.status === 400) {
    // A model the catalog does not flag (a user-typed custom id, or a newer
    // adaptive-only release) refuses the manual shape with a documented 400.
    // Retry ONCE without `thinking` rather than failing the turn; any other 400
    // is reported unchanged.
    const body = await readErrorBody(res);
    // The message sits inside a JSON string, so its quotes arrive escaped
    // (`\"thinking.type.enabled\" is not supported`) — tolerate either form.
    if (/thinking\.type\.enabled[\\"]* is not supported/.test(body)) {
      log.warn('anthropic_manual_thinking_refused_retrying_adaptive', { model: req.model });
      res = await sendMessages(false);
    } else {
      throw await providerHttpError('anthropic', { status: res.status, text: async () => body });
    }
  }
  if (!res.ok) {
    throw await providerHttpError('anthropic', res);
  }
  if (!res.body) throw new Error('anthropic_no_response_body');

  let completion = '';
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let cachedReadTokens = 0;
  let cacheWriteTokens = 0;
  let finishReason: string | undefined;
  // Content-block tracker: when thinking is enabled, Anthropic streams
  // a `type: 'thinking'` block (followed by `thinking_delta` events)
  // BEFORE the `type: 'text'` block. Track the active block's index +
  // type so we route each delta correctly.
  const blockTypeByIndex = new Map<number, 'thinking' | 'text' | 'tool_use'>();
  // ADR 0912 — the forced `respond` tool's input, streamed as partial JSON.
  let toolJson = '';
  let respondIndex: number | undefined;
  let toolBlocks = 0;
  let invalidToolStream = false;
  const thinkingByIndex = new Map<number, string>();
  let chunkCount = 0;
  // An in-band `error` event (e.g. `overloaded_error`) the API can send
  // mid-stream before closing it. Only its type is kept, for the failure.
  let streamError: string | undefined;
  let messageStopped = false;

  for await (const event of parseSseStream(res.body, req, () => messageStopped || finishReason !== undefined || streamError !== undefined)) {
    chunkCount++;
    if (event.event === 'message_stop') {
      messageStopped = true;
    } else if (event.event === 'error') {
      try {
        const data = JSON.parse(event.data) as { error?: { type?: string } };
        streamError = typeof data.error?.type === 'string' ? data.error.type.slice(0, 64) : 'error';
      } catch { streamError = 'error'; }
    } else if (event.event === 'content_block_start') {
      try {
        const data = JSON.parse(event.data) as {
          index?: number;
          content_block?: { type?: string; name?: string };
        };
        const idx = data.index;
        const ty = data.content_block?.type;
        if (typeof idx === 'number' && (ty === 'thinking' || ty === 'text' || ty === 'tool_use')) {
          blockTypeByIndex.set(idx, ty);
          if (ty === 'thinking') thinkingByIndex.set(idx, '');
          if (forceTool && ty === 'tool_use') {
            toolBlocks++;
            if (toolBlocks !== 1 || data.content_block?.name !== RESPOND_TOOL) invalidToolStream = true;
            else respondIndex = idx;
          }
        }
      } catch { /* */ }
    } else if (event.event === 'content_block_delta') {
      try {
        const data = JSON.parse(event.data) as {
          index?: number;
          delta?: { type?: string; text?: string; thinking?: string; partial_json?: string };
        };
        const idx = data.index;
        const dty = data.delta?.type;
        if (dty === 'input_json_delta' && typeof data.delta?.partial_json === 'string') {
          if (forceTool) {
            if (idx !== respondIndex || typeof idx !== 'number' || blockTypeByIndex.get(idx) !== 'tool_use') invalidToolStream = true;
            else toolJson += data.delta.partial_json;
          }
        } else if (dty === 'text_delta' && data.delta?.text) {
          completion += data.delta.text;
          await req.onDelta?.(data.delta.text);
        } else if (dty === 'thinking_delta' && typeof data.delta?.thinking === 'string') {
          const chunk = data.delta.thinking;
          if (typeof idx === 'number') {
            thinkingByIndex.set(idx, (thinkingByIndex.get(idx) ?? '') + chunk);
          }
          await req.onReasoningDelta?.(chunk);
        }
      } catch { /* */ }
    } else if (event.event === 'content_block_stop') {
      try {
        const data = JSON.parse(event.data) as { index?: number };
        const idx = data.index;
        if (typeof idx === 'number' && blockTypeByIndex.get(idx) === 'thinking') {
          const block = thinkingByIndex.get(idx) ?? '';
          thinkingByIndex.delete(idx);
          if (block.length > 0) await req.onReasoningBlock?.(block);
        }
      } catch { /* */ }
    } else if (event.event === 'message_start') {
      try {
        const data = JSON.parse(event.data) as {
          message?: { model?: string; usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } };
        };
        noteServedModel('anthropic', req.model, data.message?.model);
        inputTokens = data.message?.usage?.input_tokens;
        // ADR 0148 A2 — cache token split arrives in the message_start usage block.
        const ct = extractAnthropicCacheTokens(data.message?.usage);
        cachedReadTokens = ct.cachedReadTokens;
        cacheWriteTokens = ct.cacheWriteTokens;
      } catch { /* */ }
    } else if (event.event === 'message_delta') {
      try {
        const data = JSON.parse(event.data) as {
          usage?: { output_tokens?: number };
          delta?: { stop_reason?: string };
        };
        if (data.usage?.output_tokens != null) outputTokens = data.usage.output_tokens;
        if (data.delta?.stop_reason) finishReason = data.delta.stop_reason;
      } catch { /* */ }
    }
  }

  // ADR 1026 — a complete Messages stream carries a non-null `stop_reason` in
  // its `message_delta` and ends on `message_stop`. With neither, the text is a
  // fragment. Either one alone is taken as the end of the message.
  if (!finishReason && !messageStopped) {
    throw streamIncomplete('anthropic', req.model, { chunkCount, completionLength: completion.length + toolJson.length, ...(outputTokens != null ? { outputTokens } : {}), ...(streamError ? { streamError } : {}) });
  }

  // Route through @openwop/openwop's parseRefusal() with a synthetic
  // Anthropic Messages shape. The helper catches stop_reason: 'refusal'
  // (their 2025 release) and extracts inline refusal text from
  // content[].text blocks when present.
  const refusal = parseRefusal({
    stop_reason: finishReason,
    content: completion.length > 0 ? [{ type: 'text', text: completion }] : [],
  }) ?? undefined;

  // Treat a provider contract violation as a failed response. Concatenating
  // inputs from two calls would manufacture malformed JSON from two valid ones.
  if (forceTool && (invalidToolStream || (toolBlocks !== 1 && !refusal && finishReason !== 'max_tokens'))) {
    throw new Error('anthropic_invalid_structured_tool_response');
  }

  // ADR 0912 — in forced-tool mode the reply IS the tool input. A stop on
  // `tool_use` is the expected end here, so report it as a clean stop; a
  // `max_tokens` stop stays as-is (the caller's truncation path owns it).
  if (forceTool && toolJson.length > 0) {
    completion = toolJson;
    if (finishReason === 'tool_use') finishReason = 'end_turn';
  }

  return {
    provider: 'anthropic',
    model: req.model,
    completion,
    usage: {
      inputTokens,
      outputTokens,
      ...(cachedReadTokens > 0 ? { cachedReadTokens } : {}),
      ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    },
    ...(finishReason ? { finishReason } : {}),
    ...(refusal ? { refusal } : {}),
    ...(req.jsonSchema !== undefined ? { structuredMode: forceTool ? 'tool' as const : 'prompt' as const } : {}),
  };
}

// ── OpenAI Chat Completions ──────────────────────────────────────────
// https://platform.openai.com/docs/api-reference/chat/streaming

async function dispatchOpenAI(req: DispatchRequest): Promise<DispatchResult> {
  // ADR 0912 — native structured output, one rung down per invalid-argument 400.
  const formats: Array<'json_schema' | 'json_object' | 'prompt'> = req.jsonSchema === undefined
    ? ['prompt']
    : isObjectSchema(req.jsonSchema) ? ['json_schema', 'json_object', 'prompt'] : ['json_object', 'prompt'];
  const send = (format: 'json_schema' | 'json_object' | 'prompt') => { noteStructuredMode(req, format); return fetchWith429Retry(() => fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${req.apiKey}`,
    },
    body: JSON.stringify({
      model: req.model,
      max_tokens: req.maxTokens ?? DEFAULT_OUTPUT_TOKENS,
      stream: true,
      stream_options: { include_usage: true },
      messages: req.messages.map((m) => ({ role: m.role, content: contentToOpenAIBlocks(m.content) })),
      ...(format === 'json_schema' ? { response_format: { type: 'json_schema', json_schema: { name: 'response', schema: req.jsonSchema, strict: false } } }
        : format === 'json_object' ? { response_format: { type: 'json_object' } }
          : {}),
    }),
    ...(req.signal ? { signal: req.signal } : {}),
  }), req.signal, { provider: 'openai', model: req.model, req }); };
  let f = 0;
  let res = await send(formats[f]!);
  while (!res.ok && res.status === 400 && f + 1 < formats.length) {
    const errText = await readErrorBody(res);
    if (!/response_format|json_schema|json_object|invalid_request_error/i.test(errText)) {
      throw new Error(`openai_400: ${errText.slice(0, ERR_BODY_MAX)}`);
    }
    f += 1;
    log.warn('openai_response_format_rejected_trying_next', { model: req.model, next: formats[f] });
    res = await send(formats[f]!);
  }
  const structuredMode = req.jsonSchema === undefined ? undefined : formats[f]!;
  if (!res.ok) {
    throw await providerHttpError('openai', res);
  }
  if (!res.body) throw new Error('openai_no_response_body');

  let completion = '';
  let inputTokens: number | undefined;
  let cachedReadTokens: number | undefined;
  let outputTokens: number | undefined;
  let finishReason: string | undefined;
  // OpenAI's structured-output safety-filter surfaces refusals via
  // `choices[0].message.refusal` (streamed as `delta.refusal` chunks).
  // Accumulating these here so DispatchResult can carry the signal —
  // a non-empty refusalText is a stronger refusal indicator than
  // finish_reason: 'content_filter' alone, and the two CAN co-occur
  // with finish_reason: 'stop' on the modern API.
  let refusalText = '';
  // OpenAI-compatible endpoints (BYOK against DeepSeek-R1, qwen-think,
  // GLM-4-think, MiniMax) emit reasoning inline as `<think>...</think>`
  // in the content delta. The splitter is a no-op for models that
  // don't use this convention (OpenAI o1/GPT-5 reasoning is not
  // surfaced in the API at all — only via `usage.reasoning_tokens`).
  const splitter = new ThinkBlockSplitter();
  let chunkCount = 0;

  for await (const event of parseSseStream(res.body, req, () => finishReason !== undefined)) {
    if (event.data === '[DONE]') break;
    chunkCount++;
    throwStreamedError('openai', event.data);
    try {
      const data = JSON.parse(event.data) as {
        model?: string;
        choices?: Array<{ delta?: { content?: string; refusal?: string }; finish_reason?: string | null }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
      };
      const choice = data.choices?.[0];
      const rawDelta = choice?.delta?.content;
      if (rawDelta) {
        const { visible, reasoningDelta, closedBlocks } = splitter.push(rawDelta);
        if (visible) {
          completion += visible;
          await req.onDelta?.(visible);
        }
        if (reasoningDelta) await req.onReasoningDelta?.(reasoningDelta);
        for (const block of closedBlocks) await req.onReasoningBlock?.(block);
      }
      const refusalDelta = choice?.delta?.refusal;
      if (typeof refusalDelta === 'string' && refusalDelta.length > 0) {
        refusalText += refusalDelta;
      }
      noteServedModel('openai', req.model, data.model);
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      if (data.usage) {
        inputTokens = data.usage.prompt_tokens;
        outputTokens = data.usage.completion_tokens;
        // ADR 0148 A2 (OQ#3) — OpenAI-compatible automatic prefix-cache hits.
        if (data.usage.prompt_tokens_details?.cached_tokens != null) cachedReadTokens = data.usage.prompt_tokens_details.cached_tokens;
      }
    } catch {
      /* skip malformed chunk */
    }
  }
  const tail = splitter.flush();
  if (tail.visible) {
    completion += tail.visible;
    await req.onDelta?.(tail.visible);
  }
  // ADR 1026 — every complete Chat Completions stream ends its choice with a
  // non-null `finish_reason`; without one the text is a fragment.
  if (!finishReason) {
    throw streamIncomplete('openai', req.model, { chunkCount, completionLength: completion.length, ...(outputTokens != null ? { outputTokens } : {}) });
  }

  // Route through @openwop/openwop's parseRefusal() — build a synthetic
  // post-stream OpenAI response shape from accumulated state. The helper
  // catches:
  //   - choices[0].message.refusal (modern structured-output safety filter,
  //     accumulated above into `refusalText`).
  //   - choices[0].finish_reason: 'content_filter' (legacy).
  // Either signal yields a typed RefusalSignal { refusalText, safetyCategory?, provider }.
  const refusal = parseRefusal({
    choices: [{
      message: {
        refusal: refusalText.length > 0 ? refusalText : undefined,
        content: completion,
      },
      finish_reason: finishReason,
    }],
  }) ?? undefined;

  return {
    provider: 'openai',
    model: req.model,
    completion,
    usage: { inputTokens, outputTokens, ...(cachedReadTokens != null ? { cachedReadTokens } : {}) },
    ...(finishReason ? { finishReason } : {}),
    ...(refusal ? { refusal } : {}),
    ...(structuredMode ? { structuredMode } : {}),
  };
}

function isObjectSchema(schema: unknown): boolean {
  return !!schema && typeof schema === 'object' && (schema as { type?: unknown }).type === 'object';
}

// ── MiniMax (OpenAI-compatible chat completions) ─────────────────────
// International console: https://www.minimax.io/platform
// MiniMax exposes an OpenAI-shaped /v1/chat/completions endpoint, so
// the wire shape mirrors dispatchOpenAI exactly except for base URL.
// Base URL + default model id come from env so operators can swap
// regional endpoints (api.minimax.io vs api.minimaxi.com) without a
// code change.
//
// MiniMax-M2.7 (and any other reasoning model behind this dispatcher)
// emits a `<think>...</think>` block inline in the SSE stream before
// the final answer. `ThinkBlockStripper` filters those blocks out so
// users see only the visible response; the underlying reasoning never
// leaves the dispatcher. Imported at module top — see the top of this
// file for the rest of the imports.

const MINIMAX_DEFAULT_BASE_URL = 'https://api.minimax.io/v1';

/** Shared OpenAI-compatible chat dispatcher (`POST {baseUrl}/chat/completions`,
 *  SSE stream, Bearer key). Backs both MiniMax and the `compat` self-hosted
 *  provider class (RFC 0108 / ADR 0121) — the endpoint base URL is the only
 *  thing that varies; everything else mirrors dispatchOpenAI. */
async function dispatchOpenAICompatible(
  req: DispatchRequest,
  opts: { baseUrl: string; providerId: ProviderId; label: string; pinEgress?: boolean },
): Promise<DispatchResult> {
  const baseUrl = opts.baseUrl.replace(/\/$/, '');
  const url = `${baseUrl}/chat/completions`;
  const init = {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${req.apiKey}`,
    },
    body: JSON.stringify({
      model: req.model,
      max_tokens: req.maxTokens ?? DEFAULT_OUTPUT_TOKENS,
      stream: true,
      stream_options: { include_usage: true },
      messages: req.messages.map((m) => ({ role: m.role, content: contentToText(m.content, opts.label) })),
    }),
    ...(req.signal ? { signal: req.signal } : {}),
  };
  // MKP-1: pin egress ONLY for the untrusted `compat` endpoint (operator/tenant-supplied
  // base URL) — route through the connect-time-validating dispatcher to close the
  // DNS-rebind TOCTOU the string host-check can't, and refuse a redirect bypass.
  // `guardedLookup` itself permits private ranges under webhookPrivateEgressAllowed()
  // (local-dev Ollama). A trusted managed provider (MiniMax, a fixed public host) keeps
  // the plain global fetch — narrowest blast radius. `undiciFetch` so the `dispatcher`
  // option types cleanly against undici's RequestInit (the webhookDeliveryWorker idiom).
  const res = await fetchWith429Retry(
    opts.pinEgress
      ? () => undiciFetch(url, { ...init, redirect: 'error', dispatcher: webhookEgressDispatcher() })
      : () => fetch(url, init),
    req.signal,
    { provider: opts.providerId, model: req.model, req },
  );
  if (!res.ok) {
    throw await providerHttpError(opts.providerId, res);
  }
  // ADR 0756 follow-up — an OpenAI-compatible server may ignore `stream: true` and
  // answer ONE complete `application/json` chat.completion (the ADR 0182 at-own-risk
  // shim is turn-atomic by design). Reading that body as SSE yields no events and an
  // empty completion, so branch on the declared content type. A missing or unknown
  // type stays on the SSE path, which every streaming provider takes today.
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.startsWith('application/json')) {
    return completeOpenAICompatibleJson(req, opts.providerId, res);
  }
  if (!res.body) throw new Error(`${opts.providerId}_no_response_body`);

  let completion = '';
  let inputTokens: number | undefined;
  let cachedReadTokens: number | undefined;
  let outputTokens: number | undefined;
  let finishReason: string | undefined;
  const splitter = new ThinkBlockSplitter();
  let chunkCount = 0;

  for await (const event of parseSseStream(res.body, req, () => finishReason !== undefined)) {
    if (event.data === '[DONE]') break;
    chunkCount++;
    throwStreamedError(opts.providerId, event.data);
    try {
      const data = JSON.parse(event.data) as {
        choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
      };
      const choice = data.choices?.[0];
      const rawDelta = choice?.delta?.content;
      if (rawDelta) {
        const { visible, reasoningDelta, closedBlocks } = splitter.push(rawDelta);
        if (visible) {
          completion += visible;
          await req.onDelta?.(visible);
        }
        if (reasoningDelta) {
          await req.onReasoningDelta?.(reasoningDelta);
        }
        for (const block of closedBlocks) {
          await req.onReasoningBlock?.(block);
        }
      }
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      if (data.usage) {
        inputTokens = data.usage.prompt_tokens;
        outputTokens = data.usage.completion_tokens;
        // ADR 0148 A2 (OQ#3) — OpenAI-compatible automatic prefix-cache hits.
        if (data.usage.prompt_tokens_details?.cached_tokens != null) cachedReadTokens = data.usage.prompt_tokens_details.cached_tokens;
      }
    } catch {
      /* skip malformed chunk */
    }
  }
  const tail = splitter.flush();
  if (tail.visible) {
    completion += tail.visible;
    await req.onDelta?.(tail.visible);
  }
  // ADR 1026 — MiniMax and the Copilot sidecar always end a complete stream
  // with a `finish_reason`; without one the text is a fragment. A `compat`
  // endpoint is an operator's black box with no such guarantee (RFC 0108), so
  // there it is only logged. The sidecar's `error` finish is its own report of
  // a mid-stream failure (clients/copilot-provider/src/server.js).
  const sidecarFailed = opts.providerId === 'copilot' && finishReason === 'error';
  if (!finishReason || sidecarFailed) {
    const facts = { chunkCount, completionLength: completion.length, ...(outputTokens != null ? { outputTokens } : {}), ...(sidecarFailed ? { streamError: 'finish_reason=error' } : {}) };
    if (opts.providerId !== 'compat') throw streamIncomplete(opts.providerId, req.model, facts);
    log.warn('compat_stream_ended_without_finish_reason', { model: req.model, ...facts });
  }

  // OpenAI-compatible — same parseRefusal route as dispatchOpenAI. (MiniMax
  // doesn't surface `message.refusal` today; this catches the finish_reason:
  // 'content_filter' branch + future-proofs against the refusal field.)
  const refusal = parseRefusal({
    choices: [{
      message: { content: completion },
      finish_reason: finishReason,
    }],
  }) ?? undefined;

  return {
    provider: opts.providerId,
    model: req.model,
    completion,
    usage: { inputTokens, outputTokens, ...(cachedReadTokens != null ? { cachedReadTokens } : {}) },
    ...(finishReason ? { finishReason } : {}),
    ...(refusal ? { refusal } : {}),
  };
}

/** Upper bound on a non-stream OpenAI-compatible completion body (ADR 0756 follow-up). */
const OPENAI_COMPAT_JSON_MAX_BYTES = 8 * 1024 * 1024;

/**
 * One non-stream `chat.completion` → the same DispatchResult the SSE path builds:
 * the content runs through the ThinkBlockSplitter and is emitted as a single
 * delta, and finish_reason / usage / cached tokens / refusal are carried exactly
 * as the stream path carries them. The body is bounded — a completion larger than
 * the cap is refused, never truncated.
 */
async function completeOpenAICompatibleJson(
  req: DispatchRequest,
  providerId: ProviderId,
  res: Response | Awaited<ReturnType<typeof undiciFetch>>,
): Promise<DispatchResult> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > OPENAI_COMPAT_JSON_MAX_BYTES) {
    throw new Error(`${providerId}_response_too_large`);
  }
  const raw = await res.text();
  if (Buffer.byteLength(raw) > OPENAI_COMPAT_JSON_MAX_BYTES) throw new Error(`${providerId}_response_too_large`);
  let data: {
    choices?: Array<{ message?: { content?: string | null; refusal?: string | null }; finish_reason?: string | null }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
  };
  try {
    data = JSON.parse(raw) as typeof data;
  } catch {
    throw new Error(`${providerId}_malformed_json_completion`);
  }
  const choice = data.choices?.[0];
  const splitter = new ThinkBlockSplitter();
  let completion = '';
  const emit = async (part: { visible: string; reasoningDelta?: string; closedBlocks?: readonly string[] }): Promise<void> => {
    if (part.visible) {
      completion += part.visible;
      await req.onDelta?.(part.visible);
    }
    if (part.reasoningDelta) await req.onReasoningDelta?.(part.reasoningDelta);
    for (const block of part.closedBlocks ?? []) await req.onReasoningBlock?.(block);
  };
  const content = choice?.message?.content;
  if (typeof content === 'string' && content.length > 0) await emit(splitter.push(content));
  await emit(splitter.flush());
  const finishReason = choice?.finish_reason ?? undefined;
  const refusal = parseRefusal({
    choices: [{
      message: { content: completion, ...(choice?.message?.refusal ? { refusal: choice.message.refusal } : {}) },
      finish_reason: finishReason,
    }],
  }) ?? undefined;
  const cachedReadTokens = data.usage?.prompt_tokens_details?.cached_tokens;
  return {
    provider: providerId,
    model: req.model,
    completion,
    usage: {
      inputTokens: data.usage?.prompt_tokens,
      outputTokens: data.usage?.completion_tokens,
      ...(cachedReadTokens != null ? { cachedReadTokens } : {}),
    },
    ...(finishReason ? { finishReason } : {}),
    ...(refusal ? { refusal } : {}),
  };
}

async function dispatchMiniMax(req: DispatchRequest): Promise<DispatchResult> {
  // Base URL + default model id come from env so operators can swap regional
  // endpoints (api.minimax.io vs api.minimaxi.com) without a code change.
  const baseUrl = process.env.MINIMAX_API_BASE_URL ?? MINIMAX_DEFAULT_BASE_URL;
  return dispatchOpenAICompatible(req, { baseUrl, providerId: 'minimax', label: 'MiniMax' });
}

/**
 * `compat` — the RFC 0108 self-hosted / OpenAI-compatible provider class
 * (ADR 0121). Routes to a PER-CONNECTION base URL (`req.baseUrl`: Ollama /
 * vLLM / LM Studio / any `/v1/chat/completions` server). The endpoint is
 * operator/tenant-supplied (untrusted), so it carries two guards the managed
 * providers don't need:
 *
 *   1. **SSRF** — the base-URL host is validated against the egress guard;
 *      private / denied hosts are refused, and `http` is rejected, unless
 *      private egress is explicitly enabled (true-local dev). (First-line
 *      string check; connect-time IP pinning via `webhookEgressDispatcher()`
 *      is the documented hardening follow-up — see the ADR 0121 prep note.)
 *   2. **§D non-disclosure** (RFC 0108 §A.3/§D `self-hosted-endpoint-no-
 *      disclosure`) — the base URL is NEVER surfaced. A transport-level failure
 *      is mapped to a generic `compat_transport_error` so the endpoint location
 *      cannot leak via an error message / log / run event. Provider HTTP errors
 *      carry the remote's response body (not our URL), so they pass through.
 */
/**
 * ADR 0757 — GitHub Copilot (the RFC 0121 cleared `subscription` provider) via
 * the co-located LOOPBACK sidecar (`clients/copilot-provider`), which runs the
 * turn through GitHub's official Copilot SDK. `req.apiKey` is the USER's GitHub
 * OAuth token, so the base URL is refused unless it is loopback — by
 * construction the token can reach only the sidecar on this machine, never an
 * arbitrary host (architect CRITICAL-1). This host makes no Copilot HTTP call of
 * its own (RFC 0121 gap G2: an official-client harness only).
 */
async function dispatchCopilotSidecar(req: DispatchRequest): Promise<DispatchResult> {
  if (!req.baseUrl || !isLoopbackHttpUrl(req.baseUrl)) throw new Error('copilot_endpoint_not_loopback');
  try {
    return await dispatchOpenAICompatible(req, { baseUrl: req.baseUrl, providerId: 'copilot', label: 'copilot' });
  } catch (e) {
    // The sidecar's own error bodies carry no credential; a raw transport error
    // is replaced with a fixed code rather than echoed.
    const msg = e instanceof Error ? e.message : String(e);
    if (/^copilot_\d{3}:/.test(msg) || msg === 'copilot_no_response_body' || isStreamIncompleteError(e)) throw e;
    throw new Error('copilot_transport_error');
  }
}

async function dispatchCompat(req: DispatchRequest): Promise<DispatchResult> {
  if (!req.baseUrl) throw new Error('compat_no_base_url');
  let host: string;
  let protocol: string;
  try {
    const u = new URL(req.baseUrl);
    host = u.hostname;
    protocol = u.protocol;
  } catch {
    throw new Error('compat_invalid_base_url'); // never echo the raw value (§D)
  }
  const privateAllowed = webhookPrivateEgressAllowed();
  if (protocol !== 'https:' && !privateAllowed) {
    throw new Error('compat_insecure_endpoint'); // https required unless private egress enabled
  }
  if (isDeniedWebhookHost(host) && !privateAllowed) {
    throw new Error('compat_endpoint_blocked'); // SSRF: private/denied host — no URL in the message (§D)
  }
  try {
    return await dispatchOpenAICompatible(req, { baseUrl: req.baseUrl, providerId: 'compat', label: 'compat', pinEgress: true });
  } catch (e) {
    // §D: a raw fetch/network rejection can embed the endpoint URL/host — re-throw
    // a scrubbed, location-free error. `providerHttpError`-shaped errors
    // (`compat_<status>: <remote body>`) + our own location-free guards carry no
    // URL, so those pass through unchanged.
    const msg = e instanceof Error ? e.message : String(e);
    if (/^compat_\d{3}:/.test(msg) || /^compat_(no_response_body|no_base_url|invalid_base_url|insecure_endpoint|endpoint_blocked|response_too_large|malformed_json_completion)$/.test(msg)) {
      throw e;
    }
    throw new Error('compat_transport_error');
  }
}

// ── Google Gemini (Generative Language API v1beta) ───────────────────
// https://ai.google.dev/api/generate-content#method:-models.streamgeneratecontent

/**
 * ADR 0111: rewrite oversize `audio` parts to File-API references BEFORE the (sync, pure)
 * `contentToGeminiParts` mapping. Each large audio part is uploaded once and replaced with
 * `{type:'file', mimeType, url: fileUri}` (→ `fileData`). Small audio passes through inline.
 * A throw here (upload/poll failure) propagates to the caller's transcription catch → 422.
 */
async function resolveLargeAudioForGemini(messages: readonly ChatMessage[], apiKey: string, signal?: AbortSignal): Promise<{ messages: ChatMessage[]; uploadedFileNames: string[] }> {
  const out: ChatMessage[] = [];
  const uploadedFileNames: string[] = [];
  for (const m of messages) {
    if (typeof m.content === 'string') { out.push(m); continue; }
    let rewrote = false;
    const parts: ContentPart[] = [];
    for (const part of m.content) {
      if (part.type === 'audio' && decodedBytesOf(part.dataBase64) > GEMINI_INLINE_AUDIO_LIMIT) {
        if (decodedBytesOf(part.dataBase64) > GEMINI_MAX_AUDIO_BYTES) {
          throw new Error(`audio exceeds the ${Math.round(GEMINI_MAX_AUDIO_BYTES / (1024 * 1024))} MiB limit`);
        }
        const { uri, name } = await uploadAndWaitActive(Buffer.from(part.dataBase64, 'base64'), part.mimeType, apiKey, signal);
        parts.push({ type: 'file', mimeType: part.mimeType, url: uri });
        uploadedFileNames.push(name);
        rewrote = true;
      } else {
        parts.push(part);
      }
    }
    out.push(rewrote ? { ...m, content: parts } : m);
  }
  return { messages: out, uploadedFileNames };
}

/** One Gemini thinkingConfig shape on the dispatchGoogle ladder (see there). */
export type GoogleThinkingShape = 'budget0' | 'levelMinimal' | 'includeThoughts' | 'none';
const GOOGLE_THINKING_MEMO_MAX = 256;
/** Per-process memo: `${model}|on|off` → the ladder rung Google last accepted.
 *  Not durable and not part of any replay key — it only skips round trips a
 *  model is already known to reject. Bounded: model ids can be caller-supplied. */
const googleThinkingShapeMemo = new Map<string, GoogleThinkingShape>();
export function rememberGoogleThinkingShape(key: string, shape: GoogleThinkingShape): void {
  if (!googleThinkingShapeMemo.has(key) && googleThinkingShapeMemo.size >= GOOGLE_THINKING_MEMO_MAX) googleThinkingShapeMemo.clear();
  googleThinkingShapeMemo.set(key, shape);
}
/** The thinking ladder for a Gemini model (see `dispatchGoogle`): the shapes in order,
 *  the memo key, and the rung to start on. Shared by the chat and the tool-round
 *  dispatchers, so a model's known shape is learned once. */
export function googleThinkingPlan(model: string, thinkingEnabled: boolean): { ladder: GoogleThinkingShape[]; memoKey: string; start: number; isReasoningModel: boolean } {
  const isReasoningModel = (model.includes('2.5-') && !model.includes('-lite')) || /gemini-3[.-]/.test(model);
  const on = isReasoningModel && thinkingEnabled;
  const ladder: GoogleThinkingShape[] = !isReasoningModel ? ['none'] : on ? ['includeThoughts', 'none'] : ['budget0', 'levelMinimal', 'none'];
  const memoKey = `${model}|${on ? 'on' : 'off'}`;
  const memo = googleThinkingShapeMemo.get(memoKey);
  return { ladder, memoKey, start: memo ? Math.max(0, ladder.indexOf(memo)) : 0, isReasoningModel };
}
/** The `generationConfig.thinkingConfig` a ladder shape sends, if any. */
export function googleThinkingConfig(shape: GoogleThinkingShape): Record<string, unknown> | undefined {
  return shape === 'budget0' ? { thinkingBudget: 0 }
    : shape === 'levelMinimal' ? { thinkingLevel: 'minimal' }
      : shape === 'includeThoughts' ? { includeThoughts: true }
        : undefined;
}

/** Test seam: forget every memoised shape. */
export function resetGoogleThinkingShapeMemoForTests(): void { googleThinkingShapeMemo.clear(); }

async function dispatchGoogle(req: DispatchRequest): Promise<DispatchResult> {
  // Gemini's wire shape: system prompt is a top-level `systemInstruction`
  // field (not in messages[]), and the assistant role is `model` not
  // `assistant`. Multi-content "parts" array carries the message text.
  const systemMessage = req.messages.find((m) => m.role === 'system');
  const conversationRaw = req.messages.filter((m) => m.role !== 'system');
  // ADR 0111: oversize audio is uploaded to the File API + referenced by URI (long-form
  // transcription); small audio stays inline. A failure here surfaces as a 422 upstream.
  const { messages: conversation, uploadedFileNames } = await resolveLargeAudioForGemini(conversationRaw, req.apiKey, req.signal);

  // Pass the API key in the `x-goog-api-key` header rather than a `?key=`
  // query param: query strings are the surface most likely to land in
  // access/proxy logs, so a credential there is a needless leak vector
  // (INT-5). The Gemini REST surface accepts the header form.
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse`;

  // Thinking config only applies to the 2.5 reasoning models
  // (Flash + Pro). Flash-Lite doesn't have thinking.
  //
  // Default is 'off' so callers that don't explicitly request reasoning
  // (workflow-runtime `ctx.callAI` paths) don't see surprise extra
  // output tokens. Explicit opt-in via `reasoningVerbosity: 'full'`
  // (or 'summary') re-enables thinking. The original empty-completion
  // safety — thinking consuming the entire maxOutputTokens budget — is
  // preserved by the 8192-token floor on opt-in.
  // 2.5 flash/pro think (flash-LITE does NOT, and rejects thinkingConfig); every
  // gemini-3.x model thinks AND accepts thinkingConfig — including 3.x flash-lite (unlike
  // 2.5-flash-lite). Live-verified 2026-06-23: gemini-3-flash-preview returns EMPTY
  // (finishReason MAX_TOKENS) at a low maxOutputTokens without thinkingBudget:0, and
  // 3.1-flash-lite accepts thinkingBudget:0 without error. So no `-lite` exclusion for 3.x.
  const plan = googleThinkingPlan(req.model, (req.reasoningVerbosity ?? 'off') !== 'off');
  const { isReasoningModel, ladder, memoKey } = plan;
  const thinkingEnabled = isReasoningModel && (req.reasoningVerbosity ?? 'off') !== 'off';

  // Gemini 3.x models disagree about thinking parameters. MEASURED 2026-09-16
  // (ADR 0706 Phase 2, one key, same request): gemini-3-flash-preview,
  // 3.1-flash-lite and 3.6-flash accept `thinkingBudget: 0`; gemini-3.5-flash-lite
  // rejects it with 400 INVALID_ARGUMENT yet accepts `thinkingLevel: 'minimal'`;
  // 3.7-flash and 3.8-flash reject `thinkingLevel: 'minimal'`. No single
  // parameter works across the family, and a static per-model table would rot
  // with every release. Before this, every call to a catalog model
  // (gemini-3.5-flash-lite) failed for every feature.
  //
  // So the request walks a LADDER of shapes, advancing ONLY when Google answers
  // 400 INVALID_ARGUMENT to a request that carried a thinkingConfig:
  //   thinking off: thinkingBudget:0 → thinkingLevel:'minimal' → no thinkingConfig
  //   thinking on:  includeThoughts  → no thinkingConfig (reasoning traces are then
  //                 NOT streamed for that model — the call still succeeds)
  // `minimal` sits before "no config" on purpose (review of #3894): with no
  // thinkingConfig the model thinks at its own default and can spend a
  // caller-capped maxOutputTokens on thought, returning empty text with
  // finishReason MAX_TOKENS. The last rung never raises the caller's cap; that
  // finishReason is returned verbatim, and the AI adapter's RFC 0032/0033
  // reliability loop (aiProvidersHost — normalizeFinishReason → 'length') is the
  // ONE owner that types it and retries with a doubled budget. The dispatcher
  // does not grow a second classifier.
  //
  // The rung that worked is memoised per process (bounded), so a model that
  // rejects the first shape pays the extra round trip and the warn once, not on
  // every call.
  //
  // Known cost: Google's 400 does not say WHICH argument was invalid, so an
  // INVALID_ARGUMENT unrelated to thinking (a bad schema, an unsupported part)
  // walks every rung before it surfaces — up to three unbilled 400 round trips of
  // latency, and nothing is memoised on that path.
  // ADR 0912 (Book AI P22) — native JSON. Grounding tools and controlled
  // generation do not combine, so a web-search turn keeps the prompt hint. A
  // schema the Gemini projection cannot express faithfully (a free-form member,
  // a keyword outside the subset) goes as JSON mode without a schema.
  let jsonMode: 'schema' | 'mime' | 'none' = 'none';
  let responseSchema: unknown;
  if (req.jsonSchema !== undefined && !req.webSearch) {
    responseSchema = toGeminiSchema(req.jsonSchema);
    jsonMode = geminiSchemaViolations(responseSchema, { path: 'responseSchema' }).length === 0 ? 'schema' : 'mime';
  }
  const buildBody = (shape: GoogleThinkingShape): string => JSON.stringify({
        contents: conversation.map((m) => ({
          role: m.role === 'assistant' ? 'model' : m.role,
          parts: contentToGeminiParts(m.content),
        })),
        ...(systemMessage ? { systemInstruction: { parts: contentToGeminiParts(systemMessage.content) } } : {}),
        // Native web search via Google's grounding tool. Each grounded
        // response is billed as a "grounded response" (~$35/1k) per
        // ai.google.dev/gemini-api/docs/pricing.
        ...(req.webSearch ? { tools: [{ googleSearch: {} }] } : {}),
        generationConfig: {
          maxOutputTokens: req.maxTokens ?? ((thinkingEnabled || (shape === 'none' && isReasoningModel)) ? REASONING_OUTPUT_TOKENS : DEFAULT_OUTPUT_TOKENS),
          ...(jsonMode !== 'none' ? { responseMimeType: 'application/json' } : {}),
          ...(jsonMode === 'schema' ? { responseSchema } : {}),
          ...(googleThinkingConfig(shape) ? { thinkingConfig: googleThinkingConfig(shape) } : {}),
        },
      });
  const send = (shape: GoogleThinkingShape): Promise<Response> => { noteStructuredMode(req, jsonMode === 'none' ? 'prompt' : jsonMode); return fetchWith429Retry(() => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': req.apiKey },
    body: buildBody(shape),
    ...(req.signal ? { signal: req.signal } : {}),
  }), req.signal, { provider: 'google', model: req.model, req }); };
  let rung = plan.start;
  let res = await send(ladder[rung]!);
  while (!res.ok && res.status === 400 && (ladder[rung] !== 'none' || jsonMode === 'schema')) {
    const errText = await readErrorBody(res);
    // ADR 0912 — a native responseSchema is the likelier invalid argument, so
    // it is dropped (same thinking rung) before the thinking ladder advances;
    // otherwise a schema 400 would walk every rung and memoise the wrong one.
    if (/INVALID_ARGUMENT/.test(errText) && jsonMode === 'schema') {
      jsonMode = 'mime';
      log.warn('google_response_schema_rejected_retrying_json_mode', { model: req.model });
      res = await send(ladder[rung]!);
      continue;
    }
    if (!/INVALID_ARGUMENT/.test(errText) || rung + 1 >= ladder.length) {
      throw new Error(`google_400: ${errText.slice(0, ERR_BODY_MAX)}`);
    }
    rung += 1;
    log.warn('google_thinking_config_rejected_trying_next_shape', { model: req.model, next: ladder[rung] });
    res = await send(ladder[rung]!);
  }
  if (res.ok && rung > 0) rememberGoogleThinkingShape(memoKey, ladder[rung]!);
  if (!res.ok) {
    throw await providerHttpError('google', res);
  }
  if (!res.body) throw new Error('google_no_response_body');

  let completion = '';
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let finishReason: string | undefined;
  let blockReason: string | undefined;
  let safetyCategory: string | undefined;
  let chunkCount = 0;
  let lastRawChunk: string | undefined;

  interface GeminiGroundingChunk {
    web?: { uri?: string; title?: string };
  }
  interface GeminiPart {
    text?: string;
    /** Gemini 2.5 thinking: when this part is a thought (not visible
     *  answer), the `thought: true` flag distinguishes it. Requires
     *  `thinkingConfig.includeThoughts: true` in the request. */
    thought?: boolean;
  }
  interface GeminiCandidate {
    content?: { parts?: Array<GeminiPart> };
    finishReason?: string;
    safetyRatings?: Array<{ category?: string; blocked?: boolean; probability?: string }>;
    groundingMetadata?: {
      groundingChunks?: GeminiGroundingChunk[];
      webSearchQueries?: string[];
    };
  }
  interface GeminiSseData {
    modelVersion?: string;
    candidates?: GeminiCandidate[];
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    promptFeedback?: { blockReason?: string; safetyRatings?: Array<{ category?: string; blocked?: boolean }> };
  }

  const citationsByUrl = new Map<string, Citation>();
  // Buffer thought content per response. Gemini doesn't surface
  // per-block boundaries in streaming (no equivalent of Anthropic's
  // `content_block_stop` or MiniMax's `</think>`). If a model emits
  // multiple thinking phases in one turn (rare), they collapse into
  // one `agent.reasoned` event at stream end. Acceptable v1 limitation
  // — consumers still see the full reasoning, just not segmented.
  let thoughtBuf = '';

  for await (const event of parseSseStream(res.body, req, () => finishReason !== undefined || blockReason !== undefined)) {
    chunkCount++;
    throwStreamedError('google', event.data);
    lastRawChunk = event.data;
    let data: GeminiSseData;
    try {
      data = JSON.parse(event.data) as GeminiSseData;
    } catch {
      continue;
    }
    const candidate = data.candidates?.[0];
    const parts = candidate?.content?.parts;
    if (parts) {
      for (const part of parts) {
        if (!part.text) continue;
        if (part.thought) {
          thoughtBuf += part.text;
          await req.onReasoningDelta?.(part.text);
        } else {
          completion += part.text;
          await req.onDelta?.(part.text);
        }
      }
    }
    noteServedModel('google', req.model, data.modelVersion);
    if (candidate?.finishReason) {
      finishReason = candidate.finishReason;
    }
    if (candidate?.safetyRatings) {
      const blocked = candidate.safetyRatings.find((r) => r.blocked);
      if (blocked?.category) safetyCategory = blocked.category;
    }
    if (candidate?.groundingMetadata?.groundingChunks) {
      for (const chunk of candidate.groundingMetadata.groundingChunks) {
        const url = chunk.web?.uri;
        if (!url) continue;
        if (!citationsByUrl.has(url)) {
          citationsByUrl.set(url, { url, title: chunk.web?.title });
        }
      }
    }
    if (data.promptFeedback?.blockReason) {
      blockReason = data.promptFeedback.blockReason;
    }
    if (data.promptFeedback?.safetyRatings) {
      const blocked = data.promptFeedback.safetyRatings.find((r) => r.blocked);
      if (blocked?.category && !safetyCategory) safetyCategory = blocked.category;
    }
    if (data.usageMetadata) {
      inputTokens = data.usageMetadata.promptTokenCount;
      outputTokens = data.usageMetadata.candidatesTokenCount;
    }
  }

  // Diagnostic: when we parsed zero chunks OR got chunks but zero text,
  // log the response shape so the next debug iteration knows what to fix.
  if (chunkCount === 0 || completion.length === 0) {
    // ADR 0733 — was `console.warn`, which BYPASSES the logger sink entirely: neither
    // the secret scrub nor the PII mask ran, and `lastRawChunkPreview` is 500 bytes of
    // RAW MODEL OUTPUT — precisely where a user's pasted personal data lives. The
    // `eslint-disable-next-line no-console` that used to sit here was decorative: the
    // backend has no ESLint at all (`package.json` defines `"lint": "tsc --noEmit"`),
    // so nothing was suppressed and nothing stops the next bypass either.
    log.warn('dispatch_google_empty_or_short_response', {
      model: req.model,
      chunkCount,
      completionLength: completion.length,
      finishReason,
      blockReason,
      safetyCategory,
      inputTokens,
      outputTokens,
      lastRawChunkPreview: lastRawChunk ? lastRawChunk.slice(0, 500) : '<no chunks>',
      responseStatus: res.status,
      responseHeaders: {
        'content-type': res.headers.get('content-type'),
        'content-length': res.headers.get('content-length'),
      },
    });
  }

  // ADR 0111 follow-on: tidy up any File-API uploads now the transcript is in hand
  // (best-effort — deleteGeminiFile never throws; files auto-expire after 48 h anyway).
  for (const name of uploadedFileNames) await deleteGeminiFile(name, req.apiKey);

  // ADR 1026 — a Gemini candidate's `finishReason` is empty exactly while the
  // model "has not stopped generating tokens" (GenerateContentResponse docs), so
  // a stream that closed without one was cut off. A blocked PROMPT has no
  // candidate at all and ends on `promptFeedback.blockReason` instead.
  if (!finishReason && !blockReason) {
    throw streamIncomplete('google', req.model, { chunkCount, completionLength: completion.length, ...(outputTokens != null ? { outputTokens } : {}) });
  }

  if (thoughtBuf.length > 0) {
    await req.onReasoningBlock?.(thoughtBuf);
  }

  const citations = Array.from(citationsByUrl.values());
  // Route through parseRefusal() with a synthetic Gemini-shape response.
  // The helper catches candidates[0].finishReason: 'SAFETY' | 'RECITATION'
  // and promptFeedback.blockReason. safetyCategory propagates onto the
  // RefusalSignal when surfaced.
  const refusal = parseRefusal({
    candidates: [{ finishReason }],
    promptFeedback: blockReason ? { blockReason, safetyRatings: safetyCategory ? [{ category: safetyCategory, blocked: true }] : [] } : undefined,
  }) ?? undefined;

  return {
    provider: 'google',
    model: req.model,
    completion,
    usage: { inputTokens, outputTokens },
    ...(finishReason ? { finishReason } : {}),
    ...(blockReason ? { blockReason } : {}),
    ...(safetyCategory ? { safetyCategory } : {}),
    ...(citations.length > 0 ? { citations } : {}),
    ...(refusal ? { refusal } : {}),
    ...(req.jsonSchema !== undefined ? { structuredMode: jsonMode === 'none' ? 'prompt' as const : jsonMode } : {}),
  };
}

// ── Content-part converters (one per provider) ────────────────────────
//
// Every converter is FAIL-CLOSED: a part a provider can't represent in our
// supported API surface throws a clear, user-facing error so the responder
// node surfaces "this model can't read that attachment" rather than silently
// dropping it (the bug we saw in the MyndHyve reference). Text-like documents
// (.txt/.md/.json/.csv) are decoded and inlined as TEXT, so they work on every
// provider; images go to native vision blocks; PDFs go to native document
// blocks where supported (Anthropic, Gemini).

/** MIME types we inline as decoded UTF-8 text on every provider. */
const TEXT_FILE_MIME = new Set(['text/plain', 'text/markdown', 'application/json', 'text/csv']);

/** The ADR 1195 P2 marker for an office `file` part, or null when the part isn't one. Needs
 *  no bytes, so an unresolved URL part gets it too. */
function asOfficeMarker(part: ContentPart): string | null {
  if (part.type !== 'file' || !OFFICE_MARKER_MIME.has(part.mimeType)) return null;
  const label = part.name ? `Attached file "${part.name}"` : 'Attached file';
  return `\n\n[${label} (${part.mimeType}): its contents are not included here. A tool that reads the person's attachments can read it; without one, say you cannot open this file.]\n`;
}

/** Decode a text-like `file` part to a UTF-8 string wrapped with a small
 *  header (an office file gets its marker), or null when the part is neither. */
function asInlinedText(part: ContentPart): string | null {
  const marker = asOfficeMarker(part);
  if (marker !== null) return marker;
  if (part.type !== 'file' || !TEXT_FILE_MIME.has(part.mimeType)) return null;
  if (!part.dataBase64) throw new Error('attachment bytes unavailable (file not resolved before dispatch)');
  const body = Buffer.from(part.dataBase64, 'base64').toString('utf8');
  const label = part.name ? `Attached file "${part.name}"` : 'Attached file';
  return `\n\n[${label} (${part.mimeType})]\n${body}\n`;
}

/** The base64 bytes of an image/PDF `file`/`image` part, or throw fail-closed
 *  if the part was never resolved to inline bytes. */
function requireBytes(part: ContentPart): string {
  if ((part.type === 'image' || part.type === 'file') && part.dataBase64) return part.dataBase64;
  throw new Error('attachment bytes unavailable (not resolved before dispatch)');
}

function unsupported(providerLabel: string, part: ContentPart): Error {
  const kind = part.type === 'file' ? `file (${(part as { mimeType?: string }).mimeType ?? 'unknown'})` : part.type;
  return Object.assign(new Error(
    `${providerLabel} can't accept ${kind} attachments in this sample. ` +
    'Images need a vision model (Anthropic, Gemini, or an OpenAI vision model); ' +
    'PDFs need Anthropic or Gemini; text files (.txt/.md/.json/.csv) work everywhere. ' +
    'Switch models and retry, or remove the attachment.',
  ), { unsupportedAttachment: true as const });
}

/** The model cannot take this attachment type; nothing was sent. */
export function isUnsupportedAttachmentError(err: unknown): boolean {
  return err instanceof Error && (err as { unsupportedAttachment?: unknown }).unsupportedAttachment === true;
}

/** Flatten ContentPart[] → text-only string for providers/messages that take
 *  a plain string (Anthropic `system`, MiniMax). Text + text-like files pass
 *  through; image/audio/PDF parts throw fail-closed. */
export function contentToText(content: string | readonly ContentPart[], providerLabel: string): string {
  if (typeof content === 'string') return content;
  let out = '';
  for (const part of content) {
    if (part.type === 'text') { out += part.text; continue; }
    const inlined = asInlinedText(part);
    if (inlined !== null) { out += inlined; continue; }
    throw unsupported(providerLabel, part);
  }
  return out;
}

/** ADR 1195 P2 — flatten for the managed tool loop, which carries text only.
 *  Text, text-like files and office markers render as {@link contentToText}
 *  does; a part this lane cannot carry (an image, PDF, audio, or a file whose
 *  bytes were not resolved) becomes a one-line note. It never throws and never
 *  drops the person's words along with an attachment. */
export function contentToTextWithNotes(content: string | readonly ContentPart[]): string {
  if (typeof content === 'string') return content;
  let out = '';
  for (const part of content) {
    if (part.type === 'text') { out += part.text; continue; }
    let inlined: string | null = null;
    try { inlined = asInlinedText(part); } catch { /* unresolved bytes: noted below */ }
    if (inlined !== null) { out += inlined; continue; }
    const name = part.type === 'file' && part.name ? ` "${part.name}"` : '';
    out += `\n\n[Attached ${part.type}${name} (${part.mimeType}): not shown on this model.]\n`;
  }
  return out;
}

/** Anthropic Messages API content: a plain string when only text, else an
 *  array of content blocks (text / image / document). */
export function contentToAnthropicBlocks(content: string | readonly ContentPart[]): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content;
  if (content.every((p) => p.type === 'text')) {
    return content.map((p) => (p as { text: string }).text).join('');
  }
  const blocks: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if (part.type === 'text') {
      blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image') {
      blocks.push({ type: 'image', source: { type: 'base64', media_type: part.mimeType, data: requireBytes(part) } });
    } else if (part.type === 'file' && part.mimeType === 'application/pdf') {
      blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: requireBytes(part) } });
    } else {
      const inlined = asInlinedText(part);
      if (inlined !== null) { blocks.push({ type: 'text', text: inlined }); continue; }
      throw unsupported('Anthropic', part);
    }
  }
  return blocks;
}

/** OpenAI Chat Completions content: a plain string when only text, else an
 *  array of parts (text / image_url). PDFs are NOT accepted on the Chat
 *  Completions content surface — fail-closed. */
export function contentToOpenAIBlocks(content: string | readonly ContentPart[]): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content;
  if (content.every((p) => p.type === 'text')) {
    return content.map((p) => (p as { text: string }).text).join('');
  }
  const blocks: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if (part.type === 'text') {
      blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image') {
      blocks.push({ type: 'image_url', image_url: { url: `data:${part.mimeType};base64,${requireBytes(part)}` } });
    } else {
      const inlined = asInlinedText(part);
      if (inlined !== null) { blocks.push({ type: 'text', text: inlined }); continue; }
      throw unsupported('OpenAI', part);
    }
  }
  return blocks;
}

/** Convert a unified ContentPart[] (or string) to Gemini's `parts` format.
 *  Gemini accepts {text} + {inlineData: {mimeType, data}} parts; the
 *  audio formats it accepts include audio/wav, audio/mp3, audio/ogg,
 *  audio/flac, audio/aiff, audio/aac. webm/opus has spotty support so
 *  callers should record audio in a compatible format. Images + PDFs ride
 *  the same inlineData channel; text files inline as a {text} part. */
export function contentToGeminiParts(content: string | readonly ContentPart[]): Array<Record<string, unknown>> {
  if (typeof content === 'string') return [{ text: content }];
  const out: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if (part.type === 'text') {
      out.push({ text: part.text });
    } else if (part.type === 'audio') {
      out.push({ inlineData: { mimeType: part.mimeType, data: part.dataBase64 } });
    } else if (asOfficeMarker(part) !== null) {
      // Before the File API branch: an office part keeps its media-store url.
      out.push({ text: asOfficeMarker(part) });
    } else if (part.type === 'file' && part.url) {
      // A file already uploaded to the Gemini File API (ADR 0111) — reference it by URI
      // instead of inlining the bytes. `dispatchGoogle` rewrites large audio parts to this.
      out.push({ fileData: { mimeType: part.mimeType, fileUri: part.url } });
    } else if (part.type === 'image' || (part.type === 'file' && part.mimeType === 'application/pdf')) {
      out.push({ inlineData: { mimeType: part.mimeType, data: requireBytes(part) } });
    } else {
      const inlined = asInlinedText(part);
      if (inlined !== null) { out.push({ text: inlined }); continue; }
      throw unsupported('Gemini', part);
    }
  }
  return out;
}

// ── SSE parser (shared between providers) ────────────────────────────

interface SseEvent {
  event: string;
  data: string;
}

/** How long a finished stream may go without another event. Usage and the closing
 *  event follow the finish at once; the socket close may not come at all. Counted
 *  from the last EVENT: an API that marks every chunk finished is never cut while it
 *  sends, and keep-alive comments do not hold the call open. */
const STREAM_TAIL_MS = 5_000;

/** `finished` is true once the caller has read the provider's own end-of-reply
 *  signal. Until then only the call's deadline ends a silent stream. After it the
 *  reply is complete, so neither a close that does not come, nor the deadline, nor a
 *  dropped connection may lose it. A cancel still ends the call. */
async function* parseSseStream(stream: ReadableStream<Uint8Array>, req: DispatchRequest, finished: () => boolean): AsyncIterable<SseEvent> {
  const reader = stream.getReader();
  let tailEndsAt: number | undefined;
  const readTail = async (): Promise<{ value?: Uint8Array; done: boolean }> => {
    tailEndsAt ??= Date.now() + STREAM_TAIL_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const leftOpen = (): { done: true } => {
      log.warn('provider_stream_left_open', { provider: req.provider, model: req.model, chunks: dispatchProgress.get(req)?.chunks ?? 0 });
      return { done: true };
    };
    const silent = new Promise<{ done: true }>((resolve) => { timer = setTimeout(() => resolve(leftOpen()), Math.max(0, tailEndsAt! - Date.now())); });
    try {
      return await Promise.race([reader.read(), silent]);
    } catch (err) {
      if (req.signal?.aborted && (req.signal.reason as { name?: unknown } | undefined)?.name !== 'TimeoutError') throw err;
      return leftOpen();
    } finally { clearTimeout(timer); }
  };
  const decoder = new TextDecoder();
  let buf = '';
  try {
    while (true) {
      const { value, done } = await (finished() ? readTail() : reader.read());
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      // SSE messages are separated by \n\n (or \r\n\r\n on Windows-y
      // servers). Tolerate both — split on \n\n after normalizing.
      const normalized = buf.replace(/\r\n/g, '\n');
      const parts = normalized.split('\n\n');
      buf = parts.pop() ?? '';
      for (const part of parts) {
        const ev = parseSseMessage(part);
        if (ev) { noteStreamChunk(req); tailEndsAt = undefined; yield ev; }
      }
    }
    // Flush: many servers (Gemini included) terminate the stream
    // without a trailing \n\n, which would otherwise lose the LAST
    // chunk — exactly where finishReason + usageMetadata live.
    buf += decoder.decode();
    if (buf.trim().length > 0) {
      const ev = parseSseMessage(buf.replace(/\r\n/g, '\n'));
      if (ev) { noteStreamChunk(req); yield ev; }
    }
  } finally {
    // A stream left before its close (silent tail, `[DONE]`) would keep its
    // connection open. After a close or an error this does nothing.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function parseSseMessage(raw: string): SseEvent | null {
  const lines = raw.split('\n').filter((l) => l.length > 0 && !l.startsWith(':'));
  if (lines.length === 0) return null;
  let event = 'message';
  const dataParts: string[] = [];
  for (const line of lines) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataParts.push(line.slice(5).trim());
  }
  if (dataParts.length === 0) return null;
  return { event, data: dataParts.join('\n') };
}

// ── Embeddings (ADR 0351 Phase 1) ────────────────────────────────────
// A sibling of dispatchChat for the two BYOK providers with embeddings APIs.
// Both accept a requested output dimensionality (OpenAI `dimensions`, Google
// `outputDimensionality` — Matryoshka-style truncation), which the KB uses to
// match the deployment's fixed vector-store width (pgvector columns are
// fixed-width — see host/vector/pgVectorVector.ts).

export interface EmbeddingsRequest {
  provider: string;
  model: string;
  apiKey: string;
  texts: readonly string[];
  /** Requested vector width — MUST match the vector store's configured dims. */
  dimensions: number;
  /** ADR 0904 D2 — what the text IS: a search query or a document being indexed.
   *  Google sends `taskType` RETRIEVAL_QUERY / RETRIEVAL_DOCUMENT, Cohere `input_type`
   *  search_query / search_document; OpenAI has no such input and ignores it.
   *  Absent ⇒ `document` (every indexing caller predates the field). */
  inputType?: 'query' | 'document';
  signal?: AbortSignal;
}
export interface EmbeddingsResult { vectors: number[][]; model: string }

/** L2-normalize in place (dimension-truncating APIs return unnormalized tails). */
function l2Normalize(v: number[]): number[] {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n);
  if (n === 0) return v;
  for (let i = 0; i < v.length; i++) v[i] = v[i]! / n;
  return v;
}

async function dispatchOpenAIEmbeddings(req: EmbeddingsRequest): Promise<EmbeddingsResult> {
  const res = await fetchWith429Retry(() => fetch('https://api.openai.com/v1/embeddings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${req.apiKey}` },
    body: JSON.stringify({ model: req.model, input: req.texts, dimensions: req.dimensions }),
    ...(req.signal ? { signal: req.signal } : {}),
  }), req.signal, { provider: 'openai', model: req.model });
  if (!res.ok) throw await providerHttpError('openai', res);
  const body = await res.json() as { data?: Array<{ index: number; embedding: number[] }> };
  const rows = (body.data ?? []).slice().sort((a, b) => a.index - b.index);
  if (rows.length !== req.texts.length) throw new Error(`openai_embeddings_count_mismatch: got ${rows.length}, want ${req.texts.length}`);
  return { vectors: rows.map((r) => l2Normalize(r.embedding)), model: req.model };
}

async function dispatchGoogleEmbeddings(req: EmbeddingsRequest): Promise<EmbeddingsResult> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(req.model)}:batchEmbedContents`;
  const res = await fetchWith429Retry(() => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': req.apiKey },
    body: JSON.stringify({
      requests: req.texts.map((text) => ({
        model: `models/${req.model}`,
        content: { parts: [{ text }] },
        taskType: req.inputType === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT',
        outputDimensionality: req.dimensions,
      })),
    }),
    ...(req.signal ? { signal: req.signal } : {}),
  }), req.signal, { provider: 'google', model: req.model });
  if (!res.ok) throw await providerHttpError('google', res);
  const body = await res.json() as { embeddings?: Array<{ values: number[] }> };
  const rows = body.embeddings ?? [];
  if (rows.length !== req.texts.length) throw new Error(`google_embeddings_count_mismatch: got ${rows.length}, want ${req.texts.length}`);
  return { vectors: rows.map((r) => l2Normalize(r.values)), model: req.model };
}

/** Providers with a real embeddings API (anthropic/minimax have none). */
export const EMBEDDINGS_PROVIDERS: readonly string[] = ['openai', 'google', 'cohere'];

/** ADR 0398 P3 — Cohere embeddings (`/v1/embed`). v3 models REQUIRE `input_type`.
 *  Documents are indexed `search_document`; since ADR 0904 D2 a QUERY is embedded
 *  `search_query` (it used `search_document` for both — the model is trained on the
 *  asymmetric pair, so that cost recall). Document vectors are unchanged, so an indexed
 *  Cohere collection keeps its vectors and its signature. v3 has no native `dimensions` param, so we truncate the (Matryoshka-trained)
 *  vector to the requested width and RE-normalize — one namespace = one width, like the
 *  other providers. */
async function dispatchCohereEmbeddings(req: EmbeddingsRequest): Promise<EmbeddingsResult> {
  const res = await fetchWith429Retry(() => fetch('https://api.cohere.com/v1/embed', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${req.apiKey}` },
    body: JSON.stringify({ model: req.model, texts: req.texts, input_type: req.inputType === 'query' ? 'search_query' : 'search_document', embedding_types: ['float'], truncate: 'END' }),
    ...(req.signal ? { signal: req.signal } : {}),
  }), req.signal, { provider: 'cohere', model: req.model });
  if (!res.ok) throw await providerHttpError('cohere', res);
  const body = await res.json() as { embeddings?: { float?: number[][] } | number[][] };
  const raw = Array.isArray(body.embeddings) ? body.embeddings : body.embeddings?.float;
  if (!raw || raw.length !== req.texts.length) throw new Error(`cohere_embeddings_count_mismatch: got ${raw?.length ?? 0}, want ${req.texts.length}`);
  // Fail CLOSED if the model's native width is NARROWER than the namespace requires — we can
  // truncate a wider vector but never pad a shorter one into a fixed-width store (a silent
  // dimension mismatch would corrupt similarity). A wider request than the model can serve is
  // a config error, not a runtime fallback.
  const nativeWidth = raw[0]?.length ?? 0;
  if (nativeWidth < req.dimensions) throw new Error(`cohere_embeddings_dim_too_small: model '${req.model}' returns ${nativeWidth}-d, namespace needs ${req.dimensions}-d.`);
  // Truncate to the requested width (Matryoshka head), then L2-normalize.
  return { vectors: raw.map((v) => l2Normalize(v.length > req.dimensions ? v.slice(0, req.dimensions) : v)), model: req.model };
}

export async function dispatchEmbeddings(reqIn: EmbeddingsRequest): Promise<EmbeddingsResult> {
  if (reqIn.texts.length === 0) return { vectors: [], model: reqIn.model };
  const req: EmbeddingsRequest = reqIn.signal ? reqIn : { ...reqIn, signal: AbortSignal.timeout(DEFAULT_DISPATCH_TIMEOUT_MS) };
  switch (req.provider) {
    case 'openai': return dispatchOpenAIEmbeddings(req);
    case 'google': return dispatchGoogleEmbeddings(req);
    case 'cohere': return dispatchCohereEmbeddings(req);
    default:
      throw new Error(`embeddings_unsupported_provider: ${req.provider} has no embeddings API (supported: ${EMBEDDINGS_PROVIDERS.join(', ')}).`);
  }
}
