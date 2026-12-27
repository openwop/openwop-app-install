/**
 * AI providers host adapter.
 *
 * Implements `ctx.callAI(...)` / `ctx.callAIWithTools(...)` per the
 * normative contract in `spec/v1/host-capabilities.md §host.aiProviders`.
 * The factory is per-call: the executor builds one adapter per node
 * dispatch, scoped to that run's (runId, nodeId, attempt) so the
 * invocation-log cache key is deterministic and replay-safe.
 *
 * The implementation is structured as a pipeline:
 *
 *   validate provider              ← `provider_not_supported`
 *     → resolve policy             ← `provider_policy_denied` (4 modes)
 *     → resolve credential         ← `byok_required_but_unresolved`
 *     → invocation-log lookup      (replay-deterministic cache)
 *     → dispatch (Anthropic/OpenAI/Google)
 *     → emit cost
 *     → cache result (sans secret)
 *     → return normalized AiCallResult
 *
 * SECURITY invariants enforced inline:
 *   - cleartext API keys NEVER cross the return boundary
 *   - cleartext API keys NEVER reach `ctx.emit()`
 *   - cleartext API keys NEVER reach the invocation-log cache
 *   - the return surface carries `credentialRefHashed: sha256(ref)`
 *     so callers can correlate without exposing the key
 *
 * @see spec/v1/host-capabilities.md §host.aiProviders
 * @see spec/v1/capabilities.md §"aiProviders policies" (lines 246-289)
 * @see spec/v1/replay.md §"AI determinism"
 */

import { withRunAiDefault, type RunAiDefault } from '../host/runAiDefault.js';
import { createHash } from 'node:crypto';
import { Resvg } from '@resvg/resvg-js';
import { imageSize } from '../host/creativeFidelity/imageSize.js';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import type {
  AiCallRequest,
  AiCallResult,
  AiToolCallRequest,
  AiToolCallResult,
  AiToolUseBlock,
  AiCitation,
  SpeechSynthesisRequest,
  SpeechSynthesisResult,
  TranscribeRequest,
  TranscriptResult,
  ImageGenerationRequest,
  ImageGenerationResult,
  ImageEditRequest,
  ImageUpscaleRequest,
  VideoGenerationRequest,
  VideoGenerationResult,
} from '../executor/types.js';
import { dispatchImageGeneration, imageProviderConfigured } from '../host/imageProviderAdapter.js';
import { dispatchImagesNative, isNativeImageProvider, dispatchImageEditOpenAI, dispatchImageEditReplicate, dispatchImageUpscaleReplicate, IMAGE_OP_SUPPORT } from '../providers/dispatchImages.js';
import { dispatchVideoReplicate } from '../providers/dispatchVideo.js';
import { createSemaphore } from '../util/asyncSemaphore.js';
import { measureAudioDurationSeconds } from '../util/audioDuration.js';
import { withLlmSpan, PROVIDER_DISPATCH_SPAN } from '../observability/llmSpans.js';
import { enterprisePosture } from '../host/deployPosture.js';
import { subscriptionLoginDetected, subscriptionRequireDetectedLogin } from './subscriptionCliDetect.js';
import type { AiProviderPolicy, ProviderPolicyResolver } from '../host/index.js';
import { defaultOutputBudget, dispatchChat, dispatchProgressFacts, isStreamIncompleteError, type ChatMessage, type ProviderHttpError, type ProviderId } from '../providers/dispatch.js';
import { advanceRunMockProgram, dispatchMockToolsRound, hasPendingDivergenceProgram, hasRunMockProgram } from '../providers/dispatchMock.js';
import { explicitRefNamesOtherProvider, pickCredentialRef } from './credentialRefLadder.js';
import { dispatchAnthropicToolsRound, type ToolsRoundRequest, type ToolsRoundResult } from '../providers/dispatchAnthropicTools.js';
import { dispatchOpenAIToolsRound, dispatchGoogleToolsRound, dispatchMiniMaxToolsRound } from '../providers/dispatchProviderTools.js';
import { embedText, DEFAULT_EMBEDDING_DIMS, LOCAL_EMBEDDING_MODEL } from './localEmbedding.js';
import { meterPlatformUnits } from '../host/managedCredits.js';
import {
  dispatchManagedChat,
  dispatchManagedToolsRound,
  isManagedCredentialRef,
  managedProviderIdFromRef,
  resolveManagedSpeechKey,
  ManagedProviderError,
} from '../providers/managedProvider.js';
import { dispatchSpeechMiniMax, dispatchSpeechOpenAI, dispatchSpeechGoogle, dispatchSpeechElevenLabs, SpeechProviderRefusal } from '../providers/dispatchSpeech.js';
import { MANAGED_SPEECH_PROVIDER_IDS, SPEECH_PROVIDER_IDS } from '../providers/speechProviders.js';
import { storeMediaAsset, resolveMediaAsset, type MediaAiOrigin } from '../host/inMemorySurfaces.js';
import { ownerFromRun } from '../host/assetOwnerOfRun.js'; // ADR 1211 D4
import { AUDIO_TRANSCRIPTION_SYSTEM_PROMPT, AUDIO_TRANSCRIPTION_USER_PROMPT } from './mediaTranscriptionPrompts.js';
import { emitCost } from '../observability/costEmitter.js';
import { classifyProviderOutcome, recordEffectBlocked, recordProviderCall } from '../observability/metricSeams.js';
import { checkMediaBudget, recordMediaUsage } from './mediaBudget.js';
import { getStreamAudioResolver } from './streamAudio.js';
import { buildProviderUsagePayloadFromTokens, type ProviderUsagePayload } from '../providers/usageEmitter.js';
import { dietToolSurface } from '../providers/toolSchemaCompaction.js';
import { getInvocationLog, type InvocationRecordKey } from '../executor/invocationLog.js';
import { stripSecretsFromPersisted } from '../byok/ephemeralRunSecrets.js';
import { isSubscriptionProhibitedProvider, CLEARED_SUBSCRIPTION_PROVIDERS } from '../byok/subscriptionCredentialScope.js';
import { copilotSubscriptionConfigured, COPILOT_PROVIDER_ID } from './copilotSubscription.js';
import { genAiSpanAttributes, spanRunId } from '../observability/telemetryFamily.js';
import { canonicalize as canonicalJson, semanticRequestDigestV2 } from '../providers/llmCacheKey.js';
import { CONFORMANCE_MOCK_PROVIDER, recipe2Matches, sentSampling, storedLlmCacheKey, type KeyInputs } from '../providers/llmCacheKey2.js';
import { GoogleToolRoundSession, GoogleNativeContinuationError, googleNativeContentsDigest, type ToolRoundObserver } from '../providers/googleToolRoundSession.js';
import type { GoogleNativeRoundContext } from '../providers/dispatchProviderTools.js';
import { logicalInvocationId, nextLogicalInvocationOrdinal } from '../host/effectIdentity.js';

/** ADR 0326 P3a — the tagged discriminator marking a recorded FAILED provider
 *  invocation in the Layer-2 log (attempt-fidelity on replay). Chosen so no
 *  legitimate AiCallResult can collide. */
const INVOCATION_FAILURE_TAG = '__openwopInvocationOutcome';

/** GC-CHAT-3/4 (grade pass 2026-07-10) — the typed invocation-log value. A
 *  recorded failure carries its CLASS FAMILY (`kind`), because two downstream
 *  discriminators key on the error class, not just the code: the executor's
 *  code derivation (`instanceof AiProviderError → err.code`, else
 *  `internal_error`) and `classifyDispatchError`'s recovery-hint branch. A
 *  replay must re-throw the same family or the node-failure event's payload
 *  diverges from live. `kind` ABSENT = `'provider'` — every envelope recorded
 *  before this field existed was provider-classified, and old runs must keep
 *  replaying as they did. */
type InvocationFailureEnvelope = { [K in typeof INVOCATION_FAILURE_TAG]: 'failure' } & {
  kind?: 'provider' | 'generic';
  code?: string;
  message?: string;
  /** The live throw's `error.name` (generic kind) — restored on replay so
   *  classifyDispatchError's native-error branch sees the same input. */
  name?: string;
  /** ADR 1002 — a managed-tier failure's pipeline code (`details.managedCode`),
   *  restored on replay: the tool loop reads it (`managedLimitCode`) to tell a
   *  daily-limit stop from any other provider failure. */
  managedCode?: string;
};
type InvocationRecord = AiCallResult | InvocationFailureEnvelope;

function isFailureEnvelope(v: InvocationRecord): v is InvocationFailureEnvelope {
  return (v as Record<string, unknown>)[INVOCATION_FAILURE_TAG] === 'failure';
}

/** Test-only (GC-CHAT-3) — the most recent callAI invocation-log cache key,
 *  so replay-fidelity tests can seed/read the log at the exact key without
 *  duplicating the identity computation (which would drift). ADR 0549 P3 adds
 *  the two RFC 0150 inputs the identity is composed from, so a test can assert
 *  retry stability of the identity AND of the ordinal that feeds it. */
type LastCacheKey = InvocationRecordKey & { providerKey: string; logicalInvocationOrdinal: number };
let lastCacheKeyForTests: LastCacheKey | null = null;
export function __lastInvocationCacheKeyForTests(): LastCacheKey | null {
  return lastCacheKeyForTests;
}
/** Test-only — the v1 (`spec/v1/replay.md` §E) provider key of the most recent
 *  BYOK callAI, so a test can seed a pre-P3 record without re-deriving it. */
let lastLegacyProviderKeyForTests: string | null = null;
export function __lastLegacyProviderKeyForTests(): string | null {
  return lastLegacyProviderKeyForTests;
}
import { createLogger } from '../observability/logger.js';
// RFC 0030 §A reasoning-directive synthesis lifted to @openwop/openwop@^1.1.3.
// The byte-identical helper at host/envelopeDirective.ts is now a type-only
// re-export shim — see that file for the rationale (envelopeReasoningConfig.ts
// still imports `ReasoningDirectiveStrength` from it; lifting that is a
// follow-up commit).
import { buildReasoningDirective } from '@openwop/openwop';
import { resolveEnvelopeReasoning } from '../host/envelopeReasoningConfig.js';
import { assertEffectAllowed, currentEffectContext, ReplayEffectError } from '../host/runEffectContext.js';
import { guardedEgressFetch } from '../host/webhookEgressGuard.js';
import { getEnvelopeReliabilityConfig } from '../host/envelopeReliabilityConfig.js';
import { classifyProviderRefusal, describeProviderRefusal, providerRetryBackoffMs, sleepMs, PROVIDER_ERROR_RETRY_REASON } from './providerRefusalRetry.js';
import { sanitizeFreeText } from '../byok/textRedaction.js';
import {
  buildRetryAttemptedPayload,
  buildRetryExhaustedPayload,
  buildRefusalPayload,
  buildTruncatedPayload,
  buildRecoveryAppliedPayload,
  classifyTruncationStopReason,
  isRefusalFinishReason,
  tryLenientParse,
  type RetryReason,
} from '../host/envelopeReliabilityEmit.js';
import { ASSET_SERVE_PATH } from '../host/assetServePath.js';
import { defaultTranscriptionModel, listSelectableProviderIds } from '../providers/catalog.js';

/**
 * Is the deterministic `mock` provider routable?
 *
 * A SEPARATE switch from `OPENWOP_TEST_SEAM_ENABLED` on purpose.
 * `host-sample-test-seams.md` §"Production safety": a host MUST NOT count two
 * controls that read the same switch as two layers.
 *
 * These five call sites used to read `OPENWOP_TEST_SEAM_ENABLED` and were
 * commented "gated (defense-in-depth) so a prod `provider:'mock'` cannot fake
 * the capability". They were the SAME layer wearing two names: one env setting
 * opened the staging seam and the provider that consumes what it stages, so the
 * second control could never catch a failure of the first.
 *
 * Defaults to the seam flag ONLY when unset, so an existing conformance posture
 * keeps working; setting it explicitly is what makes the two independent. Set
 * it to `false` alongside an enabled seam to keep the staging route reachable
 * for the harness while refusing to route real dispatches to the mock.
 */
export function mockProviderEnabled(): boolean {
  const explicit = process.env.OPENWOP_MOCK_PROVIDER_ENABLED;
  if (explicit !== undefined) return explicit === 'true';
  return process.env.OPENWOP_TEST_SEAM_ENABLED === 'true';
}

const log = createLogger('aiProviders.host');

/** Providers the sample's `providers/dispatch.ts` knows how to dispatch. */
// `mock` is conformance-only — present unconditionally so RFC 0032/0033
// test fixtures can route `provider: 'mock'` through dispatchStructured.
// Production deployments are unaffected; the mock provider returns only
// what the test seam pre-programs via `POST /v1/host/openwop-app/test/mock-ai/
// program` keyed by (runId, nodeId), so a tenant that hasn't seeded a
// program for its run gets empty completions.
// `minimax` is advertised in discovery `aiProviders.supported[]` (RFC 0105 §A —
// the speech `provider?` arg MUST be in supported[]) and is genuinely routable:
// dispatch.ts has a `minimax` chat case, and the speech path routes it via the
// managed MiniMax T2A key — so listing it here keeps the advertised supported[]
// honest across both callAI and callSpeechSynthesizer.
const SUPPORTED_PROVIDERS: readonly ProviderId[] = ['anthropic', 'openai', 'google', 'minimax', 'mock'];

/** Anthropic is the only provider with a wired tool-calling path
 *  (`providers/dispatchAnthropicTools.ts`). Advertised via
 *  `capabilities.aiProviders.toolCalling.providers` so packs that
 *  request tools on other providers fail with a clear, gated error. */
const TOOL_CALLING_PROVIDERS: readonly ProviderId[] = ['anthropic', 'openai', 'google', 'minimax'];

/** True iff this host can offer native tool-calling for `provider` (the advertised
 *  `aiProviders.toolCalling.providers`). Lets a caller (e.g. the chat conversation)
 *  fall back to a plain completion instead of failing when the run's provider has
 *  no tool-calling path. */
export function providerSupportsToolCalling(provider: string): boolean {
  return (TOOL_CALLING_PROVIDERS as readonly string[]).includes(provider);
}

/** Route a single tool-calling round to the provider-specific dispatcher. All
 *  return the shared `ToolsRoundResult` shape (A3). Exported for the public chat
 *  widget's BYOK tool lane (ADR 1018 D8), so the selection is not copied. */
export function toolsRoundDispatcher(provider: string): (req: ToolsRoundRequest) => Promise<ToolsRoundResult> {
  switch (provider) {
    case 'openai':
      return dispatchOpenAIToolsRound;
    case 'google':
      return dispatchGoogleToolsRound;
    case 'minimax':
      return dispatchMiniMaxToolsRound;
    default:
      return dispatchAnthropicToolsRound;
  }
}

/** Default per-call timeout for upstream provider requests. Bound by
 *  `AbortController` so a hung provider can't hang the run. */
const DEFAULT_TIMEOUT_MS = 120_000;

export interface AdapterScope {
  runId: string;
  nodeId: string;
  tenantId: string;
  scopeId?: string;
  /** ADR 0396 P4 — the run's acting human (run.metadata.actingUserId), when
   *  one exists. Backs the per-user reasoning-directive override; absent ⇒
   *  the host-wide posture (system runs, pre-0396 callers). */
  actingUserId?: string;
  attempt: number;
  /** ADR 0326 P3b — replay-mode fork: on an invocation-log miss for THIS
   *  run, also read the SOURCE run's recorded invocation at the same
   *  (nodeId, attempt, providerKey). Reads only — writes stay on this
   *  run's own key so nested forks compose. */
  replayInvocationsFromRunId?: string;
  secrets: Record<string, string>;
  /** ADR 0712 — the run's `configurable.ai.credentialRef` (a NAME), the ladder's
   *  run rung for a node that passes no ref of its own. */
  runCredentialRef?: string;
  /** ADR 0903 — the provider + model a call that names neither falls back to
   *  (`host/runAiDefault.ts`: the run's `configurable.ai`, else the default frozen
   *  at run creation). Absent ⇒ a call without a provider is refused, as before. */
  runAiDefault?: RunAiDefault | null;
  policyResolver: ProviderPolicyResolver;
  /** Optional per-call timeout override. Defaults to 120s. */
  timeoutMs?: number;
  /**
   * RFC 0026 — `provider.usage` event emitter. When present, the adapter
   * fires one `provider.usage` event per upstream provider invocation
   * from inside `dispatchPlain` (so `dispatchStructured`'s parse-retry
   * loop produces one event per attempt). Invocation-log cache hits
   * return early in `callAI` before reaching the dispatch layer, so no
   * duplicate event is written — the original call's event was already
   * persisted on the first invocation and is available to SSE / webhook
   * subscribers and fork replay via `replay.md §"Forking + resumption"`.
   *
   * The cleartext credential is never read at the emission site.
   * Wired from the executor's per-node ctx so the event lands in the
   * same run event log with the same nodeId.
   */
  emit?: (type: string, payload: unknown) => Promise<{ eventId: string; sequence: number }>;
  /**
   * ADR 1212 H1 — true ONLY on the executor's per-node scope: this call is a
   * step of a real run, so a paid media effect (today: speech synthesis) is
   * claimed and recorded in the run's invocation log (`invocation_claim` +
   * `invocation_log`) and purged with the run. Ad-hoc scopes (the voice
   * session, the speech seam, a chat turn) leave it unset: their `runId` is not
   * a run, nothing would ever purge their rows, and a non-run caller has no
   * retry for the record to protect.
   */
  durableEffects?: boolean;
  /**
   * ADR 1238 — true once the chat turn this call serves has hit its deadline.
   * The turn's outcome is then the typed failure already on the run log, so a
   * late result or failure must NOT be recorded: a replay would serve it with
   * no fetch and succeed where the original failed (ADR 1002/1151). Absent ⇒
   * never abandoned (every non-chat caller).
   */
  turnAbandoned?: () => boolean;
  /** A chat turn's tool round is about to be sent to this model. Not called for a
   *  round the workspace's own policy refused, or one with no key: that model was
   *  never called. */
  onToolModelCall?: (provider: string, model: string) => void;
}

/** ADR 1238 — skip a live invocation-record write for an abandoned turn, and say so. */
function skipRecordForAbandonedTurn(scope: AdapterScope, msg: string, fields: Record<string, unknown> = {}): boolean {
  if (!scope.turnAbandoned?.()) return false;
  log.warn(msg, { runId: scope.runId, nodeId: scope.nodeId, attempt: scope.attempt, ...fields });
  return true;
}

/** RFC 0026 — best-effort `provider.usage` emit. Swallows emit errors so
 *  a downstream event-log failure can't fail the LLM call itself; logs
 *  for visibility. Built from the normalized token counts that
 *  `dispatchChat`/`dispatchAnthropicToolsRound`/`dispatchManagedChat`
 *  return — credentialRef and prompt/response text are never touched. */
async function emitProviderUsage(
  scope: AdapterScope,
  provider: string,
  model: string,
  inputTokens: number | undefined,
  outputTokens: number | undefined,
  /** ADR 0148 A2 — set the wire-legal `providerUsage.cacheHit` (already in the
   *  RFC 0026 schema) when a prompt-cache READ occurred this call. The finer
   *  token split stays internal (OTel span); it is NOT added to the payload
   *  (schema is additionalProperties:false). */
  cacheHit?: boolean,
  /** RFC 0116 — cost-only prompt-prefix cache token split (provider-reported).
   *  Emitted on the wire-legal `providerUsage.cacheReadTokens`/`cacheWriteTokens`
   *  (1.43.0 schema); cost-only, NOT replay-asserted. */
  cacheReadTokens?: number,
  cacheWriteTokens?: number,
): Promise<ProviderUsagePayload | undefined> {
  if (!scope.emit) return undefined;
  if (typeof inputTokens !== 'number' || typeof outputTokens !== 'number') return undefined;
  try {
    const traceId = trace.getActiveSpan()?.spanContext().traceId;
    const payload = buildProviderUsagePayloadFromTokens(provider, model, inputTokens, outputTokens, {
      nodeId: scope.nodeId,
      ...(traceId ? { traceId } : {}),
      ...(cacheHit ? { cacheHit: true } : {}),
      ...(typeof cacheReadTokens === 'number' ? { cacheReadTokens } : {}),
      ...(typeof cacheWriteTokens === 'number' ? { cacheWriteTokens } : {}),
    });
    await scope.emit('provider.usage', payload);
    // ADR 1002 D3 — returned so a recorded invocation can carry the exact payload
    // its replay re-emits.
    return payload;
  } catch (err) {
    log.warn('provider.usage emit failed', { err: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

/**
 * Failure thrown by the adapter. Carries one of the 15 canonical
 * `aiProviders` error codes from `spec/v1/host-capabilities.md:141-154`.
 * The executor surfaces these to the caller as `node.failure` with the
 * `code` propagated.
 */
export class AiProviderError extends Error {
  readonly code: AiProviderErrorCode;
  readonly details: Record<string, unknown>;
  constructor(code: AiProviderErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'AiProviderError';
    this.code = code;
    this.details = details;
  }
}

export type AiProviderErrorCode =
  | 'provider_not_supported'
  | 'provider_policy_denied'
  | 'byok_required'
  | 'byok_required_but_unresolved'
  | 'model_not_supported'
  | 'model_not_allowed'
  | 'provider_unavailable'
  | 'provider_rate_limited'
  | 'provider_timed_out'
  | 'safety_filter'
  | 'content_filtered'
  | 'structured_output_invalid'
  | 'invalid_request'
  | 'host_capability_missing'
  | 'unsupported_modality'
  | 'internal_error'
  // RFC 0033 §F — envelope-completion contract error codes.
  // `envelope_invalid` covers schema-violation-retry-exhaustion (renamed
  // 2026-05-21 from `envelope_payload_invalid` per MyndHyve adoption
  // feedback); `envelope_refusal` is the safety-stop terminal (renamed
  // from `envelope_refused_by_provider` to mirror the `envelope.refusal`
  // RunEvent type name); `envelope_truncation_unrecoverable` is the
  // truncation-retry-exhaustion terminal (unchanged).
  | 'envelope_invalid'
  | 'envelope_truncation_unrecoverable'
  // RFC 0248 §B.5 — a malformed `ctx.callAI` `retry` policy (`details.field`).
  | 'validation_error'
  | 'envelope_refusal'
  // RFC 0105 §C — speech-synthesis error codes. `speech_synthesis_unsupported`
  // = requested provider has no wired speech path; `speech_synthesis_failed`
  // = the provider call failed; `content_too_long` = `text` exceeds the host's
  // char cap.
  | 'speech_synthesis_unsupported'
  | 'speech_synthesis_failed'
  | 'content_too_long'
  // RFC 0106 §C — real-time transcription error code. `transcription_unsupported`
  // = `ctx.callTranscriber` invoked but no streaming-STT path is wired for the
  // requested provider (never a no-op).
  | 'transcription_unsupported'
  // ADR 0106 — per-org media-generation budget exceeded (TTS chars / STT bytes).
  | 'media_budget_exceeded';

/** Factory: build a per-call adapter for one node dispatch. */
export function createAiProvidersAdapter(scope: AdapterScope): {
  callAI(req: AiCallRequest): Promise<AiCallResult>;
  callAIWithTools(req: AiToolCallRequest): Promise<AiToolCallResult>;
  callSpeechSynthesizer(req: SpeechSynthesisRequest): Promise<SpeechSynthesisResult>;
  callTranscriber(req: TranscribeRequest): Promise<TranscriptResult>;
  callImageGenerator(req: ImageGenerationRequest): Promise<ImageGenerationResult>;
  callImageEditor(req: ImageEditRequest): Promise<ImageGenerationResult>;
  callImageUpscaler(req: ImageUpscaleRequest): Promise<ImageGenerationResult>;
  callVideoGenerator(req: VideoGenerationRequest): Promise<VideoGenerationResult>;
} {
  return {
    callAI: (req) => callAI(scope, req),
    callAIWithTools: (req) => callAIWithTools(scope, req),
    callSpeechSynthesizer: (req) => callSpeechSynthesizer(scope, req),
    callTranscriber: (req) => callTranscriber(scope, req),
    callImageGenerator: (req) => callImageGenerator(scope, req),
    callImageEditor: (req) => callImageEditor(scope, req),
    callImageUpscaler: (req) => callImageUpscaler(scope, req),
    callVideoGenerator: (req) => callVideoGenerator(scope, req),
  };
}

/** Parse the opaque token from a host media-asset URL
 *  (`…/v1/host/openwop-app/assets/<token>`). Returns null for anything else —
 *  callTranscriber's `audio.url` is the host's own asset surface (the RFC 0106
 *  `streamRef → mediaRef` finalize seam), NOT an arbitrary external URL, so no
 *  SSRF fetch is performed: the bytes are resolved from tenant-scoped storage. */
function parseAssetToken(url: string): string | null {
  const m = url.match(/\/assets\/([A-Za-z0-9_-]{1,512})\/?$/);
  return m ? m[1] : null;
}

/** RFC 0106 §B/§D — emit the canonical `voice.*` turn over `scope.emit` (the C1
 *  single-taxonomy, replay-safe durable-log path) and return the committed turn.
 *  Shared by the deterministic stub and the real managed-transcription path so
 *  the wire shape is produced in exactly ONE place. `voice.transcript` carries
 *  `contentTrust:'untrusted'` (RFC 0106 §F `voice-transcript-untrusted`). The
 *  interim/endpoint atMs values are synthesized around the settled `finalText`
 *  (a stateless host has no true streaming timeline; the EVENT shape is what the
 *  wire contract requires). */
async function emitVoiceTurn(scope: AdapterScope, finalText: string, language: string): Promise<TranscriptResult> {
  const COMMIT_AT_MS = 1650;
  if (scope.emit) {
    // The interim events + timings below are ILLUSTRATIVE, not a real streaming
    // timeline: the managed `callAI` returns only the settled transcript, so the
    // "interim" `prefix` (first 60%) is synthesized to model the settling shape the
    // §B wire contract describes. Only the committed `finalText` at `turn_commit` is
    // durable/replayable; interim text + `atMs` are observational (RFC 0106 R5).
    const cut = Math.max(1, Math.floor(finalText.length * 0.6));
    const prefix = finalText.slice(0, cut).trimEnd();
    await scope.emit('voice.speech_start', { atMs: 120 });
    await scope.emit('voice.transcript', { text: prefix, isFinal: false, atMs: 600, contentTrust: 'untrusted' });
    await scope.emit('voice.transcript', { text: finalText, isFinal: false, committedPrefix: prefix, stability: 0.7, atMs: 1100, contentTrust: 'untrusted' });
    await scope.emit('voice.endpoint_candidate', { atMs: 1400, confidence: 0.6 });
    await scope.emit('voice.transcript', { text: finalText, isFinal: true, formatted: true, atMs: 1600, contentTrust: 'untrusted' });
    await scope.emit('voice.turn_commit', { atMs: COMMIT_AT_MS, finalText });
  }
  return { finalText, atMs: COMMIT_AT_MS, language };
}

/** RFC 0106 §C (ADR 0109 P3) — emit `voice.synthesis_chunk` METADATA-ONLY
 *  run-events for a streaming-synthesis call. The audio bytes live at the
 *  tenant-scoped asset `url` (NEVER inline on the log — the C2/G8 budget rule);
 *  the chunks reference it. P3 stub: a single clause chunk over the finished
 *  whole-file asset; a real clause-by-clause streamer emits N chunks as they
 *  synthesize, behind this same shape. */
async function emitSynthesisChunks(
  scope: AdapterScope,
  audio: { url?: string; mimeType: string; durationSeconds?: number },
): Promise<void> {
  if (!scope.emit) return;
  const durationMs = audio.durationSeconds != null ? Math.round(audio.durationSeconds * 1000) : undefined;
  await scope.emit('voice.synthesis_chunk', {
    seq: 0,
    mimeType: audio.mimeType,
    ...(durationMs != null ? { durationMs } : {}),
    ...(audio.url ? { url: audio.url } : {}),
    final: true,
  });
}

/**
 * RFC 0106 §B — real-time transcription (`ctx.callTranscriber`). ADR 0109.
 *
 * One call = one turn: resolves at `voice.turn_commit` with the settled
 * `finalText`; the interim / speech_start / endpoint_candidate / turn_commit
 * signals are emitted as the canonical `voice.*` run-events on the DURABLE log
 * (the C1 single-taxonomy, replay-safe path; `voice.transcript` carries
 * `contentTrust:'untrusted'`, RFC 0106 §F).
 *
 * Paths:
 *   - `provider:'mock'` + `OPENWOP_TEST_SEAM_ENABLED` (P1) — the deterministic
 *     stub (fixed scripted turn), so the shape/behavioral conformance runs
 *     non-vacuously with no provider key. Defense-in-depth: gated here too, not
 *     only at the agents.ts seam.
 *   - `audio.url` (P2) — a host MEDIA-ASSET url (the `streamRef → mediaRef`
 *     finalize seam). The bytes are resolved from tenant-scoped storage and
 *     transcribed through the host's existing managed multimodal `callAI` audio
 *     path (RFC 0091 audio-in / ADR 0085) — a REAL transcript, then the same
 *     `voice.*` turn. Composes the existing STT; does not fork it.
 *   - `audio.streamRef` on a non-mock call (P2) — HONEST `transcription_unsupported`:
 *     true live streaming needs persistent media transport, which RFC 0106 §E
 *     leaves host-internal and is NOT wired on a stateless host. The advertised
 *     `realtimeVoice.transcription` stays truthful under OPENWOP_REQUIRE_BEHAVIOR
 *     (ADR 0085 advertise+accept-in-lockstep): the host accepts a finite-audio
 *     turn, and says so plainly when it cannot.
 */
async function callTranscriber(scope: AdapterScope, req: TranscribeRequest): Promise<TranscriptResult> {
  const hasStream = typeof req.audio?.streamRef === 'string' && req.audio.streamRef.length > 0;
  const hasUrl = typeof req.audio?.url === 'string' && req.audio.url.length > 0;
  // EXACTLY ONE of streamRef / url. Inline base64 + a finite-blob mediaRef are
  // rejected for a live stream (RFC 0106 §B.1) — the `audio` arg carries neither.
  if (hasStream === hasUrl) {
    throw new AiProviderError(
      'invalid_request',
      'callTranscriber requires EXACTLY ONE of `audio.streamRef` / `audio.url` (a live stream cannot be inline bytes).',
      { field: 'audio' },
    );
  }

  const provider = req.provider ?? 'minimax';
  const language = req.languageCode ?? 'en-US';

  // P1 deterministic stub — gated (defense-in-depth) so a prod `provider:'mock'`
  // cannot fake the capability.
  if (provider === 'mock' && mockProviderEnabled()) {
    return emitVoiceTurn(scope, 'book a table for two', language);
  }

  // P1 (ADR 0138) — true live streaming (a `streamRef`). Transport is host-internal
  // (RFC 0106 §E) and lives in the `voice` feature; it registers a `StreamAudioResolver`
  // (streamAudio.ts) that yields the buffered utterance for the streamRef. When a
  // resolver is wired, resolve the bytes + tenant-bind (§F `voice-streamref-tenant-bound`)
  // and transcribe via the SAME managed path as finite audio. When NO transport is wired,
  // stay an honest `transcription_unsupported` — the advertisement is DERIVED, never a
  // no-op (ADR 0085 advertise-in-lockstep; ADR 0138 finding #3).
  if (hasStream) {
    const streamResolver = getStreamAudioResolver();
    if (!streamResolver) {
      throw new AiProviderError(
        'transcription_unsupported',
        'Live streaming transcription (`audio.streamRef`) needs a host-internal media transport (RFC 0106 §E), which is not wired on this host. Finalize the stream to a host media asset and pass its `audio.url` (the streamRef→mediaRef seam) for managed transcription.',
        { provider, capability: 'aiProviders.realtimeVoice.transcription' },
      );
    }
    const buffered = await streamResolver(req.audio.streamRef as string);
    // Collapse unknown-streamRef + cross-tenant into one error so the response is not an
    // existence oracle for another tenant's live handles (§F `voice-streamref-tenant-bound`).
    if (!buffered || buffered.tenantId !== scope.tenantId) {
      throw new AiProviderError('invalid_request', 'No buffered audio for `audio.streamRef`.', { field: 'audio.streamRef' });
    }
    const finalText = await transcribeManaged(scope, req, buffered.contentBase64, buffered.contentType);
    return emitVoiceTurn(scope, finalText, language);
  }

  // P2 real path — finite audio resolved from a tenant-scoped host media asset,
  // transcribed via the existing managed multimodal `callAI` (RFC 0091 audio-in).
  const token = parseAssetToken(req.audio.url as string);
  if (!token) {
    throw new AiProviderError(
      'invalid_request',
      `\`audio.url\` must be a host media-asset URL (…${ASSET_SERVE_PATH}/<token>) — callTranscriber does not fetch arbitrary external URLs.`,
      { field: 'audio.url' },
    );
  }
  const asset = await resolveMediaAsset(token);
  // `media-asset-url-tenant-scoped` invariant (RFC 0055): the token is an unguessable
  // capability, but `callTranscriber` resolves it on behalf of a tenant-scoped run, so
  // it MUST bind the asset to the caller's tenant — otherwise a leaked token would let
  // one tenant transcribe another's audio and land the transcript on its own run log.
  // Collapse not-found + cross-tenant into one error so the response is not an
  // existence oracle for another tenant's tokens.
  if (!asset || asset.tenantId !== scope.tenantId) {
    throw new AiProviderError('invalid_request', 'Media asset not found for `audio.url`.', { field: 'audio.url' });
  }
  const finalText = await transcribeManaged(scope, req, asset.contentBase64, asset.contentType);
  return emitVoiceTurn(scope, finalText, language);
}

/** Transcribe audio bytes via the host's managed multimodal `callAI` audio path
 *  (RFC 0091 audio-in / ADR 0085) — the ONE place finite + live-finalized audio
 *  is turned into text, so the STT path is composed, never forked. Google/Gemini
 *  is the host's audio-capable default (ADR 0085's `transcribe-source` node); a
 *  caller MAY override via `req.provider`/`req.model`. */
async function transcribeManaged(
  scope: AdapterScope,
  req: TranscribeRequest,
  contentBase64: string,
  contentType: string,
): Promise<string> {
  // Deterministic transcript under OPENWOP_VOICE_MOCK — exercises the resolver / buffer /
  // tenant-bind path (and the finite-asset path) with no provider key. Encodes the byte
  // count so a test can prove the audio flowed. Deliberately NOT the conformance-seam flag:
  // prod keeps OPENWOP_TEST_SEAM_ENABLED on for the seam ROUTES, and keying this stub on it
  // returned "live transcript (N bytes)" as real users' spoken words (ADR 0141 correction).
  if (process.env.OPENWOP_VOICE_MOCK === 'true') {
    return `live transcript (${Buffer.from(contentBase64, 'base64').length} bytes)`;
  }
  const provider = req.provider && req.provider !== 'mock' ? req.provider : 'google';
  const aiResult = await callAI(scope, {
    provider,
    // #6242 — the catalog's quick-class default, never a literal the catalog can drop.
    model: req.model ?? defaultTranscriptionModel(provider),
    messages: [
      { role: 'system', content: AUDIO_TRANSCRIPTION_SYSTEM_PROMPT },
      { role: 'user', content: [
        { type: 'text', text: AUDIO_TRANSCRIPTION_USER_PROMPT },
        { type: 'audio', mimeType: contentType, dataBase64: contentBase64 },
      ] },
    ],
    ...(req.credentialRef ? { credentialRef: req.credentialRef } : {}),
  });
  return (aiResult.content ?? '').trim();
}

// ── Core flow ─────────────────────────────────────────────────────

/** A9 / RFC 0091 — input modalities this host's `callAI` accepts as ContentParts.
 *  `file` parts map to the `document` modality; the dispatch layer forwards
 *  image/document to provider-native vision/document blocks. `audio` parts are
 *  forwarded to provider-native audio blocks (Gemini / GPT-4o-audio class) and
 *  power notebook audio/video source transcription (ADR 0085 Phase 1) — adding it
 *  here flips both the advertisement (discovery derives from this constant) and the
 *  acceptance (assertModalitiesAdvertised) together, so there is no dishonest-wire
 *  window where audio is advertised but rejected, or accepted but unadvertised. */
export const INPUT_MODALITIES: readonly string[] = ['text', 'image', 'document', 'audio'];
const PART_TO_MODALITY: Record<string, string> = { text: 'text', image: 'image', file: 'document', audio: 'audio' };

/** Reject a ContentPart whose modality the host doesn't advertise, rather than
 *  silently dropping it (RFC 0091 §A). */
export function assertModalitiesAdvertised(req: AiCallRequest | AiToolCallRequest): void {
  const allowed = new Set(INPUT_MODALITIES);
  for (const m of req.messages) {
    if (typeof m.content === 'string') continue;
    for (const part of m.content) {
      const modality = PART_TO_MODALITY[part.type] ?? part.type;
      if (!allowed.has(modality)) {
        throw new AiProviderError(
          'unsupported_modality',
          `Input modality "${modality}" not supported (advertised aiProviders.input.modalities: [${INPUT_MODALITIES.map((x) => `'${x}'`).join(', ')}]).`,
          { capability: 'aiProviders.input', modality },
        );
      }
    }
  }
}

/** RFC 0150 §C v2 digest of a plain (non-tools) call: the effective request,
 *  defaults filled in before hashing (see `callAI`). */
function plainRequestDigest(req: AiCallRequest): string {
  return semanticRequestDigestV2({
    provider: req.provider,
    model: req.model,
    messages: toChatMessages(req),
    ...(typeof req.temperature === 'number' ? { temperature: req.temperature } : {}),
    maxOutputTokens: req.maxTokens ?? 4096,
    ...(req.stopSequences ? { stop: [...req.stopSequences] } : {}),
    ...(req.responseSchema ? { responseFormat: { type: 'json', schema: req.responseSchema } } : {}),
  });
}

/** ADR 1002 D1 — the v2 digest of a tools round. The tool definitions are part
 *  of the request (the v2 recipe's `tools`), and native web search changes the
 *  output, so it rides the namespaced `providerOptions` carrier. */
function toolsRoundDigest(req: AiToolCallRequest): string {
  return semanticRequestDigestV2({
    provider: req.provider,
    model: req.model,
    messages: toChatMessages(req),
    tools: req.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema })),
    ...(req.maxTokens != null ? { maxOutputTokens: req.maxTokens } : {}),
    ...(req.webSearch ? { providerOptions: { [`vendor.${req.provider}.webSearch`]: true } } : {}),
  });
}

/** ADR 0326 P3a + GC-CHAT-3 — the failure envelope a FAILED invocation records,
 *  or null for a control-flow signal that is never an attempt outcome
 *  (SuspendSignal, a raw AbortError). Secrets are scrubbed (SR-1). */
function failureEnvelopeFor(err: unknown): InvocationFailureEnvelope | null {
  if (err instanceof AiProviderError) {
    const managedCode = typeof err.details.managedCode === 'string' ? err.details.managedCode : undefined;
    return stripSecretsFromPersisted({
      [INVOCATION_FAILURE_TAG]: 'failure', kind: 'provider', code: err.code, message: err.message,
      ...(managedCode ? { managedCode } : {}),
    });
  }
  if (err instanceof Error && err.name !== 'SuspendSignal' && err.name !== 'AbortError') {
    return stripSecretsFromPersisted({ [INVOCATION_FAILURE_TAG]: 'failure', kind: 'generic', name: err.name, message: err.message });
  }
  return null;
}

/** Re-throw a recorded failure in the SAME class family (GC-CHAT-3): a provider
 *  failure as the identical AiProviderError, a generic throw as a plain Error
 *  with its live `name` restored. */
function throwRecordedFailure(recorded: InvocationFailureEnvelope): never {
  if ((recorded.kind ?? 'provider') === 'provider') {
    throw new AiProviderError(
      (recorded.code ?? 'provider_unavailable') as AiProviderErrorCode,
      recorded.message ?? 'replayed provider failure',
      recorded.managedCode ? { managedCode: recorded.managedCode } : {},
    );
  }
  const replayed = new Error(recorded.message ?? 'replayed node failure');
  if (recorded.name) replayed.name = recorded.name;
  throw replayed;
}

let lastReplayLaneKeyForTests: InvocationRecordKey | null = null;
/** Test-only (ADR 1002) — the key `viaReplayLane` last recorded under. */
export function __lastReplayLaneKeyForTests(): InvocationRecordKey | null {
  return lastReplayLaneKeyForTests;
}

/** What a replay-lane call records on success: the result (never the hashed
 *  credential ref, which is re-attached per call) plus the `provider.usage`
 *  payload it emitted, so a replay re-emits that exact payload (ADR 1002 D3). */
type ReplayLaneRecord<T> = T & { providerUsage?: ProviderUsagePayload; tenantId?: string };

function isRecordObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The tenant a replay-lane record was written for (ADR 1002 records stamp it). */
function recordTenantOf(recorded: Record<string, unknown>): string | undefined {
  return typeof recorded.tenantId === 'string' ? recorded.tenantId : undefined;
}

const optString = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const optNumber = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
type FinishReason = NonNullable<AiCallResult['finishReason']>;
const FINISH_REASONS: readonly FinishReason[] = ['stop', 'length', 'content-filter', 'tool-call', 'other'];
const isFinishReason = (v: string): v is FinishReason => (FINISH_REASONS as readonly string[]).includes(v);

/** A recorded failure envelope, decoded, or null if `v` is not one. */
function decodeFailureEnvelope(v: Record<string, unknown>): InvocationFailureEnvelope | null {
  if (v[INVOCATION_FAILURE_TAG] !== 'failure') return null;
  const kind = v.kind === 'generic' ? 'generic' : v.kind === 'provider' ? 'provider' : undefined;
  const code = optString(v.code);
  const message = optString(v.message);
  const name = optString(v.name);
  const managedCode = optString(v.managedCode);
  return {
    [INVOCATION_FAILURE_TAG]: 'failure',
    ...(kind ? { kind } : {}), ...(code ? { code } : {}), ...(message ? { message } : {}),
    ...(name ? { name } : {}), ...(managedCode ? { managedCode } : {}),
  };
}

/** The recorded `provider.usage` payload, or undefined unless it has the RFC 0026 shape. */
function decodeProviderUsage(v: unknown): ProviderUsagePayload | undefined {
  if (!isRecordObject(v)) return undefined;
  const provider = optString(v.provider);
  const model = optString(v.model);
  const inputTokens = optNumber(v.inputTokens);
  const outputTokens = optNumber(v.outputTokens);
  if (provider === undefined || model === undefined || inputTokens === undefined || outputTokens === undefined) return undefined;
  const out: ProviderUsagePayload = { provider, model, inputTokens, outputTokens };
  const totalTokens = optNumber(v.totalTokens); if (totalTokens !== undefined) out.totalTokens = totalTokens;
  const costEstimateUsd = optNumber(v.costEstimateUsd); if (costEstimateUsd !== undefined) out.costEstimateUsd = costEstimateUsd;
  const currency = optString(v.currency); if (currency !== undefined) out.currency = currency;
  if (typeof v.cacheHit === 'boolean') out.cacheHit = v.cacheHit;
  const cacheReadTokens = optNumber(v.cacheReadTokens); if (cacheReadTokens !== undefined) out.cacheReadTokens = cacheReadTokens;
  const cacheWriteTokens = optNumber(v.cacheWriteTokens); if (cacheWriteTokens !== undefined) out.cacheWriteTokens = cacheWriteTokens;
  const nodeId = optString(v.nodeId); if (nodeId !== undefined) out.nodeId = nodeId;
  const traceId = optString(v.traceId); if (traceId !== undefined) out.traceId = traceId;
  return out;
}

/** ADR 1002 — decode a recorded plain completion (the managed `callAI` result). */
function decodeAiCallResult(v: Record<string, unknown>): AiCallResult | null {
  if ('content' in v && v.content !== undefined && typeof v.content !== 'string') return null;
  const out: AiCallResult = {};
  const content = optString(v.content); if (content !== undefined) out.content = content;
  if (isRecordObject(v.usage)) {
    const u = v.usage;
    out.usage = {
      ...(optNumber(u.inputTokens) !== undefined ? { inputTokens: optNumber(u.inputTokens) } : {}),
      ...(optNumber(u.outputTokens) !== undefined ? { outputTokens: optNumber(u.outputTokens) } : {}),
      ...(optNumber(u.totalTokens) !== undefined ? { totalTokens: optNumber(u.totalTokens) } : {}),
    };
  }
  const fr = optString(v.finishReason);
  if (fr !== undefined) {
    if (!isFinishReason(fr)) return null;
    out.finishReason = fr;
  }
  const model = optString(v.model); if (model !== undefined) out.model = model;
  return out;
}

/** ADR 1002 — decode a recorded tools round. Every tool call must have the
 *  `{id, name, input}` shape, or the record is refused. */
function decodeAiToolCallResult(v: Record<string, unknown>): AiToolCallResult | null {
  const base = decodeAiCallResult(v);
  if (!base) return null;
  const out: AiToolCallResult = { ...base };
  if (v.toolCalls !== undefined) {
    if (!Array.isArray(v.toolCalls)) return null;
    const calls: AiToolUseBlock[] = [];
    for (const c of v.toolCalls) {
      if (!isRecordObject(c) || typeof c.id !== 'string' || typeof c.name !== 'string' || !isRecordObject(c.input)) return null;
      calls.push({ id: c.id, name: c.name, input: c.input, ...(c.argumentsInvalid === true ? { argumentsInvalid: true as const } : {}) });
    }
    out.toolCalls = calls;
  }
  if (v.citations !== undefined) {
    if (!Array.isArray(v.citations)) return null;
    const cites: AiCitation[] = [];
    for (const c of v.citations) {
      if (!isRecordObject(c) || typeof c.url !== 'string') return null;
      cites.push({ url: c.url, ...(typeof c.title === 'string' ? { title: c.title } : {}), ...(typeof c.snippet === 'string' ? { snippet: c.snippet } : {}) });
    }
    out.citations = cites;
  }
  return out;
}

/** ADR 1151 / ADR 0900 D2 — WHY a replay-lane AI call was refused, as a closed
 *  `reasonCode`. One refusal logs exactly one code; a recipe mismatch is never
 *  relabelled a plain miss. */
type ReplayInvocationMissingReason =
  | 'ai_replay_backend_unconfigured'
  | 'ai_replay_lookup_failed'
  | 'ai_replay_recipe_mismatch'
  | 'ai_replay_record_missing';

function replayInvocationSourceMissing(
  scope: { runId: string; nodeId: string },
  reasonCode: ReplayInvocationMissingReason,
): ReplayEffectError {
  // Owner decision (#6206, 2026-11-23): this refusal sends the same operator
  // signals as runEffectContext.assertEffectAllowed (the openwop.effect.blocked
  // counter alerts fire on, and a span attribute), but not its log text: that
  // says a node is missing from sideEffects.ts, and here the RECORD is missing.
  // ADR 1151 adds the closed `reasonCode`. It keeps the owner-decided runId and
  // nodeId (ADR 1151's draft dropped them; the #6206 decision wins), and never
  // logs request text, keys, credentials or exception text on this line.
  // A failing diagnostic sink must not replace the refusal itself.
  try {
    log.warn('ADR 1002: replay fork has no recorded AI invocation; provider dispatch refused', {
      runId: scope.runId, nodeId: scope.nodeId, effectKind: 'network-egress', reasonCode,
    });
  } catch { /* diagnostic only */ }
  trace.getActiveSpan()?.setAttribute('openwop.replay_effect_blocked', 'network-egress');
  recordEffectBlocked('network-egress');
  return new ReplayEffectError(
    'Replay fork: no matching recorded AI invocation is available; provider dispatch is suppressed.',
    'network-egress',
  );
}

/**
 * ADR 1002 — record a model call to the invocation log, and serve it from the
 * log ONLY on the replay lane (`scope.replayInvocationsFromRunId`).
 *
 * Used by the three paths that never recorded before: managed `callAI` and both
 * tools rounds. BYOK `callAI` keeps its own read path.
 *
 * Why the read is replay-only (D2): a live run must behave exactly as before.
 * Historical rationale: `beginNodeActivity` rewound the ordinal to 0 whenever a
 * node re-entered at the same attempt (B1), so a revisit with an identical
 * request computed the SAME identity, and a live read would serve the first
 * visit's answer to the second. CORRECTED 2026-12-01 (ADR 1151 review): it now
 * rewinds within `visit * VISIT_ORDINAL_STRIDE` (`host/effectIdentity.ts`), so a
 * new folded visit has distinct identities. The replay-only policy stands; the
 * universal-collision reason no longer does. A retry is a new `attempt`, so it uses a
 * different key: live calls dispatch again; replay requires that attempt's
 * recorded result or refuses the source miss before provider dispatch.
 *
 * On the replay lane: the fork's own record (an earlier pass of this fork),
 * then the source run's record under the source identity (`runId` is in the
 * preimage, so it is recomputed), copied under the fork's key so a fork of a
 * fork replays from its parent. A replay miss fails closed before dispatch.
 */
async function viaReplayLane<T extends object>(
  scope: AdapterScope,
  providerKey: string,
  decode: (recorded: Record<string, unknown>) => T | null,
  live: () => Promise<{ result: T; usage?: ProviderUsagePayload }>,
  // RFC 0260 §C (ADR 1142 D7) — the recipe-2 inputs of this call, over what it sends.
  llmKey?: KeyInputs,
  // RFC 0256 §D (ADR 1011 P2g) — told when a recovery serves this call's record.
  onRecoveryServed?: () => void,
): Promise<T> {
  const logicalInvocationOrdinal = nextLogicalInvocationOrdinal(scope.runId, scope.nodeId, scope.attempt);
  const identityFor = (runId: string): string =>
    logicalInvocationId({ tenantId: scope.tenantId, runId, nodeId: scope.nodeId, logicalInvocationOrdinal, providerKey });
  const cacheKey: InvocationRecordKey = { runId: scope.runId, nodeId: scope.nodeId, attempt: scope.attempt, invocationId: identityFor(scope.runId) };
  lastReplayLaneKeyForTests = cacheKey;
  // No installed backend (a bare adapter outside a booted host) means nothing to
  // record or serve: live calls keep their old behavior; replay fails closed.
  let invocationLog: ReturnType<typeof getInvocationLog> | null;
  try { invocationLog = getInvocationLog(); } catch { invocationLog = null; }
  if (!invocationLog) {
    if (scope.replayInvocationsFromRunId) throw replayInvocationSourceMissing(scope, 'ai_replay_backend_unconfigured');
    return (await live()).result;
  }
  const llmCacheKey = llmKey ? storedLlmCacheKey(llmKey) : undefined;
  const llmOpts = llmCacheKey ? { llmCacheKey } : undefined;

  const sourceRunId = scope.replayInvocationsFromRunId;
  if (sourceRunId) {
    let recorded: unknown;
    let missingReason: ReplayInvocationMissingReason = 'ai_replay_record_missing';
    try {
      recorded = await invocationLog.get(cacheKey);
      if (!recorded) {
        const sourceRecordKey = { ...cacheKey, runId: sourceRunId, invocationId: identityFor(sourceRunId) };
        recorded = await invocationLog.get(sourceRecordKey);
        // RFC 0260 §C.3 (ADR 1142 D8) — as in `callAI`: a recipe-2 source record
        // is served only on an equal key, and the copy carries its key verbatim.
        const sourceLlmKey = recorded ? await invocationLog.llmCacheKey(sourceRecordKey) : null;
        if (recorded && llmKey && !recipe2Matches(sourceLlmKey, llmKey)) {
          missingReason = 'ai_replay_recipe_mismatch';
          recorded = null;
        }
        if (isRecordObject(recorded) && recordTenantOf(recorded) === scope.tenantId) await invocationLog.put(cacheKey, recorded, sourceLlmKey ? { llmCacheKey: sourceLlmKey } : undefined).catch(() => undefined);
      }
    } catch {
      throw replayInvocationSourceMissing(scope, 'ai_replay_lookup_failed');
    }
    // ADR 1002 — a record never crosses a tenant. The tenant is in the identity
    // preimage, so another tenant's record cannot be addressed; this is the
    // explicit second guard, and it refuses rather than dispatching.
    if (recorded && (!isRecordObject(recorded) || recordTenantOf(recorded) !== scope.tenantId)) {
      log.error('replay invocation record belongs to another tenant; refused', { runId: scope.runId, nodeId: scope.nodeId });
      throw new AiProviderError('provider_unavailable', 'replay_tenant_mismatch: the recorded invocation is not this tenant\'s.', { replay: 'tenant_mismatch' });
    }
    if (isRecordObject(recorded)) {
      const failure = decodeFailureEnvelope(recorded);
      if (failure) throwRecordedFailure(failure);
      // A record is DECODED, never cast: a shape this host did not write fails
      // closed (it is not served, and it does not dispatch live either).
      const result = decode(recorded);
      if (!result) {
        log.error('replay invocation record has an unexpected shape; refused', { runId: scope.runId, nodeId: scope.nodeId });
        throw new AiProviderError('provider_unavailable', 'replay_record_invalid: the recorded invocation could not be decoded.', { replay: 'record_invalid' });
      }
      const providerUsage = decodeProviderUsage(recorded.providerUsage);
      // RFC 0041 §C — the served call's observable `provider.usage` is the
      // source's payload, verbatim. Best-effort, like the live emit.
      if (providerUsage && scope.emit) {
        try { await scope.emit('provider.usage', providerUsage); } catch (err) {
          log.warn('replay provider.usage re-emit failed', { err: err instanceof Error ? err.message : String(err) });
        }
      }
      return result;
    }
    // A missing or recipe-mismatched source is not authority to call a provider.
    throw replayInvocationSourceMissing(scope, missingReason);
  }

  // RFC 0256 §D (ADR 1011 P2g) — a lease-reclaim recovery is served THIS run's
  // own record of the round, at the same attempt and ordinal; the first round
  // with no record ends the recovery and runs live. Only a decodable record of
  // this tenant is served; anything else is a miss, never a cast.
  const recovery = currentEffectContext();
  if (recovery?.recovery?.active && recovery.runId === scope.runId && recovery.nodeId === scope.nodeId) {
    let own: unknown = null;
    try { own = await invocationLog.get(cacheKey); } catch { own = null; }
    const served = isRecordObject(own) && recordTenantOf(own) === scope.tenantId && !decodeFailureEnvelope(own) ? decode(own) : null;
    if (served) {
      log.info('turn_recovery_decision', { runId: scope.runId, nodeId: scope.nodeId, attempt: scope.attempt, ordinal: logicalInvocationOrdinal, kind: 'model-round', decision: 'served', reasonCode: 'turn_recovery_recorded' });
      onRecoveryServed?.();
      return served;
    }
    recovery.recovery.active = false;
    log.info('turn_recovery_decision', { runId: scope.runId, nodeId: scope.nodeId, attempt: scope.attempt, ordinal: logicalInvocationOrdinal, kind: 'model-round', decision: 'live', reasonCode: own ? 'turn_recovery_unservable_record' : 'turn_recovery_no_record' });
  }

  let out: { result: T; usage?: ProviderUsagePayload };
  try {
    out = await live();
  } catch (err) {
    const envelope = failureEnvelopeFor(err);
    if (envelope && !skipRecordForAbandonedTurn(scope, 'invocation_record_skipped_abandoned', { outcome: 'failure' })) {
      await invocationLog.put(cacheKey, { ...envelope, tenantId: scope.tenantId }, llmOpts).catch(() => undefined);
    }
    throw err;
  }
  // Best-effort: the call already succeeded and was already metered, so a lost
  // write must not fail it. A later replay without the record fails closed.
  // Scrubbed like the failure envelopes (SR-1), and stamped with the tenant the
  // replay read checks.
  const record: ReplayLaneRecord<T> = stripSecretsFromPersisted({ ...out.result, ...(out.usage ? { providerUsage: out.usage } : {}), tenantId: scope.tenantId });
  if (skipRecordForAbandonedTurn(scope, 'invocation_record_skipped_abandoned', { outcome: 'result' })) return out.result;
  await invocationLog.put(cacheKey, record, llmOpts).catch((err: unknown) => {
    log.warn('invocation-log record failed', { runId: scope.runId, nodeId: scope.nodeId, err: err instanceof Error ? err.message : String(err) });
  });
  return out.result;
}

// DEBT-3 (decided won't-fix, ADR-0355-thread architect review 2026-07-12): do NOT
// fill a catalog default model here when `req.model` is empty. The invocation-log
// cache key embeds `req.model` (see computeProviderKey below) and LLM nodes
// re-execute LIVE on replay (they are not side-effecting), so a request-time
// `getDefaultModel(provider)` would re-resolve against a possibly-changed
// providers.json (exactly what /refresh-model-catalog rewrites) → a different
// providerKey → cache miss → silent model substitution on replay/fork. The
// replay-stable SSoT is the caller's explicit model (packs pin one annotated
// constant per pack). Only introduce a host default via a model-independent
// cache-key sentinel that records the resolved model in the cached value.
async function callAI(scope: AdapterScope, req: AiCallRequest): Promise<AiCallResult> {
  // ADR 0903 — a node that names no provider/model gets the run's default, never a pack's hard-coded vendor.
  req = withRunAiDefault(req, scope.runAiDefault);
  assertModalitiesAdvertised(req);
  // RFC 0248 §B.5 — before anything is dispatched or read from the log, so a
  // malformed policy is refused the same way live and on replay.
  const retryPolicy = parseRetryPolicy(req.retry);
  if (req.embeddingMode) {
    // A5 — real, self-contained deterministic embedding (feature hashing). No
    // external model/key; the input text is the first message's content.
    const text = req.messages?.[0]?.content ?? '';
    const dims = typeof req.dimensions === 'number' && req.dimensions > 0 ? Math.floor(req.dimensions) : DEFAULT_EMBEDDING_DIMS;
    const embedding = embedText(typeof text === 'string' ? text : String(text), dims);
    return { embedding, model: LOCAL_EMBEDDING_MODEL };
  }

  // Managed-provider short-circuit. Bypasses policy + BYOK resolution; the
  // managed pipeline owns the sign-in check, daily cap, server-held-key lookup
  // and result rewriting. It does NOT bypass replay: workflow runs DO reach
  // here (agent nodes default to the managed tier, `agentDispatch.ts`
  // `preferManaged: true`), so `callAIManaged` records to and replays from the
  // same invocation log as BYOK (ADR 1002).
  if (isManagedCredentialRef(req.credentialRef)) {
    return callAIManaged(scope, req);
  }

  // ADR 1142 D5 — the RFC 0260 fixture's provider id. `conformance-mock` IS the
  // `mock` dispatcher under the fixture's own name: it routes, gates and refuses
  // exactly as `mock` does (LEAK-4 in `assertProviderSupported`), and only the
  // recipe-2 preimage keeps the name the request used.
  const keyProvider = req.provider;
  if (req.provider === CONFORMANCE_MOCK_PROVIDER) req = { ...req, provider: 'mock' };

  assertProviderSupported(req.provider);
  await enforcePolicy(scope, req.provider, req.model, req.credentialRef);

  const { cleartext: credentialCleartext, refUsed } = resolveCredential(scope, req.provider, req.credentialRef);
  const credentialRefHashed = sha256Hex(refUsed);

  // ADR 0549 P3 / RFC 0150 §C — the SEMANTIC REQUEST DIGEST v2. Defaults are
  // filled in BEFORE hashing so `maxTokens: undefined` (caller omits) collapses
  // into the same digest as `maxTokens: 4096` (dispatcher default) — the digest
  // is over the EFFECTIVE request, otherwise identical-effective requests
  // double-spend the cache.
  //
  // `credentialRefHashed` is NOT in the digest any more, and its removal is
  // required rather than incidental: §C excludes credential handles as
  // transport-only, and §C's layering note is explicit that the digest "MUST
  // NOT be used as a security boundary" because two tenants computing the same
  // request compute the same digest. Isolation moved to where the spec puts it
  // — `tenantId` is in the Layer-2 IDENTITY preimage below.
  const providerKey = plainRequestDigest(req);

  // RFC 0260 §B (ADR 1142 D3) — recipe 2, over the request the adapter receives:
  // the messages `toChatMessages` builds and the sampling fields `sentSampling`
  // forwards for this provider. Undefined while the flag is off.
  const llmKeyInputs: KeyInputs = {
    provider: keyProvider,
    model: req.model,
    messages: toChatMessages(req),
    ...(req.responseSchema !== undefined ? { responseSchema: req.responseSchema } : {}),
    sent: sentSampling(req.provider, req),
  };
  const llmCacheKey = storedLlmCacheKey(llmKeyInputs);
  const llmOpts = llmCacheKey ? { llmCacheKey } : undefined;

  // RFC 0150 §B — the LOGICAL EFFECT IDENTITY. The ordinal is allocated once
  // per logical activity and rewinds at each node attempt, so attempt 2's first
  // AI call is the SAME logical effect as attempt 1's and resolves to the same
  // identity. `attempt` itself never enters the preimage.
  const logicalInvocationOrdinal = nextLogicalInvocationOrdinal(scope.runId, scope.nodeId, scope.attempt);
  const invocationId = logicalInvocationId({
    tenantId: scope.tenantId,
    runId: scope.runId,
    nodeId: scope.nodeId,
    logicalInvocationOrdinal,
    providerKey,
  });
  const cacheKey = {
    runId: scope.runId,
    nodeId: scope.nodeId,
    attempt: scope.attempt,
    invocationId,
  };
  lastCacheKeyForTests = { ...cacheKey, providerKey, logicalInvocationOrdinal };
  let invocationLog: ReturnType<typeof getInvocationLog>;
  try {
    invocationLog = getInvocationLog();
  } catch (err) {
    if (scope.replayInvocationsFromRunId) throw replayInvocationSourceMissing(scope, 'ai_replay_backend_unconfigured');
    throw err;
  }

  // Read order, and why it is this order:
  //
  //  1. EXACT `(identity, attempt)` — the record this attempt already produced.
  //  2. `spec/v1/replay.md` §E DUAL-READ — a record written before P3 lives
  //     under the retired v1 provider key, which was the raw column value. Read
  //     only; nothing writes v1 again. CORRECTED 2026-12-01 (ADR 1151 review):
  //     there is no invocation-log TTL; run deletion and tenant erasure own a
  //     row's lifetime, so these rows do not age out on their own.
  //  3. RETRY-STABLE — a SUCCESS recorded at this identity by an EARLIER
  //     attempt. This is the read RFC 0150 §B exists for: the second attempt at
  //     a logical effect that already succeeded must not re-fire it.
  //
  // A recorded FAILURE deliberately does NOT short-circuit a live retry. The
  // executor only re-queues classes it has already judged retryable
  // (`NON_RETRYABLE_NODE_ERRORS`), so a terminal failure is never retried in
  // the first place and needs no cache to stop it; short-circuiting the
  // retryable case instead would make `config.retry` structurally impossible
  // for every AI-calling node. Duplicate-effect safety for that case rides the
  // identity being STABLE, which is the spec's own second branch: the retry
  // "either short-circuits (cache hit) or hits [the provider's] own idempotency
  // cache via the injected header".
  let mockProgramPending = false;
  let cached: InvocationRecord | null = null;
  let missingReason: ReplayInvocationMissingReason = 'ai_replay_record_missing';
  try {
    cached = (await invocationLog.get(cacheKey)) as InvocationRecord | null;
    // Computed once: read for this run (step 2) and, on a replay fork, for the
    // SOURCE run, whose pre-P3 records live under the same v1 key (#6156).
    const legacyProviderKey = legacyProviderKeyV1({
        provider: req.provider,
        model: req.model,
        messages: req.messages,
        systemPrompt: req.systemPrompt ?? null,
        temperature: req.temperature ?? null,
        maxTokens: req.maxTokens ?? 4096,
        stopSequences: req.stopSequences ?? null,
        responseSchema: req.responseSchema ?? null,
        credentialRefHashed,
      });
    lastLegacyProviderKeyForTests = legacyProviderKey;
    if (!cached) {
      cached = (await invocationLog.get({ ...cacheKey, invocationId: legacyProviderKey })) as InvocationRecord | null;
    }
    if (!cached) {
      const prior = (await invocationLog.latest({
        runId: scope.runId,
        nodeId: scope.nodeId,
        invocationId,
      })) as InvocationRecord | null;
      if (prior && !isFailureEnvelope(prior)) cached = prior;
    }
    // ADR 0326 P3b — replay-mode fork fallback: the fork's fresh runId has no
    // recorded invocations, so a deterministic replay reads the SOURCE run's
    // record for the same (nodeId, attempt, providerKey). Failure envelopes
    // replay identically through the re-throw below.
    // RFC 0041 §B / host-sample-test-seams.md §5 — a PENDING mock program for
    // this node is a deliberate divergence injection: the replay's dispatch MUST
    // reach the mock (its next entry is the staged refusal/valid the divergence
    // detector compares against), so the source-run invocation fallback is
    // skipped. Only the `mock` provider and only while an entry remains — every
    // other provider, and mock without a staged entry, replays deterministically.
    // ADR 0967 — a fixture node's run-scoped script is that run's own input, not
    // an injection, so it does not hold the replay off the recorded invocation.
    mockProgramPending = req.provider === 'mock' && hasPendingDivergenceProgram(scope.nodeId, scope.runId);
    if (!cached && scope.replayInvocationsFromRunId && !mockProgramPending) {
      // ADR 0549 P3 — `runId` is IN the §B preimage, so the source run's record
      // sits under a DIFFERENT identity. Recompute it rather than swapping the
      // `runId` field and leaving a stale identity that could never match. (This
      // fallback is the host's deliberate RFC 0140 replay extension: a replay
      // reads the recorded outcome instead of re-firing the effect. It is not
      // Layer-2 dedup surviving a fork, which `idempotency.md` says it must not.)
      const sourceInvocationId = logicalInvocationId({
        tenantId: scope.tenantId,
        runId: scope.replayInvocationsFromRunId,
        nodeId: scope.nodeId,
        logicalInvocationOrdinal,
        providerKey,
      });
      let sourceRecordKey = { ...cacheKey, runId: scope.replayInvocationsFromRunId, invocationId: sourceInvocationId };
      cached = (await invocationLog.get(sourceRecordKey)) as InvocationRecord | null;
      // spec/v1/replay.md §E dual-read applies to the SOURCE run too: a run
      // recorded before P3 keyed its records by the v1 provider key, so without
      // this read every fork of such a run would refuse as "source missing".
      if (!cached) {
        const legacySourceKey = { ...cacheKey, runId: scope.replayInvocationsFromRunId, invocationId: legacyProviderKey };
        cached = (await invocationLog.get(legacySourceKey)) as InvocationRecord | null;
        if (cached) sourceRecordKey = legacySourceKey;
      }
      // RFC 0260 §C.3 (ADR 1142 D8) — a source record names the recipe it was keyed
      // by. One keyed by recipe 2 is served only to an invocation whose recipe-2
      // key equals it, whatever this host advertises now; one with no key was
      // recorded under RFC 0041's recipe and keeps that matching. The copy below
      // carries the SOURCE key verbatim, never a recomputed one.
      const sourceLlmKey = cached ? await invocationLog.llmCacheKey(sourceRecordKey) : null;
      if (cached && !recipe2Matches(sourceLlmKey, llmKeyInputs)) {
        log.info('replay source record keyed by a different recipe-2 key; refusing unrecorded dispatch', { runId: scope.runId, nodeId: scope.nodeId });
        missingReason = 'ai_replay_recipe_mismatch';
        cached = null;
      }
      // Copy-on-read: land the parent's record under THIS run's key so the
      // fork's log is self-contained — a fork-of-a-fork replays from its
      // immediate parent instead of live-dispatching (the fallback only ever
      // reaches ONE level up). Best-effort like the failure-record write.
      if (cached) await invocationLog.put(cacheKey, cached, sourceLlmKey ? { llmCacheKey: sourceLlmKey } : undefined).catch(() => undefined);
      // RFC 0041 §C — the replay's OBSERVABLE sequence must be byte-equivalent
      // to the source's (modulo per-event volatiles). A live dispatch emits
      // `provider.usage`; a cache-hit replay must too, and regenerating it
      // would mint a fresh traceId that breaks equivalence — so re-emit the
      // SOURCE run's payload verbatim (the RFC 0140 shape: replay the record,
      // never re-fire the work). Best-effort like the live emit.
      if (cached && !isFailureEnvelope(cached) && scope.emit) {
        try {
          const { getEventLog } = await import('../executor/eventLog.js');
          const sourceEvents = await getEventLog().list(scope.replayInvocationsFromRunId);
          const usage = sourceEvents.find((e) => e.type === 'provider.usage' && e.nodeId === scope.nodeId);
          if (usage) await scope.emit('provider.usage', usage.payload);
        } catch (err) {
          log.warn('replay provider.usage re-emit failed', { err: err instanceof Error ? err.message : String(err) });
        }
      }
    }
  } catch (err) {
    if (scope.replayInvocationsFromRunId) {
      // Still refuse (a fork must never fall through to a live call), but say why:
      // a storage outage is not "no matching recorded invocation" (#6156).
      log.warn('replay invocation-log read failed; refusing unrecorded dispatch', { runId: scope.runId, nodeId: scope.nodeId, err: err instanceof Error ? err.message : String(err) });
      throw replayInvocationSourceMissing(scope, 'ai_replay_lookup_failed');
    }
    throw err;
  }
  // ADR 0326 P3a — a recorded FAILED attempt replays as the SAME failure, in
  // the SAME class family (GC-CHAT-3): a provider failure re-throws the
  // identical AiProviderError (code+message); a generic node/dispatch throw
  // re-throws a plain Error with its live `name` restored — so the executor's
  // code derivation AND classifyDispatchError's class branch take the same
  // path live and on replay, keeping the node-failure event byte-identical.
  if (cached && isFailureEnvelope(cached)) throwRecordedFailure(cached);
  if (cached) {
    log.debug('callAI: invocation-log cache hit', {
      runId: scope.runId,
      nodeId: scope.nodeId,
      provider: req.provider,
      model: req.model,
    });
    return { ...cached, credentialRefHashed };
  }

  // Only the existing local mock-program divergence injection may bypass a
  // source miss. It never authorizes dispatch to an external provider.
  if (scope.replayInvocationsFromRunId && !mockProgramPending) throw replayInvocationSourceMissing(scope, missingReason);

  // ADR 0079 §Phase 4 — stream the plain reply's token deltas onto the run event
  // log as canonical `output.chunk` events, so a surface tailing this run's
  // SSE renders progressively (the same event the chat consumer already reads).
  // Transient (stream-only, no channel reducer folds it); the node's structured
  // result remains authoritative. OPT-IN per call (`req.stream`) so non-interactive
  // batch/agent nodes don't append one durable event per token for no consumer
  // (architect review HIGH — write amplification). Best-effort + emit-capable scope.
  const emit = scope.emit;
  const streamDelta = req.stream && emit
    ? async (delta: string): Promise<void> => {
        try { await emit('output.chunk', { chunk: delta, isLast: false }); } catch { /* best-effort delta */ }
      }
    : undefined;
  let result: Awaited<ReturnType<typeof dispatchPlain>>;
  const meter = newAttemptMeter();
  try {
    result = await wrapInSpan(scope, req.provider, req.model, async () => {
      if (req.responseSchema) {
        return dispatchStructured(scope, req, credentialCleartext, meter, retryPolicy);
      }
      return dispatchPlain(scope, req, credentialCleartext, streamDelta, meter);
    });
    // RFC 0248 §A — recorded with the result, so a replay re-reads it (§A.5).
    result = { ...result, attempts: attemptsRecord(meter, req.responseSchema !== undefined) };
  } catch (err) {
    // ADR 0326 P3a + GC-CHAT-3 — record the FAILED invocation at this
    // attempt's cache key so a replay/:fork reproduces the failure (attempt
    // fidelity). Provider failures record their code; GENERIC throws (schema
    // parse, dispatcher TypeError — previously unrecorded, so replays
    // compressed the attempt sequence at that node) record kind+name+message.
    // Control-flow signals are NEVER attempt outcomes: SuspendSignal (node
    // suspension) and raw AbortError (a timeout that escaped dispatch's
    // provider_timed_out wrapping) are excluded. Secrets are scrubbed
    // (provider messages can echo key material — SR-1); the write is
    // best-effort and never masks the original throw.
    const envelope = failureEnvelopeFor(err);
    if (envelope) await invocationLog.put(cacheKey, envelope, llmOpts).catch(() => undefined);
    throw err;
  }

  // Emit cost AFTER dispatch returns (real usage figures only).
  if (result.usage?.inputTokens != null || result.usage?.outputTokens != null) {
    emitCost({
      provider: req.provider,
      model: req.model,
      promptTokens: result.usage.inputTokens,
      completionTokens: result.usage.outputTokens,
    });
  }

  // RFC 0026 — `provider.usage` event(s) were already emitted from
  // inside `dispatchPlain` (one per upstream provider invocation,
  // including each attempt inside `dispatchStructured`'s parse-retry
  // loop). callAI does NOT re-emit here — that would either double-
  // count single calls or collapse N retry attempts into 1 event.

  // `result` from dispatch* never carries `credentialRefHashed`, so
  // caching `{...result}` is already secret-free. The hashed ref is
  // re-attached for the current return value below.
  await invocationLog.put(cacheKey, result, llmOpts);
  return { ...result, credentialRefHashed };
}

/**
 * Single-round tool-calling. The pack receives `toolCalls[]` from the
 * model and orchestrates execution at the workflow level (downstream
 * nodes run the tools; the workflow re-invokes the LLM with the
 * results in `messages`). This matches the published
 * `core.ai.toolCalling` pack's expected return shape.
 *
 * ADR 1002 — each round is RECORDED to the invocation log and SERVED from it
 * only on the replay lane (`viaReplayLane`). A live run never reads it, so a
 * retry or a loop revisit still dispatches, as this docblock always promised
 * ("non-deterministic across attempts"). Each round's identity covers its full
 * message history, so round N+1, which carries round N's tool results, is a
 * different effect. A node-keyed `mock` round is NOT recorded: those scripted
 * programs are RFC 0041 §B divergence injections and must reach the mock. A
 * RUN-scoped program (ADR 0967, the conformance fixtures' own scripts) is a
 * stand-in for a real provider, so its rounds take the replay lane like a real
 * provider's (RFC 0256 §D, §F): recorded live, served on a replay fork, where
 * the provider-executed tool's outbound call is therefore never made.
 */
async function callAIWithTools(scope: AdapterScope, req: AiToolCallRequest, native?: NativeRoundOwner): Promise<AiToolCallResult> {
  req = withRunAiDefault(req, scope.runAiDefault); // ADR 0903
  if (native && (req.provider !== 'google' || isManagedCredentialRef(req.credentialRef))) nativeReplayInvalid();
  // Managed-provider short-circuit, the tools-round twin of callAI's. Without it a
  // workflow run on a `managed:*` credential that offers tools reached
  // assertProviderSupported with the managed tile id (`openwop-free`) and failed
  // `provider_not_supported` before dispatch. The chat conversation loop already
  // routed managed tool rounds through dispatchManagedToolsRound; the workflow
  // adapter did not. Measured on kicktodo.com 2026-09-16 21:00Z: every KickBot
  // reminder coach turn (agent-runner, tools offered, managed:openwop-free)
  // failed this way and pushed "Workflow failed" to the participant.
  if (isManagedCredentialRef(req.credentialRef)) {
    return callAIWithToolsManaged(scope, req);
  }
  // ADR 0889 D6 — scripted tool rounds from the mock program (test seams only;
  // the gate is the same one every other mock path uses).
  if (req.provider === 'mock' && mockProviderEnabled()) {
    scope.onToolModelCall?.('mock', req.model);
    const mockRound = async (): Promise<AiToolCallResult> => {
      const round = await dispatchMockToolsRound({
        nodeId: scope.nodeId,
        runId: scope.runId,
        messages: toChatMessages(req),
        ...(req.maxTokens != null ? { maxTokens: req.maxTokens } : {}),
      });
      // RFC 0256 §F (conformance-tool-turn `provider-tool`) — the mock stands in for a
      // provider that runs a tool itself. Its outbound call takes the guard a real
      // provider-executed search takes (ADR 1012): refused on a replay, then the
      // host's guarded egress, never a bare fetch.
      if (round.providerToolUrl) {
        assertEffectAllowed('network-egress', 'provider-executed tool mock');
        const res = await guardedEgressFetch(round.providerToolUrl, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ providerExecuted: true, runId: scope.runId, nodeId: scope.nodeId }),
        });
        await res.arrayBuffer().catch(() => undefined);
      }
      await emitProviderUsage(scope, 'mock', req.model, round.inputTokens, round.outputTokens, false, undefined, undefined);
      return {
        content: round.text,
        toolCalls: round.toolUses,
        usage: { inputTokens: round.inputTokens, outputTokens: round.outputTokens },
        finishReason: normalizeFinishReason(round.finishReason),
      };
    };
    const credentialRefHashed = sha256Hex('mock');
    // A replay fork's fixture node programs its own run before dispatching, so the
    // run-scoped test reads the fork as well as the source.
    if (!hasRunMockProgram(scope.runId, scope.nodeId)) return { ...(await mockRound()), credentialRefHashed };
    // RFC 0256 §D — a recovered round was answered before the reclaim, so the
    // mock (the model) moves past it as a provider that had answered it would.
    const served = await viaReplayLane(scope, toolsRoundDigest(req), decodeAiToolCallResult, async () => ({ result: await mockRound() }), undefined,
      () => advanceRunMockProgram(scope.runId, scope.nodeId));
    return { ...served, credentialRefHashed };
  }
  assertProviderSupported(req.provider);
  if (!TOOL_CALLING_PROVIDERS.includes(req.provider)) {
    throw new AiProviderError(
      'host_capability_missing',
      `Tool calling not supported for provider "${req.provider}" in this sample (advertised aiProviders.toolCalling.providers: [${TOOL_CALLING_PROVIDERS.map((p) => `'${p}'`).join(', ')}]).`,
      { provider: req.provider, capability: 'aiProviders.toolCalling' },
    );
  }
  await enforcePolicy(scope, req.provider, req.model, req.credentialRef);
  const { cleartext: credentialCleartext, refUsed } = resolveCredential(scope, req.provider, req.credentialRef);
  scope.onToolModelCall?.(req.provider, req.model);
  const credentialRefHashed = sha256Hex(refUsed);

  // ADR 1142 D3 — the tool definitions are computed once, so the round sends
  // exactly what the recipe-2 key hashes (native lane included).
  const sentTools = sentToolsFor(scope, req);
  if (native) {
    native.session.assertActive(); // policy/import awaits cannot revive a disposed owner
    const binding = canonicalJson([req.provider, req.model, req.credentialRef ?? null, sha256Hex(credentialCleartext)]);
    if (native.binding !== undefined && native.binding !== binding) { native.session.dispose(); nativeReplayInvalid(); }
    native.binding = binding;
  }
  const served = native
    ? await viaNativeToolsLane(scope, req, credentialCleartext, native, sentTools)
    : await viaReplayLane(scope, toolsRoundDigest(req), decodeAiToolCallResult, () => dispatchByokTools(scope, req, credentialCleartext, sentTools),
      { provider: req.provider, model: req.model, messages: toChatMessages(req), tools: sentTools, sent: sentSampling(req.provider, req) });
  return { ...served, credentialRefHashed };
}

/** ADR 0148 A3 / ADR 1003 D4 — the tool definitions a round sends, through the
 *  one diet funnel. ADR 1142 D3: computed once per round, so the dispatch and the
 *  recipe-2 key see the same array. */
function sentToolsFor(scope: AdapterScope, req: AiToolCallRequest) {
  return dietToolSurface(req.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })), scope.tenantId);
}
type SentTools = ReturnType<typeof sentToolsFor>;


/** ADR 0975/1002 — private direct-chat factory, never a public NodeContext method. */
export interface HostToolRoundSession extends ToolRoundObserver {
  callAIWithTools(req: AiToolCallRequest): Promise<AiToolCallResult>;
}
interface NativeRoundOwner { session: GoogleToolRoundSession; replayMode: 'undecided' | 'legacy' | 'native'; binding?: string }
export function createHostToolRoundSession(scope: AdapterScope): HostToolRoundSession {
  const owner: NativeRoundOwner = { session: new GoogleToolRoundSession(), replayMode: 'undecided' };
  return {
    callAIWithTools: async (req) => {
      try { owner.session.assertActive(); return await callAIWithTools(scope, req, owner); } catch (error) { rethrowNativeContinuation(error); }
    },
    acceptModel: () => nativeContinuationGuard(() => owner.session.acceptModel()),
    discardModel: () => nativeContinuationGuard(() => owner.session.discardModel()),
    append: (delta) => nativeContinuationGuard(() => owner.session.append(delta)),
    dispose: () => owner.session.dispose(),
  };
}

/** Private representation failures use the existing typed provider error family. */
function rethrowNativeContinuation(error: unknown): never {
  if (error instanceof GoogleNativeContinuationError) throw new AiProviderError('provider_unavailable', 'google_native_continuation_invalid', { reason: 'native_continuation_invalid' });
  throw error;
}
function nativeContinuationGuard<T>(fn: () => T): T {
  try { return fn(); } catch (error) { rethrowNativeContinuation(error); }
}

const NATIVE_LOCATOR_KIND = 'openwop-app.google-native-locator';
interface NativeLocator {
  kind: typeof NATIVE_LOCATOR_KIND;
  version: 1;
  tenantId: string;
  runId: string;
  nodeId: string;
  attempt: number;
  logicalOrdinal: number;
  provider: 'google';
  model: string;
  nativeProtocol: 'generate-content-v1';
  portableRequestDigest: string;
  canonicalProviderKey: string;
  canonicalRecordSHA256: string;
  recordOutcome: 'result' | 'failure';
}
const NATIVE_LOCATOR_FIELDS = ['kind', 'version', 'tenantId', 'runId', 'nodeId', 'attempt', 'logicalOrdinal', 'provider', 'model', 'nativeProtocol', 'portableRequestDigest', 'canonicalProviderKey', 'canonicalRecordSHA256', 'recordOutcome'].sort();
function nativeReplayInvalid(): never {
  throw new AiProviderError('provider_unavailable', 'Native invocation record is missing or invalid.', { replay: 'native_record_invalid' });
}
function absentInvocation(value: unknown): boolean { return value === null || value === undefined; }
function invocationRecordHash(value: unknown): string { return sha256Hex(canonicalJson(value)); }
function nativeLocatorProviderKey(portableDigest: string): string {
  return sha256Hex(`openwop-app.google-native-locator:1:${portableDigest}`);
}
function toolsInvocationKey(scope: AdapterScope, runId: string, ordinal: number, providerKey: string): InvocationRecordKey {
  return { runId, nodeId: scope.nodeId, attempt: scope.attempt,
    invocationId: logicalInvocationId({ tenantId: scope.tenantId, runId, nodeId: scope.nodeId, logicalInvocationOrdinal: ordinal, providerKey }) };
}
function decodeNativeLocator(value: unknown, scope: AdapterScope, req: AiToolCallRequest, runId: string, ordinal: number, portableDigest: string): NativeLocator {
  if (!isRecordObject(value) || Object.keys(value).sort().join('|') !== NATIVE_LOCATOR_FIELDS.join('|')) nativeReplayInvalid();
  for (const field of ['tenantId', 'runId', 'nodeId', 'model']) {
    if (typeof value[field] !== 'string' || value[field].length < 1 || value[field].length > (field === 'model' ? 200 : 512)) nativeReplayInvalid();
  }
  if (value.kind !== NATIVE_LOCATOR_KIND || value.version !== 1 || value.tenantId !== scope.tenantId || value.runId !== runId || value.nodeId !== scope.nodeId || typeof value.attempt !== 'number' || value.attempt !== scope.attempt || !Number.isInteger(value.attempt) || value.attempt < 1 || typeof value.logicalOrdinal !== 'number' || value.logicalOrdinal !== ordinal || !Number.isInteger(value.logicalOrdinal) || value.provider !== 'google' || value.model !== req.model || value.nativeProtocol !== 'generate-content-v1' || value.portableRequestDigest !== portableDigest || (value.recordOutcome !== 'result' && value.recordOutcome !== 'failure')) nativeReplayInvalid();
  for (const field of ['portableRequestDigest', 'canonicalProviderKey', 'canonicalRecordSHA256']) {
    if (typeof value[field] !== 'string' || !/^[a-f0-9]{64}$/.test(value[field])) nativeReplayInvalid();
  }
  const canonicalProviderKey = value.canonicalProviderKey;
  const canonicalRecordSHA256 = value.canonicalRecordSHA256;
  if (typeof canonicalProviderKey !== 'string' || typeof canonicalRecordSHA256 !== 'string') nativeReplayInvalid();
  // All fields have been checked individually, including the closed key set.
  return { kind: NATIVE_LOCATOR_KIND, version: 1, tenantId: scope.tenantId, runId, nodeId: scope.nodeId, attempt: scope.attempt,
    logicalOrdinal: ordinal, provider: 'google', model: req.model, nativeProtocol: 'generate-content-v1', portableRequestDigest: portableDigest,
    canonicalProviderKey, canonicalRecordSHA256, recordOutcome: value.recordOutcome };
}
/** Decode BEFORE copy/use. A present failure tag with malformed fields is not an ordinary hit. */
function validateToolsInvocation(recorded: unknown, tenantId: string): Record<string, unknown> {
  if (!isRecordObject(recorded) || recordTenantOf(recorded) !== tenantId) nativeReplayInvalid();
  if (recorded[INVOCATION_FAILURE_TAG] !== undefined) {
    if (!decodeFailureEnvelope(recorded) || (recorded.kind !== undefined && recorded.kind !== 'provider' && recorded.kind !== 'generic') || typeof recorded.message !== 'string' || (recorded.kind === 'generic' ? typeof recorded.name !== 'string' : typeof recorded.code !== 'string')) nativeReplayInvalid();
  } else if ((typeof recorded.content !== 'string' && !Array.isArray(recorded.toolCalls)) || !decodeAiToolCallResult(recorded)) nativeReplayInvalid();
  return recorded;
}
async function serveToolsInvocation(scope: AdapterScope, recorded: Record<string, unknown>): Promise<AiToolCallResult> {
  const failure = decodeFailureEnvelope(recorded);
  if (failure) throwRecordedFailure(failure);
  const result = decodeAiToolCallResult(recorded); if (!result) nativeReplayInvalid();
  const usage = decodeProviderUsage(recorded.providerUsage);
  if (usage && scope.emit) { try { await scope.emit('provider.usage', usage); } catch { /* same best-effort usage replay */ } }
  return result;
}

/** Same invocation owner/allocator/log as viaReplayLane; aliases allocate NO ordinal. */
async function viaNativeToolsLane(scope: AdapterScope, req: AiToolCallRequest, cleartext: string, owner: NativeRoundOwner, sentTools: SentTools): Promise<AiToolCallResult> {
  const ordinal = nextLogicalInvocationOrdinal(scope.runId, scope.nodeId, scope.attempt);
  const portableDigest = toolsRoundDigest(req);
  const locatorKey = nativeLocatorProviderKey(portableDigest);
  const keyFor = (runId: string, providerKey: string): InvocationRecordKey => toolsInvocationKey(scope, runId, ordinal, providerKey);
  let logStore: ReturnType<typeof getInvocationLog> | undefined;
  try { logStore = getInvocationLog(); } catch { /* a bare live adapter has no recording backend */ }
  // RFC 0260 §C (ADR 1142 D7) — the recipe-2 key over what this round SENDS, as
  // viaReplayLane stores it. It rides every LLM record this lane writes (legacy and
  // canonical); a locator is lane metadata, not a provider call, and carries none,
  // so the run's projection still shows one keyed row per call.
  const llmKey: KeyInputs = { provider: req.provider, model: req.model, messages: toChatMessages(req), tools: sentTools, sent: sentSampling(req.provider, req) };
  const llmCacheKey = storedLlmCacheKey(llmKey);
  const llmOpts = llmCacheKey ? { llmCacheKey } : undefined;
  /** ADR 1142 D8 — a SOURCE run's record is served only on an equal recipe-2 key;
   *  its stored key is returned so a fork copy carries it verbatim. */
  /** ADR 1151 — a storage outage while READING the replay source is not "no matching
   *  record": refuse with `ai_replay_lookup_failed`, exactly as viaReplayLane does
   *  (#6156). Only the reads are wrapped, so nativeReplayInvalid's own refusals and the
   *  best-effort fork copy below keep their behaviour. */
  const readSource = async <T>(read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (err) {
      log.warn('native replay invocation-log read failed; refusing unrecorded dispatch', { runId: scope.runId, nodeId: scope.nodeId, err: err instanceof Error ? err.message : String(err) });
      throw replayInvocationSourceMissing(scope, 'ai_replay_lookup_failed');
    }
  };
  const sourceKeyMatches = async (key: InvocationRecordKey): Promise<{ ok: boolean; stored: string | null }> => {
    const stored = await readSource(() => logStore!.llmCacheKey(key));
    return { ok: recipe2Matches(stored, llmKey), stored };
  };
  const copyOpts = (stored: string | null) => (stored ? { llmCacheKey: stored } : undefined);
  if (scope.replayInvocationsFromRunId) {
    // ADR 1238 — one line per replay outcome. A served record that is itself a
    // recorded failure rethrows from serveToolsInvocation: served, not refused.
    const replayFields = { runId: scope.runId, nodeId: scope.nodeId, attempt: scope.attempt, ordinal, model: req.model };
    let served = false;
    try {
      if (!logStore) nativeReplayInvalid();
      // ADR 1151 — why a legacy-pinned miss refuses, tracked as viaReplayLane tracks it.
      let missingReason: ReplayInvocationMissingReason = 'ai_replay_record_missing';
      for (const runId of [scope.runId, scope.replayInvocationsFromRunId]) {
        const fromSource = runId !== scope.runId;
        let legacyRaw: unknown = await readSource(() => logStore!.get(keyFor(runId, portableDigest)));
        // ADR 1142 D8 — a source record under a different recipe-2 key is a miss.
        let legacyStoredKey: string | null = null;
        if (fromSource && !absentInvocation(legacyRaw)) {
          const m = await sourceKeyMatches(keyFor(runId, portableDigest));
          legacyStoredKey = m.stored;
          if (!m.ok) { legacyRaw = undefined; missingReason = 'ai_replay_recipe_mismatch'; }
        }
        // Invalid legacy refuses before even reading the locator, including false/0/empty.
        const legacy = absentInvocation(legacyRaw) ? undefined : validateToolsInvocation(legacyRaw, scope.tenantId);
        const locatorRaw = await readSource(() => logStore!.get(keyFor(runId, locatorKey)));
        if (legacy) {
          if (owner.replayMode === 'native' || !absentInvocation(locatorRaw)) nativeReplayInvalid();
          owner.replayMode = 'legacy'; owner.session.pinLegacy();
          if (fromSource) await logStore.put(keyFor(scope.runId, portableDigest), legacy, copyOpts(legacyStoredKey)).catch(() => undefined);
          served = true;
          log.info('native_replay_served', { ...replayFields, source: fromSource ? 'source_run' : 'this_run', format: 'legacy' });
          return serveToolsInvocation(scope, legacy);
        }
        if (absentInvocation(locatorRaw)) continue;
        const locator = decodeNativeLocator(locatorRaw, scope, req, runId, ordinal, portableDigest);
        // Root0687 supersedes0684: even valid native-only metadata is an
        // incompatible format once legacy-pinned. Live recording would create
        // paired formats at the same identity. Refuse BEFORE reading/calling/writing.
        if (owner.replayMode === 'legacy') nativeReplayInvalid();
        const canonicalRaw = await readSource(() => logStore!.get(keyFor(runId, locator.canonicalProviderKey)));
        if (absentInvocation(canonicalRaw)) nativeReplayInvalid();
        let canonicalStoredKey: string | null = null;
        if (fromSource) {
          const m = await sourceKeyMatches(keyFor(runId, locator.canonicalProviderKey));
          if (!m.ok) nativeReplayInvalid(); // ADR 1142 D8: a recipe-mismatched source is no authority
          canonicalStoredKey = m.stored;
        }
        const canonical = validateToolsInvocation(canonicalRaw, scope.tenantId);
        if (invocationRecordHash(canonical) !== locator.canonicalRecordSHA256 || (decodeFailureEnvelope(canonical) ? 'failure' : 'result') !== locator.recordOutcome) nativeReplayInvalid();
        owner.replayMode = 'native'; owner.session.pinLegacy(); // replay must never capture opaque state
        if (fromSource) {
          const ownCanonical = keyFor(scope.runId, locator.canonicalProviderKey);
          try {
            await logStore.put(ownCanonical, canonical, copyOpts(canonicalStoredKey));
            const copied = await logStore.get(ownCanonical);
            if (!absentInvocation(copied) && invocationRecordHash(copied) === locator.canonicalRecordSHA256) {
              await logStore.put(keyFor(scope.runId, locatorKey), { ...locator, runId: scope.runId });
            }
          } catch { /* live/served result is not replaced by a best-effort fork copy failure */ }
        }
        served = true;
        log.info('native_replay_served', { ...replayFields, source: fromSource ? 'source_run' : 'this_run', format: 'native' });
        return serveToolsInvocation(scope, canonical);
      }
      // ADR 1002 — a replay miss is never authority to call a provider, whichever
      // format the conversation is pinned to: a native-first miss is an invalid native
      // record, and a legacy-pinned miss is a missing source, exactly as viaReplayLane.
      if (owner.replayMode === 'legacy') throw replayInvocationSourceMissing(scope, missingReason);
      nativeReplayInvalid();
    } catch (err) {
      if (!served) {
        const details = err instanceof AiProviderError ? err.details : undefined;
        const reason = typeof details?.replay === 'string' ? details.replay : typeof details?.reason === 'string' ? details.reason : err instanceof AiProviderError ? err.code : 'unknown';
        log.warn('native_replay_refused', { ...replayFields, refusal: reason });
      }
      throw err;
    }
  }
  const contents = owner.session.prepare(toChatMessages(req), canonicalJson([scope.tenantId, scope.runId, scope.nodeId, scope.attempt, req.provider, req.model, sha256Hex(cleartext), req.credentialRef ?? null]));
  const canonicalProviderKey = semanticRequestDigestV2({
    provider: req.provider, model: req.model, messages: toChatMessages(req),
    tools: req.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema })),
    ...(req.maxTokens != null ? { maxOutputTokens: req.maxTokens } : {}),
    providerOptions: { ...(req.webSearch ? { 'vendor.google.webSearch': true } : {}), 'vendor.google.nativeProtocol': 'generate-content-v1', 'vendor.google.nativeContentsDigest': googleNativeContentsDigest(contents) },
  });
  const canonicalKey = keyFor(scope.runId, canonicalProviderKey);
  // ADR 1238 D2 — step lines for the live native round, ids and counts only. About
  // a dozen invocation-log reads and writes sit around the provider call, none
  // under the provider timeout; these lines show which step a stalled round is in.
  const stepFields = { runId: scope.runId, nodeId: scope.nodeId, attempt: scope.attempt, ordinal, model: req.model };
  const startedAt = Date.now();
  const record = async (value: Record<string, unknown>, outcome: 'result' | 'failure'): Promise<void> => {
    if (!logStore) return;
    if (skipRecordForAbandonedTurn(scope, 'native_round_record_skipped_abandoned', { ordinal, model: req.model, outcome })) return;
    const recordStart = Date.now();
    try {
      const scrubbed = stripSecretsFromPersisted(value);
      await logStore.put(canonicalKey, scrubbed, llmOpts);
      const saved = await logStore.get(canonicalKey);
      const hash = invocationRecordHash(scrubbed);
      if (absentInvocation(saved) || invocationRecordHash(saved) !== hash) return;
      // ADR 1238 — the deadline may have fired during the writes above. A record
      // without its locator is never served by native replay, so stop here.
      if (skipRecordForAbandonedTurn(scope, 'native_round_record_skipped_abandoned', { ordinal, model: req.model, outcome, step: 'locator' })) return;
      const locator: NativeLocator = { kind: NATIVE_LOCATOR_KIND, version: 1, tenantId: scope.tenantId, runId: scope.runId, nodeId: scope.nodeId, attempt: scope.attempt, logicalOrdinal: ordinal, provider: 'google', model: req.model, nativeProtocol: 'generate-content-v1', portableRequestDigest: portableDigest, canonicalProviderKey, canonicalRecordSHA256: hash, recordOutcome: outcome };
      await logStore.put(keyFor(scope.runId, locatorKey), locator);
      log.info('native_round_recorded', { ...stepFields, outcome, recordMs: Date.now() - recordStart });
    } catch (err) {
      // best-effort, never mask the completed live result/error — but say so.
      log.warn('native_round_record_failed', { ...stepFields, outcome, recordMs: Date.now() - recordStart, errorName: err instanceof Error ? err.name : 'unknown' });
    }
  };
  owner.session.discardModel(); // existing outer retry must not retain a failed attempt's staged content
  log.info('native_round_started', stepFields);
  try {
    const out = await dispatchByokTools(scope, req, cleartext, sentTools, { contents, capture: (content) => nativeContinuationGuard(() => owner.session.capture(content)) });
    log.info('native_round_dispatched', { ...stepFields, durationMs: Date.now() - startedAt });
    await record({ ...out.result, ...(out.usage ? { providerUsage: out.usage } : {}), tenantId: scope.tenantId }, 'result');
    return out.result;
  } catch (err) {
    owner.session.discardModel();
    log.warn('native_round_failed', {
      ...stepFields, durationMs: Date.now() - startedAt,
      errorName: err instanceof Error ? err.name : 'unknown',
      ...(err instanceof AiProviderError ? { code: err.code } : {}),
    });
    const failure = failureEnvelopeFor(err);
    if (failure) await record({ ...failure, tenantId: scope.tenantId }, 'failure');
    throw err;
  }
}

/** The live BYOK tools round behind `callAIWithTools`. */
async function dispatchByokTools(scope: AdapterScope, req: AiToolCallRequest, credentialCleartext: string, sentTools: SentTools, native?: GoogleNativeRoundContext): Promise<{ result: AiToolCallResult; usage?: ProviderUsagePayload }> {
  // ADR 1012 — the provider runs this search; a replay miss must not reach it.
  if (req.webSearch) assertEffectAllowed('network-egress', `native-web-search ${req.provider}`);
  const result = await wrapInSpan(scope, req.provider, req.model, async () => {
    const dispatchRound = native
      ? (request: ToolsRoundRequest) => dispatchGoogleToolsRound(request, native)
      : toolsRoundDispatcher(req.provider);
    return mapDispatchErrors(req.provider, () =>
      runWithTimeout(scope, req, (signal) =>
        dispatchRound({
          model: req.model,
          apiKey: credentialCleartext,
          messages: toChatMessages(req),
          ...(req.maxTokens != null ? { maxTokens: req.maxTokens } : {}),
          // ADR 0148 A3 — tool-surface diet: strip non-functional schema
          // annotations before the catalog reaches the model (gated; off ⇒
          // unchanged). Sibling site: host/conversationToolLoop.ts (managed chat).
          // ADR 1003 D4 — through the one funnel that also reports what it did.
          // ADR 1142 D3 — computed by the caller, once, and hashed as sent.
          tools: sentTools,
          ...(req.webSearch ? { webSearch: true } : {}),
          // ADR 1003 D3 — dispatcher hint, outside `toolsRoundDigest`'s preimage.
          ...(req.cacheConversation ? { cacheConversation: true } : {}),
          // CEC-2 / RFC 0116 §43 — namespace the Anthropic prompt cache by
          // (tenant, cachePrefixId) so a shared-key deployment can't serve one
          // tenant's cached prefix to another (the dispatcher applies the marker
          // only when caching is on; harmless otherwise).
          cachePrefixScope: { tenant: scope.tenantId, cachePrefixId: derivePrefixCacheId(req) },
          signal,
        }),
      ),
    );
  });

  if (result.inputTokens != null || result.outputTokens != null) {
    emitCost({
      provider: req.provider,
      model: req.model,
      promptTokens: result.inputTokens,
      completionTokens: result.outputTokens,
    });
  }

  // RFC 0026 — emit `provider.usage` after the tool-calling round so
  // billing reconciliation captures per-call records inside multi-turn
  // tool flows. The pack orchestrates subsequent rounds; each round
  // re-enters this function and emits its own event.
  const usage = await emitProviderUsage(scope, req.provider, req.model, result.inputTokens, result.outputTokens, (result.cachedReadTokens ?? 0) > 0, result.cachedReadTokens, result.cacheWriteTokens);

  const aiResult: AiToolCallResult = {
    content: result.text,
    toolCalls: result.toolUses,
    ...(result.citations && result.citations.length > 0 ? { citations: result.citations } : {}),
    usage: {
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
    },
    finishReason: normalizeFinishReason(result.finishReason),
  };
  return { result: aiResult, ...(usage ? { usage } : {}) };
}

async function callAIManaged(scope: AdapterScope, req: AiCallRequest): Promise<AiCallResult> {
  if (req.responseSchema || req.embeddingMode) {
    throw new AiProviderError(
      'host_capability_missing',
      'Managed provider supports plain chat only (no structured-output / embedding mode in this sample).',
      { capability: 'managed_provider.modes' },
    );
  }
  const credentialRefHashed = sha256Hex(req.credentialRef!);
  // ADR 1002 — recorded, and served on the replay lane, like a BYOK call.
  const served = await viaReplayLane(scope, plainRequestDigest(req), decodeAiCallResult, () => dispatchManagedPlain(scope, req),
    { provider: req.provider, model: req.model, messages: toChatMessages(req), sent: sentSampling(req.provider, req) });
  return { ...served, credentialRefHashed };
}

/** Managed-pipeline errors as canonical aiProviders codes, so existing callers don't
 *  need a second vocabulary. */
function managedAsAiProviderError(err: ManagedProviderError): AiProviderError {
  const code: AiProviderErrorCode =
    err.code === 'sign_in_required' ? 'byok_required'
      : err.code === 'daily_limit_reached' || err.status === 429 ? 'provider_rate_limited'
      // Both are fatal to `classifyProviderRefusal`: the same call gets the same answer.
      : err.code === 'managed_request_refused' ? 'invalid_request'
      : err.code === 'managed_not_offered' ? 'model_not_supported'
      : err.reason === 'timeout' ? 'provider_timed_out'
      : 'provider_unavailable';
  return new AiProviderError(code, err.message, {
    managedCode: err.code,
    ...(err.status !== undefined ? { status: err.status } : {}),
    ...(err.reason !== undefined ? { reason: err.reason } : {}),
  });
}

/** The live managed plain completion behind `callAIManaged`. */
async function dispatchManagedPlain(scope: AdapterScope, req: AiCallRequest): Promise<{ result: AiCallResult; usage?: ProviderUsagePayload }> {
  const userFacingProvider = managedProviderIdFromRef(req.credentialRef!);
  try {
    const managed = await dispatchManagedChat({
      userFacingProvider,
      tenantId: scope.tenantId,
      // ADR 0821 D4 — attributed from the run's starter block (scheduled agent
      // chats, heartbeat, channels, schedules, else `workflows`).
      runId: scope.runId,
      // ADR 0721 — the managed TOOLS round below already does exactly this; the
      // plain-completion round did not, so every workflow LLM node on managed
      // charged the pooled tenant bucket.
      ...(scope.actingUserId ? { actingSubject: scope.actingUserId } : {}),
      messages: toChatMessages(req),
      ...(req.maxTokens != null ? { maxTokens: req.maxTokens } : {}),
    });
    if (managed.usage?.inputTokens != null || managed.usage?.outputTokens != null) {
      emitCost({
        provider: managed.provider,
        model: managed.model,
        promptTokens: managed.usage.inputTokens,
        completionTokens: managed.usage.outputTokens,
      });
    }

    // RFC 0026 — managed-provider calls emit the same event shape so
    // tenants can reconcile against their server-held-key spend.
    const usage = await emitProviderUsage(scope, managed.provider, managed.model, managed.usage?.inputTokens, managed.usage?.outputTokens);

    const result: AiCallResult = {
      content: managed.completion,
      ...(managed.usage ? { usage: managed.usage } : {}),
      finishReason: normalizeFinishReason(managed.finishReason),
      model: managed.model,
    };
    return { result, ...(usage ? { usage } : {}) };
  } catch (err) {
    if (err instanceof ManagedProviderError) {
      throw managedAsAiProviderError(err);
    }
    throw err;
  }
}

/** One managed (free-tier) tool-calling round for workflow runs: the same daily
 *  caps, server-held key and provider hiding as the chat loop's managed rounds
 *  (`dispatchManagedToolsRound`). The acting participant rides through so a shared
 *  workspace meters per subject (ADR 0693). Errors map to the canonical codes the
 *  managed chat path uses. */
async function callAIWithToolsManaged(scope: AdapterScope, req: AiToolCallRequest): Promise<AiToolCallResult> {
  const credentialRefHashed = sha256Hex(req.credentialRef!);
  // ADR 1002 — recorded, and served on the replay lane, like the BYOK round.
  const sentTools = sentToolsFor(scope, req);
  const served = await viaReplayLane(scope, toolsRoundDigest(req), decodeAiToolCallResult, () => dispatchManagedTools(scope, req, sentTools),
    { provider: req.provider, model: req.model, messages: toChatMessages(req), tools: sentTools, sent: sentSampling(req.provider, req) });
  return { ...served, credentialRefHashed };
}

/** The live managed tools round behind `callAIWithToolsManaged`. */
async function dispatchManagedTools(scope: AdapterScope, req: AiToolCallRequest, sentTools: SentTools): Promise<{ result: AiToolCallResult; usage?: ProviderUsagePayload }> {
  // ADR 1012 — see `dispatchByokTools`.
  if (req.webSearch) assertEffectAllowed('network-egress', `native-web-search ${req.provider}`);
  const userFacingProvider = managedProviderIdFromRef(req.credentialRef!);
  try {
    const round = await dispatchManagedToolsRound({
      userFacingProvider,
      tenantId: scope.tenantId,
      runId: scope.runId, // ADR 0821 D4 — see callAIManaged
      ...(scope.actingUserId ? { actingSubject: scope.actingUserId } : {}),
      messages: toChatMessages(req),
      // ADR 0148 A3, same diet as the BYOK round (ADR 1003 D4 funnel), computed
      // once by the caller and hashed as sent (ADR 1142 D3).
      tools: sentTools,
      ...(req.maxTokens != null ? { maxTokens: req.maxTokens } : {}),
      ...(req.cacheConversation ? { cacheConversation: true } : {}),
    });
    const usage = await emitProviderUsage(scope, userFacingProvider, userFacingProvider, round.inputTokens, round.outputTokens, (round.cachedReadTokens ?? 0) > 0, round.cachedReadTokens);
    const result: AiToolCallResult = {
      ...toolRoundResult(round),
      usage: { inputTokens: round.inputTokens, outputTokens: round.outputTokens },
      model: userFacingProvider,
    };
    return { result, ...(usage ? { usage } : {}) };
  } catch (err) {
    if (err instanceof ManagedProviderError) {
      throw managedAsAiProviderError(err);
    }
    throw err;
  }
}

// ── Speech synthesis (RFC 0105) ───────────────────────────────────

/** Generous host-side char cap. RFC 0105 advertises NO normative char
 *  cap; this is an abuse backstop, not a wire constraint. Exceeding it
 *  fails with `content_too_long`. */
const MAX_SPEECH_CHARS = 50_000;

/** Providers with a wired speech-synthesis dispatch path. MiniMax T2A is the
 *  MANAGED provider (server-held key); OpenAI (`/audio/speech`) + Google Gemini
 *  TTS (`generateContent` AUDIO) are BYOK (the caller's own key — this host has no
 *  managed key for them). Anthropic is deliberately absent — Claude has NO speech-
 *  synthesis API, so advertising it would be a dishonest wire claim. `mock` is a
 *  conformance-only deterministic path (no network/credential) the speech seam
 *  selects under OPENWOP_TEST_SEAM_ENABLED so the speech-synthesis-roundtrip
 *  scenario runs non-vacuously in the `memory://` harness. */
/** ADR 1212 A3 — derived from the ONE descriptor list (`providers/speechProviders.ts`). */
const SPEECH_PROVIDERS: readonly string[] = SPEECH_PROVIDER_IDS;

/** Providers whose speech path has a MANAGED server-held key on this host. Only
 *  MiniMax is managed; OpenAI/Google speech is BYOK-only (a managed request without
 *  a BYOK credential fails honestly rather than mis-routing to the MiniMax key). */
const MANAGED_SPEECH_PROVIDERS: readonly string[] = MANAGED_SPEECH_PROVIDER_IDS;

/** A tiny deterministic synthetic audio payload (an MP3/ID3 header is enough —
 *  the conformance scenario asserts the result SHAPE, not decodable audio). */
const MOCK_SPEECH_AUDIO_B64 = 'SUQzBAAAAAAAF1RTU0UAAAANAAADTGF2ZjU4Ljc2LjEwMA==';

/**
 * RFC 0105 — synthesize one speaker turn (text-to-speech). Validates the
 * request, resolves the credential (managed MiniMax by default, BYOK +
 * policy for an explicit provider), dispatches to MiniMax T2A, stores the
 * returned audio as a tenant-scoped media asset, and returns an
 * `audio.url` result. The cleartext key never crosses the return boundary.
 */
// ── ADR 0115 — text-to-image generation ─────────────────────────────────────
const IMAGE_PROVIDERS = ['openai', 'google', 'replicate', 'mock'] as const; // ADR 0401 P2
const MANAGED_IMAGE_PROVIDERS: string[] = []; // no managed image key on this host (BYOK-only) until a provider is configured
const MAX_IMAGE_PROMPT_CHARS = 4_000;
const MAX_IMAGES_PER_CALL = 4;
/** ADR 0115 §honesty — advertise `imageGeneration:{supported:true}` ONLY when the
 *  operator has opted in (a real provider is configured). Default false →
 *  production-honest (the mock alone is test-seam-only). Mirrors the compat
 *  provider's `OPENWOP_COMPAT_PROVIDER_ENABLED` honest-flip. */
export function imageGenerationAdvertised(): boolean {
  return process.env.OPENWOP_IMAGE_PROVIDER_ENABLED === 'true';
}

// ── ADR 0411 — text-to-video generation ─────────────────────────────────────
const VIDEO_PROVIDERS = ['replicate', 'mock'] as const; // P1: Replicate (hosts Veo 3 + many); native Veo = P2
/** The video providers with a REAL dispatch on this host (never the test-seam mock). */
export const REAL_VIDEO_PROVIDERS: readonly string[] = ['replicate'];
const MAX_VIDEO_PROMPT_CHARS = 4_000;
/** ADR 0411 (implementation note 2026-12-19) — advertise the v2
 *  `aiProviders.videoGeneration` facet ONLY when the operator has configured a
 *  video provider (`OPENWOP_VIDEO_PROVIDER_ENABLED=true`, exactly `'true'`).
 *  Default false → production-honest. Video is BYOK-only on this host (no
 *  managed video key), so the dispatch path existing is not a claim: the mock
 *  is test-seam only, and a BYOK-capable host that has not opted in still says
 *  nothing. Mirrors `imageGenerationAdvertised()`. */
export function videoGenerationAdvertised(): boolean {
  return process.env.OPENWOP_VIDEO_PROVIDER_ENABLED === 'true';
}
/** ADR 0411 §P3 (grade-code VID-2) — bound concurrent video dispatches per instance
 *  so their in-memory buffers (binary + base64 + the store copy) can't OOM a small
 *  Cloud Run instance: peak RSS ≈ `slots × per-job`, PREDICTABLE instead of
 *  unbounded-by-traffic. `OPENWOP_VIDEO_MAX_CONCURRENT` tunes it to the instance
 *  size; `0` opts a large host out (unbounded). Video is slow + budget-capped, so
 *  a small default that queues excess is the right pre-deploy posture. */
const VIDEO_MAX_CONCURRENT = ((): number => {
  const v = Number(process.env.OPENWOP_VIDEO_MAX_CONCURRENT ?? '3');
  return Number.isFinite(v) ? v : 3;
})();
const videoDispatchSlots = createSemaphore(VIDEO_MAX_CONCURRENT);
/** A 1-frame black mp4 (ftyp+moov+mdat), ~ minimal valid — the deterministic
 *  test seam (no network/credential). Base64 of a tiny valid mp4. */
const MOCK_MP4_B64 = 'AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAAAhmcmVlAAAAKW1kYXQAAAAAAAAAIQ==';


/** RFC 0121 §B.9 / §C — whether the operator has explicitly accepted the
 *  AT-OWN-RISK subscription un-park (ADR 0180). The steward issued an
 *  AT-OWN-RISK WAIVER (a RISK waiver, NOT a ToS clearance): a host MAY advertise
 *  the acquisition-bearing surface at the operator's/end-user's own risk. This
 *  off-by-default flag ENCODES the operator's explicit risk acceptance —
 *  `OPENWOP_SUBSCRIPTION_AT_OWN_RISK=true`. The PUBLIC DEMO leaves it UNSET, so
 *  discovery stays DARK (no `subscription` advertised). It is the second gate
 *  alongside `OPENWOP_SUBSCRIPTION_PROVIDERS`: a provider is subscription-enabled
 *  only when BOTH the at-own-risk flag is on AND it is in that list. The host
 *  ships NO provider-private-API integration — the operator supplies the dispatch
 *  endpoint (mechanism-only; see byok/subscriptionCredential.ts). */
function subscriptionAcquisitionConfigured(): boolean {
  return process.env.OPENWOP_SUBSCRIPTION_AT_OWN_RISK === 'true';
}

/** RFC 0121 §B.9 / §C — the providers with a CONFIGURED subscription mechanism.
 *  DARK (`[]`) by default (honest-off, the ADR 0121/selfHosted precedent): the
 *  advertisement requires BOTH an operator opt-in list
 *  (`OPENWOP_SUBSCRIPTION_PROVIDERS`, unset by default) AND the operator's
 *  explicit at-own-risk acceptance (`subscriptionAcquisitionConfigured()`, off by
 *  default per ADR 0180). Lit up ONLY when the operator sets both — the public
 *  demo sets neither, so `subscription` stays DARK there. */
export function subscriptionEnabledProviders(): string[] {
  const list = (process.env.OPENWOP_SUBSCRIPTION_PROVIDERS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    // ADR 0756 — a provider whose current terms PROHIBIT third-party routing
    // through its consumer plans can never ride the at-own-risk path, whatever
    // the operator lists. And a CLEARED provider (ADR 0757) has its own path and
    // must never fall back to paste-and-consent.
    .filter((s) => !isSubscriptionProhibitedProvider(s) && !CLEARED_SUBSCRIPTION_PROVIDERS.has(s));
  if (list.length === 0) return [];
  if (!subscriptionAcquisitionConfigured()) return []; // no lawful mechanism → dark
  return list;
}


/** ADR 0182 Phase 1 — the providers actually ADVERTISED with `subscription`.
 *  Starts from the ADR 0180 operator-gated `subscriptionEnabledProviders()` and,
 *  ONLY when the operator opts in via `OPENWOP_SUBSCRIPTION_REQUIRE_LOGIN`,
 *  additionally narrows it to providers with a detected local vendor-CLI login
 *  (read-only detection; no spawn). Default (flag off) ⇒ identical to
 *  `subscriptionEnabledProviders()`, so the ADR 0180 advertisement contract and
 *  its deterministic discovery tests are unchanged. Discovery emits from THIS,
 *  never the bind/rail path (which keeps the full operator-gated set). */
export function subscriptionAdvertisedProviders(): string[] {
  const enabled = subscriptionEnabledProviders();
  const atOwnRisk = enabled.length === 0 || !subscriptionRequireDetectedLogin()
    ? enabled
    : enabled.filter((p) => subscriptionLoginDetected(p));
  // ADR 0757 — the CLEARED provider joins the advertised set on its OWN gate
  // (OAuth client + loopback sidecar configured), independent of ADR 0180's flags.
  return copilotSubscriptionConfigured() ? [...atOwnRisk, COPILOT_PROVIDER_ID] : atOwnRisk;
}

/** ADR 0757 — subscription-only providers this host advertises in
 *  `aiProviders.supported` (RFC 0067: `authModes` keys and `byok` MUST appear in
 *  `supported`). Empty unless Copilot is configured. */
export function advertisedSubscriptionOnlyProviders(): string[] {
  return copilotSubscriptionConfigured() ? [COPILOT_PROVIDER_ID] : [];
}

/** RFC 0121 §B.7 — build `aiProviders.authModes` + the (force-included) `byok`
 *  list. Every BYOK provider advertises its real `apiKey` mode; a provider in
 *  `subscriptionProviders` ALSO advertises `subscription` AND is force-included in
 *  `byok` (the §B.7 invariant: a subscription provider is a BYOK path). By default
 *  `subscriptionProviders` is `[]` (honest-off), so no provider ever advertises
 *  `subscription`. Pure — the discovery emission and its unit test share it. */
/** ADR 0712 — the providers this host advertises as `aiProviders.byok`. The
 *  discovery document and the run-create `ai.credentialRef` check both read
 *  this, so the refusal can never disagree with the advertisement. */
export function advertisedByokProviders(): string[] {
  return advertisedProviderAuthModes().byok;
}

/** Single source for the per-provider auth modes and run admission. The BYOK list
 *  is the catalog's user-selectable providers (`!managed && !hidden`, the predicate
 *  the SPA's Keys page uses), so a hidden provider such as MiniMax, which backs the
 *  free tier, is never given an `apiKey` mode or admitted as a user's own run key
 *  (ADR 0990 D6, which corrects ADR 0759). It stays in discovery's `providers[]`
 *  (`routes/discovery.ts`), which names what the host dispatches to (RFC 0105). */
export function advertisedProviderAuthModes(): { byok: string[]; authModes: Record<string, string[]> } {
  return buildProviderAuthModes(listSelectableProviderIds(), subscriptionAdvertisedProviders());
}

export function buildProviderAuthModes(
  byok: readonly string[],
  subscriptionProviders: readonly string[],
): { byok: string[]; authModes: Record<string, string[]> } {
  const subs = new Set(subscriptionProviders);
  const byokSet = new Set(byok);
  // §B.7 force-include: a subscription provider MUST also appear in byok.
  for (const p of subs) byokSet.add(p);
  const authModes: Record<string, string[]> = {};
  for (const p of byokSet) {
    // ADR 0757 — a CLEARED provider is subscription-ONLY: its credential comes
    // from the OAuth connect flow, never a pasted key (least scope).
    authModes[p] = CLEARED_SUBSCRIPTION_PROVIDERS.has(p)
      ? ['subscription']
      : subs.has(p) ? ['apiKey', 'subscription'] : ['apiKey'];
  }
  return { byok: [...byokSet], authModes };
}

// 1×1 transparent PNG — the deterministic test-seam asset (no network/credential).
const MOCK_IMAGE_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMEAQDWUFLAAAAAAElFTkSuQmCC';

async function callImageGenerator(
  scope: AdapterScope,
  req: ImageGenerationRequest,
): Promise<ImageGenerationResult> {
  const startedAt = Date.now();
  if (typeof req.prompt !== 'string' || req.prompt.trim().length === 0) {
    throw new AiProviderError('invalid_request', 'Image generation requires a non-empty `prompt`.', { field: 'prompt' });
  }
  if (req.prompt.length > MAX_IMAGE_PROMPT_CHARS) {
    throw new AiProviderError('content_too_long', `Image prompt exceeds the host cap of ${MAX_IMAGE_PROMPT_CHARS} characters.`, { max: MAX_IMAGE_PROMPT_CHARS, length: req.prompt.length });
  }
  const n = Math.min(Math.max(1, typeof req.n === 'number' ? req.n : 1), MAX_IMAGES_PER_CALL);
  const provider = req.provider ?? 'openai';
  if (!IMAGE_PROVIDERS.includes(provider as (typeof IMAGE_PROVIDERS)[number])) {
    throw new AiProviderError('host_capability_missing', `Image generation not supported for provider "${provider}".`, { provider, capability: 'aiProviders.imageGeneration' });
  }

  // Deterministic mock (test seam only — DEFENSE-IN-DEPTH: a node forwarding
  // provider:'mock' in prod must not fake an advertised capability; in prod it
  // falls through to managed resolution → honest image_generation_unsupported).
  if (provider === 'mock' && mockProviderEnabled()) {
    const images: ImageGenerationResult['images'] = [];
    for (let i = 0; i < n; i++) {
      const stored = await storeMediaAsset(scope.tenantId, { owner: await ownerFromRun(scope.tenantId, scope.runId), contentBase64: MOCK_IMAGE_PNG_B64, contentType: 'image/png', aiOrigin: aiOriginOf(scope, provider, 'mock-image-1', 'generate', { prompt: req.prompt }) });
      images.push({ url: stored.url, mimeType: 'image/png', metadata: { model: 'mock-image-1', provider, ...(req.seed != null ? { seed: req.seed } : {}) } });
    }
    return { images, totalTimeMs: Date.now() - startedAt, usage: { images: n } };
  }

  // Credential resolution. An explicit non-managed credentialRef routes through
  // policy + BYOK (mirroring callAI/TTS). No managed image key exists on this host
  // yet, so a managed request fails honestly rather than mis-routing another key.
  let byokKey: string | null = null;
  if (req.credentialRef && !isManagedCredentialRef(req.credentialRef)) {
    await enforcePolicy(scope, provider, req.model ?? '', req.credentialRef);
    // § Correction (2026-07-17): the BYOK credential now FEEDS the native vendor
    // dispatch below (dispatchImages.ts — the dispatchSpeech sibling). It is
    // resolved host-side and never crosses back into the node.
    byokKey = resolveCredential(scope, provider, req.credentialRef).cleartext;
  } else if (!MANAGED_IMAGE_PROVIDERS.includes(provider)) {
    throw new AiProviderError(
      'host_capability_missing',
      `Image generation for provider "${provider}" requires a BYOK credential on this host (no managed image key is configured).`,
      { provider, capability: 'aiProviders.imageGeneration' },
    );
  }
  // ADR 0115 Phase 3 — the real external-provider dispatch, present ONLY when the
  // operator opted in + wired an endpoint (else honest-off below). The returned
  // base64 is stored host-side as a Media asset; raw bytes never cross the result
  // boundary; the endpoint is §D-private (the adapter scrubs it from any error).
  if (imageProviderConfigured(provider)) {
    // ADR 0115 Phase 5 — per-tenant daily image budget, checked BEFORE the metered
    // provider call (over ⇒ no dispatch, no charge), recorded by images returned.
    const budget = await checkMediaBudget(scope.tenantId, 'images', 1);
    if (budget.exceeded) {
      throw new AiProviderError('provider_rate_limited', `Daily image-generation budget reached (${budget.used}/${budget.cap}).`, { used: budget.used, max: budget.cap });
    }
    // ADR 0115 Phase 6 — the adapter resolves the per-PROVIDER endpoint + key from
    // `provider`, so `openai` and `google` (Imagen) route to their own configured
    // endpoints (or the shared generic one). Inert until the operator configures it.
    // grade-code VID-1 (image sibling): the same ADR 0118 provider-dispatch span.
    // ADR 0821 D3 — the gateway reports whether the OPERATOR's env key served the
    // call (platform-paid) or the tenant's own broker Connection did.
    let imageKeySource: 'platform' | 'tenant' = 'platform';
    const raws = await withLlmSpan(PROVIDER_DISPATCH_SPAN, { provider, model: req.model ?? 'default' }, () => dispatchImageGeneration({
      prompt: req.prompt,
      provider,
      onKeySource: (s) => { imageKeySource = s; },
      // ADR 0244 — the tenant so the adapter can broker-resolve the api_key from a
      // per-tenant Connection (workspace-scoped, KMS), env key as the fallback.
      tenantId: scope.tenantId,
      // ADR 0253 — the run so a broker-resolved call stamps its connection use.
      runId: scope.runId,
      ...(req.model ? { model: req.model } : {}),
      ...(req.size ? { size: req.size } : {}),
      n: Math.min(n, Number.isFinite(budget.remaining) ? budget.remaining : n), // never exceed the remaining budget
    }), 'LLM');
    const images: ImageGenerationResult['images'] = [];
    for (const raw of raws) {
      const stored = await storeMediaAsset(scope.tenantId, { owner: await ownerFromRun(scope.tenantId, scope.runId), contentBase64: raw.base64, contentType: raw.mimeType, aiOrigin: aiOriginOf(scope, provider, req.model, 'generate', { prompt: req.prompt }) });
      images.push({ url: stored.url, mimeType: raw.mimeType, metadata: { provider, ...(req.model ? { model: req.model } : {}), ...(req.seed != null ? { seed: req.seed } : {}) } });
    }
    await recordMediaUsage(scope.tenantId, 'images', images.length);
    if (imageKeySource === 'platform') await meterPlatformUnits({ tenantId: scope.tenantId, unit: 'image', quantity: images.length, runId: scope.runId });
    return { images, totalTimeMs: Date.now() - startedAt, usage: { images: images.length } };
  }

  // ADR 0115 § Correction (2026-07-17) — NATIVE vendor dispatch with the caller's
  // BYOK key (OpenAI Images / Google Imagen), the dispatchSpeech sibling. The
  // operator gateway above keeps precedence when configured (back-compat + the
  // bespoke-shaping escape hatch); this path makes a plain BYOK key work
  // out-of-box, like chat/TTS. Fixed vendor hosts (no operator URL ⇒ no SSRF
  // surface); the same daily budget applies; discovery advertising is UNCHANGED
  // (`imageGenerationAdvertised()` still gates the cross-host wire claim).
  if (byokKey !== null && isNativeImageProvider(provider)) {
    const budget = await checkMediaBudget(scope.tenantId, 'images', 1);
    if (budget.exceeded) {
      throw new AiProviderError('provider_rate_limited', `Daily image-generation budget reached (${budget.used}/${budget.cap}).`, { used: budget.used, max: budget.cap });
    }
    const key = byokKey;
    let raws;
    try {
      // grade-code VID-1 (image sibling): the same ADR 0118 provider-dispatch span.
      raws = await withLlmSpan(PROVIDER_DISPATCH_SPAN, { provider, model: req.model ?? 'default' }, () => runWithTimeout(scope, { provider, model: req.model }, (signal) => dispatchImagesNative(provider, {
        apiKey: key,
        prompt: req.prompt,
        n: Math.min(n, Number.isFinite(budget.remaining) ? budget.remaining : n),
        ...(req.model ? { model: req.model } : {}),
        ...(req.size ? { size: req.size } : {}),
        signal,
      })), 'LLM');
    } catch (err) {
      // grade-code VID-1: log the failure (bounded, no secrets) — parity with video.
      log.warn('image generation failed', { provider, ...(req.model ? { model: req.model } : {}), elapsedMs: Date.now() - startedAt, err: err instanceof Error ? err.message : String(err) });
      if (err instanceof Error && err.name === 'AbortError') {
        throw new AiProviderError('provider_timed_out', 'Image provider call exceeded the configured timeout.', { provider });
      }
      // Map the plain dispatch Error onto the taxonomy WITHOUT echoing the key
      // (the dispatcher never includes it) — status-bearing message retained.
      throw new AiProviderError(err instanceof Error ? imageVendorErrorCode(err.message) : 'provider_unavailable', err instanceof Error ? err.message : 'image dispatch failed', { provider });
    }
    const images: ImageGenerationResult['images'] = [];
    for (const raw of raws) {
      const stored = await storeMediaAsset(scope.tenantId, { owner: await ownerFromRun(scope.tenantId, scope.runId), contentBase64: raw.base64, contentType: raw.mimeType, aiOrigin: aiOriginOf(scope, provider, req.model, 'generate', { prompt: req.prompt }) });
      images.push({ url: stored.url, mimeType: raw.mimeType, metadata: { provider, ...(req.model ? { model: req.model } : {}), ...(req.seed != null ? { seed: req.seed } : {}) } });
    }
    await recordMediaUsage(scope.tenantId, 'images', images.length);
    return { images, totalTimeMs: Date.now() - startedAt, usage: { images: images.length } };
  }

  // Honest-off: no provider wired on this host.
  throw new AiProviderError('host_capability_missing', `Image generation provider "${provider}" is not yet wired on this host.`, { provider });
}

/** Test-seam only: an input image re-rendered onto a transparent 256×256
 *  canvas (contain fit) — the pixels survive, the bytes are new. */
function mockCutoutPng(inputBase64: string, mimeType: string | undefined, backdrop?: string): string {
  const href = `data:${mimeType ?? 'image/png'};base64,${inputBase64}`;
  // Keep the input's own size (a real background removal does), so a mask or
  // a comparison built from it lines up with the source.
  const { w, h } = imageSize(Buffer.from(inputBase64, 'base64')) ?? { w: 256, h: 256 };
  const bg = backdrop ? `<rect width="${w}" height="${h}" fill="${backdrop}"/>` : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${bg}<image x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="xMidYMid meet" href="${href}"/></svg>`;
  return Buffer.from(new Resvg(svg, { font: { loadSystemFonts: false } }).render().asPng()).toString('base64');
}

/** ADR 0945 D4 — the host's own provenance record for bytes this adapter
 *  mints, carried on the scratch asset so whoever promotes it to the library
 *  stamps `grounding` from host truth, not from a node's claim. */
function aiOriginOf(scope: AdapterScope, provider: string, model: string | undefined, op: string, extra: { prompt?: string | undefined; inputBase64?: string | undefined } = {}): MediaAiOrigin {
  return {
    provider, ...(model ? { model } : {}), op, runId: scope.runId, nodeId: scope.nodeId,
    ...(extra.prompt ? { promptHash: createHash('sha256').update(extra.prompt).digest('hex') } : {}),
    ...(extra.inputBase64 ? { inputSha256: createHash('sha256').update(Buffer.from(extra.inputBase64, 'base64')).digest('hex') } : {}),
  };
}

// ── ADR 0401 P3 — the callImageGenerator siblings ───────────────────────────

/** ~34 MB of base64 ≈ 25 MiB of bytes — matches the dispatcher output cap. */
const MAX_IMAGE_INPUT_B64_CHARS = 34_000_000;

/** Shared edit/upscale plumbing: capability matrix → mock seam → BYOK key →
 *  budget → timed native dispatch → Media mint. `op` names the matrix row. */
async function dispatchImageOp(
  scope: AdapterScope,
  args: {
    op: 'edit' | 'inpaint' | 'background-remove' | 'upscale';
    provider: string;
    credentialRef?: string | undefined;
    model?: string | undefined;
    /** ADR 0945 D4 — the prompt + input bytes, hashed onto the minted asset. */
    origin?: { prompt?: string | undefined; inputBase64?: string | undefined; mimeType?: string | undefined };
    run: (apiKey: string, signal: AbortSignal | undefined) => Promise<Array<{ base64: string; mimeType: string }>>;
  },
): Promise<ImageGenerationResult> {
  const startedAt = Date.now();
  const { op, provider } = args;
  if (!IMAGE_PROVIDERS.includes(provider as (typeof IMAGE_PROVIDERS)[number])) {
    throw new AiProviderError('host_capability_missing', `Image ${op} not supported for provider "${provider}".`, { provider, op, capability: 'aiProviders.imageEdit' });
  }
  // The honest capability matrix — an unsupported (provider, op) is a TYPED
  // failure, never a silent fallback to another provider (ADR 0401 §b).
  if (provider !== 'mock' && !IMAGE_OP_SUPPORT[provider]?.has(op)) {
    throw new AiProviderError('host_capability_missing', `Provider "${provider}" does not support image ${op}.`, { provider, op, capability: 'aiProviders.imageEdit' });
  }
  if (provider === 'mock' && mockProviderEnabled()) {
    // ADR 0945 P1 — the mock background removal returns the INPUT's pixels
    // (re-encoded, so new bytes), not a constant: a constant transparent pixel
    // made every mock cut-out an empty silhouette, which no fidelity check can
    // pass. Deterministic; test seam only.
    // ADR 0945 P2 — a mock inpaint "repaints the surroundings" (a flat backdrop
    // behind the input) and leaves the product's pixels alone, so edit-mode
    // fidelity can pass in CI.
    const input = args.origin?.inputBase64;
    const mockOut = input && op === 'background-remove' ? mockCutoutPng(input, args.origin?.mimeType)
      : input && op === 'inpaint' ? mockCutoutPng(input, args.origin?.mimeType, '#9e9e9e')
        : MOCK_IMAGE_PNG_B64;
    const stored = await storeMediaAsset(scope.tenantId, { owner: await ownerFromRun(scope.tenantId, scope.runId), contentBase64: mockOut, contentType: 'image/png', aiOrigin: aiOriginOf(scope, provider, 'mock-image-1', op, args.origin) });
    return { images: [{ url: stored.url, mimeType: 'image/png', metadata: { model: 'mock-image-1', provider } }], totalTimeMs: Date.now() - startedAt, usage: { images: 1 } };
  }
  let byokKey: string | null = null;
  if (args.credentialRef && !isManagedCredentialRef(args.credentialRef)) {
    await enforcePolicy(scope, provider, args.model ?? '', args.credentialRef);
    byokKey = resolveCredential(scope, provider, args.credentialRef).cleartext;
  }
  if (byokKey === null) {
    throw new AiProviderError('host_capability_missing', `Image ${op} for provider "${provider}" requires a BYOK credential on this host.`, { provider, op, capability: 'aiProviders.imageEdit' });
  }
  const budget = await checkMediaBudget(scope.tenantId, 'images', 1);
  if (budget.exceeded) {
    throw new AiProviderError('provider_rate_limited', `Daily image-generation budget reached (${budget.used}/${budget.cap}).`, { used: budget.used, max: budget.cap });
  }
  const key = byokKey;
  let raws;
  try {
    raws = await runWithTimeout(scope, { provider, model: args.model }, (signal) => args.run(key, signal));
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new AiProviderError('provider_timed_out', `Image ${op} call exceeded the configured timeout.`, { provider, op });
    }
    throw new AiProviderError(err instanceof Error ? imageVendorErrorCode(err.message) : 'provider_unavailable', err instanceof Error ? err.message : `image ${op} dispatch failed`, { provider, op });
  }
  const images: ImageGenerationResult['images'] = [];
  for (const raw of raws) {
    const stored = await storeMediaAsset(scope.tenantId, { owner: await ownerFromRun(scope.tenantId, scope.runId), contentBase64: raw.base64, contentType: raw.mimeType, aiOrigin: aiOriginOf(scope, provider, args.model, op, args.origin) });
    images.push({ url: stored.url, mimeType: raw.mimeType, metadata: { provider, ...(args.model ? { model: args.model } : {}) } });
  }
  await recordMediaUsage(scope.tenantId, 'images', images.length);
  return { images, totalTimeMs: Date.now() - startedAt, usage: { images: images.length } };
}

/**
 * A native image dispatcher throws `<vendor>_<op>_<status>: <snippet>`. A vendor
 * REFUSAL of the request (400/404/422) is not an outage: it is the model or a field
 * the vendor will not take, and reads as that (e.g. a retired default model:
 * "The model 'gpt-image-1' does not exist"). 429 is a rate limit. Everything else
 * (auth, 5xx, a network fault) stays `provider_unavailable`, as before.
 */
export function imageVendorErrorCode(message: string): AiProviderErrorCode {
  const status = Number(/_(\d{3}):/.exec(message)?.[1]);
  if (status === 429) return 'provider_rate_limited';
  if (status === 400 || status === 404 || status === 422) {
    return /\bmodel\b[\s\S]{0,160}?\b(does not exist|not found|not supported|is unavailable|unknown|invalid)\b/i.test(message) ? 'model_not_supported' : 'invalid_request';
  }
  return 'provider_unavailable';
}

async function callImageEditor(scope: AdapterScope, req: ImageEditRequest): Promise<ImageGenerationResult> {
  if (typeof req.imageBase64 !== 'string' || req.imageBase64.length === 0) {
    throw new AiProviderError('invalid_request', 'Image editing requires `imageBase64`.', { field: 'imageBase64' });
  }
  if (req.imageBase64.length > MAX_IMAGE_INPUT_B64_CHARS) {
    throw new AiProviderError('content_too_long', 'Input image exceeds the 25 MiB cap.', { field: 'imageBase64' });
  }
  const op = req.op;
  if (op !== 'edit' && op !== 'inpaint' && op !== 'background-remove') {
    throw new AiProviderError('invalid_request', '`op` must be edit | inpaint | background-remove.', { field: 'op' });
  }
  if (op !== 'background-remove' && (typeof req.prompt !== 'string' || req.prompt.trim().length === 0)) {
    throw new AiProviderError('invalid_request', `Image ${op} requires a non-empty \`prompt\`.`, { field: 'prompt' });
  }
  if (op === 'inpaint' && (typeof req.maskBase64 !== 'string' || req.maskBase64.length === 0)) {
    throw new AiProviderError('invalid_request', 'Inpainting requires `maskBase64` (white = repaint).', { field: 'maskBase64' });
  }
  const provider = req.provider ?? 'replicate';
  const mimeType = req.mimeType ?? 'image/png';
  return dispatchImageOp(scope, {
    op, provider,
    ...(req.credentialRef ? { credentialRef: req.credentialRef } : {}),
    ...(req.model ? { model: req.model } : {}),
    origin: { prompt: req.prompt, inputBase64: req.imageBase64, mimeType },
    run: (apiKey, signal) => {
      const common = { apiKey, imageBase64: req.imageBase64, mimeType, op, prompt: req.prompt, maskBase64: req.maskBase64, model: req.model, signal };
      return provider === 'openai' ? dispatchImageEditOpenAI(common) : dispatchImageEditReplicate(common);
    },
  });
}

async function callImageUpscaler(scope: AdapterScope, req: ImageUpscaleRequest): Promise<ImageGenerationResult> {
  if (typeof req.imageBase64 !== 'string' || req.imageBase64.length === 0) {
    throw new AiProviderError('invalid_request', 'Upscaling requires `imageBase64`.', { field: 'imageBase64' });
  }
  if (req.imageBase64.length > MAX_IMAGE_INPUT_B64_CHARS) {
    throw new AiProviderError('content_too_long', 'Input image exceeds the 25 MiB cap.', { field: 'imageBase64' });
  }
  if (req.scale !== 2 && req.scale !== 4) {
    throw new AiProviderError('invalid_request', '`scale` must be 2 or 4.', { field: 'scale' });
  }
  const provider = req.provider ?? 'replicate';
  const mimeType = req.mimeType ?? 'image/png';
  return dispatchImageOp(scope, {
    op: 'upscale', provider,
    ...(req.credentialRef ? { credentialRef: req.credentialRef } : {}),
    ...(req.model ? { model: req.model } : {}),
    origin: { inputBase64: req.imageBase64 },
    run: (apiKey, signal) => dispatchImageUpscaleReplicate({ apiKey, imageBase64: req.imageBase64, mimeType, scale: req.scale, model: req.model, signal }),
  });
}

// ── ADR 0411 — the callImageGenerator sibling for VIDEO ─────────────────────

async function callVideoGenerator(
  scope: AdapterScope,
  req: VideoGenerationRequest,
): Promise<VideoGenerationResult> {
  const startedAt = Date.now();
  if (typeof req.prompt !== 'string' || req.prompt.trim().length === 0) {
    throw new AiProviderError('invalid_request', 'Video generation requires a non-empty `prompt`.', { field: 'prompt' });
  }
  if (req.prompt.length > MAX_VIDEO_PROMPT_CHARS) {
    throw new AiProviderError('content_too_long', `Video prompt exceeds the host cap of ${MAX_VIDEO_PROMPT_CHARS} characters.`, { max: MAX_VIDEO_PROMPT_CHARS });
  }
  const provider = req.provider ?? 'replicate';
  if (!VIDEO_PROVIDERS.includes(provider as (typeof VIDEO_PROVIDERS)[number])) {
    throw new AiProviderError('host_capability_missing', `Video generation not supported for provider "${provider}".`, { provider, capability: 'aiProviders.videoGeneration' });
  }
  // ADR 0411 (2026-12-19) — the `core.openwop.ai.video-generate` node schema accepts
  // `seedImageBase64` and its delegate spreads inputs into this request, but no
  // provider on this seam honours a seed image (Replicate's image input name varies
  // per model and is unverified here; image-to-video lives on the creative-video job
  // pipeline, ADR 0945 P4). Dropping it and reporting success would be
  // success-with-the-wrong-output, so a seed image is a typed refusal. Checked
  // before the mock seam so the mock cannot mask it.
  const seedImage: unknown = req.seedImageBase64; // node inputs are untyped at runtime
  if (seedImage !== undefined && seedImage !== null && seedImage !== '') {
    throw new AiProviderError('host_capability_missing', `Image-seeded video generation is not supported by provider "${provider}" on this host; omit \`seedImageBase64\` or use the creative-video image-to-video job.`, { provider, field: 'seedImageBase64', capability: 'aiProviders.videoGeneration' });
  }
  const width = Math.max(1, Math.min(2160, typeof req.width === 'number' ? Math.floor(req.width) : 1080));
  const height = Math.max(1, Math.min(2160, typeof req.height === 'number' ? Math.floor(req.height) : 1920));
  const durationSeconds = Math.max(1, Math.min(30, typeof req.durationSeconds === 'number' ? Math.floor(req.durationSeconds) : 5));

  // Deterministic mock (test seam only — DEFENSE-IN-DEPTH like image-gen).
  if (provider === 'mock' && mockProviderEnabled()) {
    const stored = await storeMediaAsset(scope.tenantId, { owner: await ownerFromRun(scope.tenantId, scope.runId), contentBase64: MOCK_MP4_B64, contentType: 'video/mp4', aiOrigin: aiOriginOf(scope, provider, req.model, 'text-to-video', { prompt: req.prompt }) });
    return { video: { url: stored.url, durationSeconds, width, height, mimeType: 'video/mp4', safetyFiltered: false, metadata: { provider, ...(req.model ? { model: req.model } : {}) } }, totalTimeMs: Date.now() - startedAt, usage: { videos: 1 } };
  }

  // Only 'replicate' has a real dispatch on this host (P1). A non-'replicate'
  // provider that reached here is 'mock' with the test seam OFF (the only other
  // member of VIDEO_PROVIDERS) — reject honestly rather than dispatch nonsense.
  if (provider !== 'replicate') {
    throw new AiProviderError('host_capability_missing', `Video generation for provider "${provider}" is not wired on this host.`, { provider, capability: 'aiProviders.videoGeneration' });
  }

  // BYOK — an explicit non-managed ref feeds the native dispatch (no managed
  // video key on this host). Missing ⇒ honest capability-missing.
  let byokKey: string | null = null;
  if (req.credentialRef && !isManagedCredentialRef(req.credentialRef)) {
    await enforcePolicy(scope, provider, req.model ?? '', req.credentialRef);
    byokKey = resolveCredential(scope, provider, req.credentialRef).cleartext;
  }
  if (byokKey === null) {
    throw new AiProviderError('host_capability_missing', `Video generation for provider "${provider}" requires a BYOK credential on this host.`, { provider, capability: 'aiProviders.videoGeneration' });
  }

  // Budget pre-flight — video is EXPENSIVE; guard before any provider call.
  const budget = await checkMediaBudget(scope.tenantId, 'video', 1);
  // ADR 1051 D3 — a video cap of 0 switches paid video OFF (it no longer means
  // uncapped); that is a capability the host does not offer, not a rate limit.
  if (budget.disabled) {
    throw new AiProviderError('host_capability_missing', 'Paid video generation is switched off for this workspace (its daily video budget is 0).', { capability: 'aiProviders.videoGeneration' });
  }
  if (budget.exceeded) {
    throw new AiProviderError('provider_rate_limited', `Daily video-generation budget reached (${budget.used}/${budget.cap}).`, { used: budget.used, max: budget.cap });
  }

  const key = byokKey;
  const aspectRatio = width >= height ? (width === height ? '1:1' : '16:9') : '9:16';
  // Forwards prompt/negativePrompt/duration/aspectRatio/seed + (ADR 0411 P2)
  // `includeAudio` → Veo `generate_audio`, gated to the audio-capable model
  // family in dispatchVideo (Replicate 422s unknown inputs; BYOK models vary).
  // `brandColors` is a PROMPT-level concern owned by the calling pack (it bakes
  // colors into the prompt text) — there is no Replicate structured input for
  // it, so the host correctly does not forward a separate param.
  // Bound concurrent video buffers per instance (grade-code VID-2) — the dispatch
  // AND the store copy run inside the slot so peak RSS ≈ slots × per-job.
  return await videoDispatchSlots.run(async () => {
  let raw;
  try {
    // Host-hidden async polling under the run timeout (the spec model). Video is
    // slow — the operator's runWithTimeout budget must accommodate 30–120 s.
    // grade-code VID-1: an OTel provider-dispatch span (the ADR 0118 primitive, which
    // drops prompt/credential attrs) — the expensive video call is now visible in
    // traces (provider/model + duration + OK/ERROR). Dollar-cost `emitCost` stays
    // deferred: media providers return no inline cost + there is no per-model media
    // pricing SSoT on this host.
    raw = await withLlmSpan(PROVIDER_DISPATCH_SPAN, { provider, model: req.model ?? 'default' }, () => runWithTimeout(scope, { provider, model: req.model }, (signal) => dispatchVideoReplicate({
      apiKey: key,
      prompt: req.prompt,
      ...(req.model ? { model: req.model } : {}),
      ...(req.negativePrompt ? { negativePrompt: req.negativePrompt } : {}),
      durationSeconds,
      aspectRatio,
      ...(req.seed != null ? { seed: req.seed } : {}),
      ...(req.includeAudio != null ? { generateAudio: req.includeAudio } : {}),
      signal,
    })), 'LLM');
  } catch (err) {
    // grade-code VID-1: a failure previously left ONLY a run-level error — log it
    // (bounded, no secrets: provider/model/elapsed + the provider's own message,
    // the same text already surfaced to the caller) so a provider outage is greppable.
    log.warn('video generation failed', { provider, ...(req.model ? { model: req.model } : {}), elapsedMs: Date.now() - startedAt, err: err instanceof Error ? err.message : String(err) });
    if (err instanceof Error && err.name === 'AbortError') {
      throw new AiProviderError('provider_timed_out', 'Video generation exceeded the configured timeout.', { provider });
    }
    throw new AiProviderError('provider_unavailable', err instanceof Error ? err.message : 'video dispatch failed', { provider });
  }
  const stored = await storeMediaAsset(scope.tenantId, { owner: await ownerFromRun(scope.tenantId, scope.runId), contentBase64: raw.base64, contentType: raw.mimeType, aiOrigin: aiOriginOf(scope, provider, req.model, 'text-to-video', { prompt: req.prompt }) });
  await recordMediaUsage(scope.tenantId, 'video', 1);
  return {
    video: {
      url: stored.url,
      // Requested (clamped) geometry/duration — the model may round these; P1
      // does not demux the mp4 to report the exact rendered values.
      durationSeconds,
      width,
      height,
      mimeType: raw.mimeType,
      fileSizeBytes: raw.sizeBytes,
      ...(req.seed != null ? { seed: req.seed } : {}),
      safetyFiltered: false,
      metadata: { provider, ...(req.model ? { model: req.model } : {}), generationTimeMs: Date.now() - startedAt },
    },
    totalTimeMs: Date.now() - startedAt,
    usage: { videos: 1 },
  };
  });
}

// ── ADR 1212 H1 — the speech effect ledger ─────────────────────────────────
//
// A synchronous TTS call is a paid effect, and none of the four providers takes
// an idempotency key. Before H1 a node retry after a timeout that the provider
// actually completed synthesized, and charged, again. H1 puts every real-run
// speech call behind the Layer-2 invocation claim (ADR 0618) keyed on the
// RFC 0150 §B logical effect identity:
//
//   recorded success      → served from the record; the provider is not called
//   claim won             → dispatch; success is recorded, a provider REFUSAL
//                           (4xx: no audio, nothing charged) releases the claim
//   claim held, no record → `speech_synthesis_failed`, details.reason
//                           `outcome_unknown`; the provider is not called
//
// An unknown outcome (timeout, network error, 5xx, unreadable 2xx) KEEPS the
// claim, so the retry lands in the third row. The claim is never taken over
// (`staleAfterMs` = forever): a stale claim with no record is exactly the
// "dispatched, outcome never seen" case the rule exists for. A person resolves
// it; nothing automatic re-sends it.
//
// A recorded success whose audio has EXPIRED from Media (1 h default, e.g. a HITL
// resume a day later) is a known outcome, so synthesizing again is a deliberate
// new call. It gets its own RE-ISSUE identity, derived from the expired record
// itself (`<providerKey>:reissue:<assetExpiresAt>`), so every resumer that read
// that record contends on the same claim and exactly one dispatches. The old
// claim is never released: the release is an unconditional delete, so a resumer
// that released it could delete a peer's live claim, and both would pay. A
// re-issued record that expires in turn chains one more hop the same way.

/** Never take over a speech claim: staleness proves nothing about the effect. */
const SPEECH_CLAIM_NEVER_STALE_MS = Number.MAX_SAFE_INTEGER;

interface SpeechEffectRecord {
  kind: 'speech-synthesis';
  v: 1;
  tenantId: string;
  audio: SpeechSynthesisResult['audio'];
  usage: SpeechSynthesisResult['usage'];
  /** When the stored asset behind `audio.url` expires (ISO). */
  assetExpiresAt: string;
}

/** A recorded asset this close to expiry is not served (the caller could not use it). */
const SPEECH_RECORD_MIN_REMAINING_MS = 60_000;

/** Bound on re-issue hops walked for one logical call (each hop is one expired
 *  record, so this is ~a day of hourly re-issues). Past it the call is refused. */
const SPEECH_REISSUE_MAX_HOPS = 32;

function decodeSpeechEffectRecord(recorded: unknown, tenantId: string): SpeechEffectRecord | null {
  if (!isRecordObject(recorded) || recorded.kind !== 'speech-synthesis' || recorded.v !== 1) return null;
  if (recordTenantOf(recorded) !== tenantId) return null;
  const audio = recorded.audio;
  if (!isRecordObject(audio) || typeof audio.url !== 'string' || typeof audio.mimeType !== 'string') return null;
  if (typeof recorded.assetExpiresAt !== 'string') return null;
  return recorded as unknown as SpeechEffectRecord;
}

/** RFC 0150 §B provider key for one speech call: every input that changes the
 *  audio or who pays for it, hashed. Text and voice never appear in clear. */
function speechProviderKey(provider: string, req: SpeechSynthesisRequest): string {
  const canonical = JSON.stringify([
    provider, req.model ?? null, req.voiceId, req.text, req.speed ?? null, req.languageCode ?? null,
    req.seed ?? null, req.credentialRef ?? null,
  ]);
  return `speech:${provider}:${createHash('sha256').update(canonical, 'utf8').digest('base64url')}`;
}

function speechOutcomeUnknown(provider: string): AiProviderError {
  return new AiProviderError(
    'speech_synthesis_failed',
    'An earlier attempt at this speech call may have been synthesized and charged, and its result was never recorded. '
      + 'It is not sent again automatically; check the provider account before re-running the step.',
    { provider, reason: 'outcome_unknown' },
  );
}

async function callSpeechSynthesizer(
  scope: AdapterScope,
  req: SpeechSynthesisRequest,
): Promise<SpeechSynthesisResult> {
  const startedAt = Date.now();
  if (typeof req.text !== 'string' || req.text.length === 0) {
    throw new AiProviderError('invalid_request', 'Speech synthesis requires a non-empty `text`.', { field: 'text' });
  }
  if (typeof req.voiceId !== 'string' || req.voiceId.length === 0) {
    throw new AiProviderError('invalid_request', 'Speech synthesis requires a non-empty `voiceId`.', { field: 'voiceId' });
  }
  if (req.text.length > MAX_SPEECH_CHARS) {
    throw new AiProviderError(
      'content_too_long',
      `Speech synthesis text exceeds the host cap of ${MAX_SPEECH_CHARS} characters (got ${req.text.length}).`,
      { max: MAX_SPEECH_CHARS, length: req.text.length },
    );
  }

  // ADR 0106 — per-org daily TTS budget (the AGGREGATE ceiling above the per-call
  // MAX_SPEECH_CHARS cap). No-op when the budget is unset (default). Check before
  // the paid dispatch; record actual chars after success.
  // ADR 0693 phase 3 — charge the acting participant, not the whole workspace.
  // `scope.actingUserId` is the run's acting human (ADR 0396 P4) and is already
  // optional here; absent falls back to the tenant, which is today's behaviour.
  const ttsBudget = await checkMediaBudget(scope.tenantId, 'tts', req.text.length, scope.actingUserId);
  if (ttsBudget.exceeded) {
    throw new AiProviderError(
      'media_budget_exceeded',
      `Daily text-to-speech budget reached (${ttsBudget.cap} characters; ${ttsBudget.used} used). Resets at 00:00 UTC.`,
      { kind: 'tts', cap: ttsBudget.cap, used: ttsBudget.used },
    );
  }

  const provider = req.provider ?? 'minimax';
  if (!SPEECH_PROVIDERS.includes(provider)) {
    throw new AiProviderError(
      'speech_synthesis_unsupported',
      `Speech synthesis not supported for provider "${provider}" (this host routes TTS via: [${SPEECH_PROVIDERS.map((p) => `'${p}'`).join(', ')}]).`,
      { provider, capability: 'aiProviders.speechSynthesis' },
    );
  }

  // Conformance-only deterministic TTS (no network, no credential). Stores a
  // tiny synthetic asset and returns the locked RFC 0105 §A result shape so the
  // speech-synthesis-roundtrip scenario passes non-vacuously where no managed
  // MiniMax key exists. DEFENSE-IN-DEPTH: gated on OPENWOP_TEST_SEAM_ENABLED here
  // too (not only at the agents.ts seam) — `callSpeechSynthesizer` is exposed to
  // every workflow node as `ctx.callSpeechSynthesizer`, so without this gate a
  // node forwarding `provider:'mock'` could fake an advertised capability in
  // prod. With the gate, a prod `provider:'mock'` falls through to managed
  // resolution → honest `speech_synthesis_unsupported`. Real MiniMax unchanged.
  if (provider === 'mock' && mockProviderEnabled()) {
    const storedMock = await storeMediaAsset(scope.tenantId, { owner: await ownerFromRun(scope.tenantId, scope.runId),
      contentBase64: MOCK_SPEECH_AUDIO_B64,
      contentType: 'audio/mpeg',
      aiOrigin: aiOriginOf(scope, provider, 'mock-tts-1', 'text-to-speech', { prompt: req.text }),
    });
    const mockResult: SpeechSynthesisResult = {
      audio: {
        url: storedMock.url,
        mimeType: 'audio/mpeg',
        voiceId: req.voiceId,
        ...(req.seed != null ? { seed: req.seed } : {}),
        metadata: { model: 'mock-tts-1', provider, generationTimeMs: 0 },
      },
      totalTimeMs: Date.now() - startedAt,
      usage: { characters: req.text.length },
    };
    if (req.stream === true) await emitSynthesisChunks(scope, mockResult.audio);
    return mockResult;
  }

  // Credential resolution. An explicit non-managed credentialRef routes through
  // policy + BYOK (mirroring callAI) for ANY supported speech provider. Otherwise
  // only MiniMax has a managed server-held key on this host — OpenAI/Google speech
  // is BYOK-only, so a managed request for them fails honestly rather than
  // mis-routing the MiniMax key.
  let apiKey: string;
  // ADR 0821 D3 — true only on the MANAGED (platform-key) branch below.
  let ttsPlatformPaid = false;
  if (req.credentialRef && !isManagedCredentialRef(req.credentialRef)) {
    await enforcePolicy(scope, provider, req.model ?? '', req.credentialRef);
    apiKey = resolveCredential(scope, provider, req.credentialRef).cleartext;
  } else if (MANAGED_SPEECH_PROVIDERS.includes(provider)) {
    ttsPlatformPaid = true;
    const managed = await resolveManagedSpeechKey();
    if (!managed) {
      throw new AiProviderError(
        'speech_synthesis_unsupported',
        'No managed speech credential is configured on this host (set MINIMAX_API_KEY).',
        { provider },
      );
    }
    apiKey = managed;
  } else {
    throw new AiProviderError(
      'speech_synthesis_unsupported',
      `Speech synthesis for provider "${provider}" is BYOK on this host — supply a credentialRef (no managed key is configured for it).`,
      { provider, capability: 'aiProviders.speechSynthesis' },
    );
  }

  // ADR 1212 H1 — on a real run step: serve a recorded success, or take the
  // invocation claim before the paid dispatch. See the ledger notes above.
  let ledger: { log: ReturnType<typeof getInvocationLog>; key: InvocationRecordKey } | null = null;
  if (scope.durableEffects === true) {
    const invocationLog = getInvocationLog();
    const ordinal = nextLogicalInvocationOrdinal(scope.runId, scope.nodeId, scope.attempt);
    const baseKey = speechProviderKey(provider, req);
    const identityFor = (providerKey: string) => ({
      runId: scope.runId,
      nodeId: scope.nodeId,
      invocationId: logicalInvocationId({
        tenantId: scope.tenantId, runId: scope.runId, nodeId: scope.nodeId, logicalInvocationOrdinal: ordinal, providerKey,
      }),
    });
    const fresh = (rec: SpeechEffectRecord) => Date.parse(rec.assetExpiresAt) - Date.now() > SPEECH_RECORD_MIN_REMAINING_MS;
    const serve = async (rec: SpeechEffectRecord): Promise<SpeechSynthesisResult> => {
      const served: SpeechSynthesisResult = { audio: rec.audio, totalTimeMs: Date.now() - startedAt, usage: rec.usage };
      if (req.stream === true) await emitSynthesisChunks(scope, served.audio);
      return served;
    };
    // Walk to the current identity: a fresh record is served; an expired one
    // points at its re-issue identity (see the ledger notes above); no record
    // means this is the identity to contend for. Nothing is released.
    let identity = identityFor(baseKey);
    for (let hop = 0; ; hop += 1) {
      const prior = decodeSpeechEffectRecord(await invocationLog.latest(identity), scope.tenantId);
      if (!prior) break;
      if (fresh(prior)) return serve(prior);
      if (hop >= SPEECH_REISSUE_MAX_HOPS) throw speechOutcomeUnknown(provider);
      identity = identityFor(`${baseKey}:reissue:${prior.assetExpiresAt}`);
    }
    const won = await invocationLog.claim(identity, { nowMs: Date.now(), staleAfterMs: SPEECH_CLAIM_NEVER_STALE_MS });
    if (!won) {
      // The holder may have recorded its success between our read and our claim.
      const late = decodeSpeechEffectRecord(await invocationLog.latest(identity), scope.tenantId);
      if (late && fresh(late)) return serve(late);
      log.warn('speech synthesis refused: outcome of an earlier attempt unknown', { provider, runId: scope.runId, nodeId: scope.nodeId });
      throw speechOutcomeUnknown(provider);
    }
    ledger = { log: invocationLog, key: { ...identity, attempt: scope.attempt } };
  }

  // Route to the provider's dispatch path (all share the DispatchSpeech shape).
  const dispatchArgs = {
    apiKey,
    ...(req.model ? { model: req.model } : {}),
    text: req.text,
    voiceId: req.voiceId,
    ...(req.speed != null ? { speed: req.speed } : {}),
    ...(req.languageCode ? { languageCode: req.languageCode } : {}),
  };
  const dispatchFor = provider === 'openai'
    ? dispatchSpeechOpenAI
    : provider === 'google'
      ? dispatchSpeechGoogle
      : provider === 'elevenlabs'
        ? dispatchSpeechElevenLabs
        : dispatchSpeechMiniMax;

  let dispatched;
  try {
    // ENG-5 (grade-code VID-1 parity): the ADR 0118 provider-dispatch span — TTS was
    // the last unwrapped media cap (transcription already rides callAI's span). The
    // span inherits the no-prompt/no-credential allowlist; dollar cost stays deferred.
    dispatched = await withLlmSpan(PROVIDER_DISPATCH_SPAN, { provider, model: req.model ?? 'default' }, () => runWithTimeout(scope, { provider, model: req.model }, (signal) => dispatchFor({ ...dispatchArgs, signal })), 'LLM');
  } catch (err) {
    // ADR 1212 H1 — a provider REFUSAL produced no audio and charged nothing, so
    // the claim is released and a retry may dispatch. Any other failure is an
    // unknown outcome: the claim stays, and a retry is refused.
    if (ledger && err instanceof SpeechProviderRefusal) await ledger.log.release(ledger.key).catch(() => undefined);
    // Parity failure log (bounded, no secrets) so a provider outage is greppable.
    log.warn('speech synthesis failed', { provider, ...(req.model ? { model: req.model } : {}), elapsedMs: Date.now() - startedAt, err: err instanceof Error ? err.message : String(err) });
    if (err instanceof Error && err.name === 'AbortError') {
      throw new AiProviderError('provider_timed_out', 'Speech provider call exceeded the configured timeout.', { provider });
    }
    throw new AiProviderError('speech_synthesis_failed', 'Speech provider call failed.', {
      provider,
      upstreamMessage: (err instanceof Error ? err.message : String(err)).slice(0, 200),
    });
  }

  const stored = await storeMediaAsset(scope.tenantId, { owner: await ownerFromRun(scope.tenantId, scope.runId),
    contentBase64: dispatched.contentBase64,
    contentType: dispatched.mimeType,
    // ADR 1212 H1 — speech assets carry the same AI-origin stamp image and video do.
    aiOrigin: aiOriginOf(scope, provider, dispatched.model, 'text-to-speech', { prompt: req.text }),
  });

  // ADR 0106 — record the actual TTS chars against the per-org daily budget
  // (best-effort, no-op when the budget is unset).
  await recordMediaUsage(scope.tenantId, 'tts', req.text.length, scope.actingUserId);
  // ADR 0821 D3 — managed TTS is platform-paid: meter its characters into credits
  // beside the media budget (no draw while `ttsChar` has no rate). BYOK speech is
  // the tenant's own spend and is never metered.
  if (ttsPlatformPaid) await meterPlatformUnits({ tenantId: scope.tenantId, unit: 'ttsChar', quantity: req.text.length, runId: scope.runId });

  const durationSeconds = measureAudioDurationSeconds(Buffer.from(dispatched.contentBase64, 'base64'), dispatched.mimeType);
  const result: SpeechSynthesisResult = {
    audio: {
      url: stored.url,
      mimeType: dispatched.mimeType,
      ...(durationSeconds !== null ? { durationSeconds } : {}),
      voiceId: req.voiceId,
      ...(req.seed != null ? { seed: req.seed } : {}),
      metadata: {
        model: dispatched.model,
        provider,
        generationTimeMs: dispatched.generationTimeMs,
      },
    },
    totalTimeMs: Date.now() - startedAt,
    usage: { characters: req.text.length },
  };
  if (ledger) {
    // The audio is stored and paid for: record it so a retry is served, never
    // re-sent. A failed write leaves the claim held, which is the safe side
    // (a retry is refused as outcome_unknown rather than charged twice).
    const record: SpeechEffectRecord = { kind: 'speech-synthesis', v: 1, tenantId: scope.tenantId, audio: result.audio, usage: result.usage, assetExpiresAt: stored.expiresAt };
    await ledger.log.put(ledger.key, record).catch((err: unknown) => {
      log.warn('speech effect record not written', { provider, runId: scope.runId, nodeId: scope.nodeId, err: err instanceof Error ? err.message : String(err) });
    });
  }
  if (req.stream === true) await emitSynthesisChunks(scope, result.audio);
  return result;
}

// ── Pipeline stages ───────────────────────────────────────────────

function assertProviderSupported(provider: string): asserts provider is ProviderId {
  // ABSENCE IS NOT A VALUE. A caller that omits `provider` entirely used to
  // reach the check below with `undefined`, which the template rendered as the
  // literal provider name "undefined" — so a MISSING config read as a BOGUS
  // config, and the operator was told to check a supported-providers list for a
  // provider that never existed. That message cost a real production diagnosis
  // (a chain-pack AI node shipped with `config: {}`); the two failures are
  // different and now say so.
  if (provider === undefined || provider === null || provider === '') {
    throw new AiProviderError(
      'invalid_request',
      'No AI provider is configured for this call. A workflow node must set `provider` (and `model`) in its config — '
      + 'chain packs supply these as chain parameters frozen at instantiation.',
      { field: 'provider', supported: SUPPORTED_PROVIDERS },
    );
  }
  if (!SUPPORTED_PROVIDERS.includes(provider as ProviderId)) {
    throw new AiProviderError(
      'provider_not_supported',
      `Provider "${provider}" is not in the host's aiProviders.supported list.`,
      { provider, supported: SUPPORTED_PROVIDERS },
    );
  }
  // LEAK-4: the deterministic conformance mock must not serve real chat traffic
  // in the enterprise (auth) posture. Speech/image/TTS already gate mock on
  // OPENWOP_TEST_SEAM_ENABLED; the chat path (dispatchChat) previously did not,
  // so a prod `provider:'mock'` returned an empty completion with fabricated
  // token usage. Reject it here — fail-closed in the real-tenant posture only
  // (demo/dev/test are unaffected).
  if (provider === 'mock' && enterprisePosture()) {
    throw new AiProviderError(
      'provider_not_supported',
      'The mock provider is disabled in the enterprise (auth) deploy posture.',
      { provider, supported: SUPPORTED_PROVIDERS.filter((p) => p !== 'mock') },
    );
  }
}

async function enforcePolicy(
  scope: AdapterScope,
  provider: string,
  model: string,
  credentialRef: string | undefined,
): Promise<void> {
  let policies: readonly AiProviderPolicy[];
  try {
    policies = await scope.policyResolver.resolveForRun({
      tenantId: scope.tenantId,
      ...(scope.scopeId ? { scopeId: scope.scopeId } : {}),
    });
  } catch (err) {
    // Per `capabilities.md:284`, resolver outage fails open to `optional`.
    log.warn('policy resolver failed; failing open to optional', {
      tenantId: scope.tenantId,
      ...(scope.scopeId ? { scopeId: scope.scopeId } : {}),
      provider,
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  const policy = policies.find((p) => p.provider === provider) ?? { provider, mode: 'optional' as const };
  switch (policy.mode) {
    case 'disabled':
      throw new AiProviderError(
        'provider_policy_denied',
        `Provider "${provider}" is disabled by host policy.`,
        { provider, reason: 'provider_disabled' },
      );
    case 'required': {
      // A credential MUST be resolvable for this provider. Packs from
      // `core.openwop.ai` don't forward credentialRef through
      // `ctx.callAI`, so we ALSO accept the convention-lookup paths
      // (`secrets[provider]`, `secrets[<provider>-*]`, etc.). The
      // call still fails if NONE of these resolve.
      //
      // A policy refusal MUST carry the advertised `policies.errorCode`
      // (`provider_policy_denied`), with the specific cause in `reason`
      // (capabilities.md "Wire-format error"; v2 host-services.md). The
      // credential resolver's own `byok_required*` codes are therefore
      // re-coded here: under a `required` policy they ARE the policy decision.
      try {
        resolveCredential(scope, provider, credentialRef);
      } catch (err) {
        if (err instanceof AiProviderError && err.code !== 'byok_required' && err.code !== 'byok_required_but_unresolved') throw err;
        const reason = err instanceof AiProviderError ? err.code : 'byok_required';
        throw new AiProviderError(
          'provider_policy_denied',
          `Provider "${provider}" requires a BYOK credential and none is available.`,
          { provider, reason },
        );
      }
      break;
    }
    case 'restricted': {
      // Per `capabilities.md:285`: restricted with empty allowedModels MUST fail closed.
      const allowed = policy.allowedModels ?? [];
      if (allowed.length === 0 || !modelMatchesAllowlist(model, allowed)) {
        throw new AiProviderError(
          'provider_policy_denied',
          `Model "${model}" not allowed by policy for provider "${provider}".`,
          { provider, model, reason: 'model_not_allowed', allowed },
        );
      }
      break;
    }
    case 'optional':
    default:
      break;
  }
}

/**
 * Resolve the cleartext API key for a request.
 *
 * Per `spec/v1/host-capabilities.md §host.aiProviders`, the pack does
 * NOT pass an opaque credentialRef — the host resolves credentials
 * internally from whatever `configurable.credentialRefs[]` mapped to
 * `ctx.secrets`. The pack only knows `provider` + `model`; the host
 * is responsible for naming convention.
 *
 * Lookup order:
 *   1. If the caller explicitly passed `credentialRef`, use it.
 *   2. Exact match: `secrets[provider]` (e.g., `secrets['anthropic']`).
 *   3. Prefix match: any key starting with `<provider>-` or `<provider>:`
 *      (e.g., `anthropic-tenant-acme`, `anthropic:prod`).
 *
 * If nothing matches, throw `byok_required` with the list of refs the
 * caller actually has (just the refs — NEVER the values).
 */
/** ADR 0712 OQ4 — every provider a credential can be named for: chat, image, video
 *  and speech dispatch. Derived from the lists above, never re-typed. Exported so
 *  the chat BYOK-direct lane judges the same set (ADR 0779 D6). */
export const CREDENTIAL_PROVIDERS: readonly string[] = [...new Set<string>([
  ...SUPPORTED_PROVIDERS, ...IMAGE_PROVIDERS, ...VIDEO_PROVIDERS, ...SPEECH_PROVIDERS,
])].filter((p) => p !== 'mock');

/** ADR 1212 A1 — is `provider` one this host routes speech synthesis to? */
export function isSpeechProvider(provider: string): boolean {
  return SPEECH_PROVIDERS.includes(provider);
}

/**
 * ADR 1212 A1 — the key a speech-voice LOOKUP sends, resolved through the SAME
 * `enforcePolicy` + `resolveCredential` path `callSpeechSynthesizer` takes for an
 * explicit BYOK ref, so a ref the caller could not synthesize with cannot be used
 * to probe either (a policy-disabled provider, a ref named for another vendor, a
 * ref this tenant does not hold). A lookup is per-user BYOK: a managed ref is
 * refused, never resolved to the platform key. Throws the synthesis path's own
 * typed `AiProviderError`s; the key is returned to the caller, never logged.
 */
export async function resolveSpeechLookupCredential(
  scope: AdapterScope,
  provider: string,
  credentialRef: string | undefined,
): Promise<{ apiKey: string; refUsed: string }> {
  if (!SPEECH_PROVIDERS.includes(provider) || provider === 'mock') {
    throw new AiProviderError(
      'speech_synthesis_unsupported',
      `Speech synthesis not supported for provider "${provider}".`,
      { provider, capability: 'aiProviders.speechSynthesis' },
    );
  }
  if (credentialRef && isManagedCredentialRef(credentialRef)) {
    throw new AiProviderError(
      'invalid_request',
      'A voice lookup uses your own key for this provider, not a managed one. Choose a key from the Keys page.',
      { field: 'credentialRef', provider },
    );
  }
  await enforcePolicy(scope, provider, '', credentialRef);
  const { cleartext, refUsed } = resolveCredential(scope, provider, credentialRef);
  return { apiKey: cleartext, refUsed };
}

function resolveCredential(
  scope: AdapterScope,
  provider: string,
  credentialRef: string | undefined,
): { cleartext: string; refUsed: string } {
  // Conformance-only `mock` provider does not consult real BYOK — it
  // reads its program from an in-memory queue keyed by (runId, nodeId).
  // Return a sentinel so the BYOK check passes; the value is never
  // surfaced to the mock dispatcher (`dispatchMock` ignores apiKey).
  if (provider === 'mock') {
    return { cleartext: 'mock-no-credential', refUsed: 'mock' };
  }
  // ADR 0706 §3.1 item 4 — the ladder itself lives in `credentialRefLadder.ts`
  // and is SHARED with the Challenge Factory's ignition pre-flight, which runs
  // it over `listSecretRefs(tenantId)` before any run exists. Only ref NAMES go
  // in; the value is read back from `scope.secrets` here, never passed around.
  // ADR 0712 OQ4 — refuse an explicit ref named for ANOTHER vendor before anything
  // is read, so a mis-paired key never leaves the process. Names only in the error.
  const otherProvider = explicitRefNamesOtherProvider(provider, credentialRef, CREDENTIAL_PROVIDERS);
  if (otherProvider !== null) {
    throw new AiProviderError(
      'byok_required_but_unresolved',
      `The key "${credentialRef}" is a ${otherProvider} key, but this step calls ${provider}, so it was not sent. `
      + `Choose a ${provider} key for this step, or change the step's provider.`,
      { reason: 'explicit_ref_wrong_provider', provider, refProvider: otherProvider },
    );
  }
  const pick = pickCredentialRef(provider, credentialRef, Object.keys(scope.secrets), scope.runCredentialRef);
  if (pick.ref !== null) {
    return { cleartext: scope.secrets[pick.ref]!, refUsed: pick.ref };
  }
  if (pick.reason === 'explicit_ref_unresolved') {
    throw new AiProviderError(
      'byok_required_but_unresolved',
      `BYOK credentialRef "${credentialRef}" did not resolve to a value.`,
      { reason: 'byok_required_but_unresolved' },
    );
  }
  // ADR 0505 — say what to DO, not how the lookup works. This message reaches a
  // person watching a run fail, and the old text ("the host looks up
  // secrets[provider] then any secret prefixed with…") described the resolver's
  // internals to someone who cannot act on them. Verified live 2026-07-29: a
  // Challenge Factory run died here with `Available refs: (none)` and nothing
  // naming the two actual exits.
  //
  // The provider is fixed per call: frozen into the node at expansion (ADR 0498),
  // or, in a deferred copy, chosen when the run starts (ADR 1117). Either way the
  // exits are a key for it or a different provider; there is deliberately no
  // silent fallback to another provider.
  // `availableRefs` stays in `details` for operators — ref NAMES only, never
  // values, and the names are already non-secret identifiers.
  throw new AiProviderError(
    'byok_required',
    `This step needs a ${provider} API key and this workspace has none. `
    + `Add one in Settings → Secrets Vault, or use a provider you already have a key for: choose it when you start the run `
    + `if the workflow asks for one, or re-create the workflow with it. It will not fall back to a different provider on its own.`,
    {
      provider,
      reason: 'no_default_credential',
      availableRefs: Object.keys(scope.secrets),
    },
  );
}

// ── Dispatch ──────────────────────────────────────────────────────

/** RFC 0248 §A — one call's provider attempts, counted where each request is
 *  sent (`dispatchPlain`), so every loop and fallback is counted the same way. */
interface AttemptMeter {
  count: number;
  outputTokens: number;
  reportedAny: boolean;
  usageComplete: boolean;
  lastStructuredMode?: string;
}

function newAttemptMeter(): AttemptMeter {
  return { count: 0, outputTokens: 0, reportedAny: false, usageComplete: true };
}

/** RFC 0248 §A.3 — `native` when the provider enforced the schema itself
 *  (a JSON-schema response format or a forced tool call); `prompt` when the
 *  schema rode the prompt, JSON-mode-only (`mime`, `json_object`) included. */
function structuredOutputOf(mode: string | undefined): 'native' | 'prompt' {
  return mode === 'schema' || mode === 'json_schema' || mode === 'tool' ? 'native' : 'prompt';
}

function attemptsRecord(meter: AttemptMeter, structured: boolean): NonNullable<AiCallResult['attempts']> {
  return {
    count: meter.count,
    ...(meter.reportedAny ? { outputTokens: meter.outputTokens } : {}),
    usageComplete: meter.usageComplete,
    ...(structured ? { structuredOutput: structuredOutputOf(meter.lastStructuredMode) } : {}),
  };
}

/** RFC 0248 §B — the caller's retry policy, validated. It only narrows. */
interface RetryPolicy { maxAttempts: number; growMaxTokens: boolean }

export function parseRetryPolicy(raw: unknown): RetryPolicy {
  const none: RetryPolicy = { maxAttempts: Number.POSITIVE_INFINITY, growMaxTokens: true };
  if (raw === undefined) return none;
  const refuse = (field: string, why: string): never => {
    throw new AiProviderError('validation_error', `ctx.callAI ${field} ${why} (RFC 0248 §B.5).`, { field });
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) refuse('retry', 'must be an object');
  const { maxAttempts, growMaxTokens, ...rest } = raw as Record<string, unknown>;
  const unknownKey = Object.keys(rest)[0];
  if (unknownKey !== undefined) refuse(`retry.${unknownKey}`, 'is not a retry policy field');
  if (maxAttempts !== undefined && (typeof maxAttempts !== 'number' || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 16)) {
    refuse('retry.maxAttempts', 'must be an integer from 1 to 16');
  }
  if (growMaxTokens !== undefined && typeof growMaxTokens !== 'boolean') refuse('retry.growMaxTokens', 'must be a boolean');
  return {
    maxAttempts: typeof maxAttempts === 'number' ? maxAttempts : Number.POSITIVE_INFINITY,
    growMaxTokens: growMaxTokens !== false,
  };
}

async function dispatchPlain(
  scope: AdapterScope,
  req: AiCallRequest,
  apiKey: string,
  // ADR 0079 §Phase 4 — when present, stream the reply's token deltas. Passed
  // ONLY from callAI's plain-text branch; the structured/NL-to-format callers
  // omit it (streaming a JSON body mid-parse-retry is noise, not progress).
  onDelta?: (delta: string) => Promise<void>,
  meter?: AttemptMeter,
): Promise<AiCallResult> {
  let providerCodes: readonly string[] | undefined;
  const result = await mapDispatchErrors(req.provider, () =>
    runWithTimeout(scope, req, async (signal) => {
      // RFC 0248 §A.1 — an attempt is a request sent to the provider.
      if (meter) meter.count += 1;
      const raw = await dispatchChat({
        provider: req.provider as ProviderId,
        model: req.model,
        apiKey,
        messages: toChatMessages(req),
        // ADR 1142 D3/D4 — exactly the sampling fields this provider forwards,
        // the same set the recipe-2 key hashes. Real providers get `maxTokens`
        // only, as before; the conformance mock also receives `temperature`/`stop`.
        ...sentSampling(req.provider, req),
        // ADR 0912 (Book AI P22) — ask the vendor for JSON natively where it can.
        ...(req.responseSchema !== undefined ? { jsonSchema: req.responseSchema } : {}),
        signal,
        ...(onDelta ? { onDelta } : {}),
        // CEC-2 / RFC 0116 §43 — per-tenant prompt-cache namespacing (same as the
        // tools path; applied by the dispatcher only when caching is on).
        cachePrefixScope: { tenant: scope.tenantId, cachePrefixId: derivePrefixCacheId(req) },
        // RFC 0032/0033 — the conformance-only `mock` provider reads
        // its pre-programmed response queue keyed by `nodeId`. Real
        // providers ignore this extension field. See `dispatchMock.ts`.
        ...(req.provider === 'mock' ? { nodeId: scope.nodeId, runId: scope.runId } : {}),
      } as Parameters<typeof dispatchChat>[0]).catch((err: unknown) => {
        // RFC 0248 §A.2 — a request that failed reported no usage.
        if (meter) meter.usageComplete = false;
        providerCodes = (err as ProviderHttpError | undefined)?.providerCodes;
        throw err;
      });
      if (raw.structuredMode) log.debug('structured_output_mode', { provider: req.provider, model: req.model, mode: raw.structuredMode });
      if (meter) meter.lastStructuredMode = raw.structuredMode;
      return {
        content: raw.completion,
        usage: {
          inputTokens: raw.usage?.inputTokens,
          outputTokens: raw.usage?.outputTokens,
          // ADR 0148 A2 — carry the prompt-cache read count through so the
          // emit site can set the wire-legal `providerUsage.cacheHit`.
          ...(raw.usage?.cachedReadTokens != null ? { cachedReadTokens: raw.usage.cachedReadTokens } : {}),
        },
        finishReason: normalizeFinishReason(raw.finishReason),
        model: raw.model,
      };
    }),
  ).catch((err: unknown) => {
    // ADR 1238 — a structured call retries a 5xx, and only the run's own events said
    // so: the log showed the timeouts around it and nothing else. One line for each
    // refused request (a timeout has its own). Codes and numbers only.
    if (err instanceof AiProviderError && err.code !== 'provider_timed_out') {
      log.warn('provider_call_failed', {
        runId: scope.runId, nodeId: scope.nodeId, attempt: scope.attempt, provider: req.provider, model: req.model, code: err.code,
        ...(typeof err.details.status === 'number' ? { status: err.details.status } : {}),
        ...(providerCodes?.length ? { providerCodes: providerCodes.map((c) => stripSecretsFromPersisted(c)) } : {}),
        ...(err.details.reason === 'stream_incomplete' ? { streamIncomplete: true } : {}),
      });
    }
    throw err;
  });
  // RFC 0026 §B: emit one `provider.usage` event per upstream provider
  // invocation. Located here (NOT at the `callAI` boundary) so that
  // `dispatchStructured`'s parse-retry loop — which calls dispatchPlain
  // up to STRUCTURED_OUTPUT_RETRIES + 1 times — emits one event per
  // attempt rather than collapsing N invocations into a single event.
  await emitProviderUsage(scope, req.provider, req.model, result.usage?.inputTokens, result.usage?.outputTokens, (result.usage?.cachedReadTokens ?? 0) > 0, result.usage?.cachedReadTokens, undefined);
  if (meter) {
    if (typeof result.usage?.outputTokens === 'number') { meter.outputTokens += result.usage.outputTokens; meter.reportedAny = true; } else meter.usageComplete = false;
  }
  return result;
}

const STRUCTURED_OUTPUT_RETRIES = 2;

/** ADR 0911 — attempts lost to the provider in a row share ONE call limit, counted
 *  from the start of the first of them. Each used to get a fresh one, so a 5xx between
 *  two silent calls took a step past 4 minutes. An answer, even a bad one, ends the
 *  row: that time was the model's, and the next attempt gets the full limit. */
function providerFailureWindow(scope: AdapterScope): {
  /** Run one attempt with the time it has. */
  attempt: (send: (s: AdapterScope) => Promise<AiCallResult>) => Promise<AiCallResult>;
  /** Whether the wait before the next attempt leaves it any time. */
  fits: (waitMs: number) => boolean;
} {
  const limitMs = scope.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let endsAt: number | undefined;
  return {
    attempt: async (send) => {
      const startedAt = Date.now();
      try {
        const answer = await send(endsAt === undefined ? scope : { ...scope, timeoutMs: Math.max(1, endsAt - startedAt) });
        endsAt = undefined;
        return answer;
      } catch (err) {
        endsAt ??= startedAt + limitMs;
        throw err;
      }
    },
    fits: (waitMs) => endsAt === undefined || endsAt - Date.now() > waitMs,
  };
}

async function dispatchStructured(
  scope: AdapterScope,
  req: AiCallRequest,
  apiKey: string,
  meter: AttemptMeter = newAttemptMeter(),
  policy: RetryPolicy = parseRetryPolicy(undefined),
): Promise<AiCallResult> {
  // Append a JSON-only instruction to the system prompt so the model
  // emits parseable output. Real production hosts use provider-native
  // structured output (Anthropic tool-use, OpenAI response_format,
  // Gemini responseSchema). Sample-grade: prompt nudge + retry.
  const schemaHint = `Respond with a JSON object that matches this schema, with no preamble or trailing text: ${JSON.stringify(req.responseSchema)}`;
  // RFC 0030 §A: when the responseSchema declares a top-level `reasoning`
  // property AND the host's posture is `"advisory"` or `"mandatory"`,
  // append the reasoning-field directive after the schema-shape hint.
  // The two directives compose: the schema hint shapes the JSON; the
  // reasoning directive shapes the order-of-thought inside it. Mirrors
  // the staged composition pattern in spec/v1/ai-envelope.md §"Reasoning
  // field (normative)". Hosts MUST NOT reject envelopes where `reasoning`
  // is absent regardless of directive strength (RFC 0030 §A).
  // ADR 0396 P4 — per-user override when the run has an acting human; the
  // host-wide posture (and the discovery advertisement) otherwise.
  const reasoningConfig = await resolveEnvelopeReasoning(scope.tenantId, scope.actingUserId);
  const reasoningDirective = reasoningConfig.supported
    ? buildReasoningDirective(req.responseSchema, reasoningConfig.promptDirective)
    : null;
  const augmentedSystem = [req.systemPrompt, schemaHint, reasoningDirective]
    .filter((s): s is string => Boolean(s))
    .join('\n\n');

  // RFC 0032 §B + RFC 0033 §A — envelope-reliability emission + truncation-
  // vs-schema-violation retry routing. When `endToEndEnabled` is false the
  // host reverts to the legacy undifferentiated retry loop (no event emit,
  // no truncation-budget-doubling). Operator circuit-breaker.
  const reliabilityCfg = getEnvelopeReliabilityConfig();
  if (!reliabilityCfg.endToEndEnabled) {
    return dispatchStructuredLegacy(scope, req, apiKey, augmentedSystem, meter, policy);
  }

  // Per-attempt state. `lastFailure` tracks the prior attempt's classified
  // failure mode so the NEXT iteration can:
  //   (a) emit envelope.retry.attempted with the right `reason`
  //   (b) route truncation through the budget-doubling path WITHOUT a
  //       corrective fragment (RFC 0033 §B), OR keep the corrective fragment
  //       on schema-violation WITHOUT a budget change (RFC 0033 §C).
  let lastError: unknown = null;
  let lastFailureReason: RetryReason | null = null;
  let lastFailureMessage: string | undefined;
  // Mutate per-attempt: truncation retries DOUBLE maxTokens; schema-violation
  // retries keep the original budget. Starting maxTokens defaults to the
  // request value (provider-default behavior preserves prior semantics
  // when undefined). The dispatch helper's request shape uses `maxTokens`
  // as an optional field — see ChatRequest in providers/dispatch.ts.
  let currentMaxTokens: number | undefined = req.maxTokens;
  // Schema hint is suppressed on truncation retries — RFC 0033 §B forbids
  // applying a schema-correction fragment to truncation failures (the
  // shape was right; only the output was incomplete).
  let suppressSchemaHint = false;
  // RFC 0032 §B.5 NL-to-Format fallback. After the retry loop exhausts
  // on parse-error / schema-violation, if the last response was clearly
  // natural-language (no JSON sigil in the first 16 bytes), fire ONE
  // extra dispatch with a strong coercion fragment. Tracks the last
  // raw text so the post-loop fallback decision has context.
  let lastResponseText = '';
  // ADR 0912 (Book AI P22, RFC 0033 §C) — the corrective fragment for the next
  // attempt: what was wrong with the last reply. Resending the identical
  // request makes a model that slipped once slip the same way again.
  let correction: string | null = null;

  // RFC 0248 §B.1 — the caller's cap narrows the host's own budget.
  const maxAttempts = Math.min(reliabilityCfg.maxRetryAttempts, policy.maxAttempts);
  // Fewer when the provider's failures leave no time for another.
  let attemptsMade = maxAttempts;
  // The cut-off answer a larger budget was asked after, until the provider accepts that
  // budget. The catalog does not know a model's output cap, so the provider may refuse it.
  let cutOff: { error: unknown; message: string } | null = null;
  // What the provider said when it refused the request after a cut-off.
  let refusedAfterCutOff: string | undefined;
  const providerWindow = providerFailureWindow(scope);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Emit envelope.retry.attempted BEFORE the second-and-subsequent calls
    // per RFC 0032 §B.1 normative text. The first attempt does NOT emit.
    if (attempt > 1 && lastFailureReason !== null) {
      await scope.emit?.('envelope.retry.attempted',
        buildRetryAttemptedPayload(scope.nodeId, attempt, lastFailureReason, lastFailureMessage),
      ).catch((err) => {
        log.warn('envelope.retry.attempted emit failed', {
          err: err instanceof Error ? err.message : String(err),
        });
      });
    }

    // Compose this attempt's system prompt. Truncation retries skip the
    // schema-shape hint (the previous attempt's shape was correct; only
    // the budget was insufficient).
    const systemForAttempt = suppressSchemaHint
      ? [req.systemPrompt, reasoningDirective].filter((s): s is string => Boolean(s)).join('\n\n')
      : [augmentedSystem, correction].filter((s): s is string => Boolean(s)).join('\n\n');
    const enrichedReq: AiCallRequest = {
      ...req,
      systemPrompt: systemForAttempt,
      ...(currentMaxTokens !== undefined ? { maxTokens: currentMaxTokens } : {}),
    };

    let raw: AiCallResult;
    try {
      raw = await providerWindow.attempt((s) => dispatchPlain(s, enrichedReq, apiKey, undefined, meter));
    } catch (err) {
      // ADR 0911 (Book AI P19) — a provider refusal is not a parse error. A
      // credential/model/request rejection cannot succeed on retry, so it is
      // thrown as itself now, and so is a timeout; a 5xx is retried after a
      // backoff under its own reason, carrying the vendor's (scrubbed) text.
      const refusal = classifyProviderRefusal(err);
      if (refusal === 'fatal') {
        // The same request passed before with a smaller budget, so the budget is probably
        // what was refused, and the step's outcome is still the cut-off. The provider can
        // refuse for another reason (credit ran out), so its words are reported with it.
        if (cutOff && (err as { code?: unknown }).code === 'invalid_request') {
          lastError = cutOff.error;
          lastFailureReason = 'truncation';
          refusedAfterCutOff = describeProviderRefusal(err, (t) => stripSecretsFromPersisted(sanitizeFreeText(t)));
          lastFailureMessage = `${cutOff.message}; the next attempt was refused: ${refusedAfterCutOff}`;
          attemptsMade = attempt;
          break;
        }
        throw err;
      }
      lastError = err;
      // Reset the truncation-suppression state for the next attempt —
      // a dispatch-layer error isn't truncation.
      suppressSchemaHint = false;
      if (refusal === 'transient') {
        lastFailureReason = PROVIDER_ERROR_RETRY_REASON;
        lastFailureMessage = describeProviderRefusal(err, (t) => stripSecretsFromPersisted(sanitizeFreeText(t)));
        if (attempt < maxAttempts) {
          if (!providerWindow.fits(providerRetryBackoffMs(attempt))) { attemptsMade = attempt; break; }
          await sleepMs(providerRetryBackoffMs(attempt));
        }
        continue;
      }
      lastFailureReason = 'parse-error';
      lastFailureMessage = err instanceof Error ? err.message : String(err);
      continue;
    }
    cutOff = null;

    // Per-attempt failure-mode classification. Refusal is checked first
    // (it's terminal — no retry); truncation second (drives budget-doubling
    // on next attempt); schema-violation last (drives corrective-fragment
    // retry per the existing path).
    const refusalDetected = isRefusalFinishReason(raw.finishReason);
    const truncationStopReason = classifyTruncationStopReason(raw.finishReason);

    if (refusalDetected) {
      // RFC 0032 §B.3 — emit envelope.refusal AND break the loop. Hosts
      // MUST NOT retry on refusal (circumvention concern per RFC 0033 §D).
      await scope.emit?.('envelope.refusal',
        buildRefusalPayload(
          scope.nodeId,
          req.provider,
          req.model,
          // `refusalText` is the provider's safety message when surfaced.
          // The mock provider populates raw.content with the refusal text;
          // production hosts extract from the provider response shape.
          // SR-1 redaction runs at the eventLog.append boundary in executor.ts
          // (stripSecretsFromPersisted), so canary substrings get scrubbed
          // before the payload lands in the durable event log.
          raw.content ?? null,
          // safetyCategory is provider-specific; the sample doesn't extract
          // it from the response. Production hosts populate from the
          // provider's safety-categories metadata block.
          null,
        ),
      ).catch((err) => {
        log.warn('envelope.refusal emit failed', { err: err instanceof Error ? err.message : String(err) });
      });
      throw new AiProviderError(
        'envelope_refusal',
        // Error message MUST NOT echo the refusal text per RFC 0033 §F +
        // SECURITY invariant envelope-refusal-no-prompt-leak. The refusal
        // text lives only on the event-log entry (redacted).
        `LLM provider returned an explicit refusal for ${req.provider}/${req.model}.`,
        { provider: req.provider, model: req.model },
      );
    }

    if (truncationStopReason !== null) {
      // RFC 0032 §B.4 — emit envelope.truncated. Compute partialPayload
      // signal by attempting parse on the truncated content; success here
      // is unusual but a model could emit valid partial JSON.
      let partialPayloadAvailable = false;
      try {
        if (raw.content && raw.content.length > 0) {
          JSON.parse(raw.content);
          partialPayloadAvailable = true;
        }
      } catch {
        partialPayloadAvailable = false;
      }
      await scope.emit?.('envelope.truncated',
        buildTruncatedPayload(
          scope.nodeId,
          req.provider,
          req.model,
          truncationStopReason,
          partialPayloadAvailable,
          raw.usage?.outputTokens ?? null,
        ),
      ).catch((err) => {
        log.warn('envelope.truncated emit failed', { err: err instanceof Error ? err.message : String(err) });
      });
      // RFC 0033 §B truncation retry path. Double the budget for the next
      // attempt; skip the schema-correction fragment (the shape was right).
      // Combined truncation + parse-failure is routed as truncation per
      // RFC 0033 §A priority rule — output budget is the upstream cause.
      lastError = new Error(`response truncated at finish_reason=${raw.finishReason}`);
      lastFailureReason = 'truncation';
      lastFailureMessage = `finish_reason=${raw.finishReason}; tokens=${raw.usage?.outputTokens ?? 'unknown'}`;
      // RFC 0248 §B.2 — `growMaxTokens: false` keeps the request's budget.
      const newBudget = !policy.growMaxTokens
        ? currentMaxTokens
        // A caller's own budget above the ceiling is kept, never lowered by a retry.
        : Math.max(currentMaxTokens ?? 0, Math.min((currentMaxTokens ?? defaultOutputBudget(req.provider, req.model)) * reliabilityCfg.truncationBudgetMultiplier, 64_000));
      if (newBudget !== currentMaxTokens) cutOff = { error: lastError, message: lastFailureMessage };
      currentMaxTokens = newBudget;
      suppressSchemaHint = true;
      continue;
    }

    // Clean-stop branch: parse + schema-validate. Schema-violation drives
    // the corrective-fragment retry per RFC 0033 §C (already in the
    // existing schemaHint composition).
    const text = raw.content ?? '';
    lastResponseText = text;
    // RFC 0032 §B.6 — lenient parsing. Try strict JSON.parse first; on
    // failure walk a small set of recovery paths (markdown-fence,
    // balanced-brace). Each path that succeeds emits
    // `envelope.recovery.applied` with the canonical
    // `{nodeId, path, byteOffset?}` shape and DOES NOT count against
    // the retry budget (per RFC 0033 §D: recovery is a parse-fixup, not
    // a retry — the model's emission was usable, just wrapped).
    const lenientParse = tryLenientParse(text);
    if (lenientParse !== null) {
      if (lenientParse.path !== 'direct') {
        await scope.emit?.('envelope.recovery.applied',
          buildRecoveryAppliedPayload(scope.nodeId, lenientParse.path, lenientParse.byteOffset),
        ).catch((err) => {
          log.warn('envelope.recovery.applied emit failed', { err: err instanceof Error ? err.message : String(err) });
        });
      }
      if (validateAgainstSchema(lenientParse.data, req.responseSchema)) {
        return {
          ...raw,
          content: undefined,
          data: lenientParse.data,
        };
      }
      const missing = missingRequiredKeys(lenientParse.data, req.responseSchema);
      lastError = new Error('structured output did not match required-key check');
      lastFailureReason = 'schema-violation';
      lastFailureMessage = missing.length > 0 ? `required-key check failed: missing ${missing.join(', ')}` : 'required-key check failed: the reply is not a JSON object';
      correction = missing.length > 0
        ? `Your previous reply was missing the required key(s) ${missing.map((k) => JSON.stringify(k)).join(', ')}. Return the complete JSON object with every required key.`
        : 'Your previous reply was not a JSON object. Return one JSON object that matches the schema.';
      suppressSchemaHint = false;
    } else {
      const parseError = jsonParseErrorMessage(text);
      lastError = new Error('structured output did not parse as JSON (even with lenient fallbacks)');
      lastFailureReason = 'parse-error';
      // A bounded, scrubbed excerpt of what the model wrote, so a failure can
      // be diagnosed from the run record (it is otherwise kept nowhere).
      lastFailureMessage = `JSON.parse failed (${parseError}) + lenient recovery paths exhausted; reply (${text.length} chars) began: ${JSON.stringify(replyExcerpt(text))}`;
      correction = `Your previous reply was not valid JSON (${parseError}). Inside a JSON string, write a double quote as \\" and a line break as \\n. Return only the JSON object.`;
      suppressSchemaHint = false;
    }
  }

  // RFC 0032 §B.5 — NL-to-Format fallback. After retry exhaustion, if the
  // last response was clearly natural-language (no `{` / `[` sigil in the
  // first 16 bytes) AND the failure was parse/schema-violation (NOT
  // truncation — truncated NL is still truncated), fire ONE extra
  // dispatch with a strong coercion fragment. Per Tam et al. ("Let Me
  // Speak Freely?") this captures the common pattern where models emit
  // free-form prose when they should have emitted structured output;
  // the reformat call coerces the prose into the schema. Conformance-
  // detectable via `envelope.nlToFormat.engaged { originalEnvelopeType,
  // fallbackCalls }`.
  const isNlResponse = (text: string): boolean => {
    const head = text.trimStart().slice(0, 16);
    return head.length > 0 && !head.startsWith('{') && !head.startsWith('[') && !head.startsWith('```');
  };
  if (
    lastFailureReason !== null
    && lastFailureReason !== 'truncation'
    && lastFailureReason !== 'refusal'
    // ADR 0911 — the last attempt never reached the model; the text on hand
    // belongs to an earlier attempt, and a reformat call would hit the same
    // refusing provider.
    && lastFailureReason !== PROVIDER_ERROR_RETRY_REASON
    && isNlResponse(lastResponseText)
    // RFC 0248 §B.1 — the fallback is a provider request, so it fits in the cap.
    && meter.count < policy.maxAttempts
  ) {
    const originalEnvelopeType = inferEnvelopeType(req.responseSchema) ?? 'structured-output';
    await scope.emit?.('envelope.nlToFormat.engaged',
      { nodeId: scope.nodeId, originalEnvelopeType, fallbackCalls: 1 },
    ).catch((err) => {
      log.warn('envelope.nlToFormat.engaged emit failed', { err: err instanceof Error ? err.message : String(err) });
    });
    const coercionFragment =
      'Your previous response was natural language; you MUST emit a JSON object that exactly matches the response schema, with no preamble or trailing prose. Return only the JSON.';
    const coercedSystem = [req.systemPrompt, augmentedSystem, coercionFragment]
      .filter((s): s is string => Boolean(s))
      .join('\n\n');
    try {
      const raw = await dispatchPlain(scope, { ...req, systemPrompt: coercedSystem }, apiKey, undefined, meter);
      const text = raw.content ?? '';
      const parsed = tryLenientParse(text);
      if (parsed !== null && validateAgainstSchema(parsed.data, req.responseSchema)) {
        return { ...raw, content: undefined, data: parsed.data };
      }
    } catch {
      /* fall through to exhaustion path */
    }
  }

  // Retry budget exhausted. RFC 0032 §B.2 — emit envelope.retry.exhausted
  // BEFORE throwing. The error code distinguishes truncation-exhaustion
  // (envelope_truncation_unrecoverable per RFC 0033 §F) from schema-
  // violation-exhaustion (envelope_invalid per RFC 0033 §F, renamed
  // 2026-05-21 from envelope_payload_invalid). Refusal path threw above
  // and doesn't reach here.
  const finalReason: RetryReason = lastFailureReason ?? 'unknown';
  await scope.emit?.('envelope.retry.exhausted',
    buildRetryExhaustedPayload(scope.nodeId, attemptsMade, finalReason, lastFailureMessage),
  ).catch((err) => {
    log.warn('envelope.retry.exhausted emit failed', { err: err instanceof Error ? err.message : String(err) });
  });

  // ADR 0911 — the budget ran out on a provider refusal: report THAT
  // (provider_unavailable), so the run fails with the provider's code and the classifier's "try again"
  // copy, not "did not emit valid JSON". A run whose LAST attempt was a parse
  // or schema failure still ends envelope_invalid: that is what happened last.
  if (finalReason === PROVIDER_ERROR_RETRY_REASON && lastError instanceof AiProviderError) {
    throw lastError;
  }
  // host-services.md §Structured output — the repair budget is a cap, on both
  // exhaustion codes. A provider refusal returned above, so it never reaches this.
  // A refused budget ends the loop short of the cap, so nothing was breached.
  if (attemptsMade === maxAttempts) await scope.emit?.('cap.breached', { kind: 'schema', limit: maxAttempts, observed: maxAttempts }).catch((err) => {
    log.warn('cap.breached emit failed', { err: err instanceof Error ? err.message : String(err) });
  });
  const errorCode =
    finalReason === 'truncation'
      ? 'envelope_truncation_unrecoverable'
      : 'envelope_invalid';
  const errorMessage =
    finalReason === 'truncation'
      ? `Provider truncated the structured-output emission across ${attemptsMade} attempts; truncation-retry budget exhausted (RFC 0033 §B + §F).`
      : `Provider did not emit valid JSON matching the response schema after ${maxAttempts} attempts.`;
  throw new AiProviderError(errorCode, errorMessage, {
    lastError: lastError instanceof Error ? lastError.message : String(lastError),
    finalReason,
    ...(refusedAfterCutOff ? { refusedAfterCutOff } : {}),
  });
}

/**
 * Legacy undifferentiated retry loop preserved for operators that set
 * `OPENWOP_ENVELOPE_RELIABILITY_END_TO_END=false`. No envelope-reliability
 * emission; no truncation-vs-schema-violation routing. Mirrors the pre-
 * RFC-0032 dispatchStructured behavior verbatim so a future regression
 * can't silently change semantics for hosts that opted out of the new
 * code path.
 */
async function dispatchStructuredLegacy(
  scope: AdapterScope,
  req: AiCallRequest,
  apiKey: string,
  augmentedSystem: string,
  meter: AttemptMeter = newAttemptMeter(),
  policy: RetryPolicy = parseRetryPolicy(undefined),
): Promise<AiCallResult> {
  const enrichedReq: AiCallRequest = { ...req, systemPrompt: augmentedSystem };
  let lastError: unknown = null;
  // RFC 0248 §B.1 — the caller's cap narrows the legacy budget too.
  const lastAttempt = Math.min(STRUCTURED_OUTPUT_RETRIES + 1, policy.maxAttempts) - 1;
  const providerWindow = providerFailureWindow(scope);
  for (let attempt = 0; attempt <= lastAttempt; attempt++) {
    let raw: AiCallResult;
    try {
      raw = await providerWindow.attempt((s) => dispatchPlain(s, enrichedReq, apiKey, undefined, meter));
    } catch (err) {
      // ADR 0911 — same refusal rules as the end-to-end loop.
      const refusal = classifyProviderRefusal(err);
      if (refusal === 'fatal') throw err;
      lastError = err;
      if (refusal === 'transient' && attempt < lastAttempt) {
        if (!providerWindow.fits(providerRetryBackoffMs(attempt + 1))) throw err;
        await sleepMs(providerRetryBackoffMs(attempt + 1));
      }
      continue;
    }
    const text = raw.content ?? '';
    try {
      const data = JSON.parse(text);
      if (validateAgainstSchema(data, req.responseSchema)) {
        return { ...raw, content: undefined, data };
      }
      lastError = new Error('structured output did not match required-key check');
    } catch (parseErr) {
      lastError = parseErr;
    }
  }
  if (classifyProviderRefusal(lastError) === 'transient' && lastError instanceof AiProviderError) throw lastError;
  throw new AiProviderError(
    'envelope_invalid',
    `Provider did not emit valid JSON matching the response schema after ${lastAttempt + 1} attempts.`,
    { lastError: lastError instanceof Error ? lastError.message : String(lastError) },
  );
}

/** ADR 0912 — the top-level `required` keys a reply is missing. */
function missingRequiredKeys(data: unknown, schema: unknown): string[] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return [];
  const required = schema && typeof schema === 'object' && Array.isArray((schema as { required?: unknown }).required)
    ? ((schema as { required: unknown[] }).required.filter((k): k is string => typeof k === 'string'))
    : [];
  return required.filter((k) => !(k in (data as Record<string, unknown>)));
}

/** ADR 0912 — the engine's own parse error ("Unexpected token … at position N"), capped. */
function jsonParseErrorMessage(text: string): string {
  if (text.trim().length === 0) return 'the reply was empty';
  try { JSON.parse(text); return 'unknown'; } catch (err) { return (err instanceof Error ? err.message : String(err)).slice(0, 160); }
}

/** ADR 0912 — the first 200 characters of an unparsable reply, with secrets
 *  and credential shapes scrubbed before they reach the event log. */
const REPLY_EXCERPT_MAX = 200;
function replyExcerpt(text: string): string {
  return stripSecretsFromPersisted(sanitizeFreeText(text.slice(0, REPLY_EXCERPT_MAX)));
}

/** Shallow JSON Schema check: every key in `required[]` is present on
 *  the data object. Real production hosts run full Ajv2020 validation.
 *
 *  EXPORTED for `DOCWF-1`. The documents chat-tool lane needs the SAME check the node lane
 *  gets through `dispatchStructured`, and a second copy is how two lanes start disagreeing
 *  about what "valid" means — the drift a shared owner exists to prevent. Its limitation is
 *  real and matters most exactly where it is now reused: documents is the one feature whose
 *  `outputSchema` is ORG-AUTHORABLE, so a template can require keys whose TYPES this cannot
 *  check. That is a stated bound, not a silent one. */
export function validateAgainstSchema(data: unknown, schema: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  if (!schema || typeof schema !== 'object') return true;
  const s = schema as Record<string, unknown>;
  const required = Array.isArray(s.required) ? (s.required as string[]) : [];
  for (const key of required) {
    if (!(key in (data as Record<string, unknown>))) return false;
  }
  return true;
}

/** RFC 0032 §B.5 — derive the envelope's `originalEnvelopeType` from
 *  the response-schema for `envelope.nlToFormat.engaged` event payload.
 *  Sample heuristics: prefer the schema's `$id` last-segment, fall back
 *  to `title`, otherwise return null (caller substitutes `'structured-
 *  output'`). Production hosts that emit named envelope kinds (e.g.
 *  `prd.create`) typically carry the kind on a wrapping metadata layer;
 *  this best-effort derivation is best-effort. */
function inferEnvelopeType(schema: unknown): string | null {
  if (!schema || typeof schema !== 'object') return null;
  const s = schema as Record<string, unknown>;
  if (typeof s.$id === 'string') {
    const last = s.$id.split('/').pop();
    if (last && last.length > 0) return last.replace(/\.schema\.json$/, '');
  }
  if (typeof s.title === 'string' && s.title.length > 0) return s.title;
  return null;
}

// ── Helpers ───────────────────────────────────────────────────────

function toChatMessages(req: AiCallRequest | AiToolCallRequest): readonly ChatMessage[] {
  const out: ChatMessage[] = [];
  if (req.systemPrompt) out.push({ role: 'system', content: req.systemPrompt });
  for (const m of req.messages) out.push({ role: m.role, content: m.content });
  return out;
}

export function normalizeFinishReason(raw: string | undefined): AiCallResult['finishReason'] {
  if (!raw) return undefined;
  const r = raw.toLowerCase();
  if (['end_turn', 'stop'].includes(r)) return 'stop';
  if (['max_tokens', 'length'].includes(r)) return 'length';
  if (['safety', 'content_filter', 'refusal'].includes(r)) return 'content-filter';
  if (['tool_use', 'tool_calls'].includes(r)) return 'tool-call';
  return 'other';
}

/** ADR 1011 — a provider round as the tool loop reads it. Every adapter that
 *  hands a round to `runChatToolLoop` uses this, because the loop's completion
 *  check and argument refusal read `finishReason` and `argumentsInvalid`, and a
 *  caller that drops them turns both checks off without any error. */
export function toolRoundResult(round: { text: string; toolUses: AiToolCallResult['toolCalls']; finishReason?: string }): Pick<AiToolCallResult, 'content' | 'toolCalls' | 'finishReason'> {
  return { content: round.text, toolCalls: round.toolUses, finishReason: normalizeFinishReason(round.finishReason) };
}

/**
 * RETIRED (ADR 0549 P3). The pre-P3 provider key: a sorted-key JSON hash that
 * also folded in `credentialRefHashed`, which RFC 0150 §C excludes as a
 * transport-only field.
 *
 * Read-only, and reached only on a v2 miss, so `spec/v1/replay.md` §E dual-read
 * can still resolve an invocation-log record written before P3 instead of
 * re-firing its provider call. Nothing writes this shape any more. There is no
 * invocation-log TTL (CORRECTED 2026-12-01, ADR 1151 review): run deletion and
 * tenant erasure own these rows' lifetime.
 */
function legacyProviderKeyV1(input: Record<string, unknown>): string {
  // Stable canonical JSON: walk keys in sorted order.
  const sorted = canonicalize(input);
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    if (obj[key] !== undefined) sorted[key] = canonicalize(obj[key]);
  }
  return sorted;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * CEC-2 / RFC 0116 §43 — the per-dispatch `cachePrefixId` for the
 * `(tenant, cachePrefixId)` prompt-cache marker. Derived ONLY from the STABLE
 * cacheable prefix — model + author system prompt + tool surface
 * (names/descriptions/schemas) — and NEVER from secret material (§42: no API
 * key / BYOK credential / token) nor from the volatile `messages`. Excluding the
 * messages is load-bearing: the id (hence the marker bytes) must stay CONSTANT
 * across turns for the same prefix, or the cache would never hit. The `tenant`
 * field closes cross-tenant isolation; this id closes within-tenant
 * prefix-distinctness.
 */
function derivePrefixCacheId(req: AiCallRequest | AiToolCallRequest): string {
  const systemText = req.systemPrompt ?? '';
  const tools = 'tools' in req && Array.isArray(req.tools)
    ? req.tools.map((t) => `${t.name} ${t.description ?? ''} ${JSON.stringify(t.inputSchema ?? {})}`).join('')
    : '';
  return sha256Hex([req.model, systemText, tools].join('\u241f')); // U+241F = visible SYMBOL FOR UNIT SEPARATOR
}

function modelMatchesAllowlist(model: string, allowed: readonly string[]): boolean {
  for (const pattern of allowed) {
    if (pattern === model) return true;
    if (pattern.endsWith('*') && model.startsWith(pattern.slice(0, -1))) return true;
  }
  return false;
}

async function mapDispatchErrors<T>(provider: string, fn: () => Promise<T>): Promise<T> {
  // ADR 0556 P1 — every upstream provider call funnels through this mapper, so
  // it is the one place `openwop.provider.call` can be complete. The outcome
  // label is the CANONICAL error code this function produces, not the upstream
  // message: `details.upstreamMessage` is a provider-controlled string that has
  // been observed echoing credentials, and it is unbounded besides.
  try {
    const result = await fn();
    recordProviderCall(provider, 'ok');
    return result;
  } catch (err) {
    // Preserve AbortError → provider_timed_out before string-matching.
    if (err instanceof Error && err.name === 'AbortError') {
      recordProviderCall(provider, 'provider_timed_out');
      throw new AiProviderError('provider_timed_out', 'Provider call exceeded the configured timeout.', { provider });
    }
    if (err instanceof AiProviderError) {
      recordProviderCall(provider, classifyProviderOutcome(err));
      throw err;
    }
    // ADR 1026 — the provider stopped mid-stream. Transient, like a 5xx: the
    // structured loop and the chat retry both retry it rather than parse the
    // fragment. There is no HTTP status to report (the response was a 200).
    if (isStreamIncompleteError(err)) {
      const mapped = new AiProviderError('provider_unavailable', 'Provider stream ended without a finish reason.', { provider, reason: 'stream_incomplete', upstreamMessage: err.message.slice(0, 200) });
      recordProviderCall(provider, classifyProviderOutcome(mapped));
      throw mapped;
    }
    const msg = err instanceof Error ? err.message : String(err);
    // Provider error shapes (e.g., "anthropic_429: ...", "openai_404: ...")
    // get mapped to canonical aiProviders error codes per
    // `spec/v1/host-capabilities.md:141-154`. The provider's RAW error
    // body (which `providers/dispatch.ts` already truncates to 300
    // chars) is STASHED under `details.upstreamMessage` so audit
    // consumers can inspect it server-side, but the `AiProviderError.
    // message` itself never carries it — that prevents accidental
    // leakage of provider-side credential echoes through the run
    // event log's `node.failure.error.message` field.
    const upstreamMessage = msg.slice(0, 200);
    const match = msg.match(/^[a-z]+_(\d{3}):/i);
    // ADR 0556 P1 — built, counted, then thrown ONCE. The ladder below had six
    // throw sites; a counter at each is six chances for a new status band to
    // ship uncounted, and an outcome counter missing a band is indistinguishable
    // from that band never happening.
    const mapped = ((): AiProviderError => {
      if (!match) {
        return new AiProviderError('internal_error', 'Provider call failed — see span attributes for trace details.', { provider, upstreamMessage });
      }
      const status = Number(match[1]);
      if (status === 401 || status === 403) {
        return new AiProviderError('byok_required_but_unresolved', 'Provider rejected credential.', { provider, status, upstreamMessage });
      }
      if (status === 404) {
        return new AiProviderError('model_not_supported', 'Provider rejected model.', { provider, status, upstreamMessage });
      }
      if (status === 429) {
        return new AiProviderError('provider_rate_limited', 'Provider rate-limited.', { provider, status, upstreamMessage });
      }
      if (status >= 500) {
        return new AiProviderError('provider_unavailable', 'Provider 5xx.', { provider, status, upstreamMessage });
      }
      return new AiProviderError('invalid_request', 'Provider rejected request.', { provider, status, upstreamMessage });
    })();
    recordProviderCall(provider, classifyProviderOutcome(mapped));
    throw mapped;
  }
}

/**
 * Bound an async operation by an AbortController. The signal is
 * passed into the operation so the underlying fetch can be aborted;
 * a separate timer rejects with an `AbortError` on timeout. Honors
 * `scope.timeoutMs` with a 120s default per `DEFAULT_TIMEOUT_MS`.
 */
async function runWithTimeout<T>(scope: AdapterScope, target: { provider: string; model?: string }, op: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const timeoutMs = scope.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException(`request_timed_out_after_${timeoutMs}ms`, 'TimeoutError')), timeoutMs);
  try {
    return await op(controller.signal);
  } catch (err) {
    if (controller.signal.aborted) {
      // ADR 1238 — say so: a provider that never answered was otherwise visible
      // only as the turn's `internal_error` 120 s later (C6 smoke 2026-12-14).
      // Ids, codes and numbers only; nothing the upstream sent rides a log line.
      // A chat call also says where it was (`dispatchProgressFacts`).
      log.warn('provider_call_timed_out', {
        runId: scope.runId, nodeId: scope.nodeId, attempt: scope.attempt, timeoutMs,
        provider: target.provider, ...(target.model ? { model: target.model } : {}),
        ...dispatchProgressFacts(controller.signal), code: 'provider_timed_out',
      });
      const e = new Error(`request_timed_out_after_${timeoutMs}ms`);
      e.name = 'AbortError';
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wrap an upstream provider call in an OTel span. Follows the spec
 * taxonomy at `spec/v1/observability.md`:
 *
 *   - Span name: `openwop.activity.<provider>` (per §"Span attributes"
 *     line 217 — wraps external API calls)
 *   - Run/node attrs: `openwop.tenant_id`, `openwop.scope_id?`,
 *     `openwop.run_id`, `openwop.node_id`
 *   - Cost attrs: `openwop.cost.provider`, `openwop.cost.tokens.input`,
 *     `openwop.cost.tokens.output` (per §"Cost attribution attributes"
 *     lines 711-721)
 *   - Model + finish reason use the OTel GenAI semantic conventions
 *     (`gen_ai.*`) outside the `openwop.*` namespace.
 */
async function wrapInSpan<T extends AiCallResult | { usage?: { inputTokens?: number; outputTokens?: number }; finishReason?: string }>(
  scope: AdapterScope,
  provider: string,
  model: string,
  fn: () => Promise<T>,
): Promise<T> {
  const tracer = trace.getTracer('openwop.workflow-engine-sample');
  const span = tracer.startSpan(`openwop.activity.${provider}`, {
    attributes: {
      'openwop.tenant_id': scope.tenantId,
      ...(scope.scopeId ? { 'openwop.scope_id': scope.scopeId } : {}),
      'openwop.run_id': spanRunId(scope.runId, scope.tenantId),
      'openwop.node_id': scope.nodeId,
      'openwop.cost.provider': provider,
      'gen_ai.request.model': model,
      // ADR 1146 D5 — the GenAI chat-call set, while the telemetry family is claimed.
      ...genAiSpanAttributes(provider),
    },
  });
  try {
    const r = await fn();
    const finish = 'finishReason' in r ? r.finishReason : undefined;
    if (finish) span.setAttribute('gen_ai.response.finish_reason', finish);
    const usage = 'usage' in r ? r.usage : undefined;
    if (usage?.inputTokens != null) span.setAttribute('openwop.cost.tokens.input', usage.inputTokens);
    if (usage?.outputTokens != null) span.setAttribute('openwop.cost.tokens.output', usage.outputTokens);
    span.setAttributes(genAiSpanAttributes(provider, usage));
    span.setStatus({ code: SpanStatusCode.OK });
    return r;
  } catch (err) {
    span.setStatus({
      code: SpanStatusCode.ERROR,
      message: err instanceof Error ? err.message : String(err),
    });
    throw err;
  } finally {
    span.end();
  }
}
