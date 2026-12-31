/**
 * RFC 0026 — `provider.usage` event emitter for the reference
 * workflow-engine.
 *
 * Pure-function helpers that extract usage data from each supported
 * provider's response shape and project it onto the canonical
 * `providerUsage` payload (per `schemas/run-event-payloads.schema.json
 * #/$defs/providerUsage`). The emitter site itself lives in
 * `providers/dispatch.ts` — it calls `ctx.emit('provider.usage',
 * payload)` after each provider invocation.
 *
 * Per RFC 0026 §B: emit BEFORE the corresponding `node.completed`.
 * Per RFC 0026 §D: payload MUST NOT carry credentialRef strings or
 * prompt/response substrings. The per-provider `extract*Usage` helpers this
 * docblock used to name were removed once their only caller went: the live
 * emitter (`aiProviders/aiProvidersHost.ts`) passes already-counted tokens to
 * `buildProviderUsagePayloadFromTokens`, which never sees a raw response.
 */

import { listProviders } from './catalog.js';

/** Canonical RFC 0026 `providerUsage` payload shape. */
export interface ProviderUsagePayload {
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens?: number;
  costEstimateUsd?: number;
  currency?: string;
  /** True only when the call was answered from an LLM RESPONSE cache, so no
   *  provider was called and nothing was billed. The only stored answers this host
   *  serves are recorded ones (replay, recovery), and a replay repeats the source's
   *  payload as it was, so no live call sets this. It is here for the shape and for
   *  older recorded payloads. Provider prefix reuse is `cacheReadTokens`. */
  cacheHit?: boolean;
  /** RFC 0116 — cost-only prompt-prefix cache token split. Optional, integer ≥0;
   *  NOT replay-asserted (omittable on replay, like costEstimateUsd); a hit-vs-
   *  miss difference MUST NOT change inputTokens/outputTokens or the envelope. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  nodeId?: string;
  traceId?: string;
}

/** Static rate table for advisory `costEstimateUsd` computation.
 *  Conservative public-list-price snapshot — hosts SHOULD refresh
 *  periodically. Numbers are USD per 1M tokens, separated for input
 *  vs output. Returns undefined when the model isn't in the table
 *  (per RFC 0026 §A: hosts SHOULD omit rather than emit 0). */
const RATE_TABLE: Readonly<Record<string, { input: number; output: number }>> = {
  // Anthropic
  'claude-3-5-sonnet-20240620': { input: 3.0, output: 15.0 },
  'claude-3-5-sonnet-20241022': { input: 3.0, output: 15.0 },
  'claude-3-opus-20240229': { input: 15.0, output: 75.0 },
  'claude-3-haiku-20240307': { input: 0.25, output: 1.25 },
  // OpenAI
  'gpt-4o': { input: 2.5, output: 10.0 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'gpt-4': { input: 30.0, output: 60.0 },
  'o1-preview': { input: 15.0, output: 60.0 },
  'o1-mini': { input: 3.0, output: 12.0 },
  // Google
  'gemini-1.5-pro': { input: 1.25, output: 5.0 },
  'gemini-1.5-flash': { input: 0.075, output: 0.3 },
};

/**
 * Prefix fallback so a newly-dated model snapshot (e.g. a future
 * `claude-sonnet-4-*` or `gemini-2.5-flash-*`) still resolves an advisory
 * rate instead of silently dropping `costEstimateUsd` (INT-3). LONGEST prefix
 * wins, so `claude-opus-4` beats `claude`. Numbers are USD per 1M tokens, a
 * conservative public-list-price snapshot — still advisory; hosts SHOULD
 * refresh. Covers the model families the managed tier and BYOK actually use
 * (Claude 4.x, GPT-4.1/4o/o-series, Gemini 2.x, MiniMax).
 */
const PREFIX_RATE_TABLE: ReadonlyArray<readonly [string, { input: number; output: number }]> = [
  // Anthropic Claude 4.x + 3.x families
  ['claude-opus-4', { input: 15.0, output: 75.0 }],
  ['claude-sonnet-4', { input: 3.0, output: 15.0 }],
  ['claude-haiku-4', { input: 0.8, output: 4.0 }],
  ['claude-3-7-sonnet', { input: 3.0, output: 15.0 }],
  ['claude-3-5-haiku', { input: 0.8, output: 4.0 }],
  ['claude-3-5-sonnet', { input: 3.0, output: 15.0 }],
  ['claude-3-opus', { input: 15.0, output: 75.0 }],
  ['claude-3-haiku', { input: 0.25, output: 1.25 }],
  // OpenAI
  ['gpt-4.1-mini', { input: 0.4, output: 1.6 }],
  ['gpt-4.1-nano', { input: 0.1, output: 0.4 }],
  ['gpt-4.1', { input: 2.0, output: 8.0 }],
  ['gpt-4o-mini', { input: 0.15, output: 0.6 }],
  ['gpt-4o', { input: 2.5, output: 10.0 }],
  ['o3-mini', { input: 1.1, output: 4.4 }],
  ['o3', { input: 10.0, output: 40.0 }],
  ['o1-mini', { input: 3.0, output: 12.0 }],
  ['o1', { input: 15.0, output: 60.0 }],
  // Google Gemini 2.x / 1.5
  // #6242 (2026-11-24) — KEPT on purpose although the catalog dropped both ids
  // (deprecated 2026-11-02). A caller may still pin them, and Google bills them at
  // these prices until it re-routes them on 2026-12-01: 2.5 Flash to 3.5 Flash-Lite
  // ($0.30/$2.50, the same as this row) and 2.5 Pro to 3.8 Flash ($0.75/$3.75, below
  // this row, so the estimate errs high). Deleting a row makes the estimate
  // undefined, which reads as $0, and a cost ceiling then cannot fire (H2 above).
  ['gemini-2.5-pro', { input: 1.25, output: 10.0 }],
  ['gemini-2.5-flash', { input: 0.3, output: 2.5 }],
  ['gemini-2.0-flash', { input: 0.1, output: 0.4 }],
  ['gemini-1.5-pro', { input: 1.25, output: 5.0 }],
  ['gemini-1.5-flash', { input: 0.075, output: 0.3 }],
  // MiniMax
  ['minimax', { input: 0.2, output: 1.1 }],
  ['abab', { input: 0.2, output: 1.1 }],
];

/**
 * ADR 0889 post-merge review H2 — the model catalog (`providers.json`, the SSoT the
 * model picker reads) prices every model it lists, per 1K tokens. The static tables
 * above predate it and miss every current family (Claude 5, GPT-5.x, Gemini 3.x), so
 * a cost ceiling keyed on this estimate could not fail for them. An EXACT catalog id
 * wins; the tables remain the fallback for dated snapshots the catalog does not list.
 */
function catalogRate(model: string): { input: number; output: number } | undefined {
  let providers: ReturnType<typeof listProviders>;
  try { providers = listProviders(); } catch { return undefined; }
  for (const p of providers) {
    const m = p.models.find((x) => x.id === model);
    if (m?.cost) return { input: m.cost.input * 1000, output: m.cost.output * 1000 };
  }
  return undefined;
}

function rateForModel(model: string): { input: number; output: number } | undefined {
  const fromCatalog = catalogRate(model);
  if (fromCatalog) return fromCatalog;
  const exact = RATE_TABLE[model];
  if (exact) return exact;
  let best: { input: number; output: number } | undefined;
  let bestLen = -1;
  for (const [prefix, rate] of PREFIX_RATE_TABLE) {
    if (model.startsWith(prefix) && prefix.length > bestLen) {
      best = rate;
      bestLen = prefix.length;
    }
  }
  return best;
}

/** Estimate the USD cost of a model call from the per-1M-token RATE_TABLE. Returns
 *  `undefined` for an unpriced model (callers show 0 — no fabricated cost). The ONE
 *  cost-estimation source; reused by the usage rollup (ADR 0118 Phase 5) so there is
 *  no second rate table to drift. */
export function computeCostUsd(model: string, inputTokens: number, outputTokens: number): number | undefined {
  const rate = rateForModel(model);
  if (!rate) return undefined;
  // Rates are per-1M-tokens; cost = (inputTokens * inputRate + outputTokens * outputRate) / 1e6
  return (inputTokens * rate.input + outputTokens * rate.output) / 1_000_000;
}

/** Build the canonical `providerUsage` payload from already-extracted
 *  token counts (the normalized shape `providers/dispatch.ts` returns
 *  to its callers). Use this at emission sites that consume
 *  `DispatchResult`-style values instead of the raw provider response.
 *
 *  Per RFC 0026 §D: the payload still MUST NOT carry credentialRef,
 *  prompt/response substrings, or tool call args/results. Callers
 *  passing `inputTokens` / `outputTokens` directly are inherently
 *  payload-free; this helper only adds `costEstimateUsd` from the
 *  static rate table.
 */
export function buildProviderUsagePayloadFromTokens(
  providerId: string,
  model: string,
  inputTokens: number,
  outputTokens: number,
  opts: { totalTokens?: number; nodeId?: string; traceId?: string; cacheReadTokens?: number; cacheWriteTokens?: number } = {},
): ProviderUsagePayload {
  const totalTokens = opts.totalTokens ?? inputTokens + outputTokens;
  const costEstimateUsd = computeCostUsd(model, inputTokens, outputTokens);
  const payload: ProviderUsagePayload = {
    provider: providerId,
    model,
    inputTokens,
    outputTokens,
    totalTokens,
  };
  if (costEstimateUsd !== undefined) {
    payload.costEstimateUsd = costEstimateUsd;
    payload.currency = 'USD';
  }
  if (opts.nodeId !== undefined) payload.nodeId = opts.nodeId;
  if (opts.traceId !== undefined) payload.traceId = opts.traceId;
  // RFC 0116 — cost-only prompt-prefix cache token split (NOT replay-asserted;
  // never changes inputTokens/outputTokens). Emitted only when present (>0 or 0
  // on a real cross-tenant miss); omit entirely when the provider didn't report.
  if (typeof opts.cacheReadTokens === 'number') payload.cacheReadTokens = opts.cacheReadTokens;
  if (typeof opts.cacheWriteTokens === 'number') payload.cacheWriteTokens = opts.cacheWriteTokens;
  return payload;
}

