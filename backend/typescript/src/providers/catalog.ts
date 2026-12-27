/**
 * Provider catalog — server-side mirror of the FE's BYOK wizard data.
 *
 * Reads the single source of truth at the repo-root `providers.json`
 * so adding a new provider model only requires editing one file. The
 * BE uses this for:
 *   - Default model fallback in `vendor.openwop-app.chat-responder`
 *     (when the FE doesn't supply `inputs.model`).
 *   - Forward-compat validation surface (future: reject unknown
 *     provider IDs at run-create with a useful error envelope).
 *
 * esbuild + tsx both handle JSON imports natively. In dev the JSON
 * lives on disk; in the production bundle it's inlined.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, parse as parsePath, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface ProviderModel {
  id: string;
  label: string;
  contextWindow: number;
  capabilities: readonly string[];
  cost?: { input: number; output: number };
  recommended?: boolean;
  /** Anthropic models whose thinking is ADAPTIVE AND ALWAYS ON (Claude Opus 5.5,
   *  Fable 5.1). They reject a manual `thinking: {type:"enabled", budget_tokens}`
   *  AND `{type:"disabled"}` with a 400; the documented request omits `thinking`
   *  (equivalent to `{type:"adaptive"}`). Read through `isAdaptiveThinkingOnly`. */
  adaptiveThinkingOnly?: boolean;
  /** Anthropic models that THINK when the request omits `thinking` (adaptive by
   *  default: every Claude generation-5 model, per the vendor's thinking table).
   *  A `quick`-class model must not carry it: the quick callers send tiny output
   *  budgets (chat auto-title 24 tokens) that thinking would use up. Pinned by
   *  test/model-catalog-quick-class.test.ts. */
  thinksByDefault?: boolean;
  /** Does this model do NATIVE web search? Present in providers.json but was
   *  absent from this type, so the SSoT and the type disagreed. Read through
   *  `host/webSearchCapability.ts`, never inline. */
  webSearch?: boolean;
}

interface ProviderConfig {
  id: string;
  label: string;
  models: readonly ProviderModel[];
  /** Ids that were once in `models` and were removed. Read by the UI, which shows a
   *  saved one as retired. Never dispatched differently: the saved choice is kept. */
  retiredModels?: ReadonlyArray<{ id: string; label: string }>;
  /** LICENSING tier for this provider's native search results — whether they may
   *  be stored as durable citations. A provider fact (it comes from the vendor's
   *  terms), not a model fact. See `host/webSearchCapability.ts`. */
  searchSuitability?: 'durable' | 'answer-only' | 'none';
  [extra: string]: unknown;
}

interface ProvidersDocument {
  providers: readonly ProviderConfig[];
  [extra: string]: unknown;
}

/**
 * Locate providers.json without hard-coding directory depth. Walks UP from this
 * module's dir checking each ancestor for `providers.json`, returning the
 * nearest. Layout-independent — resolves the repo-root providers.json whether
 * running from `src/providers/` (tsx dev) or the `lib/` esbuild bundle, and
 * finds a copy vendored alongside the bundle (Dockerfile) since the walk starts
 * at `here`. `OPENWOP_PROVIDERS_PATH` overrides for forks / tests / unusual layouts.
 *
 * (Replaces a fixed `../../../../` + `../` + `./` candidate list that was
 * calibrated for the old apps/workflow-engine monorepo layout and broke once the
 * app became its own repo with providers.json at the root.)
 */
function locateProvidersJson(): string {
  const override = process.env.OPENWOP_PROVIDERS_PATH;
  if (override) {
    if (existsSync(override)) return override;
    throw new Error(`OPENWOP_PROVIDERS_PATH is set to "${override}" but no file exists there.`);
  }
  let dir = dirname(fileURLToPath(import.meta.url));
  const fsRoot = parsePath(dir).root;
  const tried: string[] = [];
  for (;;) {
    const candidate = resolve(dir, 'providers.json');
    tried.push(candidate);
    if (existsSync(candidate)) return candidate;
    if (dir === fsRoot) break;
    dir = dirname(dir);
  }
  throw new Error(
    `providers.json not found walking up from the module dir (${tried.length} ancestors, ` +
      `${tried[0]} … ${tried[tried.length - 1]}). Set OPENWOP_PROVIDERS_PATH, or ensure ` +
      'providers.json sits at the repo root (dev) / is vendored alongside the bundle (Dockerfile, prod).',
  );
}

function loadCatalog(): ProvidersDocument {
  const raw = readFileSync(locateProvidersJson(), 'utf-8');
  return JSON.parse(raw) as ProvidersDocument;
}

const CATALOG = loadCatalog();

export function listProviders(): readonly ProviderConfig[] {
  return CATALOG.providers;
}

export function getProviderConfig(id: string): ProviderConfig | null {
  return CATALOG.providers.find((p) => p.id === id) ?? null;
}

/**
 * Provider ids advertised with `managed: true` in providers.json — the
 * "Try it free"-style tiers whose key the operator holds server-side.
 * The readiness probe cross-references these against the actually-seeded
 * managed keys so an advertised-but-unconfigured tier (dropped/unmounted
 * secret, missing env at boot) is caught at deploy time rather than on
 * the first user run. See managedProvider.ts:getManagedProviderStatuses.
 */
export function listManagedProviderIds(): readonly string[] {
  return CATALOG.providers.filter((p) => p.managed === true).map((p) => p.id);
}

/**
 * Provider ids a user may directly SELECT in the chat model picker — the
 * server-side single source of truth for "user-facing provider", mirroring the
 * FE BYOK wizard's `!p.managed && !p.hidden` predicate (ProviderGrid.tsx).
 *
 * Excludes `managed: true` tiers (the operator holds the key; reached via the
 * "Try it free" managed path, not picked by name) and `hidden: true` providers
 * (e.g. MiniMax, which sits BEHIND the managed `openwop-free` entry — advertising
 * it as selectable is a capability-honesty defect: a user can't dispatch to it
 * directly). See ADR 0164.
 */
export function listSelectableProviderIds(): readonly string[] {
  return CATALOG.providers
    .filter((p) => p.managed !== true && p.hidden !== true)
    .map((p) => p.id);
}

/**
 * Return the default model id for a provider — first `recommended: true`,
 * else first model. Used by the chat responder node when inputs.model
 * isn't supplied.
 */
/**
 * CS-GB-1 — the provider's OWN default model for a model class (providers.json
 * `classDefaults`, e.g. `{ "reasoning": "claude-opus-4-8" }`). This is what
 * makes a SAME-provider tier bump possible for multi-agent rooms: the routed
 * provider never changes (the tenant's key keeps working), only the model steps
 * up to that provider's declared class default. Returns null when the provider
 * is unknown, declares no default for the class, or the declared id has gone
 * stale against the model list (the catalog stays the source of truth).
 */
export function getClassDefault(providerId: string, modelClass: string): string | null {
  const p = getProviderConfig(providerId);
  if (!p) return null;
  const defaults = (p as { classDefaults?: unknown }).classDefaults;
  if (!defaults || typeof defaults !== 'object') return null;
  const id = (defaults as Record<string, unknown>)[modelClass];
  if (typeof id !== 'string' || id.length === 0) return null;
  return p.models.some((m) => m.id === id) ? id : null;
}

/** True when the catalog marks this model's thinking as adaptive-and-always-on
 *  (see `ProviderModel.adaptiveThinkingOnly`). An id the catalog does not list
 *  (a user-typed custom model) answers false; the Anthropic dispatcher backs that
 *  case with a one-shot retry on the documented 400. */
export function isAdaptiveThinkingOnly(providerId: string, modelId: string): boolean {
  const p = getProviderConfig(providerId);
  return p?.models.some((m) => m.id === modelId && m.adaptiveThinkingOnly === true) ?? false;
}

/**
 * #6242 — the model the host transcribes audio with when the caller names none.
 * It is the provider's catalog `quick` class default, so it moves when the catalog
 * does and can never name a model the catalog dropped. It used to be the literal
 * `gemini-2.5-flash`, which Google deprecated (re-routed from 2026-12-01) and the
 * catalog removed, so a preflight that checks the model against the catalog
 * refused the default. Google's `quick` default (`gemini-3.5-flash-lite`) is also
 * Google's own re-route target for 2.5 Flash. Falls back to the provider's default
 * model when it declares no `quick` class. Adopters that pin a transcription model
 * should call this instead of a literal.
 */
export function defaultTranscriptionModel(providerId: string): string {
  return getClassDefault(providerId, 'quick') ?? getDefaultModel(providerId);
}

export function getDefaultModel(providerId: string): string {
  const p = getProviderConfig(providerId);
  if (!p) {
    // Unknown provider — caller will fail at dispatch anyway; return
    // a safe-looking model id so the error message is descriptive.
    return `${providerId}-unknown`;
  }
  const recommended = p.models.find((m) => m.recommended);
  return (recommended ?? p.models[0])?.id ?? `${providerId}-unknown`;
}
