/**
 * Variables runtime — in-process per-run variable bag for the
 * workflow-engine sample.
 *
 * Per `spec/v1/workflow-definition.schema.json §variables` and the
 * `conformance-identity` fixture contract (per
 * `conformance/fixtures.md §conformance-identity`): a workflow
 * declares `variables[]` with optional `defaultValue`. At run-create
 * time, the variable bag is seeded from those defaults, with
 * `POST /v1/runs.inputs` overriding by variable name. Runtime nodes
 * MAY read/mutate variables (full mid-run mutation surface is future
 * scope — see HVMAP-2 in `aiEnvelope.contractRefusal` family).
 *
 * Snapshot surface: `GET /v1/runs/{runId}` returns
 * `RunSnapshot.variables: { [name]: value }` so the conformance
 * suite can assert "what went in comes back out."
 *
 * DURABILITY (ENG-3): the in-process Map is a write-through CACHE in front of
 * the kv Storage. `seedRunVariables` / `setRunVariable` persist the run's bag,
 * and `hydrateRunVariables(runId)` reloads it — the executor calls hydrate
 * before executing a run, so a run re-dispatched by the sweeper on ANOTHER
 * instance recovers its variable bag instead of running with an empty one.
 * When storage isn't wired (a unit test without host-ext init) it degrades to
 * in-memory-only, exactly as before.
 */

import { tryDurableStorage } from './durable/durableStore.js';
import { createLogger } from '../observability/logger.js';
import { stripKnownRunSecrets } from '../byok/ephemeralRunSecrets.js';

const log = createLogger('host.variablesRuntime');

interface VariableDecl {
  readonly name: string;
  readonly defaultValue?: unknown;
}

const runVariables = new Map<string, Map<string, unknown>>();

const KEY_PREFIX = 'runvars:';
const key = (runId: string): string => `${KEY_PREFIX}${runId}`;

/** Write-through the whole bag for `runId` to durable storage (fire-and-forget;
 *  the bags are small). No-op when storage isn't wired. */
function persistBag(runId: string): void {
  const storage = tryDurableStorage();
  if (!storage) return;
  const value = storedBag(runId);
  const put = async (): Promise<void> => {
    try {
      await storage.kvSet(key(runId), value);
      storedAs.set(runId, value);
    } catch (err) {
      log.warn('run_variables_persist_failed', { runId, error: err instanceof Error ? err.message : String(err) });
    }
  };
  // One write at a time per run, so an older value can never land last.
  const before = pendingWrites.get(runId);
  const write: Promise<void> = (before ? before.then(put) : put()).finally(() => {
    if (pendingWrites.get(runId) === write) pendingWrites.delete(runId);
  });
  pendingWrites.set(runId, write);
}

/** The stored value this process last wrote or read, per run. When the store holds anything
 *  else, another instance has written since and the cached bag is old. */
const storedAs = new Map<string, string>();

/** Writes `persistBag` started and has not seen finish, per run. */
const pendingWrites = new Map<string, Promise<void>>();

/**
 * Make the stored bag the run's last word, and wait for it. Called before a child run is
 * marked finished: its parent may be resumed by another instance, which can only read the
 * stored copy. Throws when the store does. A run that resumed here read the stored bag first
 * (`refreshRunVariables`), so this never puts an older one back.
 */
export async function saveRunVariables(runId: string): Promise<void> {
  const storage = tryDurableStorage();
  if (!storage || !runVariables.has(runId)) return;
  await pendingWrites.get(runId);
  const value = storedBag(runId);
  if (storedAs.get(runId) === value) return;
  await storage.kvSet(key(runId), value);
  storedAs.set(runId, value);
}

/**
 * The variables a FINISHED run left behind, from the store. This process may hold an older
 * copy: it started the run, and another instance finished it. `null` when nothing is stored.
 */
export async function finishedRunVariables(runId: string): Promise<Record<string, unknown> | null> {
  return tryDurableStorage() ? readPersistedRunVariables(runId) : snapshotRunVariables(runId);
}

function storedBag(runId: string): string {
  const bag = runVariables.get(runId);
  const obj = bag ? Object.fromEntries(bag.entries()) : {};
  // ADR 0779 D4 (grade-code BYOKCD-2) — a node can `ctx.variables.set` a value
  // that carries a key it was handed; the bag is persisted, so it gets the same
  // known-run-secret scrub as the scheduler snapshot (JSON first, so the walker
  // sees exactly what was always written). The in-memory bag keeps the value.
  const persisted = stripKnownRunSecrets(JSON.parse(JSON.stringify(obj)) as unknown);
  return JSON.stringify(persisted);
}

/**
 * Load a run's variable bag from durable storage into the in-memory cache —
 * the executor calls this before executing a (possibly re-dispatched) run so
 * variables survive a cross-instance hand-off (ENG-3). A run already in the
 * cache is left as-is (the live bag wins). No-op without storage.
 */
export async function hydrateRunVariables(runId: string): Promise<void> {
  if (runVariables.has(runId)) return;
  const storage = tryDurableStorage();
  if (!storage) return;
  try {
    const raw = await storage.kvGet(key(runId));
    if (!raw) return;
    const obj = JSON.parse(raw) as Record<string, unknown>;
    runVariables.set(runId, new Map(Object.entries(obj)));
    storedAs.set(runId, raw);
  } catch (err) {
    log.warn('run_variables_hydrate_failed', { runId, error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * `hydrateRunVariables` for a run that is CONTINUING. This process may have cached the bag
 * before the run waited, and another instance may have run the next steps, so a cached bag
 * is kept only while the store still holds what this process last put there. Keeping it
 * matters: the cached bag has the live values, the stored one has known secrets scrubbed.
 * A failed read throws: going on with an old bag would save it over the newer one.
 */
export async function refreshRunVariables(runId: string): Promise<void> {
  const storage = tryDurableStorage();
  if (!storage) return;
  await pendingWrites.get(runId);
  const raw = await storage.kvGet(key(runId));
  if (!raw || (runVariables.has(runId) && storedAs.get(runId) === raw)) return;
  runVariables.set(runId, new Map(Object.entries(JSON.parse(raw) as Record<string, unknown>)));
  storedAs.set(runId, raw);
}

/**
 * Read authoritative historical evidence without consulting or changing a live
 * run's cache (ADR 0964 D1). Retention/deletion owns the durable key; a warm
 * cache must never resurrect it for replay. Storage errors propagate so the
 * replay caller can fail closed. A malformed or missing bag supplies no evidence.
 */
export async function readPersistedRunVariables(runId: string): Promise<Record<string, unknown> | null> {
  const storage = tryDurableStorage();
  if (!storage) return null;
  const raw = await storage.kvGet(key(runId));
  if (!raw) return null;
  const value: unknown = JSON.parse(raw);
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * Build the initial variable bag for a new run. `variableDecls` comes
 * from `workflow.variables[]`; `inputs` is `POST /v1/runs.inputs`
 * (typically an object keyed by variable name, but the function
 * tolerates non-object inputs by treating them as "no overrides").
 *
 * Precedence: `inputs[name]` (if present) > `defaultValue` (if
 * declared) > omitted. Variables without an input override AND
 * without a default are not seeded — the read surface returns
 * `undefined` for them, which `JSON.stringify` collapses to "key
 * absent." Callers that need a stricter "MUST seed" contract
 * should validate via the workflow's inputSchema before calling.
 */
/**
 * RFC 0124 G1 — translate a run's `configurable` overlay (keyed by the BARE chain
 * parameter name — the portable override key) onto the deferred workflow's
 * collision-safe prefixed variable names, producing an `inputs`-shaped overlay that
 * {@link seedRunVariables} consumes. A `configurable` override WINS over any
 * `inputs` value for the same materialized variable. A bare name in `inputs` binds
 * the same way, unless `inputs` already carries the prefixed name (CC-JOURNEY-1).
 * Returns `inputs` unchanged for a non-deferred workflow (no
 * `metadata.deferredParameterAliases`) or when there is nothing to translate.
 *
 * This is what makes the deferred-mode bare-param override actually reach the bag:
 * `POST /v1/runs {configurable:{productIdea:'…'}}` → `variables[<prefixed>]` = '…',
 * resolved by the executor per run; a `:fork` re-applies the inherited/overridden
 * `configurable` the same way (replay/fork determinism).
 */
export function deferredConfigurableInputs(
  definition: { metadata?: Record<string, unknown> } | undefined,
  configurable: Record<string, unknown> | undefined,
  inputs: unknown,
): unknown {
  const aliases = definition?.metadata?.deferredParameterAliases as Record<string, string> | undefined;
  if (!aliases) return inputs;
  const inputsObj = inputs && typeof inputs === 'object' && !Array.isArray(inputs) ? (inputs as Record<string, unknown>) : undefined;
  const hasConfigurable = Boolean(configurable) && typeof configurable === 'object';
  const has = (o: Record<string, unknown>, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
  // CC-JOURNEY-1: a bare param name in `inputs` binds too. A dispatched child
  // gets its per-item inputs keyed by the bare name (core.dispatch
  // nextWorkerInputs), and a v2 caller cannot put a bare key in the closed
  // `configurable`. Before this, both reached the bag as an unknown key and every
  // node read undefined. An input already keyed by the prefixed variable wins
  // over its bare alias, and `configurable` still wins over both.
  const bareInInputs = inputsObj !== undefined && Object.entries(aliases).some(([bare, varName]) => has(inputsObj, bare) && !has(inputsObj, varName));
  if (!hasConfigurable && !bareInInputs) return inputs;
  const base: Record<string, unknown> = inputsObj ? { ...inputsObj } : {};
  for (const [bare, varName] of Object.entries(aliases)) {
    if (inputsObj && has(inputsObj, bare) && !has(inputsObj, varName)) base[varName] = inputsObj[bare];
    if (hasConfigurable && has(configurable!, bare)) base[varName] = configurable![bare];
  }
  return base;
}

export function seedRunVariables(
  runId: string,
  variableDecls: ReadonlyArray<VariableDecl> | undefined,
  inputs: unknown,
): void {
  const bag = new Map<string, unknown>();
  const inputsObj =
    inputs && typeof inputs === 'object' && !Array.isArray(inputs)
      ? (inputs as Record<string, unknown>)
      : undefined;
  for (const decl of variableDecls ?? []) {
    if (!decl || typeof decl.name !== 'string' || decl.name.length === 0) continue;
    if (inputsObj && Object.prototype.hasOwnProperty.call(inputsObj, decl.name)) {
      bag.set(decl.name, inputsObj[decl.name]);
    } else if ('defaultValue' in decl) {
      bag.set(decl.name, decl.defaultValue);
    }
    // else: absent — caller's inputSchema validation decides whether
    // that's an error. The runtime doesn't gate on `required`.
  }
  runVariables.set(runId, bag);
  persistBag(runId);
}

/**
 * Snapshot the variable bag for `runId` as a plain object. Returns
 * `null` if no bag exists (the run was never seeded — e.g., the
 * sample's older code path on a fixture without `variables[]`).
 * Snapshot-shape callers should use `undefined` collapse on the
 * `RunSnapshot.variables` field when this returns null.
 */
export function snapshotRunVariables(runId: string): Record<string, unknown> | null {
  const bag = runVariables.get(runId);
  if (!bag) return null;
  return Object.fromEntries(bag.entries());
}

/**
 * Seal a completed run's cached bag with the SAME known-secret scrub its durable
 * copy already receives (ADR 0779 D4 / ADR 0964 D1). Call before releasing that
 * run's secret registry: its parent may read this cache after the child returns,
 * when the child-only key would otherwise no longer be known to the scrubber.
 * Active bags retain their live values until completion; no new store is created.
 */
export function redactCompletedRunVariables(runId: string): void {
  const bag = runVariables.get(runId);
  if (!bag) return;
  const serialized = JSON.parse(JSON.stringify(Object.fromEntries(bag.entries()))) as Record<string, unknown>;
  const redacted = stripKnownRunSecrets(serialized);
  runVariables.set(runId, new Map(Object.entries(redacted)));
}

/**
 * Set a single variable. Future scope (HVMAP-2 mid-run mutation seam)
 * will expose this via a `POST /v1/host/openwop-app/test/runs/:runId/
 * variables` endpoint; today only the suite-init seeding path uses
 * it (via `seedRunVariables`).
 */
export function setRunVariable(runId: string, name: string, value: unknown): void {
  let bag = runVariables.get(runId);
  if (!bag) {
    bag = new Map<string, unknown>();
    runVariables.set(runId, bag);
  }
  bag.set(name, value);
  persistBag(runId);
}

/** Drop the bag for `runId` (memory + durable). Grade-data G4 correction
 *  (2026-07-09): the durable row's deletion is owned by the STORAGE cascades
 *  (`deleteRun` / `pruneTerminalRuns` / `deleteAllTenantData` delete the
 *  `runvars:<id>` kv key directly — an earlier comment here claimed cascade
 *  wiring that didn't exist). This helper remains for test-seam resets and
 *  any host-side caller that retires a bag mid-lifecycle. */
export function clearRunVariables(runId: string): void {
  runVariables.delete(runId);
  storedAs.delete(runId);
  const storage = tryDurableStorage();
  if (storage) {
    void storage.kvDelete(key(runId)).catch((err) => {
      log.warn('run_variables_delete_failed', { runId, error: err instanceof Error ? err.message : String(err) });
    });
  }
}

/** Test-only: drop EVERY bag. Suite teardown uses this to keep state
 *  from leaking across scenarios. */
export function __resetAllRunVariablesForTests(): void {
  runVariables.clear();
  storedAs.clear();
}

/**
 * ADR 0964 D2 — put a chain's forwarded params into the run bag under their bare
 * names, where a `core.subWorkflow` / `core.dispatch` `inputMapping` reads them.
 * Never overwrites a value the bag already holds (a resume, or a variable of that
 * name the run set). Called by the executor at the start of every run body, with
 * the definition it is running, so a fork and a child run get the same values.
 */
export function applyForwardedParams(runId: string, metadata: unknown): void {
  const m = (metadata ?? {}) as { forwardedParams?: unknown; forwardedParamAliases?: unknown };
  const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isMap(m.forwardedParams) && !isMap(m.forwardedParamAliases)) return;
  const bag = snapshotRunVariables(runId) ?? {};
  if (isMap(m.forwardedParams)) {
    for (const [name, value] of Object.entries(m.forwardedParams)) {
      if (bag[name] === undefined && value !== undefined) setRunVariable(runId, name, value);
    }
  }
  if (isMap(m.forwardedParamAliases)) {
    for (const [name, alias] of Object.entries(m.forwardedParamAliases)) {
      if (typeof alias === 'string' && bag[name] === undefined && bag[alias] !== undefined) setRunVariable(runId, name, bag[alias]);
    }
  }
}

