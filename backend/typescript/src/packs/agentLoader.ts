/**
 * Agent-manifest loader (RFC 0070 / RFC 0003 §C/§D).
 *
 * Parses a pack's `agents[]` array, resolves each agent's `systemPromptRef`
 * and `handoff.*SchemaRef` against the pack directory (the `installAgents`
 * step from RFC 0003 §ImplNotes), and registers the resolved manifests into
 * the in-process AgentRegistry. Mirrors `tarballLoader.loadPackFromManifest`
 * for the node side.
 *
 * Resolution rules are normative (RFC 0003):
 *   §C systemPromptRef — referenced file MUST exist, be UTF-8, and MUST NOT
 *      escape the pack root (no `../`, no absolute paths).
 *   §D handoff.{task,return}SchemaRef — same path rules; the referenced file
 *      MUST be a valid JSON document (a JSON Schema 2020-12 doc); we parse it
 *      so the dispatch path can validate task/return payloads.
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, isAbsolute, normalize, relative } from 'node:path';
import { SchemaCompileChain } from './agentSchemaValidatorCache.js';
import { getAgentRegistry, type ResolvedAgentManifest, type AgentSchemaValidator } from '../executor/agentRegistry.js';
import { classifyPackDir } from '../host/packTrust.js';
import { createLogger } from '../observability/logger.js';
import { INSTALLED_PACK_SUBDIRS } from './packContentDigest.js';
import { PACK_DECLARABLE_AGENT_CAPABILITIES } from '../host/agentCapabilityIds.js';

const log = createLogger('packs.agentLoader');

/**
 * NP-EVAL-4 — whether an `evalSuiteRef` names a file the registry installer KEEPS
 * (it copies only `INSTALLED_PACK_SUBDIRS`). Path confinement is `resolveRef`'s job;
 * this only answers "would this file still be there after an install?".
 */
export function evalSuiteRefSurvivesInstall(ref: string): boolean {
  const parts = ref.replace(/^\.\//, '').split('/');
  return parts.length >= 2 && INSTALLED_PACK_SUBDIRS.has(parts[0] ?? '');
}

/** Compile a handoff JSON Schema into a validator at load (RFC 0003 §D). Throws
 *  if the schema is not a valid JSON Schema 2020-12 document (so the agent is
 *  skipped at load rather than failing opaquely at dispatch). `ajv` is fresh per
 *  pack-load, so a `$id` reused across packs never collides on a shared instance. */
function compileValidator(chain: SchemaCompileChain, schemaText: string, schema: unknown, kind: string): AgentSchemaValidator {
  let compiled: ReturnType<SchemaCompileChain['compile']>;
  try {
    compiled = chain.compile(schemaText, schema);
  } catch (err) {
    throw new Error(`${kind} is not a valid JSON Schema 2020-12 document: ${err instanceof Error ? err.message : String(err)}`);
  }
  const { fn, ajv } = compiled;
  return (value: unknown) => {
    const ok = fn(value) as boolean;
    return ok ? { ok: true } : { ok: false, errors: ajv.errorsText(fn.errors, { separator: '; ' }) };
  };
}

interface RawAgentManifest {
  agentId?: unknown;
  persona?: unknown;
  modelClass?: unknown;
  systemPrompt?: unknown;
  systemPromptRef?: unknown;
  evalSuiteRef?: unknown;
  /** ADR 0962 D8 — `false` keeps the agent off the A2A surface. */
  a2aExposed?: unknown;
  toolAllowlist?: unknown;
  memoryShape?: unknown;
  confidence?: unknown;
  handoff?: { taskSchemaRef?: unknown; returnSchemaRef?: unknown };
  label?: unknown;
  description?: unknown;
}

/** Resolve a tarball-relative ref against the pack dir, enforcing RFC 0003
 *  §C path rules. Returns the absolute path, or throws on violation. */
function resolveRef(packDir: string, ref: string, kind: string): string {
  if (isAbsolute(ref)) {
    throw new Error(`${kind} '${ref}' is an absolute path (RFC 0003 §C: refs MUST be tarball-relative)`);
  }
  const abs = normalize(join(packDir, ref));
  const rel = relative(packDir, abs);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`${kind} '${ref}' escapes the pack root (RFC 0003 §C: no path traversal)`);
  }
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw new Error(`${kind} '${ref}' does not exist in the pack`);
  }
  // ADR 0826 D2.3 — the check above is LEXICAL; `statSync`/`readFileSync` follow
  // links. Contain by REAL path too, so a link inside the pack can never read a
  // host file into a prompt. (The pack dir itself may be a symlink — every dev
  // mount is — so compare real against real.)
  const realRel = relative(realpathSync(packDir), realpathSync(abs));
  if (realRel.startsWith('..') || isAbsolute(realRel)) {
    throw new Error(`${kind} '${ref}' resolves outside the pack root (RFC 0003 §C: no path traversal)`);
  }
  return abs;
}

/** Read a UTF-8 file, rejecting content that isn't valid UTF-8 (RFC 0003 §C). */
function readUtf8(abs: string, kind: string): string {
  const buf = readFileSync(abs);
  const text = buf.toString('utf-8');
  // A round-trip mismatch indicates the bytes were not valid UTF-8.
  if (Buffer.from(text, 'utf-8').length !== buf.length) {
    throw new Error(`${kind} at '${abs}' is not valid UTF-8 (RFC 0003 §C)`);
  }
  return text;
}

/**
 * Load and register all agents declared in `packDir/pack.json`'s `agents[]`.
 * Returns the resolved manifests it registered. Agents that fail resolution
 * (bad ref, traversal, malformed handoff schema) are skipped with a logged
 * error — one bad agent MUST NOT block the rest of the pack.
 */
export interface DependencyDisposition {
  /** Required peer-deps the host does not satisfy — install MUST refuse (RFC 0072 §C). */
  refused: string[];
  /** Optional peer-deps the host does not satisfy — install degraded + surface (RFC 0072 §C). */
  degraded: string[];
}

/**
 * RFC 0072 §C — classify a pack's `peerDependencies` against host capability
 * satisfaction. A bare entry is **required** (→ `refused` if unmet); an entry
 * marked `peerDependenciesMeta[cap].optional: true` **degrades** if unmet. Pure
 * + host-agnostic: the caller supplies `hostSatisfies`.
 */
export function resolveDependencyDisposition(
  peerDependencies: Record<string, unknown> | undefined,
  peerDependenciesMeta: Record<string, { optional?: boolean; facets?: readonly string[] } | undefined> | undefined,
  hostSatisfies: (cap: string, facets?: readonly string[]) => boolean,
): DependencyDisposition {
  const refused: string[] = [];
  const degraded: string[] = [];
  for (const cap of Object.keys(peerDependencies ?? {})) {
    // NP-V2-7 — a v2 requirement names its facets in `peerDependenciesMeta.<family>.facets`
    // (spec/v2/core/packs.md §"Peer-dependency identifiers"); the family alone is not enough.
    const facets = peerDependenciesMeta?.[cap]?.facets;
    if (hostSatisfies(cap, Array.isArray(facets) ? facets : [])) continue;
    if (peerDependenciesMeta?.[cap]?.optional === true) degraded.push(cap);
    else refused.push(cap);
  }
  return { refused, degraded };
}

export interface LoadAgentsOptions {
  /** When provided, RFC 0072 §C disposition is computed against this predicate:
   *  optional-unmet peer-deps populate each agent's `degraded[]`. */
  hostSatisfies?: (cap: string, facets?: readonly string[]) => boolean;
  /** When true (and `hostSatisfies` provided), a pack with a required-unmet peer
   *  dependency is refused (no agents loaded) per RFC 0072 §C. Default false —
   *  the bootstrap eager pass loads regardless, pending the pack peerDep migration. */
  strict?: boolean;
  /** ADR 1014 D2 — an archived version (`<packDir>/.versions/<name>/<version>/`):
   *  register under `agentId@version` beside the head, never over it. Refusals are
   *  not recorded for an archive (the head's verdict is the one operators see). */
  archived?: boolean;
}

/** ADR 1055 D4 — the default capabilities a pack activates for ITS OWN agent
 *  (keyed by that agent's id inside the same manifest, so a pack cannot reach
 *  another pack's agent), filtered to `PACK_DECLARABLE_AGENT_CAPABILITIES`:
 *  a pack can only take tools away this way. Anything else is dropped, loudly. */
export function hostCapabilitiesOf(ext: { agentCapabilities?: Record<string, unknown> } | undefined, agentId: string, packName: string): { hostCapabilities?: string[] } {
  const declared = ext?.agentCapabilities?.[agentId];
  if (!Array.isArray(declared)) return {};
  const allowed = new Set<string>(PACK_DECLARABLE_AGENT_CAPABILITIES);
  const kept = declared.filter((c): c is string => typeof c === 'string' && allowed.has(c));
  if (kept.length !== declared.length) log.warn('dropping undeclarable agent capabilities from pack', { packName, agentId, declared });
  return kept.length > 0 ? { hostCapabilities: [...new Set(kept)] } : {};
}

export function loadAgentsFromManifest(packDir: string, opts: LoadAgentsOptions = {}): ResolvedAgentManifest[] {
  const manifestPath = join(packDir, 'pack.json');
  if (!existsSync(manifestPath)) return [];
  let manifest: {
    name?: string; version?: string; agents?: RawAgentManifest[];
    /** ADR 1055 D4 — this host's vendor extension (`^x-` is sanctioned by the
     *  node-pack manifest schema). */
    'x-openwop-app'?: { agentCapabilities?: Record<string, unknown> };
    peerDependencies?: Record<string, unknown>;
    peerDependenciesMeta?: Record<string, { optional?: boolean; facets?: readonly string[] } | undefined>;
  };
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  } catch (err) {
    log.warn('failed to parse pack.json for agents', { packDir, error: err instanceof Error ? err.message : String(err) });
    return [];
  }
  if (!Array.isArray(manifest.agents) || manifest.agents.length === 0) return [];

  // ── ADR 0555 P0: trust gate ─────────────────────────────────────────────
  //
  // Until this landed, the agent path performed NO verification of any kind —
  // not signature, not install marker, not content hash — while the node path
  // at least had the marker branch. `loadAllLocalAgents()` eager-loads every
  // directory in the pack dir at boot, so any directory dropped there got its
  // personas, tool allowlists and prompts registered unconditionally.
  //
  // An agent manifest is not inert data. Its `systemPrompt` steers a model, its
  // `toolAllowlist` decides which host tools that model may invoke, and its
  // handoff schemas gate what the dispatch path will accept. Registering one
  // from unattested bytes is an execution decision, so it takes the same gate
  // as node code.
  //
  // Refusing REGISTRATION (rather than refusing at dispatch, as the node path
  // does with stubs) is the honest shape here: an agent has no separate
  // execute seam to wrap — being in the registry IS being dispatchable.
  //
  // ADR 0555 P1 closes P0's residue (b): the refusal is now RECORDED with its
  // tier + reason via `registerRefused`, so an untrusted pack's agents are
  // visibly refused rather than invisible. They land in a separate map the
  // dispatch lookups never read, and carry no `systemPrompt` / `toolAllowlist`
  // / handoff schema — see `agentRegistry.ts` for why identity plus a reason is
  // the whole safe payload.
  const trust = classifyPackDir(packDir);
  if (!trust.dispatchable) {
    log.error('pack is not dispatchable — refusing to register its agents (ADR 0555 P0)', {
      packDir,
      pack: trust.packName,
      version: trust.version,
      tier: trust.tier,
      reason: trust.reason,
      agents: manifest.agents.length,
      ...(trust.detail ? { detail: trust.detail } : {}),
    });
    const registry = getAgentRegistry();
    for (const raw of opts.archived ? [] : manifest.agents) {
      if (!raw || typeof raw.agentId !== 'string' || raw.agentId.length === 0) continue;
      registry.registerRefused({
        agentId: raw.agentId,
        ...(typeof raw.label === 'string' ? { label: raw.label } : {}),
        ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
        packName: trust.packName,
        packVersion: trust.version ?? (typeof manifest.version === 'string' ? manifest.version : '0.0.0'),
        tier: trust.tier,
        reason: trust.reason,
        ...(trust.detail ? { detail: trust.detail } : {}),
        dispatchable: false,
      });
    }
    return [];
  }

  const packName = typeof manifest.name === 'string' ? manifest.name : packDir;
  const packVersion = typeof manifest.version === 'string' ? manifest.version : '0.0.0';

  // RFC 0072 §C — classify peer-dependencies when a host predicate is supplied.
  let degradedCaps: string[] = [];
  if (opts.hostSatisfies) {
    const disp = resolveDependencyDisposition(manifest.peerDependencies, manifest.peerDependenciesMeta, opts.hostSatisfies);
    degradedCaps = disp.degraded;
    if (opts.strict && disp.refused.length > 0) {
      log.warn('refusing pack — required peer-dependencies unmet (RFC 0072 §C)', { packName, refused: disp.refused });
      return [];
    }
  }

  const registry = getAgentRegistry();
  const loaded: ResolvedAgentManifest[] = [];
  // Fresh Ajv per pack-load: handoff schema files within a pack carry distinct
  // `$id`s, and a per-load instance means a `$id` reused across two packs never
  // collides on a shared registry (the documented Ajv `compile` gotcha).
  // Boot perf (2026-10-08): the instance validates schemas against ONE process-wide compiled
  // 2020-12 meta-schema instead of recompiling it per pack (~10 ms each, the
  // largest single cost of createApp). User schemas still compile here, so the
  // `$id` isolation above is unchanged.
  // ADR 1237 P2 — compiled through a content-keyed chain, so a re-boot reuses the
  // validators an identical pack compiled before (agentSchemaValidatorCache.ts
  // keeps the per-pack instance and `$id` isolation exactly as before).
  const schemas = new SchemaCompileChain();

  for (const raw of manifest.agents) {
    try {
      if (typeof raw.agentId !== 'string' || typeof raw.persona !== 'string' || typeof raw.modelClass !== 'string') {
        throw new Error('agent manifest missing required agentId / persona / modelClass');
      }
      // RFC 0003 §B — an agent's agentId MUST share the pack's namespace tier.
      // Registries enforce this on submission; a host defensively skips a
      // mismatched agent rather than installing a misattributed identity.
      if (typeof manifest.name === 'string' && raw.agentId !== packName && !raw.agentId.startsWith(`${packName}.`)) {
        throw new Error(`agentId '${raw.agentId}' is outside pack namespace '${packName}' (RFC 0003 §B)`);
      }

      // §C system prompt — inline XOR ref (schema enforces; we resolve the ref).
      let systemPrompt: string;
      let systemPromptRef: string | undefined;
      if (typeof raw.systemPrompt === 'string' && raw.systemPrompt.length > 0) {
        systemPrompt = raw.systemPrompt;
      } else if (typeof raw.systemPromptRef === 'string' && raw.systemPromptRef.length > 0) {
        systemPromptRef = raw.systemPromptRef;
        systemPrompt = readUtf8(resolveRef(packDir, raw.systemPromptRef, 'systemPromptRef'), 'systemPromptRef');
      } else {
        throw new Error('agent manifest has neither systemPrompt nor systemPromptRef');
      }

      // §D handoff schema refs — resolve + parse + pre-compile a validator at
      // load (RFC 0003 §D: refs MUST be valid JSON Schema 2020-12 docs;
      // compileValidator throws here if not, so the agent is skipped at load).
      let handoff: ResolvedAgentManifest['handoff'];
      if (raw.handoff && typeof raw.handoff === 'object') {
        handoff = {};
        const h = raw.handoff;
        if (typeof h.taskSchemaRef === 'string') {
          handoff.taskSchemaRef = h.taskSchemaRef;
          const text = readUtf8(resolveRef(packDir, h.taskSchemaRef, 'handoff.taskSchemaRef'), 'handoff.taskSchemaRef');
          handoff.taskSchema = JSON.parse(text);
          handoff.validateTask = compileValidator(schemas, text, handoff.taskSchema, 'handoff.taskSchemaRef');
        }
        if (typeof h.returnSchemaRef === 'string') {
          handoff.returnSchemaRef = h.returnSchemaRef;
          const text = readUtf8(resolveRef(packDir, h.returnSchemaRef, 'handoff.returnSchemaRef'), 'handoff.returnSchemaRef');
          handoff.returnSchema = JSON.parse(text);
          handoff.validateReturn = compileValidator(schemas, text, handoff.returnSchema, 'handoff.returnSchemaRef');
        }
      }

      // RFC 0081 §A evalSuiteRef — resolved like systemPromptRef (path-confined), but a
      // bad suite file costs only the suite, never the agent (ADR 0889 D2).
      let evalSuite: unknown;
      let evalSuiteRef: string | undefined;
      if (typeof raw.evalSuiteRef === 'string' && raw.evalSuiteRef.length > 0) {
        // NP-EVAL-4 — the registry installer keeps only INSTALLED_PACK_SUBDIRS, so a
        // suite outside them loaded from a dev mount and silently vanished on install.
        // Refuse it on BOTH lanes, so a mounted pack behaves as its installed copy will.
        if (!evalSuiteRefSurvivesInstall(raw.evalSuiteRef)) {
          log.warn('skipping pack eval suite outside an installed subdir', { packDir, agentId: raw.agentId, evalSuiteRef: raw.evalSuiteRef, expected: 'evals/<file>.json' });
        } else {
          try {
            evalSuite = JSON.parse(readUtf8(resolveRef(packDir, raw.evalSuiteRef, 'evalSuiteRef'), 'evalSuiteRef'));
            evalSuiteRef = raw.evalSuiteRef;
          } catch (err) {
            log.warn('skipping unreadable pack eval suite', { packDir, agentId: raw.agentId, evalSuiteRef: raw.evalSuiteRef, error: err instanceof Error ? err.message : String(err) });
          }
        }
      }

      const resolved: ResolvedAgentManifest = {
        agentId: raw.agentId,
        persona: raw.persona,
        modelClass: raw.modelClass,
        systemPrompt,
        systemPromptRef,
        ...(evalSuiteRef ? { evalSuiteRef, evalSuite } : {}),
        toolAllowlist: Array.isArray(raw.toolAllowlist) ? raw.toolAllowlist.filter((t): t is string => typeof t === 'string') : undefined,
        memoryShape: (raw.memoryShape && typeof raw.memoryShape === 'object') ? raw.memoryShape as ResolvedAgentManifest['memoryShape'] : undefined,
        confidence: (raw.confidence && typeof raw.confidence === 'object') ? raw.confidence as ResolvedAgentManifest['confidence'] : undefined,
        handoff,
        label: typeof raw.label === 'string' ? raw.label : undefined,
        description: typeof raw.description === 'string' ? raw.description : undefined,
        ...(raw.a2aExposed === false ? { a2aExposed: false as const } : {}),
        packName,
        packVersion,
        degraded: degradedCaps.length > 0 ? [...degradedCaps] : undefined,
        ...hostCapabilitiesOf(manifest['x-openwop-app'], raw.agentId, packName),
      };
      if (opts.archived) registry.registerVersion(resolved);
      else registry.register(resolved);
      loaded.push(resolved);
    } catch (err) {
      log.error('skipping agent manifest that failed resolution', {
        packDir,
        agentId: typeof raw.agentId === 'string' ? raw.agentId : '(unknown)',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (loaded.length > 0) {
    log.info('loaded manifest agents', { packName, count: loaded.length });
  }
  return loaded;
}
