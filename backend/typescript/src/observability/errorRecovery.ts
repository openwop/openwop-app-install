/**
 * RFC-companion classifier: maps dispatch / aiProviders errors into a
 * small {category, action, userMessage, retryAfterMs?} tuple the
 * frontend can dispatch on without having to learn every provider's
 * vocabulary.
 *
 * Three input shapes covered:
 *   1. `AiProviderError` — canonical code from `aiProvidersHost.ts`.
 *   2. Raw `Error` with `<provider>_<status>:` preamble — thrown by
 *      `dispatchChat()` when a provider HTTP call returns non-2xx.
 *   3. Anything else (network failure, abort, structured-output parse
 *      fail) — falls through to `category: 'unknown'`.
 *
 * The classifier is pure and side-effect-free; it never logs, never
 * touches storage, never re-throws. Callers (chat responder, sample
 * dispatcher) consume the tuple to build a structured response.
 *
 * `userMessage` is the ONLY string that should be surfaced to a user-
 * facing client. Raw `Error.message` may contain provider URLs / body
 * fragments; keep it in BE logs.
 */

import { AiProviderError, type AiProviderErrorCode } from '../aiProviders/aiProvidersHost.js';
import { isStreamIncompleteError } from '../providers/dispatch.js';

export type ErrorCategory =
  | 'network'      // fetch failed, DNS, connection reset
  | 'auth'         // 401/403, credential missing, BYOK unresolved
  | 'rate_limit'   // 429
  | 'quota'        // billing / hard-cap exceeded
  | 'timeout'      // upstream took longer than the per-call AbortController
  | 'safety'       // content-policy filter
  | 'config'       // unsupported model / provider / capability missing
  | 'unknown';

export type RecoveryAction =
  | 'retry'        // transient — try again, optionally with backoff
  | 'regenerate'   // safe to re-run the same turn
  | 'reconfigure'  // user must fix BYOK / policy / model selection
  | 'sign_in'      // anon caller on a managed-tier path — sign in to unblock
  | 'abort'        // do not retry; surface as terminal failure
  | 'wait';        // throttling — wait `retryAfterMs` before retrying

export interface ClassifiedError {
  category: ErrorCategory;
  action: RecoveryAction;
  /** Hint to the caller for `wait` / `retry` actions when the upstream
   *  carried a `Retry-After` value or a documented backoff. Omitted
   *  when no concrete duration is known. */
  retryAfterMs?: number;
  /** Short, user-safe sentence. Localizable later; today plain ASCII.
   *
   *  KEEP IT TITLE-LENGTH — ONE sentence. The SPA renders this as the
   *  ErrorCard's TITLE (`chat/ErrorCard.tsx`: bold, `u-text-danger`), and the
   *  card's `detail` slot is never populated from the backend, so a
   *  multi-sentence message renders as a wall of bold red text. The error
   *  `code` is rendered separately beneath it, so the message does not need to
   *  restate it. Since ADR 0532 this string is ALSO the RFC 0053 dead-letter
   *  `reason`, which wants the same thing: one concise, redaction-safe line. */
  userMessage: string;
}

/** Match `<provider>_<status>:` preamble like `anthropic_429: ...`. */
const PROVIDER_STATUS_RE = /^([a-z][a-z0-9-]+)_(\d{3}):/;

/** Milliseconds remaining until the next UTC midnight. Used by the
 *  free-tier daily-cap classifier so callers honoring `retryAfterMs`
 *  back off for the actual remaining window (which can be anywhere
 *  from seconds to ~24h) instead of retrying in a tight loop and
 *  burning the same 401. `now` is injectable for deterministic
 *  tests; production callers omit it. */
export function msUntilNextUtcMidnight(now: Date = new Date()): number {
  const nextMidnight = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0, 0, 0, 0,
  ));
  return nextMidnight.getTime() - now.getTime();
}

function classifyProviderStatus(provider: string, status: number): ClassifiedError {
  if (status === 429) {
    return {
      category: 'rate_limit',
      action: 'wait',
      // No `retryAfterMs`: the provider's wait is not carried this far, and short
      // waits were already retried in `providers/dispatch.ts` (ADR 1238 D7), so a
      // 429 that gets here can mean minutes or hours. Never invent a number.
      userMessage: `${provider} is rate-limiting requests. Wait a while before trying again.`,
    };
  }
  if (status === 401 || status === 403) {
    return {
      category: 'auth',
      action: 'reconfigure',
      userMessage: `${provider} rejected the API key (HTTP ${status}). Reconfigure your BYOK key.`,
    };
  }
  if (status === 402) {
    return {
      category: 'quota',
      action: 'reconfigure',
      userMessage: `${provider} reported the account is out of credit (HTTP 402). Top up or switch providers.`,
    };
  }
  if (status === 408) {
    return {
      category: 'timeout',
      action: 'retry',
      userMessage: `${provider} timed out the request. Retrying usually works.`,
    };
  }
  if (status === 400 || status === 422) {
    return {
      category: 'config',
      action: 'reconfigure',
      userMessage: `${provider} rejected the request shape (HTTP ${status}). Check the model id or prompt size.`,
    };
  }
  if (status >= 500) {
    return {
      category: 'network',
      action: 'retry',
      userMessage: `${provider} returned a server error (HTTP ${status}). This is usually transient.`,
    };
  }
  return {
    category: 'unknown',
    action: 'abort',
    userMessage: `${provider} rejected the request (HTTP ${status}).`,
  };
}

/** Map an `AiProviderError` code to a classification. */
function classifyAiProviderError(err: AiProviderError): ClassifiedError {
  // Managed-provider codes (`providers/managedProvider.ts`) reach this
  // classifier via the deliberate `as AiProviderErrorCode` cast in
  // `executor.ts:emitTerminalFailure` — the executor wraps the
  // terminal `{code, message}` into an AiProviderError so all run-
  // failed events get the same classifier output. The codes are not
  // in the `AiProviderErrorCode` union (they originate outside the
  // aiProviders host), so handle them explicitly here before the
  // typed switch; without this, every free-tier sign-in failure
  // renders as the generic "Something went wrong" default arm.
  const codeString = err.code as string;
  if (codeString === 'sign_in_required') {
    return {
      category: 'auth',
      action: 'sign_in',
      userMessage: 'Sign in to use the free tier.',
    };
  }
  if (codeString === 'daily_limit_reached') {
    // The free-tier cap resets at 00:00 UTC, which could be anywhere
    // from a few seconds to ~24 hours away. Compute the actual
    // remaining window so callers that honor `retryAfterMs` (the
    // FE chat recovery surface, automated retry policies) back off
    // for the right duration instead of retrying in seconds and
    // burning the same 401. Same telemetry shape as
    // `provider_rate_limited` above, just with a much larger window.
    return {
      category: 'rate_limit',
      action: 'wait',
      retryAfterMs: msUntilNextUtcMidnight(),
      userMessage: 'You have hit the free-tier daily limit. It resets at 00:00 UTC, or add your own API key to keep going.',
    };
  }
  if (codeString === 'replay_source_missing') {
    // ADR 0531 — a replay reached a side effect it must not fire. Same shape as
    // the three above: a host condition, not a provider one, so it is not in
    // the `AiProviderErrorCode` union and would otherwise render as the generic
    // "Something went wrong" default arm.
    //
    // This matters more than the usual ErrorCard case because THREE surfaces
    // read this one string — the SPA's ErrorCard, the run-failure
    // notification, and (since ADR 0532) the RFC 0053 dead-letter `reason`. A
    // sink built for inspectability whose reason says "check the logs" is not
    // inspectable.
    //
    // `abort`, not `retry`: retrying a replay reproduces the same refusal. The
    // fix is to inspect the source run, or to classify the node so the ADR 0341
    // fast path serves its recorded outcome instead of executing it.
    return {
      category: 'config',
      action: 'abort',
      userMessage:
        'This replay stopped rather than repeat a real action the original run already performed.',
    };
  }
  // A CONNECTED ACCOUNT the provider refused (feature.assistant ingest, and any
  // node that names its refusal). These fell to the generic "Something went
  // wrong. Check the server logs." default arm, which an owner cannot act on,
  // and a scheduled loop then re-notified it on every tick. Each names the fix.
  const CONNECTION_REFUSALS: Record<string, ClassifiedError> = {
    connection_reauth_required: {
      category: 'auth',
      action: 'reconfigure',
      userMessage: 'The connected account needs to sign in again. Reconnect it in Connections.',
    },
    connection_scope_missing: {
      category: 'auth',
      action: 'reconfigure',
      userMessage: 'The connected account is missing a permission this workflow needs. Reconnect it in Connections and grant the requested access.',
    },
    connection_forbidden: {
      category: 'auth',
      action: 'reconfigure',
      userMessage: 'The provider refused the connected account. Check the connection in Connections.',
    },
    provider_api_disabled: {
      category: 'config',
      action: 'abort',
      userMessage: "The provider's API is disabled for this app. An administrator must enable it.",
    },
    upstream_unavailable: {
      category: 'network',
      action: 'retry',
      userMessage: 'The provider could not be reached. It will be retried on the next run.',
    },
  };
  if (Object.prototype.hasOwnProperty.call(CONNECTION_REFUSALS, codeString)) return CONNECTION_REFUSALS[codeString]!;
  if (codeString === 'managed_unavailable') {
    return {
      category: 'network',
      action: 'retry',
      userMessage: 'The free tier is temporarily unavailable. Retry, or add your own API key to keep going.',
    };
  }
  if (codeString === 'managed_request_refused' || codeString === 'managed_not_offered') {
    // The message is the host's own sentence (`managedProvider.ts`), and a retry of the
    // same request gets the same answer.
    return { category: 'config', action: 'reconfigure', userMessage: err.message };
  }
  switch (err.code) {
    case 'provider_not_supported':
    case 'model_not_supported':
    case 'model_not_allowed':
    case 'host_capability_missing':
    case 'invalid_request':
      return {
        category: 'config',
        action: 'reconfigure',
        userMessage: 'The selected provider, model, or feature is not available on this host. Pick a different one.',
      };
    case 'provider_policy_denied':
      // One wire code for every policy refusal; the cause rides `reason`
      // (capabilities.md "Wire-format error"). Keep the specific guidance.
      if (err.details.reason === 'byok_required' || err.details.reason === 'byok_required_but_unresolved') {
        return {
          category: 'auth',
          action: 'reconfigure',
          userMessage: 'Host policy requires your own API key for this provider. Add or update your key in the settings.',
        };
      }
      if (err.details.reason === 'model_not_allowed') {
        return {
          category: 'config',
          action: 'reconfigure',
          userMessage: 'The host policy does not allow this model for the current tenant or scope. Pick a different one.',
        };
      }
      return {
        category: 'config',
        action: 'reconfigure',
        userMessage: 'The host policy denies this provider for the current tenant or scope.',
      };
    case 'byok_required':
    case 'byok_required_but_unresolved':
      return {
        category: 'auth',
        action: 'reconfigure',
        userMessage: 'This provider needs a BYOK credential. Add or update your key in the settings.',
      };
    case 'provider_rate_limited':
      return {
        category: 'rate_limit',
        action: 'wait',
        // No `retryAfterMs`, for the reason in `classifyProviderStatus`.
        userMessage: 'The upstream provider is rate-limiting. Wait a while before trying again.',
      };
    case 'provider_unavailable':
      return {
        category: 'network',
        action: 'retry',
        userMessage: 'The upstream provider is temporarily unavailable. Retry should clear it.',
      };
    case 'provider_timed_out':
      return {
        category: 'timeout',
        action: 'retry',
        userMessage: 'The provider request exceeded the per-call timeout. Retry, or try a shorter prompt.',
      };
    case 'safety_filter':
    case 'content_filtered':
      return {
        category: 'safety',
        action: 'regenerate',
        userMessage: 'The provider declined the request under its content policy. Try rephrasing the prompt.',
      };
    case 'structured_output_invalid':
      return {
        category: 'config',
        action: 'regenerate',
        userMessage: 'The model could not produce JSON matching the required schema. Try a different model or simplify the schema.',
      };
    case 'internal_error':
    default: {
      const m = PROVIDER_STATUS_RE.exec(err.message);
      if (m && m[1] && m[2]) {
        const status = Number(m[2]);
        if (Number.isFinite(status)) return classifyProviderStatus(m[1], status);
      }
      return { category: 'unknown', action: 'abort', userMessage: 'Something went wrong. Check the server logs.' };
    }
  }
}

/** Heuristic for raw `fetch` failures (AbortError, network refused, etc.). */
function classifyNativeError(err: Error): ClassifiedError | null {
  const msg = err.message ?? '';
  if (err.name === 'AbortError' || /aborted|cancelled/i.test(msg)) {
    return { category: 'timeout', action: 'abort', userMessage: 'Request was cancelled.' };
  }
  if (/timed?[ -]out|etimedout|deadline/i.test(msg)) {
    return { category: 'timeout', action: 'retry', userMessage: 'The request timed out. Retry usually works.' };
  }
  if (/econnrefused|enotfound|network|fetch failed|getaddrinfo/i.test(msg)) {
    return { category: 'network', action: 'retry', userMessage: 'Network error reaching the upstream provider. Check connectivity.' };
  }
  return null;
}

/** Host refusals whose message names the cause, and the cap that keeps it one line. */
const STATED_REFUSAL_CODES: ReadonlySet<string> = new Set(['conflict', 'not_found', 'validation_error']);

/**
 * Typed refusals a pack node returns with a FIXED, author-written message: the
 * message names the cause and the fix, so it is the user message too.
 *
 * Before this list a campaign orchestration on a channel-less brief failed with
 * `no_channels_enabled` ("Every channel was skipped because the brief enables
 * none of them…") and its "Workflow failed" notice said "Something went wrong.
 * Check the server logs." (CC-NOTIFY-1, 2026-11-27).
 *
 * Admission rule, pinned by `test/run-failed-pack-stated-refusal.test.ts`: every
 * pack return site of a listed code uses a plain string-literal message (no
 * template, no interpolated error text). A code the host also raises with its own
 * wording elsewhere (`forbidden_scope`, `org_required`) stays out.
 */
export const PACK_STATED_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'brief_changed',
  'brief_required',
  'capability_missing',
  'commerce_off',
  'empty_audience',
  'empty_sequence',
  'extraction_ungrounded',
  'generation_ungrounded',
  'intent_required',
  'invalid_inputs',
  'kernel_stale',
  'no_channels_enabled',
  'policy_disabled',
  'preflight_blocked',
  'registration_not_recorded',
  'run_context_required',
]);
const STATED_REFUSAL_MAX = 200;

/**
 * Classify a run's terminal failure from the `{code, message}` pair the executor
 * records. A node that refuses with `conflict`, `not_found` or `validation_error`
 * (an `OpenwopError` thrown on a missing input, say) already says what is wrong,
 * so its message is the user message: the generic arm's "Check the server logs"
 * gave the run's owner nothing to act on. A pack node's typed refusal in
 * `PACK_STATED_REFUSAL_CODES` is treated the same way. Every other code
 * classifies as before.
 * The caller scrubs secrets from `message` first.
 */
export function classifyTerminalFailure(error: { code: string; message: string }): ClassifiedError {
  // An approval gate a person rejected, or one that timed out and auto-rejected
  // (both `approval_rejected`, executor / interrupts / approvalGateTimeout). It is a
  // decision, not a fault, so "Check the server logs" sent owners hunting for a
  // bug that did not exist (casavoga-d8, run bb1435ce). The sentence is the
  // host's: the gate's message and any reject note are never echoed here.
  if (error.code === 'approval_rejected') {
    return /timed out/i.test(error.message)
      ? { category: 'timeout', action: 'abort', userMessage: 'Nobody decided this approval in time, so it was rejected and the run stopped.' }
      : { category: 'unknown', action: 'abort', userMessage: 'An approver rejected this step, so the run stopped.' };
  }
  const stated = error.message.replace(/\s+/g, ' ').trim();
  if ((STATED_REFUSAL_CODES.has(error.code) || PACK_STATED_REFUSAL_CODES.has(error.code)) && stated) {
    return {
      category: 'config',
      action: 'abort',
      userMessage: stated.length > STATED_REFUSAL_MAX ? `${stated.slice(0, STATED_REFUSAL_MAX - 1)}\u2026` : stated,
    };
  }
  return classifyDispatchError(new AiProviderError(error.code as AiProviderErrorCode, error.message));
}

/**
 * Classify any error thrown from the dispatch path into a structured
 * recovery hint. Pure function: no logging, no I/O.
 */
export function classifyDispatchError(err: unknown): ClassifiedError {
  if (err instanceof AiProviderError) {
    return classifyAiProviderError(err);
  }
  // ADR 1026 — the raw form a managed/chat dispatch propagates unmapped.
  if (isStreamIncompleteError(err)) {
    return { category: 'network', action: 'retry', userMessage: 'The provider stopped partway through its reply. Retry usually works.' };
  }
  if (err instanceof Error) {
    const m = PROVIDER_STATUS_RE.exec(err.message);
    if (m && m[1] && m[2]) {
      const status = Number(m[2]);
      if (Number.isFinite(status)) return classifyProviderStatus(m[1], status);
    }
    const native = classifyNativeError(err);
    if (native) return native;
    return { category: 'unknown', action: 'abort', userMessage: 'Something went wrong. Check the server logs.' };
  }
  return { category: 'unknown', action: 'abort', userMessage: 'Something went wrong. Check the server logs.' };
}
