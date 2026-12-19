/**
 * ADR 1212 Decision A1 — ONE host voice verifier for speech synthesis.
 *
 * "Does this voice exist for this key?", answered before a paid synthesis, so a
 * preflight (DeckTalk's narration check, the voice panel) can stop asking callers
 * to infer it from `resolve(voice) !== voice`.
 *
 *  - openai / google / minimax: closed-set membership against the SAME sets the
 *    dispatch resolvers read (`isKnownClosedSetVoice`). Pure, no network, no key.
 *    The resolvers keep substituting at synthesis time (RFC 0105 permits it); this
 *    only says whether the voice would be used as named.
 *  - elevenlabs: `GET {ELEVENLABS_BASE_URL}/v1/voices/{voice_id}` with the caller's
 *    own BYOK key (`xi-api-key`), resolved through the synthesis path's policy +
 *    credential resolution (`resolveSpeechLookupCredential`).
 *  - mock: `verified` under the test seam only.
 *
 * THE RULE THIS MODULE EXISTS TO KEEP: only an HTTP `200` carrying the voice we
 * asked about is ever `verified`, and nothing but an explicit "this voice does not
 * exist" answer is ever `not_found`. A 401, a 403, a 429, a 5xx, a network error,
 * a timeout, or a 200 whose body cannot be read are all `unverifiable` with a
 * reason — a lookup that FAILED never reads as "the voice is gone", and never as
 * "the voice is fine".
 *
 * Status mapping (ADR 1212 § 2.2; P-A0, the measurement on a real account, has
 * not run, so the unknown-voice answer is taken from the ADR's mapping and from
 * an explicit `voice_not_found` detail only — see the ADR's implementation record):
 *   200 + body.voice_id === requested → verified
 *   404, or 400 whose `detail.status` is `voice_not_found` → not_found
 *   401 → key_invalid · 403 → key_lacks_scope · 429 → rate_limited
 *   anything else, an unreadable 200, a network error → upstream_error
 *   a timeout / abort → timeout
 *
 * The key is never logged and never put in a thrown message; the voice id is
 * logged only as a hash (RFC 0105: `voiceId` is caller data).
 */

import { createHash } from 'node:crypto';
import { createLogger } from '../observability/logger.js';
import {
  AiProviderError,
  isSpeechProvider,
  mockProviderEnabled,
  resolveSpeechLookupCredential,
  type AdapterScope,
} from '../aiProviders/aiProvidersHost.js';
import { elevenLabsBaseUrl, isKnownClosedSetVoice } from './dispatchSpeech.js';

const log = createLogger('providers.speechVoices');

export type SpeechVoiceUnverifiableReason =
  | 'no_lookup'
  | 'key_invalid'
  | 'key_lacks_scope'
  | 'rate_limited'
  | 'upstream_error'
  | 'timeout';

export type SpeechVoiceVerdict =
  | { status: 'verified'; voice: { id: string; name?: string; category?: string } }
  | { status: 'not_found' }
  | { status: 'unverifiable'; reason: SpeechVoiceUnverifiableReason };

export interface VerifySpeechVoiceRequest {
  provider: string;
  voiceId: string;
  credentialRef?: string | undefined;
}

export interface VerifySpeechVoiceOptions {
  /** Upstream lookup timeout. Default 5 s (ADR 1212 § 2.2). */
  timeoutMs?: number;
  /** Caller cancellation (a closed request). */
  signal?: AbortSignal;
  /** Clock seam for the cache's TTLs. */
  now?: () => number;
}

const DEFAULT_LOOKUP_TIMEOUT_MS = 5_000;
const VERIFIED_TTL_MS = 10 * 60_000;
const NOT_FOUND_TTL_MS = 60_000;
const CACHE_CAP = 2_000;
const MAX_VOICE_ID_LENGTH = 128;

/**
 * A voice id goes into a URL PATH, so it is checked before any network call:
 * non-empty, at most 128 characters, no `/`, `?`, `#`, `%` or whitespace, and not
 * a dot segment (`.`/`..` survive `encodeURIComponent` and a URL parser folds them
 * into the parent path, which would turn a voice GET into a GET of `/v1`).
 */
export function assertLookupVoiceId(voiceId: unknown): asserts voiceId is string {
  const ok = typeof voiceId === 'string'
    && voiceId.length > 0
    && voiceId.length <= MAX_VOICE_ID_LENGTH
    && !/[/?#%\s]/.test(voiceId)
    && voiceId !== '.' && voiceId !== '..';
  if (!ok) {
    throw new AiProviderError(
      'invalid_request',
      `A voice id must be 1–${MAX_VOICE_ID_LENGTH} characters with no "/", "?", "#", "%" or spaces.`,
      { field: 'voiceId' },
    );
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Log-safe voice id: a short hash, never the id itself. */
function voiceHash(voiceId: string): string {
  return sha256Hex(voiceId).slice(0, 12);
}

/**
 * Classify ONE ElevenLabs `GET /v1/voices/{id}` answer. Pure, exported so every
 * arm is pinned without a network. `bodyText` is `null` when the body could not
 * be read at all.
 */
export function classifyElevenLabsVoiceResponse(
  status: number,
  bodyText: string | null,
  requestedVoiceId: string,
): SpeechVoiceVerdict {
  if (status === 200) {
    const body = parseJsonObject(bodyText);
    const id = body?.['voice_id'];
    // Only the voice we asked about is a verification. A 200 that names another
    // voice, or none, is an answer we cannot read.
    if (typeof id !== 'string' || id !== requestedVoiceId) return { status: 'unverifiable', reason: 'upstream_error' };
    const name = body?.['name'];
    const category = body?.['category'];
    return {
      status: 'verified',
      voice: {
        id,
        ...(typeof name === 'string' && name.length > 0 ? { name } : {}),
        ...(typeof category === 'string' && category.length > 0 ? { category } : {}),
      },
    };
  }
  if (status === 404) return { status: 'not_found' };
  if (status === 400 && detailStatusOf(bodyText) === 'voice_not_found') return { status: 'not_found' };
  if (status === 401) return { status: 'unverifiable', reason: 'key_invalid' };
  // A scoped or IP-restricted key: proves nothing about the voice.
  if (status === 403) return { status: 'unverifiable', reason: 'key_lacks_scope' };
  if (status === 429) return { status: 'unverifiable', reason: 'rate_limited' };
  return { status: 'unverifiable', reason: 'upstream_error' };
}

function parseJsonObject(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function detailStatusOf(text: string | null): string | null {
  const detail = parseJsonObject(text)?.['detail'];
  if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) return null;
  const s = (detail as Record<string, unknown>)['status'];
  return typeof s === 'string' ? s : null;
}

function isAbortLike(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
}

async function lookupElevenLabsVoice(apiKey: string, voiceId: string, opts: VerifySpeechVoiceOptions): Promise<SpeechVoiceVerdict> {
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_LOOKUP_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const url = `${elevenLabsBaseUrl()}/v1/voices/${encodeURIComponent(voiceId)}`;
  let res: Response;
  try {
    res = await fetch(url, { method: 'GET', headers: { 'xi-api-key': apiKey, accept: 'application/json' }, signal });
  } catch (err) {
    const reason: SpeechVoiceUnverifiableReason = isAbortLike(err) ? 'timeout' : 'upstream_error';
    log.warn('speech voice lookup failed', { provider: 'elevenlabs', voiceHash: voiceHash(voiceId), reason });
    return { status: 'unverifiable', reason };
  }
  let bodyText: string | null;
  try {
    bodyText = await res.text();
  } catch (err) {
    // The status arrived but the body did not: an unreadable answer.
    const reason: SpeechVoiceUnverifiableReason = isAbortLike(err) ? 'timeout' : 'upstream_error';
    log.warn('speech voice lookup body unreadable', { provider: 'elevenlabs', voiceHash: voiceHash(voiceId), status: res.status, reason });
    return { status: 'unverifiable', reason };
  }
  const verdict = classifyElevenLabsVoiceResponse(res.status, bodyText, voiceId);
  if (verdict.status === 'unverifiable') {
    log.warn('speech voice lookup unverifiable', { provider: 'elevenlabs', voiceHash: voiceHash(voiceId), status: res.status, reason: verdict.reason });
  }
  return verdict;
}

// ── Cache ────────────────────────────────────────────────────────────────────
// Keyed by tenant + sha256(the ref NAME used) + provider + voice id, so one tenant
// never reads another's answer and the ref name never sits in a map key in clear.
// `verified` lives 10 min, `not_found` 60 s, `unverifiable` is never stored.
// Process-local and bounded (oldest-first eviction).

const cache = new Map<string, { verdict: SpeechVoiceVerdict; expiresAt: number }>();

function cacheKey(tenantId: string, refUsed: string, provider: string, voiceId: string): string {
  return [tenantId, sha256Hex(refUsed), provider, voiceId].join('\u0000');
}

function cacheGet(key: string, now: number): SpeechVoiceVerdict | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= now) { cache.delete(key); return null; }
  return hit.verdict;
}

function cachePut(key: string, verdict: SpeechVoiceVerdict, now: number): void {
  const ttl = verdict.status === 'verified' ? VERIFIED_TTL_MS : verdict.status === 'not_found' ? NOT_FOUND_TTL_MS : 0;
  if (ttl <= 0) return;
  cache.delete(key);
  cache.set(key, { verdict, expiresAt: now + ttl });
  while (cache.size > CACHE_CAP) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Test seam: drop every cached verdict. */
export function resetSpeechVoiceCacheForTests(): void {
  cache.clear();
}

/**
 * Verify `voiceId` for `provider`. Throws a typed `AiProviderError` for a bad
 * request (`invalid_request`), an unsupported provider
 * (`speech_synthesis_unsupported`), or a key that cannot be used
 * (`byok_required`, `byok_required_but_unresolved`, `provider_policy_denied`) —
 * the synthesis path's own codes. Every upstream outcome is a verdict, never a
 * throw.
 */
export async function verifySpeechVoice(
  scope: AdapterScope,
  req: VerifySpeechVoiceRequest,
  opts: VerifySpeechVoiceOptions = {},
): Promise<SpeechVoiceVerdict> {
  const { provider, voiceId } = req;
  assertLookupVoiceId(voiceId);
  if (provider === 'mock') {
    if (!mockProviderEnabled()) {
      throw new AiProviderError('speech_synthesis_unsupported', 'Speech synthesis not supported for provider "mock".', { provider });
    }
    return { status: 'verified', voice: { id: voiceId } };
  }
  if (!isSpeechProvider(provider)) {
    throw new AiProviderError(
      'speech_synthesis_unsupported',
      `Speech synthesis not supported for provider "${provider}".`,
      { provider, capability: 'aiProviders.speechSynthesis' },
    );
  }
  const closedSet = isKnownClosedSetVoice(provider, voiceId);
  if (closedSet !== null) return closedSet ? { status: 'verified', voice: { id: voiceId } } : { status: 'not_found' };
  if (provider !== 'elevenlabs') return { status: 'unverifiable', reason: 'no_lookup' };

  // Authorization FIRST, on every call (a cached answer never skips it).
  const { apiKey, refUsed } = await resolveSpeechLookupCredential(scope, provider, req.credentialRef);
  const now = (opts.now ?? Date.now)();
  const key = cacheKey(scope.tenantId, refUsed, provider, voiceId);
  const cached = cacheGet(key, now);
  if (cached) return cached;
  const verdict = await lookupElevenLabsVoice(apiKey, voiceId, opts);
  cachePut(key, verdict, (opts.now ?? Date.now)());
  return verdict;
}
