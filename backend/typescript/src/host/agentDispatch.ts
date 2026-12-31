/**
 * RFC 0070 — dispatch a pack-declared manifest agent (the runtime floor).
 *
 * Resolves an agent from the AgentRegistry (RFC 0003) and runs ONE deterministic
 * agent turn, honoring the floor contracts:
 *   - system prompt resolved from the manifest (RFC 0003 §C);
 *   - tool surface filtered to the agent's `toolAllowlist` (RFC 0002 §A14);
 *   - inbound task validated against `handoff.taskSchemaRef` and the produced
 *     result against `handoff.returnSchemaRef` (RFC 0003 §D), when the host
 *     advertises `agents.manifestRuntime.handoffValidation`;
 *   - confidence-threshold escalation (RFC 0002 §F): a sub-threshold decision
 *     escalates instead of proceeding;
 *   - attributed `agent.*` events (RFC 0002 §A) carrying the agentId;
 *   - BYOK/SR-1: no credential material is placed in events or the result.
 *
 * Two turn modes share the SAME floor contracts (tool filtering, §D schema
 * validation, §F escalation, SR-1):
 *   - `runAgentDispatch` — the DETERMINISTIC seam (no model call). Replay-safe
 *     and conformance-stable; proves the dispatch CONTRACTS, not model quality.
 *     This stays the default so the conformance harness is unaffected.
 *   - `runAgentDispatchLive` — a REAL model turn via an injected `callAI`
 *     (the host's `ctx.callAI`, managed or BYOK). The agent's `modelClass` is
 *     resolved to a concrete `(provider, model)` (modelClassResolver) and, when
 *     a return schema is declared, the call runs in structured-output mode and
 *     the parsed payload is validated against it.
 *
 * Backs `POST /v1/host/openwop-app/agents/{agentId}/dispatch` (live when the request
 * sets `live: true` and the host wired an AI adapter).
 *
 * @see RFCS/0070-agent-manifest-runtime.md
 */

import { randomUUID } from 'node:crypto';
import { APPROVAL_GONE_MESSAGE } from './heldCallCard.js';
import type { ToolRoundObserver } from '../providers/googleToolRoundSession.js';
import { getAgentRegistry, type ResolvedAgentManifest } from '../executor/agentRegistry.js';
import { computeArgsHash, extractToolErrorCode, deriveToolErrorCode, CAPABILITY_PRECONDITION_CODES } from './toolHooks.js';
import { defaultHoldMode, holdCallDigest, heldOutcome, refusedOutcome, cardOutcome, declinedOutcome, HOLD_APPROVAL_REQUIRED, HOLD_NO_APPROVER, HOLD_DECLINED, type UntrustedHoldMode } from './untrustedWriteHold.js';
import { LeaseLostError } from './runEffectContext.js';
import { scrubSecretShaped } from './redactSecrets.js';
import { evaluateToolPermissionSet, agentToolPermissionsEnabled, type ToolPermissions } from './agentToolPermissions.js';
import { resolveAgentToolPermissionSet } from './agentProfileService.js';
import { agentOffersToolBaseline, effectiveToolAllowlist, resolveAgentToolAllowlistOverride } from './agentToolAllowlistService.js';
import { applyToolResultTransform, findCompactionMarkerPath, compactionMarkerRefusal, COMPACTION_MARKER_IN_INPUT } from './toolResultTransform.js';
import { toModelToolResult } from './toModelToolResult.js';
import { ASK_USER_TOOL, askUserContract, clarificationCorrelationId, liftClarification, clarificationPromptBlock, type LiftedQuestion } from './clarificationLift.js';
import { renderAskText } from './clarificationChat.js';
import { tryLenientParse } from './envelopeReliabilityEmit.js';
import type { CompactionDecision } from '../executor/types.js';
import { neutralizeUntrusted, fenceUntrustedItems, defangUntrustedFence } from './untrustedContent.js';
// Value import, but cycle-safe: agentKnowledgeComposition imports ONLY types
// from this module (erased at runtime). Shared so the two composition sites
// cannot drift into different owner attributions (RCL-6).
import { borrowedRecallPreamble, degradationNotice } from './agentKnowledgeComposition.js';
import type {
  AiCallRequest,
  AiCallResult,
  AiCallMessage,
  AiToolCallRequest,
  AiToolCallResult,
  AiToolUseBlock,
  AiCitation,
} from '../executor/types.js';
import { resolveModelForClass, type ResolveModelOptions } from './modelClassResolver.js';
import { createLogger } from '../observability/logger.js';
// ADR 0547 — the ONE validator for the tool-inputSchema class.
import { validateToolInput, toolSchemaCompiles } from './toolSchemaValidation.js';
import { agentVersionsServed, resolveServedAgent } from './agentServing.js';

const log = createLogger('host.agentDispatch');

/** Bound on observe→act rounds in a tool-using turn — mirrors the chat
 *  dispatcher's MAX_TOOL_ROUNDS and the RFC 0058 loop-iteration intent. */
const DEFAULT_MAX_TOOL_ROUNDS = 5;

/** Shared validator instance. `strict:false` matches the host's other Ajv
 *  call sites (mcpServerRouter); tool `$id`s are stripped
 *  before compile to avoid the long-lived-instance `$id` collision the agent
 *  registry warns about. */
export class AgentNotFoundError extends Error {
  constructor(public agentId: string) {
    super(`agent '${agentId}' is not installed on this host`);
    this.name = 'AgentNotFoundError';
  }
}

/** ADR 1014 D3/D6 — a pinned version this host cannot run as recorded: not
 *  loadable, or (an archived version) missing a tool its own allowlist names. */
export class AgentVersionUnavailableError extends Error {
  constructor(public agentId: string, public version: string, public missingTools: readonly string[] = []) {
    super(missingTools.length > 0
      ? `${agentId} ${version} names tools this host does not offer (${missingTools.join(', ')}), so it cannot run as recorded`
      : `${agentId} ${version} is not available on this host`);
    this.name = 'AgentVersionUnavailableError';
  }
}

export interface AgentDispatchRequest {
  /** ADR 0433 — optional delegation provenance, echoed verbatim onto the
   *  result. Optional BY DESIGN: a required field would break every existing
   *  caller on a shared seam the moment it landed. */
  provenance?: AgentDispatchProvenance;
  /** The manifest agentId to dispatch. */
  agentId: string;
  /** ADR 1014 D3 — run exactly this version (a channel pin's), or fail. */
  version?: string;
  /** ADR 1014 D4 — keeps one run/conversation on one side of a canary split when
   *  no version is named and `OPENWOP_AGENT_VERSIONS=on`. Defaults to the agent id. */
  drawKey?: string;
  /** ADR 0379 P2 — the dispatching tenant. Required to find USER-authored
   *  agents in the (tenant, agentId)-keyed registry; pack agents resolve
   *  without it (a2a + eval paths dispatch pack agents tenant-less). */
  tenantId?: string;
  /** Inbound task payload (validated against handoff.taskSchemaRef). */
  task?: unknown;
  /** Tool surface the host offers this turn; intersected with toolAllowlist. */
  availableTools?: string[];
  /** Per-run confidence threshold override (RFC 0002 §F). */
  confidenceThreshold?: number;
  /** Deterministic hook: the confidence the turn emits (default 0.9). Lets a
   *  caller drive the §F escalation path without a live model. */
  simulateConfidence?: number;
  /** Honor handoff schema validation (mirrors the host's
   *  agents.manifestRuntime.handoffValidation advertisement). Default true. */
  validateHandoff?: boolean;
  /** ADR 0099 — optional tool-output compaction decision. The dispatch route
   *  resolves it from the toggle (this path is runless ⇒ no run.metadata stamp,
   *  no replay surface). Absent ⇒ identity (no compaction). */
  compaction?: CompactionDecision;
  /** ADR 1001 D1, ADR 1006 — the run lane may pause this turn on an
   *  `openwop:ask-user` call. Set ONLY by `agentRunnerNode`, and only when the
   *  run's frozen stamp enables it; absent ⇒ the tool is not offered.
   *  `roundsUsed` counts this node's earlier rounds, so the loop enforces the
   *  per-node cap. */
  clarification?: {
    roundsUsed: number; cap: number; runId: string; nodeId: string;
    /** D4 — an EARLIER round of this node read untrusted context (its tool
     *  output is in the transcript this turn continues from). */
    untrustedContext?: boolean;
  };
  /** ADR 1001 D3 — continue a turn paused on a clarification instead of
   *  re-running it: the checkpointed transcript AFTER the first message (the
   *  first is rebuilt live, D3.4), then the host's fenced answer message. */
  resumeFrom?: {
    transcriptTail: AiCallMessage[]; answerMessage: string;
    /** ADR 1009 P2 — the paused turn had read outside content. */
    outsideSeen?: boolean;
  };
  /** ADR 1009 P2b — the run creator's decision on the call the paused turn held. */
  trustDecision?: { approved: boolean; call: { id: string; name: string; input: Record<string, unknown> } };
}

export interface AgentEvent {
  type: 'agent.reasoned' | 'agent.decided' | 'agent.toolCalled' | 'agent.toolReturned' | 'agent.verified';
  agentId: string;
  [k: string]: unknown;
}

/**
 * ADR 0433 — the PRD §13 delegation record, CALLER-SUPPLIED and echoed
 * verbatim. `runAgentDispatch` is a pure function over its request: it cannot
 * know which named agent delegated, which project the work serves, or what
 * budget the caller set, so it records what it is told and never infers. A
 * caller that supplies nothing gets no provenance — honest, not guessed.
 *
 * NAMED `provenance`, not "delegation": `host/approvalDelegations.ts` already
 * owns that word for act-on-my-behalf approval coverage, and one noun with two
 * meanings in the same directory is exactly the drift the boundaries audit
 * exists to catch.
 */
export interface AgentDispatchProvenance {
  /** The named agent that delegated this work, and its stable subject. */
  parentAgentId?: string;
  parentSubject?: string;
  /** The project the work serves (descriptive membership, never authority). */
  projectSubject?: string;
  /** The specialist's pack version — identity alone is not reproducible. */
  specialistVersion?: string;
  /** The dispatching workflow/node, with versions. */
  workflowId?: string;
  workflowVersion?: string;
  nodeId?: string;
  nodeVersion?: string;
  /** OPAQUE refs to the handed-over context — ids only, NEVER content (a
   *  provenance record holding content would be a second copy to leak). */
  contextRefs?: string[];
  /** Budget the caller set, and what the turn consumed. */
  budget?: { maxUsd?: number; maxTokens?: number; spentUsd?: number; spentTokens?: number };
  /** What the PARENT did with the output — stamped by the merging caller AFTER
   *  the turn returns; the dispatcher never judges its own output. */
  mergeDecision?: 'pending' | 'accepted' | 'accepted-with-edits' | 'rejected';
}

/** ADR 0433 — echo provenance onto the result, defaulting `mergeDecision` to
 *  `pending` so "supplied but unjudged" is distinguishable from "not recorded". */
export function echoProvenance(p: AgentDispatchProvenance | undefined): AgentDispatchProvenance | undefined {
  if (!p) return undefined;
  return { ...p, mergeDecision: p.mergeDecision ?? 'pending' };
}

/** ADR 0433 P2 — stamp what the parent decided once it has merged (or not).
 *  Pure: returns a new record, never mutates the dispatched result. */
export function recordMergeDecision(
  p: AgentDispatchProvenance | undefined,
  decision: NonNullable<AgentDispatchProvenance['mergeDecision']>,
): AgentDispatchProvenance | undefined {
  return p ? { ...p, mergeDecision: decision } : undefined;
}

export interface AgentDispatchResult {
  agentId: string;
  persona: string;
  modelClass: string;
  status: 'completed' | 'failed' | 'escalated';
  /** ADR 1001 D1 — the turn stopped to ask a person (status `escalated`, the
   *  closest existing status: nothing final was produced). Set ONLY when the
   *  request set `clarification`, which only `agentRunnerNode` does, so the
   *  host-ext dispatch routes and A2A never see it (pinned by
   *  `adr1001-clarification-lane-ratchet`). The status union is deliberately
   *  NOT widened: every serialising caller would have to learn a new value. */
  clarification?: PendingClarification;
  /** ADR 1009 P2b — the turn stopped on a call held for the run's creator. Set
   *  ONLY under `deps.untrustedHold.mode === 'suspend'`, which only the run-lane
   *  nodes pass (they suspend on it, `runClarifyingDispatch`). */
  trustHold?: PendingTrustHold;
  /** toolAllowlist-filtered surface actually offered to the agent (§A14). */
  toolSurface: string[];
  confidence: number;
  threshold: number;
  events: AgentEvent[];
  result?: unknown;
  error?: { code: string; message: string };
  /** Whether this turn made a real model call (live) or ran the deterministic
   *  seam. Lets callers/telemetry distinguish the two. */
  live?: boolean;
  /** Concrete provider/model the live turn resolved from the agent's modelClass
   *  (absent for the deterministic seam). */
  provider?: string;
  model?: string;
  /** ADR 0433 — the caller's provenance, echoed verbatim (never re-resolved,
   *  so a fork reproduces it rather than recomputing against a moved world). */
  provenance?: AgentDispatchProvenance;
  /** ADR 1001 D1 — set with `error.code === 'cap_breached'`. */
  capBreach?: { kind: 'clarification'; limit: number; observed: number };
}

/** RFC 0002 §A14 — intersect the host-offered tools with the agent's allowlist.
 *  Absent allowlist ⇒ no tools (the conservative host policy from the schema). */
function filterTools(available: string[], allowlist: string[] | undefined): string[] {
  if (!allowlist) return [];
  const allow = new Set(allowlist);
  return available.filter((t) => allow.has(t));
}

/** Build a minimal value satisfying a (simple) JSON Schema 2020-12 object so the
 *  deterministic turn can produce a return-schema-conformant result. Covers the
 *  common top-level `required` + `type` shape; anything richer falls back to {}. */
function stubFromSchema(schema: unknown, depth = 0): unknown {
  if (!schema || typeof schema !== 'object' || depth > 8) return { ok: true };
  const s = schema as {
    type?: string; required?: string[];
    properties?: Record<string, unknown>; items?: unknown;
  };
  if (s.type && s.type !== 'object') return stubScalar(s.type);
  const out: Record<string, unknown> = {};
  for (const key of s.required ?? []) {
    const propSchema = s.properties?.[key] as { type?: string } | undefined;
    // Recurse into required object properties so nested `required` constraints
    // are satisfied (not just top-level scalars).
    out[key] = propSchema?.type === 'object'
      ? stubFromSchema(propSchema, depth + 1)
      : stubScalar(propSchema?.type);
  }
  return out;
}
function stubScalar(type: string | undefined): unknown {
  switch (type) {
    case 'string': return 'ok';
    case 'number': case 'integer': return 0;
    case 'boolean': return true;
    case 'array': return [];
    case 'object': return {};
    default: return 'ok';
  }
}

/**
 * Dispatch one turn of a manifest agent. Throws AgentNotFoundError when the
 * agentId is not in the registry (caller maps to 404).
 */
export function runAgentDispatch(req: AgentDispatchRequest): AgentDispatchResult {
  const agent = getAgentRegistry().get(req.agentId, req.tenantId);
  if (!agent) throw new AgentNotFoundError(req.agentId);

  const validate = req.validateHandoff !== false;
  // ADR 0104 — the super-admin tool-allowlist override is NOT applied on this
  // DETERMINISTIC seam: it is synchronous, carries no tenant, and makes no model
  // call (A2A floor / workforce-eval / RFC-0070 REST), so nothing is offered to a
  // live model here. The override governs the two model-offering paths only
  // (runAgentDispatchLive + the chat tool-loop).
  const toolSurface = filterTools(req.availableTools ?? [], agent.toolAllowlist);
  const confidence = typeof req.simulateConfidence === 'number' ? req.simulateConfidence : 0.9;
  const threshold = typeof req.confidenceThreshold === 'number'
    ? req.confidenceThreshold
    : (agent.confidence?.defaultThreshold ?? 0.7);

  // ADR 0433 — provenance is echoed VERBATIM from the request onto every
  // result shape this dispatch can return (success, escalation, failure), so a
  // delegation is attributable regardless of outcome.
  const provenance = echoProvenance(req.provenance);
  const base = (status: AgentDispatchResult['status'], extra: Partial<AgentDispatchResult>): AgentDispatchResult => ({
    agentId: agent.agentId, persona: agent.persona, modelClass: agent.modelClass,
    status, toolSurface, confidence, threshold, events: [],
    ...(provenance ? { provenance } : {}),
    ...extra,
  });

  // §D inbound task validation (RFC 0003 §D), gated on handoffValidation. Uses
  // the validator pre-compiled at load — no per-dispatch Ajv recompile.
  if (validate && agent.handoff?.validateTask) {
    const r = agent.handoff.validateTask(req.task);
    if (!r.ok) {
      return base('failed', { error: { code: 'task_schema_violation', message: r.errors ?? 'task schema validation failed' } });
    }
  }

  // The deterministic turn: a reasoning event, then a decision. (No model call,
  // no credentials — SR-1 holds by construction.)
  const events: AgentEvent[] = [
    { type: 'agent.reasoned', agentId: agent.agentId, reasoning: `${agent.persona} evaluated the task against ${toolSurface.length} permitted tool(s).` },
  ];

  // §F confidence escalation — below threshold MUST escalate, not proceed.
  if (confidence < threshold) {
    events.push({ type: 'agent.decided', agentId: agent.agentId, decision: 'escalate', confidence });
    return base('escalated', { events });
  }

  // Produce a deterministic result; when a return schema is declared, make it
  // conform (and validate via the pre-compiled validator, RFC 0003 §D).
  const result = agent.handoff?.returnSchema ? stubFromSchema(agent.handoff.returnSchema) : { ok: true, agentId: agent.agentId };
  if (validate && agent.handoff?.validateReturn) {
    const r = agent.handoff.validateReturn(result);
    if (!r.ok) {
      events.push({ type: 'agent.decided', agentId: agent.agentId, decision: 'final', confidence });
      return base('failed', { events, error: { code: 'return_schema_violation', message: r.errors ?? 'return schema validation failed' } });
    }
  }
  events.push({ type: 'agent.decided', agentId: agent.agentId, decision: 'final', confidence });
  return base('completed', { events, result });
}

// ── Live dispatch (real model turn) ──────────────────────────────────────

/** A bound `ctx.callAI` (from `createAiProvidersAdapter(scope).callAI`). Injected
 *  so this module stays free of the heavy adapter/secrets construction and is
 *  unit-testable with a mock. */
export type CallAi = (req: AiCallRequest) => Promise<AiCallResult>;

/** A resolved tool the agent may call this turn — the callable subset of an
 *  RFC 0078 `ToolDescriptor` (name + description + JSON-Schema inputs). */
export interface AgentToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Resolve an allowlisted tool name to its callable def. Names that don't
 *  resolve are dropped from the offered surface (a host that can't describe a
 *  tool does not offer it to the model). */
export type ResolveAgentTool = (name: string) => AgentToolDef | undefined;

/** Execute one model-requested tool call. Injected so this module stays free
 *  of the host tool-hook / MCP construction and is unit-testable with a mock.
 *  RFC 0064 §F: an implementation that swallows a THROWN tool error into an
 *  `isError` result SHOULD surface the thrown error's structured code via
 *  `errorCode` so the emitter can name it + suppress `durationMs` for a
 *  capability-precondition (a returned structured failure carries its code in
 *  `content` JSON instead — see `deriveToolErrorCode`). */
export type ExecuteAgentTool = (
  /** `callId` is the dispatcher's call id (ADR 0984 D7 keys the as-executed record by it). */
  call: { name: string; input: Record<string, unknown>; callId?: string },
) => Promise<{
  content: string; isError?: boolean; errorCode?: string; continueTurn?: string | null;
  /** TOC2CD-14 — the error content is a CAUGHT THROW's message (arbitrary text, never a
   *  sentence the tool wrote on purpose), so `toModelToolResult` always fences it. */
  fromThrow?: true;
  /** TOC2CD-11 — set only by a `toolError` helper: the error's `message` is a host sentence. */
  hostMessage?: true;
  /** Set only by `explainNotOwner`: the owner check refused the call before it changed
   *  anything, so the owner's one-call approval was not used up by it. */
  notOwner?: true;
  /** ADR 1001 D7 — end the turn after this call, replying `text`. */
  endTurn?: { text: string };
  /** ADR 1040 D7 F3 — a display summary; the chat transport strips it (never model text). */
  display?: { summary: string };
}>;

/** Bound `ctx.callAIWithTools` (a single Anthropic tool-calling round). */
export type CallAiWithTools = (req: AiToolCallRequest) => Promise<AiToolCallResult>;

/** A minimal read+write view of the host's cross-run agent memory (RFC 0004
 *  four-op `MemoryAdapter`, host-internal by design per RFC 0080 §B). Injected
 *  so dispatch stays free of the concrete memory surface and is unit-testable.
 *  Reads/writes are tenant-scoped by the caller (CTI-1); SR-1 redaction is the
 *  writer's responsibility. */
/** Memory-entry tag marking a turn summary that was DERIVED FROM UNTRUSTED
 *  knowledge (ADR 0038 §C, review fix): the turn read untrusted KB/memory, so its
 *  result may echo it. Recall FENCES tagged entries (never re-injects them as
 *  trusted), closing the second-order launder via the agent's own output. The
 *  adapter maps this tag onto `read().contentTrust` (recency + RAG metadata).
 *
 *  The definition now lives in the leaf `host/memoryTrust.ts` and is RE-EXPORTED
 *  here so every pre-existing importer is unchanged. It moved because
 *  `inMemorySurfaces.ts` needs it for AGMEM-3 compaction trust carry-forward and
 *  importing this module there would close a cycle. */
export { MEMORY_UNTRUSTED_TAG } from './memoryTrust.js';
import { MEMORY_UNTRUSTED_TAG } from './memoryTrust.js';
import { isSentinelMemoryScope } from './memoryScopeSentinel.js';
import { builtinAgentTool } from './agentToolProvider.js';

export interface AgentMemoryPort {
  /** Resolve a memory scope to its entries (most-relevant-first). The OPTIONAL
   *  `query` enables embedding-relevance recall (A5/RAG): when supplied, entries
   *  are ranked by semantic similarity to it; when omitted, the scope's recency
   *  order is returned (back-compat — RFC 0080 §B keeps the memory query
   *  host-internal, so widening the read is additive, not a wire change).
   *  `contentTrust:'untrusted'` (from the `MEMORY_UNTRUSTED_TAG` tag) ⇒ the
   *  caller MUST fence the entry, never inject it as agent-trusted. `id` (when
   *  the port knows it) is what an ADR 0944 D6 read receipt records. */
  read(scope: string, query?: string): Promise<ReadonlyArray<{ content: string; contentTrust?: 'trusted' | 'untrusted'; id?: string }>>;
  /** Append a durable entry to the scope. An `id` makes the write an upsert of
   *  that entry (a re-executed run node rewrites its own summary). */
  write(scope: string, entry: { content: string; tags?: string[]; id?: string }): Promise<void>;
}

/** A read-only retrieval over an agent's bound knowledge (ADR 0038). Returns the
 *  task-relevant chunks WITH their source titles so the injected context can be
 *  cited. `kind` distinguishes a cited KB document chunk (`'kb'`) from a private
 *  recalled memory fact (`'memory'`) — so dispatch can skip the memory-kind
 *  chunks when it ALREADY injected the agent's memory via the `memoryShape`
 *  recall path (no double-injection). `contentTrust` (ADR 0038 §C / RFC 0021):
 *  `'untrusted'` chunks (provider/trigger-derived — Drive import, webhook/email
 *  auto-ingest) are FENCED at injection, never presented as agent-trusted;
 *  `'trusted'` (default) is the tenant's own manually-curated content. Composed
 *  in the host route layer. */
/** Which composed source a retrieval leg came from — and, when it faults, which
 *  one the caller must NOT report as "no matches" (KB-UX-3 / ADR 0583). */
export type KnowledgeSourceKind = 'kb' | 'memory';

/** The degradation label for a faulted BORROWED (twin owner-corpus) read. One
 *  constant so the two sites that can raise it — a full throw and a per-source
 *  sink (`WF-TWIN-2`) — cannot drift into two different sentences for one fault. */
const BORROWED_SOURCE_LABEL = "your owner's shared corpus";

export type AgentKnowledgeRetrieve = (
  query: string,
  /**
   * Called ONCE per source whose retrieval leg threw. The composition is
   * deliberately best-effort — a KB backend fault must not fail a live agent
   * turn — but "best-effort" was silently indistinguishable from "the corpus
   * has nothing", and three human-facing retrieval previews rendered an
   * internal error as the confident "No matches". Dispatch and chat still call
   * `retrieve(query)` and ignore this; the previews pass it and say so.
   */
  onSourceError?: (source: KnowledgeSourceKind) => void,
) => Promise<ReadonlyArray<{ content: string; title?: string; kind: 'kb' | 'memory'; contentTrust?: 'trusted' | 'untrusted'; /** ADR 0944 D6 — chunk or memory-row id, for read receipts. */ id?: string }>>;

export interface LiveDispatchDeps {
  /** The real provider call (managed or BYOK), already scoped to a run/tenant. */
  callAI: CallAi;
  /** ADR 1009 — the turn's first message carries untrusted recall or a handoff.
   *  The run lane stamps the run; absent elsewhere. */
  onUntrustedContext?: () => Promise<void>;
  /** RFC 0256 §B — passed to the loop's `onAdmission` (observation only). */
  onAdmission?: (admission: ToolAdmission) => void;
  /** ADR 1009 P2b — the lane's hold mode (`suspend` only on the run lane with a
   *  person to ask) and whether the turn starts on outside content. Absent ⇒
   *  `refuse`. */
  untrustedHold?: { mode: UntrustedHoldMode; startUntrusted?: boolean };
  /** Overrides of the registered labels, for tools that are not built-ins
   *  (the conformance fixture's two tools). */
  toolEffect?: (toolName: string) => 'read' | 'write' | undefined;
  toolOrigin?: (toolName: string) => 'outside' | 'workspace' | undefined;
  /** Provider/model resolution hints. Defaults to `preferManaged: true` so an
   *  agent can take a real turn with no BYOK setup. */
  modelOptions?: ResolveModelOptions;
  /** BYOK credentialRef to pass through (non-managed turns). */
  credentialRef?: string;
  /** Caller tenant — used to resolve a standing agent's tool `permissions` for
   *  the ADR 0102 per-tool gate. Absent ⇒ the gate stays ungated for this turn. */
  tenantId?: string;
  /** ADR 0775 D3 — the id this dispatch was ADDRESSED by, before identity
   *  resolution: a `host:` roster id names the exact member whose ADR 0102
   *  permissions bind. Absent ⇒ the registry id, which binds every roster member
   *  that shares it. */
  agentAddressedId?: string;
  /** Tool-calling round fn (e.g. `adapter.callAIWithTools`). When present
   *  together with `executeTool` + `resolveTool` AND the agent has a non-empty
   *  resolvable tool surface, the live turn runs a bounded observe→act loop
   *  (RFC 0064) instead of a single completion. Absent ⇒ single-shot. */
  callAIWithTools?: CallAiWithTools;
  /** Resolve allowlisted tool names (§A14-filtered) to callable defs. */
  resolveTool?: ResolveAgentTool;
  /** Execute a tool call the model requested. */
  executeTool?: ExecuteAgentTool;
  /** Max observe→act rounds; bounds runaway loops. Default 5. */
  maxToolRounds?: number;
  /** Cross-run agent memory (RFC 0004). When present together with
   *  `memoryScope` AND the agent declares `memoryShape.longTerm`, the live turn
   *  reads prior memory into its context and writes a turn summary on a
   *  completed turn. Absent ⇒ no memory I/O (today's behavior). */
  memory?: AgentMemoryPort;
  /** Tenant-scoped memory scope (CTI-1) for this agent's `memoryRef`. */
  memoryScope?: string;
  /** ADR 0775 P3e — how the RUN lane writes its turn summary. `id` upserts one
   *  entry per run node, so a crash-resume re-execution does not add a second;
   *  `skip` (a replay/fork re-executing history) writes nothing; `untrusted` tags
   *  the summary so recall fences it, because a run's task may be a webhook or
   *  event payload nobody vetted. Absent ⇒ the chat lane's behaviour. */
  memoryWrite?: { id?: string; skip?: boolean; untrusted?: boolean };
  /** ADR 0944 D2 — the lane resolved `memoryScope` to a fail-closed sentinel the
   *  model must be told about (a client run whose client memory could not be
   *  read). Recall is skipped, this label joins the fenced degradation notice,
   *  and no turn summary is written. Absent ⇒ unchanged behaviour. */
  memoryUnavailable?: string;
  /** ADR 0944 D6 — asked after memory and knowledge were read: a label for the
   *  degradation notice when a receipt-served replay recalled less than its
   *  source did. Absent ⇒ unchanged behaviour. */
  recallNotice?: () => string | undefined;
  /** Per-agent knowledge retrieval (ADR 0038). When present, the live turn
   *  retrieves from the agent's bound KB collections (cited docs) for the task
   *  text and injects the top chunks — with their source titles — into the
   *  turn's opening context, alongside the memory recall block. Composed by the
   *  HOST ROUTE LAYER from host-owned primitives (`agentProfile.knowledge` + the
   *  `KnowledgeBackend` seam), so core dispatch stays feature-agnostic. Absent ⇒
   *  no knowledge I/O (today's behavior). Best-effort: a failure degrades to no
   *  knowledge block, never fails the turn. */
  knowledgeRetrieve?: AgentKnowledgeRetrieve;
  /** ADR 0044 Phase 2 — BORROWED, second-party content: a granted twin agent
   *  recalling its OWNER's corpus (a different principal). Structurally
   *  always-fenced — dispatch funnels EVERY chunk this returns into the UNTRUSTED
   *  block (neutralized), with NO trusted path, regardless of the chunk's own
   *  `contentTrust`. So borrowed personal memory is cited-as-data, never followed
   *  as instructions, and a future edit cannot accidentally promote it to trusted.
   *  Composed in the host route layer ONLY when the `twin-recall` toggle is on AND
   *  a live `TwinGrant` is active (`twinService.getActiveGrant`). Absent ⇒ no
   *  cross-subject recall (today's behavior). Best-effort. */
  borrowedRetrieve?: AgentKnowledgeRetrieve;
  /** RCL-6 / WF-RCL-5 — the twin OWNER's display name, labeling the borrowed
   *  fence's preamble ("recalled from <owner>'s shared memory") so the model
   *  can attribute whose memory shaped the answer. Already consented
   *  disclosure (the link UI names the owner). Absent ⇒ a generic
   *  second-person label. Neutralized before composition (user text). */
  borrowedOwnerName?: string;
  /** ADR 0829 D5 — the structured handoff note for this turn, ALREADY fenced by
   *  `handoffPromptBlock`. Composed by the run lane (`agentRunnerNode`) only when
   *  the `structured-handoffs` toggle is on and the run carries a record. Counts
   *  as untrusted input (another model wrote it), so a turn that read it is
   *  tagged untrusted-derived in memory. Absent ⇒ no note (today's behavior). */
  handoffNote?: string;
  /** ADR 0831 P2 — context blocks from run-context providers (`host/runContextProviders.ts`),
   *  each ALREADY fenced. Placed before `Task:`; a turn that read any of them is
   *  tagged untrusted-derived in memory. Absent ⇒ none (today's behavior). */
  contextBlocks?: readonly string[];
  /** RFC 0090 — an independent critic over the actor's result. When present, the
   *  live turn runs it before completing, emits `agent.verified`, and (when
   *  `verifierGating`) gates: a non-`pass` verdict escalates instead of
   *  completing. Best-effort: a verifier that throws does not block the turn. */
  verifier?: AgentVerifier;
  /** RFC 0090 §B — enforce the verdict as a commit gate. */
  verifierGating?: boolean;
  /** ADR 0150 / ADR 0135 — the composition-aware capability firewall the caller
   *  threads through to the tool loop, so the RUN lane (workflow / scheduled /
   *  heartbeat dispatch via `agentRunnerNode`) gates a SENSITIVE_APPROVAL_TOOLS
   *  call (code-exec / file-write / off-host egress) exactly like the chat lane.
   *  A `require-approval` verdict has NO interactive card on this lane, so it
   *  surfaces as a pending approval → an ESCALATED result (a human sees the held
   *  action + why), never a silent completion that dropped the side-effect.
   *  Absent ⇒ no firewall (today's behavior). Structural type = the chat loop's
   *  `firewall` so core dispatch stays feature-free (built in the host layer). */
  firewall?: ChatToolLoopOpts['firewall'];
}

/** An independent critic over an actor's result (RFC 0090). Returns a verdict;
 *  the host emits the content-free `agent.verified` event from it. */
export type AgentVerifier = (args: {
  agentId: string;
  target: string;
  result: unknown;
}) => Promise<{ verdict: 'pass' | 'fail' | 'revise'; agentId?: string; criteria?: string[]; confidence?: number }>;

/** RFC 0090 — run the injected verifier over a completed result, emit the
 *  content-free `agent.verified` event, and report whether a gating host must
 *  withhold the commit. Best-effort: a verifier error leaves the turn ungated. */
async function runVerifier(
  agent: ResolvedAgentManifest,
  deps: LiveDispatchDeps,
  events: AgentEvent[],
  result: unknown,
): Promise<{ gated: boolean }> {
  if (!deps.verifier) return { gated: false };
  let verdict: Awaited<ReturnType<AgentVerifier>>;
  try {
    verdict = await deps.verifier({ agentId: agent.agentId, target: agent.agentId, result });
  } catch (err) {
    // Verifier threw — fail open (ungated) but make the failure visible (ENG-4).
    log.warn('agent_verifier_failed', { agentId: agent.agentId, error: err instanceof Error ? err.message : String(err) });
    return { gated: false };
  }
  events.push({
    type: 'agent.verified',
    agentId: verdict.agentId ?? 'core.openwop.verifier',
    target: agent.agentId,
    verdict: verdict.verdict,
    ...(verdict.criteria ? { criteria: verdict.criteria } : {}),
    ...(typeof verdict.confidence === 'number' ? { confidence: verdict.confidence } : {}),
  });
  return { gated: deps.verifierGating === true && verdict.verdict !== 'pass' };
}

/** A resolved tool plus its pre-compiled argument validator. */
export interface CompiledTool {
  def: AgentToolDef;
  validate: (input: Record<string, unknown>) => { ok: boolean; errors?: string };
}

/** Map the §A14-filtered tool surface to compiled, callable tool defs. Tools
 *  the host can't describe (no `resolveTool` hit) are silently dropped. */
function resolveAgentTools(
  toolSurface: readonly string[],
  resolveTool: ResolveAgentTool | undefined,
): CompiledTool[] {
  if (!resolveTool) return [];
  const out: CompiledTool[] = [];
  for (const name of toolSurface) {
    const def = resolveTool(name);
    if (!def) continue;
    // ADR 0547 D2 — a tool whose `inputSchema` cannot compile gets NO argument
    // validation, so offering it would hand the model a tool with an unchecked
    // boundary. Drop it, matching the rule one line above: a host that can't
    // describe a tool does not offer it. Measured: 0 of 199 registered tools
    // fail today, so this is defence in depth, not a live repair.
    if (!toolSchemaCompiles(def.inputSchema)) {
      log.warn('agent_tool_dropped_uncompilable_schema', { toolName: name });
      continue;
    }
    out.push({ def, validate: compileToolValidator(def.inputSchema) });
  }
  return out;
}

/** Compile an agent's tools for `runChatToolLoop`: §A14-filter `availableTools`
 *  to the agent's `toolAllowlist`, then resolve+validate each. Exported so the
 *  chat conversation path reuses the SAME §A14 filtering + compilation as
 *  `runAgentDispatchLive` (ADR 0089 — one owner, review finding #5).
 *
 *  `allowlistOverride` (ADR 0104): when the caller has resolved a super-admin
 *  tool-allowlist override for this (tenant, agent), it FULL-REPLACES the manifest
 *  allowlist for what the model is offered. The caller owns the async resolution
 *  (this fn stays sync); absent ⇒ the manifest `toolAllowlist`. */
export function compileAgentTools(
  agent: ResolvedAgentManifest,
  availableTools: readonly string[],
  resolveTool: ResolveAgentTool | undefined,
  allowlistOverride?: readonly string[],
): CompiledTool[] {
  const allow = allowlistOverride ? [...allowlistOverride] : agent.toolAllowlist;
  return resolveAgentTools(filterTools([...availableTools], allow), resolveTool);
}

/** Pre-compile an args validator for a tool's `inputSchema`.
 *
 *  ADR 0547 D1 — this used to own a SEVENTH Ajv instance (`toolAjv`), compiling
 *  the same schema class the MCP router compiles, with no shared cache and a
 *  different `$id` treatment. It now delegates to `host/toolSchemaValidation`,
 *  so both callers of this one class share one instance, one cache and one set
 *  of semantics.
 *
 *  A schema that fails to compile still yields a permissive validator here (so a
 *  malformed descriptor never hard-fails dispatch); `resolveAgentTools` is what
 *  keeps such a tool out of the offered surface (ADR 0547 D2), which is the
 *  layer where "we cannot describe this tool" is already handled. */
function compileToolValidator(
  schema: Record<string, unknown>,
): (input: Record<string, unknown>) => { ok: boolean; errors?: string } {
  return (input) => {
    const r = validateToolInput(schema, input);
    if (r.schemaBroken) {
      // Unreachable for any tool that passed `toolSchemaCompiles` at resolve
      // time; retained so a direct caller cannot silently lose validation
      // (ENG-4). Fails OPEN here by design — the drop happens upstream.
      log.warn('agent_tool_schema_compile_failed', { error: r.errors });
      return { ok: true };
    }
    return r.ok ? { ok: true } : { ok: false, ...(r.errors ? { errors: r.errors } : {}) };
  };
}

// ── Cross-run agent memory (A4 — RFC 0004 four-op MemoryAdapter, host-internal) ──

/** This turn touches memory iff the agent opts in (`memoryShape.longTerm`) AND
 *  the host wired a memory port + scope. Narrows `deps` so callers get the
 *  port/scope non-optionally. */
function memoryEnabled(
  agent: ResolvedAgentManifest,
  deps: LiveDispatchDeps,
): deps is LiveDispatchDeps & { memory: AgentMemoryPort; memoryScope: string } {
  return Boolean(agent.memoryShape?.longTerm && deps.memory && deps.memoryScope);
}

/** The turn's opening messages: the task, optionally preceded by a read-only
 *  block of prior memory. Memory is host-trusted (it came from this tenant's
 *  own prior runs), so it is NOT wrapped as UNTRUSTED. Reads are best-effort —
 *  a failure degrades to the bare task, never fails the turn. */
async function buildInitialMessages(
  agent: ResolvedAgentManifest,
  req: AgentDispatchRequest,
  deps: LiveDispatchDeps,
): Promise<{ messages: AiCallMessage[]; consumedUntrusted: boolean; consumedOutside: boolean }> {
  const task = taskToMessage(req.task);
  // ADR 1009 P2 — imported documents (an untrusted knowledge-base chunk: a Drive
  // import or a trigger auto-ingest) are outside content. Memory, a twin's
  // borrowed corpus, a hand-off note and context blocks are the workspace's own
  // data: fenced (`consumedUntrusted`), but they do not mark the turn.
  let consumedOutside = false;

  // Neutralize untrusted content so it cannot forge prompt structure (fake
  // "Task:" / section headers, a spoofed END marker) — collapse whitespace +
  // defang embedded fence markers. Shared with the chat-turn knowledge path so
  // the two boundaries can't drift (ADR 0038 §C).
  const neutralize = neutralizeUntrusted;
  const untrustedItems: string[] = [];

  // Memory recall (A4/A5 — RFC 0004), gated on the agent opting in. Entries carry
  // `contentTrust`; an untrusted-DERIVED summary (a prior turn that consumed
  // untrusted knowledge — MEMORY_UNTRUSTED_TAG) is FENCED here, never recalled as
  // trusted (closes the second-order launder via the agent's own output).
  const memoryRecalled = memoryEnabled(agent, deps);
  let memoryRecall = '';
  /**
   * MEM-UX-14 / WF-AKM-6 (ADR 0587 §4) — what could NOT be read this turn.
   *
   * A failed read is not an empty one. A memory read that threw used to be
   * swallowed into `entries = []`, so the model produced a reply with no memory
   * that is INDISTINGUISHABLE from one where the agent genuinely has none — and
   * because this is dispatch, THE MODEL'S REPLY ITSELF is the false empty. The
   * widget layer already learned this lesson (a dedicated `failed` flag, a
   * `storedUnknown` counter, copy reading "This is a failed read, not an empty
   * memory"); dispatch did not. The model is now TOLD, inside the fence so the
   * notice cannot be mistaken for content it may act on.
   */
  const degradedSources: string[] = [];
  if (memoryRecalled) {
    let entries: ReadonlyArray<{ content: string; contentTrust?: 'trusted' | 'untrusted' }> = [];
    if (deps.memoryUnavailable) {
      degradedSources.push(deps.memoryUnavailable);
    } else {
      try {
        // A5 — pass the task text as the recall query so a RAG-backed port returns
        // the most semantically-relevant prior memory (a recency-only port ignores it).
        entries = await deps.memory.read(deps.memoryScope, task);
      } catch (err) {
        log.warn('agent_memory_read_failed', { error: err instanceof Error ? err.message : String(err) });
        entries = [];
        degradedSources.push('your long-term memory');
      }
    }
    const trustedMem = entries.filter((e) => e.contentTrust !== 'untrusted');
    if (trustedMem.length > 0) memoryRecall = trustedMem.map((e) => `- ${e.content}`).join('\n');
    for (const e of entries) if (e.contentTrust === 'untrusted') untrustedItems.push(`- ${neutralize(e.content)}`);
  }

  // Per-agent bound-knowledge block (ADR 0038 §C). Trusted KB → the cited block;
  // untrusted KB (Drive import / trigger auto-ingest) → the fenced block, so
  // untrusted external content is never presented as agent-trusted (RFC 0021 —
  // prevents taint-laundering an auto-ingested prompt-injection payload). The
  // `memoryShape` recall above already injected this agent's memory, so memory-kind
  // chunks are DROPPED here (no double-injection).
  let knowledgeBlock = '';
  if (deps.knowledgeRetrieve) {
    let chunks: ReadonlyArray<{ content: string; title?: string; kind: 'kb' | 'memory'; contentTrust?: 'trusted' | 'untrusted' }> = [];
    // WF-AKM-6 — the `onSourceError` sink has existed on this signature since
    // ADR 0583 and NO model-facing lane passed it; only a REST preview and a node
    // output zero chains consume did. So the honesty fix reached everywhere except
    // the lane the finding names as worst. Passed here, and surfaced below.
    const faulted: KnowledgeSourceKind[] = [];
    try {
      chunks = await deps.knowledgeRetrieve(task, (src) => { if (!faulted.includes(src)) faulted.push(src); });
    } catch (err) {
      log.warn('agent_knowledge_retrieve_failed', { error: err instanceof Error ? err.message : String(err) });
      chunks = [];
      degradedSources.push('your knowledge base');
    }
    for (const src of faulted) {
      log.warn('agent_knowledge_source_failed', { source: src });
      const label = src === 'kb' ? 'part of your knowledge base' : 'part of your long-term memory';
      if (!degradedSources.includes(label)) degradedSources.push(label);
    }
    const filtered = memoryRecalled ? chunks.filter((c) => c.kind !== 'memory') : chunks;
    const trusted = filtered.filter((c) => c.contentTrust !== 'untrusted');
    if (trusted.length > 0) {
      knowledgeBlock = trusted.map((c) => (c.title ? `- [${c.title}] ${c.content}` : `- ${c.content}`)).join('\n');
    }
    for (const c of filtered) {
      if (c.contentTrust === 'untrusted') {
        if (c.kind === 'kb') consumedOutside = true;
        untrustedItems.push(c.title ? `- [${neutralize(c.title)}] ${neutralize(c.content)}` : `- ${neutralize(c.content)}`);
      }
    }
  }

  // ADR 0044 §C/Phase 2 — BORROWED content (a twin agent recalling its owner's
  // corpus). Structurally fenced: EVERY chunk goes to an untrusted block, no
  // trusted path exists here (the security invariant is in the code shape, not a
  // marking convention). `kind`/`contentTrust` are ignored — second-party personal
  // data is always cited-as-data. Best-effort.
  //
  // RCL-6 / WF-RCL-5 — borrowed chunks get their OWN fenced block (below), with
  // an owner-naming preamble inside the fence, instead of merging into the same
  // `untrustedItems` array as untrusted agent-KB chunks: the model could not
  // previously distinguish the owner's personal memory from a fenced Drive
  // import, so it could neither attribute nor weigh them differently.
  const borrowedItems: string[] = [];
  if (deps.borrowedRetrieve) {
    let borrowed: ReadonlyArray<{ content: string; title?: string }> = [];
    try {
      // WF-TWIN-2 — pass the per-source sink. `resolveSubjectKnowledgeRetrieve`
      // catches each leg's error INTERNALLY, so a faulted KB/memory read never
      // throws out to the `catch` below: without this the turn saw an empty array
      // and reported "your owner shared nothing" for what was actually a fault.
      borrowed = await deps.borrowedRetrieve(task, (source) => {
        log.warn('agent_borrowed_source_failed', { source });
        if (!degradedSources.includes(BORROWED_SOURCE_LABEL)) degradedSources.push(BORROWED_SOURCE_LABEL);
      });
    } catch (err) {
      log.warn('agent_borrowed_retrieve_failed', { error: err instanceof Error ? err.message : String(err) });
      borrowed = [];
      if (!degradedSources.includes(BORROWED_SOURCE_LABEL)) degradedSources.push(BORROWED_SOURCE_LABEL);
    }
    for (const c of borrowed) {
      borrowedItems.push(c.title ? `- [${neutralize(c.title)}] ${neutralize(c.content)}` : `- ${neutralize(c.content)}`);
    }
  }

  // ADR 0944 D6 — a replay served from a read receipt that could not serve
  // everything the source recalled (an erased or evicted row) says so.
  const recallNotice = deps.recallNotice?.();
  if (recallNotice && !degradedSources.includes(recallNotice)) degradedSources.push(recallNotice);

  const contextBlocks = deps.contextBlocks ?? [];
  const consumedUntrusted = untrustedItems.length > 0 || borrowedItems.length > 0 || !!deps.handoffNote || contextBlocks.length > 0;
  // MEM-UX-14 — the degradation notice is itself a reason to build a scaffold: a
  // turn whose ONLY finding is "I could not read my memory" must still say so,
  // rather than short-circuiting to a bare task and answering as if nothing failed.
  if (!memoryRecall && !knowledgeBlock && !consumedUntrusted && degradedSources.length === 0) {
    return { messages: [{ role: 'user', content: task }], consumedUntrusted: false, consumedOutside: false };
  }
  const sections: string[] = [];
  if (degradedSources.length > 0) {
    // `RCLWF-4` — call the ONE owner instead of re-typing the sentence. This was a hand-inlined
    // copy of `degradationNotice`, and the two had ALREADY DRIFTED: "could not be read" here vs
    // "could not be searched" there, "missing from the context below" vs "missing from the
    // context". Two wordings of the single statement that stops a model reporting a failed read
    // as an empty one is exactly the drift a shared helper exists to prevent.
    sections.push(degradationNotice(degradedSources));
  }
  if (knowledgeBlock) sections.push(`Relevant knowledge for this agent (cite the bracketed source):\n${knowledgeBlock}`);
  if (untrustedItems.length > 0) {
    sections.push(fenceUntrustedItems(untrustedItems));
  }
  // RCL-6 — the borrowed block is its OWN fence, opened by the owner-naming
  // preamble (shared with the chat lane via `borrowedRecallPreamble` so the two
  // sites cannot drift). Still structurally untrusted — the preamble sits
  // INSIDE the fence and the label changes nothing about the data-only rule.
  if (borrowedItems.length > 0) {
    sections.push(fenceUntrustedItems([borrowedRecallPreamble(deps.borrowedOwnerName), ...borrowedItems]));
  }
  if (deps.handoffNote) sections.push(deps.handoffNote); // ADR 0829 D5 — already fenced
  for (const b of contextBlocks) sections.push(b); // ADR 0831 P2 — already fenced by their providers
  if (memoryRecall) sections.push(`Relevant memory from earlier runs:\n${memoryRecall}`);
  sections.push(`Task:\n${task}`);
  return { messages: [{ role: 'user', content: sections.join('\n\n') }], consumedUntrusted, consumedOutside };
}

/** Persist a concise summary of a completed turn. Best-effort — a write
 *  failure never changes the turn's outcome. CTI-1 is the caller's scope
 *  responsibility; SR-1 redaction the port's. */
async function persistTurnSummary(
  agent: ResolvedAgentManifest,
  req: AgentDispatchRequest,
  deps: LiveDispatchDeps,
  result: unknown,
  consumedUntrusted: boolean,
): Promise<void> {
  if (!memoryEnabled(agent, deps)) return;
  if (deps.memoryWrite?.skip) return;
  // ADR 0944 D1 — a sentinel scope is never written, whichever lane passed it.
  if (deps.memoryUnavailable || isSentinelMemoryScope(deps.memoryScope)) return;
  try {
    // If the turn consumed UNTRUSTED knowledge, its result may echo it — mark the
    // summary derived-from-untrusted so recall FENCES it next run, never recalling
    // it as trusted (ADR 0038 §C review fix — no second-order launder via output).
    const tags = consumedUntrusted || deps.memoryWrite?.untrusted ? [agent.agentId, MEMORY_UNTRUSTED_TAG] : [agent.agentId];
    await deps.memory.write(deps.memoryScope, {
      content: summarizeForMemory(req.task, result), tags,
      ...(deps.memoryWrite?.id ? { id: deps.memoryWrite.id } : {}),
    });
  } catch (err) {
    // Best-effort memory write — don't fail the turn, but surface it (ENG-4).
    log.warn('agent_memory_write_failed', { error: err instanceof Error ? err.message : String(err) });
  }
}

function summarizeForMemory(task: unknown, result: unknown): string {
  const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);
  const t = typeof task === 'string' ? task : JSON.stringify(task) ?? '';
  const r = typeof result === 'string' ? result : JSON.stringify(result) ?? '';
  return `Task: ${clip(t, 280)} → Result: ${clip(r, 280)}`;
}


/** Render the inbound task into a single user message. */
function taskToMessage(task: unknown): string {
  if (task === undefined || task === null) return 'Begin the task.';
  if (typeof task === 'string') return task;
  try {
    return JSON.stringify(task, null, 2);
  } catch {
    return String(task);
  }
}

/** Pull a numeric self-confidence from a structured result. Uses the reserved
 *  `_confidence` meta-field, NOT a bare `confidence` — a bare key would collide
 *  with an agent's own domain schema (e.g. a result field literally named
 *  `confidence`) and spuriously drive §F escalation. */
function confidenceFromData(data: unknown): number | undefined {
  if (data && typeof data === 'object' && typeof (data as { _confidence?: unknown })._confidence === 'number') {
    return (data as { _confidence: number })._confidence;
  }
  return undefined;
}

/**
 * Dispatch one LIVE turn of a manifest agent — a real model call via the
 * injected `callAI`, wrapped in the same floor contracts as the deterministic
 * seam: tool-allowlist filtering (§A14), §D task/return schema validation,
 * §F confidence escalation, and SR-1 (no credential material in the result).
 *
 * The agent's `modelClass` is resolved to a concrete `(provider, model)` here
 * (modelClassResolver). When the agent declares a return schema, the call runs
 * in structured-output mode and the parsed payload is validated against it.
 *
 * Throws AgentNotFoundError when the agentId is not installed (caller → 404).
 * Provider failures are returned as `status: 'failed'` with the provider's
 * error code — they are not thrown.
 */
export async function runAgentDispatchLive(
  req: AgentDispatchRequest,
  deps: LiveDispatchDeps,
): Promise<AgentDispatchResult> {
  // ADR 1014 D3/D4 — a named version, else (flag on) what `stable` serves, else the head.
  const served = req.version === undefined && agentVersionsServed();
  const agent = req.version !== undefined
    ? await getAgentRegistry().resolve(req.agentId, req.tenantId, req.version)
    : served
      ? await resolveServedAgent(req.agentId, req.tenantId, req.drawKey ?? req.agentId)
      : getAgentRegistry().get(req.agentId, req.tenantId);
  if (!agent) {
    if ((req.version !== undefined || served) && getAgentRegistry().has(req.agentId, req.tenantId)) {
      throw new AgentVersionUnavailableError(req.agentId, req.version ?? 'stable');
    }
    throw new AgentNotFoundError(req.agentId);
  }
  // ADR 1014 D6 — an ARCHIVED version runs with its own allowlist or not at all:
  // a tool it names that this host no longer offers would otherwise be dropped
  // silently (`filterTools`). The head keeps today's behaviour.
  if ((req.version !== undefined || served) && getAgentRegistry().get(req.agentId, req.tenantId)?.packVersion !== agent.packVersion) {
    // "Does this HOST know the tool", never "did this caller offer it": a caller may
    // narrow its offer on purpose (`offerTools`, `ask-user` removal), and that is
    // `filterTools`' business, not a reason to refuse the version (review M4).
    const offered = new Set(req.availableTools ?? []);
    const missing = (agent.toolAllowlist ?? []).filter((t) => !offered.has(t) && deps.resolveTool?.(t) === undefined);
    if (missing.length > 0) throw new AgentVersionUnavailableError(agent.agentId, agent.packVersion, missing);
  }

  const validate = req.validateHandoff !== false;
  // ADR 0104 — apply the super-admin tool-allowlist override (per tenant+agent) to
  // what THIS host offers the model. Resolved live (like the ADR 0102 permission
  // gate); recorded runs replay recorded output, so past runs are unaffected. No
  // `host:` restriction — pack agents (e.g. the Chief of Staff) are covered. Absent
  // override ⇒ the manifest allowlist.
  const overrideAllow = deps.tenantId ? await resolveAgentToolAllowlistOverride(deps.tenantId, agent.agentId) : undefined;
  // ADR 0315 — override (full-replace) ?? manifest ∪ default-on baseline.
  // ADR 1055 D4 — a `text-only` profile turns the baseline off for this agent.
  const offersBaseline = deps.tenantId ? await agentOffersToolBaseline(deps.tenantId, agent) : true;
  const toolSurface = filterTools(req.availableTools ?? [], effectiveToolAllowlist(agent.toolAllowlist, overrideAllow, offersBaseline));
  const threshold = typeof req.confidenceThreshold === 'number'
    ? req.confidenceThreshold
    : (agent.confidence?.defaultThreshold ?? 0.7);

  const base = (status: AgentDispatchResult['status'], extra: Partial<AgentDispatchResult>): AgentDispatchResult => ({
    agentId: agent.agentId, persona: agent.persona, modelClass: agent.modelClass,
    status, toolSurface, confidence: 1, threshold, events: [], live: true, ...extra,
  });

  // §D inbound task validation.
  if (validate && agent.handoff?.validateTask) {
    const r = agent.handoff.validateTask(req.task);
    if (!r.ok) {
      return base('failed', { error: { code: 'task_schema_violation', message: r.errors ?? 'task schema validation failed' } });
    }
  }

  // Resolve modelClass → concrete (provider, model). Default to the managed tier
  // so no BYOK is required for an out-of-the-box live turn.
  const resolved = resolveModelForClass(agent.modelClass, deps.modelOptions ?? { preferManaged: true });
  if (!resolved) {
    return base('failed', { error: { code: 'no_model_available', message: `no provider/model resolves for modelClass '${agent.modelClass}'` } });
  }
  const credentialRef = resolved.managed ? `managed:${resolved.provider}` : (deps.credentialRef ?? resolved.provider);

  // RFC 0002 §A14 + RFC 0064 — when the agent has a non-empty resolvable tool
  // surface AND the host wired the tool-calling deps, take a tool-using turn:
  // a bounded observe→act loop that actually offers the §A14-filtered tools to
  // the model and executes what it calls. Without these deps we fall through to
  // the single completion below (no regression for hosts that don't wire tools).
  const compiledTools = resolveAgentTools(toolSurface, deps.resolveTool);
  // ADR 1001 D1 — a run-lane turn that may ask takes the loop even with no tools
  // of its own: the ask is a tool call. A provider with no tool calling fails
  // this turn with its typed error instead of guessing (RFC 0256 §E).
  if ((compiledTools.length > 0 || req.clarification) && deps.callAIWithTools && deps.executeTool) {
    return runToolLoop(agent, req, deps, {
      provider: resolved.provider,
      model: resolved.model,
      credentialRef,
      threshold,
      toolSurface,
      tools: compiledTools,
    });
  }

  const initial = await buildInitialMessages(agent, req, deps);
  // ADR 1009 P2 (narrowed 2026-12-21) — only outside content marks the run.
  if (initial.consumedOutside) await deps.onUntrustedContext?.();
  const request: AiCallRequest = {
    provider: resolved.provider,
    model: resolved.model,
    systemPrompt: agent.systemPrompt,
    messages: initial.messages,
    credentialRef,
    ...(agent.handoff?.returnSchema ? { responseSchema: agent.handoff.returnSchema as Record<string, unknown> } : {}),
  };

  let out: AiCallResult;
  try {
    out = await deps.callAI(request);
  } catch (err) {
    const code = (err as { code?: string })?.code ?? 'provider_error';
    return base('failed', {
      provider: resolved.provider, model: resolved.model,
      error: { code, message: err instanceof Error ? err.message : String(err) },
    });
  }

  const result = agent.handoff?.returnSchema ? out.data : { content: out.content ?? '' };
  // §F confidence escalation — only when the model's structured output declares
  // a numeric confidence (we never fabricate one for a live turn).
  const confidence = confidenceFromData(out.data) ?? (typeof req.simulateConfidence === 'number' ? req.simulateConfidence : 1);
  const events: AgentEvent[] = [
    { type: 'agent.reasoned', agentId: agent.agentId, reasoning: `${agent.persona} ran a ${resolved.provider}/${resolved.model} turn over ${toolSurface.length} permitted tool(s).` },
  ];
  if (confidence < threshold) {
    events.push({ type: 'agent.decided', agentId: agent.agentId, decision: 'escalate', confidence });
    return base('escalated', { provider: resolved.provider, model: resolved.model, confidence, events });
  }

  // §D return-schema validation against the real model output.
  if (validate && agent.handoff?.returnSchema && agent.handoff.validateReturn) {
    const r = agent.handoff.validateReturn(result);
    if (!r.ok) {
      events.push({ type: 'agent.decided', agentId: agent.agentId, decision: 'final', confidence });
      return base('failed', {
        provider: resolved.provider, model: resolved.model, confidence, events,
        error: { code: 'return_schema_violation', message: r.errors ?? 'return schema validation failed' },
      });
    }
  }
  // RFC 0090 — independent verifier before commit; a gating fail escalates.
  const verdict = await runVerifier(agent, deps, events, result);
  if (verdict.gated) {
    events.push({ type: 'agent.decided', agentId: agent.agentId, decision: 'escalate', confidence });
    return base('escalated', { provider: resolved.provider, model: resolved.model, confidence, events });
  }
  events.push({ type: 'agent.decided', agentId: agent.agentId, decision: 'final', confidence });
  await persistTurnSummary(agent, req, deps, result, initial.consumedUntrusted);
  return base('completed', { provider: resolved.provider, model: resolved.model, confidence, events, result });
}

export interface ToolLoopCtx {
  provider: string;
  model: string;
  credentialRef: string;
  threshold: number;
  toolSurface: string[];
  tools: CompiledTool[];
}

/** What a failed attempt already did, for the attempt that goes on with the turn on another
 *  model (ADR 0834, 2026-12-16). Without it the next model starts over and asks again for
 *  calls that already ran. In memory only: never on an event or a wire. */
export interface ToolLoopCarry {
  /** The transcript this attempt added after the history: its calls and their results. */
  messages: AiCallMessage[];
  /** Tools that ran, so the firewall still sees the whole turn's combination. */
  toolsRun: string[];
  /** Calls held for approval, which the person must still be asked about. */
  pendingApprovals: PendingToolApproval[];
  /** Model rounds spent, for the turn's count. */
  rounds: number;
  /** Rounds left, with any a tool's unfinished work earned (ADR 0773 B.7). */
  roundsLeft: number;
  /** The per-turn limits and repeat guards, as the attempt left them. */
  guards: {
    continuations: number; pendingContinuation: string | undefined; announceNudged: boolean; toolOutputSeen: boolean;
    /** ADR 1009 P2 — the turn has read content from outside the workspace. */
    outsideSeen: boolean;
    writeGeneration: number; ranAtGeneration: Map<string, number>;
    refusedTools: Map<string, string>; refusedCalls: Map<string, string>;
    turnWrites: string[]; citationsByUrl: Map<string, AiCitation>;
  };
}

/** RFC 0256 §B — what the loop did with one tool emission. Every call a model
 *  round returns gets exactly one. ADR 1011 maps these onto the existing events;
 *  this is the same decision, reported where it is made instead of re-read from them. */
export type ToolAdmissionOutcome = 'executed' | 'refused' | 'held' | 'suppressed-repeat' | 'ended-turn' | 'invalid';
export interface ToolAdmission { tool: string; outcome: ToolAdmissionOutcome }

/** Inputs to the shared observe→act core (`runChatToolLoop`). */
export interface ChatToolLoopOpts {
  /** The turn's earlier attempt, when this one continues it on a fallback model. */
  carried?: ToolLoopCarry;
  /** ADR 1238 D3 — true once the chat turn's deadline has fired. Checked before each
   *  round, so no model call or tool starts for a turn that already failed. Absent ⇒
   *  never abandoned (every non-chat caller). */
  turnAbandoned?: () => boolean;
  /** Each call's result event with its private occurrence key (the `callKey` the approval
   *  gates got), because the event's own `callId` can repeat within a turn. */
  onCallReturned?: (occurrenceKey: string, event: AgentEvent) => void;
  /** A call that came back `notOwner`, by the same private key. */
  onCallNotOwner?: (occurrenceKey: string) => void;
  /**
   * ADR 1156 P2 (D11) — calls the person approved on a held-call card, run as this turn's
   * first round BEFORE any model call. They are the model's own calls from the turn that
   * held them, with the arguments the approval was given for, and they go through every
   * gate below exactly as a model-requested call does (scope, the approval check, the
   * guardrails, the firewall); the approval spends there. The model then reads the results.
   */
  approvedCalls?: ReadonlyArray<AiToolUseBlock>;
  /**
   * CC-AGENT-3 — a tool's declared effect, for the repeat guard only. Defaults to
   * the registered `BuiltinTool.effect`; an unknown tool (MCP, unregistered) is
   * treated as a write, which keeps the ADR 0975 D6 behaviour for it.
   */
  toolEffect?: (toolName: string) => 'read' | 'write' | undefined;
  /** ADR 1009 P2 — where a tool's result comes from. Defaults to the registered
   *  `BuiltinTool.contentOrigin`; an unknown tool counts as `outside`. */
  toolOrigin?: (toolName: string) => 'outside' | 'workspace' | undefined;
  /** ADR 1009 P2 — called once when a provider web search returns sources, so the
   *  run lane marks the run as it does before an outside tool (the token and
   *  key refusals of ADR 1009 P1 key on that mark). */
  onOutsideContent?: () => Promise<void>;
  /**
   * ADR 1009 P2b (RFC 0256 §C) — the untrusted-write hold. Once the turn has read
   * outside content, a call whose effect is not `read` is held (`mode`, see
   * `UntrustedHoldMode`). Absent ⇒ `refuse` (or `off` under the kill switch): a
   * caller that cannot ask anyone refuses, so no lane is left ungated by omission.
   * `startUntrusted` — the turn starts on outside content (a channel message, a run
   * across the boundary, imported documents, a continued transcript that had it).
   * `approved` / `declined` — the person's decision on the call a paused turn held
   * (run lane), by name and argument digest; `approved` lets that call through once.
   */
  untrustedHold?: {
    mode: UntrustedHoldMode;
    startUntrusted?: boolean;
    approved?: { name: string; digest: string };
    declined?: { name: string; digest: string };
  };
  /**
   * ADR 0680 D3 — the tenant the loop runs for, threaded ONLY so the
   * `tool_output_compacted` savings telemetry can be attributed. Optional because
   * `anonymousActor` is the ratchet's EXEMPT lane and supplies no compaction decision, so
   * `applyToolResultTransform` short-circuits before the observer fires there.
   *
   * Honest scope: the observer only fires when the output SHRANK, and `lossless` saves zero on
   * this host's already-minified tool output (0 of 336 `JSON.stringify` sites indent), so this
   * attributes the rows a `lossy`-opt-in agent produces — not a flow of rows that exists today.
   */
  tenantId?: string;
  provider: string;
  model: string;
  credentialRef: string;
  /** System prompt (agent persona scaffold) — passed to the model each round. */
  systemPrompt: string;
  /** Prior turns (conversation history or task messages). Copied internally. */
  messages: AiCallMessage[];
  /** §A14-filtered, compiled tools the model may call this turn. */
  tools: CompiledTool[];
  agentId: string;
  persona: string;
  maxRounds?: number;
  /** Enable the provider's NATIVE web search/grounding each round, using the
   *  provider key — when the run's provider advertises it (ADR 0101). */
  webSearch?: boolean;
  compaction?: CompactionDecision;
  /** ADR 0102 — the agent's profile tool `permissions` (read/write/never). When
   *  present AND the `OPENWOP_AGENT_TOOL_PERMISSIONS_ENABLED` flag is on, a tool
   *  call off the agent's allowlist is refused before it executes. Absent ⇒ no
   *  per-tool gate (the manifest §A14 allowlist + ADR 0036 still apply). */
  toolPermissions?: readonly ToolPermissions[];
  /** ADR 0132 — the per-conversation capability scope (RESOLVED effective set) for
   *  this turn. A NARROWING that ANDs *after* the ADR 0102 gate (never widens): the
   *  model is offered only `enabled` tools, and a call whose name is not in
   *  `enabled` is refused (`agent.toolReturned{status:'forbidden'}`) before it
   *  executes — covering a forced/hallucinated call to a disabled-but-permitted
   *  tool. Typed inline so this loop owner imports no feature (the
   *  `host/` boundary). `requireApproval` is honored in Phase 3 (per-call approval
   *  interrupt); in Phase 2 it is carried but does not yet suspend. Absent ⇒ no
   *  per-conversation narrowing (the unchanged path). */
  capabilityScope?: { enabled: string[]; requireApproval: string[] };
  /** ADR 0135 — the Capability Firewall callback (injected so this loop owner imports no
   *  feature). Evaluated per tool call AFTER the §A14/ADR 0132/ADR 0102 gates, over the
   *  within-turn set of tools already run vs the tool about to run. `deny` → forbidden;
   *  `require-approval` → the same per-tool deferral as the ADR 0132 approval. Absent ⇒
   *  no firewall (the unchanged path). */
  firewall?: { evaluate: (seenToolNames: readonly string[], nextToolName: string, input?: Record<string, unknown>, callKey?: string) => { decision: 'allow' | 'deny' | 'require-approval'; reason?: string; ruleId?: string; origin?: 'baseline' | 'policy' } };
  /** ADR 0834 FW2-D1 — per-call approvals for the ADR 0132 scope gate (the SAME grant the
   *  firewall is built with, so one approval answers both gates for one call). A tool in
   *  `capabilityScope.requireApproval` runs only when this says its exact call is approved. */
  approvalGrant?: {
    check: (toolName: string, origin: 'baseline' | 'policy' | undefined, input: Record<string, unknown> | undefined, callKey: string) => boolean;
    /** ADR 1156 D6 — the person declined exactly this call; the gate refuses it at once. */
    declined?: (toolName: string, input: Record<string, unknown> | undefined) => boolean;
    /** ADR 0834 (2026-12-17) — take the one-call approval this call used, right before it
     *  runs. False ⇒ it is gone, and the call is refused. Required, so no lane can skip it. */
    claimForRun: (callKey: string) => Promise<boolean>;
  };
  /** ADR 0397 Phase 1 — best-effort sink for a firewall verdict that narrowed a tool
   *  call (`deny` / `require-approval`). The host closure captures the tenant + run and
   *  records it to the unified governance decision log; this loop stays feature-free and
   *  record-free (it only calls the injected callback, symmetric with `firewall.evaluate`
   *  and `onEvent`). A throw is swallowed — observability must never break the turn. */
  onFirewallDecision?: (d: { toolName: string; decision: 'deny' | 'require-approval'; reason?: string; ruleId?: string }) => void;
  /** Best-effort per-event sink so a host can stream live tool progress
   *  (`agent.reasoned` / `agent.toolCalled` / `agent.toolReturned`). A throw is
   *  swallowed — observability must never break the turn. */
  onEvent?: (event: AgentEvent) => void | Promise<void>;
  /** ADR 1001 D1, ADR 1006 — this run-lane turn may ask through
   *  `openwop:ask-user` (see `AgentDispatchRequest.clarification`). Absent ⇒ a
   *  call to it is refused like any tool off the allowlist. */
  clarification?: { roundsUsed: number; cap: number; runId: string; nodeId: string; untrusted: boolean };
  /** RFC 0256 §B — observe each call's admission outcome (the conformance tool-turn
   *  fixture reports them). Observation only: a throw is swallowed, and nothing the
   *  loop decides reads it. */
  onAdmission?: (admission: ToolAdmission) => void;
}

/** ADR 1009 P2b — a run-lane turn that stopped on a call held for the run's creator. */
export interface PendingTrustHold {
  call: { id: string; name: string; input: Record<string, unknown> };
  /** `holdCallDigest(name, input)`: what a decision must match. */
  digest: string;
  /** The loop's messages up to the held call's outcome. */
  messages: AiCallMessage[];
}

/** ADR 1001 D1 — a turn that stopped to ask the person something. */
export interface PendingClarification {
  questions: LiftedQuestion[];
  data: { questions: Array<{ id: string; question: string; schema: Record<string, unknown> }>; contextType?: string };
  resumeSchema: Record<string, unknown>;
  digest: string;
  correlationId: string;
  /** 1-based round this ask is. */
  round: number;
  /** The loop's messages up to and including the ask, and any note that a
   *  later call in the ask's round did not run. */
  messages: AiCallMessage[];
  /** The turn consumed untrusted or borrowed context (D4: who may answer). */
  untrusted: boolean;
}

/** ADR 0132 Phase 3 — a tool call the agent attempted that is gated behind
 *  per-conversation approval. The loop does NOT execute it (the in-process loop
 *  cannot suspend mid-iteration); it records the request so the conversation can
 *  surface an `interrupt.approval` card. On approve the tool executes on the
 *  agent's re-attempt (the loop folds the recorded decision); on deny it is
 *  forbidden. Carries no secret material (args are model-authored). */
export interface PendingToolApproval {
  toolName: string;
  callId: string;
  input: Record<string, unknown>;
  /** ADR 0834 D2 — who imposed the ask: a user-level `baseline` ask (the safe-mode
   *  set, or the owner's own ADR 0132 scope), or a `policy` above the user (a firewall
   *  rule, the enforce default, the platform floor). Recorded on the ledger so an
   *  approval satisfies only what it answered. */
  origin?: 'baseline' | 'policy';
}

/** The assistant turn that records a round's tool calls: the round's text, if
 *  any, then one line per call naming the tool. Never the arguments: they can
 *  carry what a person typed (a visitor's email, ADR 0470's no-PII-echo
 *  boundary), and the model already has them from its own round. A pure
 *  function of the model's round, so a replay rebuilds the same messages. */
export function toolCallTurn(text: string | undefined, calls: readonly { name: string }[]): string {
  return [text, ...calls.map((c) => `Called ${c.name}.`)].filter((x): x is string => typeof x === 'string' && x.length > 0).join('\n\n');
}

/** Result of the shared loop. `error` set ⇒ a provider call failed mid-loop. */
export interface ChatToolLoopResult {
  finalText: string;
  finalData: unknown;
  events: AgentEvent[];
  rounds: number;
  error?: { code: string; message: string };
  /** Set when a model call failed: what the attempt did, for a fallback model to go on from. */
  carry?: ToolLoopCarry;
  /** ADR 0132 Phase 3 — tool calls deferred for per-conversation approval (not
   *  executed). Empty/absent ⇒ none. */
  pendingApprovals?: PendingToolApproval[];
  /** ADR 1001 D1 — the turn stopped on an accepted clarification. */
  pendingClarification?: PendingClarification;
  /** ADR 1009 P2b — the turn stopped on a call held for the run creator (mode `suspend`). */
  pendingTrustHold?: PendingTrustHold;
  /** ADR 1001 D1 — set with `error.code === 'cap_breached'`: the numbers the
   *  node's `cap.breached` event carries (`observed` = the ATTEMPTED round). */
  capBreach?: { kind: 'clarification'; limit: number; observed: number };
}

/**
 * The SINGLE owner of the agent tool-calling loop (RFC 0002 §A14 + RFC 0064).
 * Operates over pre-built `messages` so BOTH the agent-dispatch path
 * (`runToolLoop`, which adds its §F/§D/verifier tail) and the chat conversation
 * (`host/conversationToolLoop`, which streams the final turn) reuse it — no
 * second tool executor, no forked enforcement (ADR 0089 §4, review finding #1/#5).
 *
 * Each round offers the §A14-filtered tools to the model; per tool call it:
 *   - refuses a call outside the allowlist (`agent.toolReturned{status:'forbidden'}`);
 *   - validates args against the tool's `inputSchema` BEFORE executing
 *     (`status:'invalid_args'` — the untrusted-args posture on native transport);
 *   - otherwise emits `agent.toolCalled` → executes via `executeTool` → emits
 *     `agent.toolReturned{status, durationMs}` (RFC 0064), then compacts the
 *     result (ADR 0099) before it re-enters the model context.
 * The loop ends when the model stops calling tools or `maxRounds` is hit.
 */
/** The managed tier's DAILY allowance, as opposed to an upstream burst limit.
 *  `aiProvidersHost` folds both into `provider_rate_limited` and keeps the
 *  distinction only in `details.managedCode`; a tool turn that drops it tells
 *  the user to "wait a few seconds and retry" at a wall that lifts at 00:00 UTC
 *  (measured: ADR 0773 G-10b case 4, 2026-10-01). */
export const MANAGED_DAILY_LIMIT = 'daily_limit_reached';
export function managedLimitCode(err: unknown): typeof MANAGED_DAILY_LIMIT | undefined {
  const managed = (err as { details?: { managedCode?: unknown } } | null)?.details?.managedCode;
  return managed === MANAGED_DAILY_LIMIT ? MANAGED_DAILY_LIMIT : undefined;
}

/** ADR 0796 — the host's one follow-up when a reply announces an action and
 *  carries no tool call. Host-authored, so it is not fenced. */
/** ADR 0773 B.7 — bounds on the unfinished-work follow-up: follow-ups per turn,
 *  and the extra rounds each one may add (the budget never exceeds
 *  `maxRounds + MAX_CONTINUATIONS * CONTINUATION_ROUNDS`). */
export const MAX_CONTINUATIONS = 2;
export const CONTINUATION_ROUNDS = 2;

export const ANNOUNCED_WITHOUT_CALL_NUDGE =
  'Your reply announced an action but contained no tool call, so nothing happened. '
  + 'Make the tool call now. If you have nothing further to do, give your final answer instead.';

/** ADR 0975 D6 — the note a model gets instead of a re-run when it repeats a
 *  call it already made with the same arguments and nothing ran in between. */
/** #5908 (ADR 0834 D4 correction) — the host's record of what THIS turn changed, sent
 *  after any round with a successful `write` call. A model that read a tool's own
 *  "filed" result could still close with "nothing changed" directly under the
 *  turn's "2 changes" receipt; the note puts the receipt's facts in front of the
 *  model it is written from, so the reply has to own them. */
export function turnWritesNote(writes: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const w of writes) counts.set(w, (counts.get(w) ?? 0) + 1);
  const list = [...counts].map(([name, n]) => (n > 1 ? `${name} (${n} calls)` : name)).join(', ');
  return `Host record of this turn so far: these calls changed state: ${list}. `
    + 'Your reply must say what each of them changed. Never say that nothing changed or that nothing was done.';
}

export function repeatedCallNote(toolName: string): string {
  return `You already called ${toolName} with exactly these arguments, and nothing has run since, so its result above is unchanged. `
    + 'Do not call it again. Use that result: call a different tool, or give your answer.';
}

/** CC-CHAN-1 — refusals the arguments cannot change: the plan or a toggle. */
export const TOOL_WIDE_REFUSALS: ReadonlySet<string> = new Set(['not_entitled', 'feature_disabled', 'feature_unavailable', 'acting_user_required']);

/** CC-CHAN-1 — the refusal a failed tool result carries, if it is one: the
 *  derived code, or the `reason` a `forbidden` result names (`launchRefusalResult`
 *  puts the plan reason there). `toolWide` when no argument could change it.
 *  Pure over the turn's own result, so a replay takes the same branch. */
export function refusalOf(code: string, content: string): { code: string; toolWide: boolean } | null {
  let reason: string | undefined;
  try {
    const body = JSON.parse(content) as { reason?: unknown };
    if (typeof body?.reason === 'string') reason = body.reason;
  } catch { /* non-JSON content carries no reason */ }
  const named = reason && TOOL_WIDE_REFUSALS.has(reason) ? reason : code;
  if (TOOL_WIDE_REFUSALS.has(named)) return { code: named, toolWide: true };
  if (code === 'forbidden') return { code, toolWide: false };
  return null;
}

/** CC-CHAN-1 — the note a model gets instead of a re-run of a refused tool. */
export function repeatedRefusalNote(toolName: string, code: string): string {
  return `${toolName} was already refused this turn (${code}), and calling it again will be refused the same way, so it was not run. `
    + 'Do not call it again. Tell the user what was refused and why, and what would let it go ahead.';
}

/** ADR 1156 P2 (D11) — what the model is told after the host ran the approved calls. */
export const APPROVED_CALLS_NOTE =
  'The person approved the call(s) above on their approval card, and the host has just run them with exactly the approved arguments. '
  + 'Their results are above. Tell the person what happened. Do not make the same call again.';

/** ADR 0975 D6 — a turn that used every round and produced no text. */
export const TOOL_ROUNDS_EXHAUSTED = 'tool_rounds_exhausted';
/** ADR 1011 — the registered v2 codes for a round that ended early. */
const TOOL_CALL_TRUNCATED = 'envelope_truncation_unrecoverable';
const TOOL_CALL_REFUSED = 'envelope_refusal';
const TRUNCATED_CALLS_NOTE = 'Your output limit ended that turn before your tool call was complete, so no tool ran. Make fewer or smaller calls.';

/** True when a no-tool-call reply ends on a colon: the shape of an action
 *  announced and not taken. Deliberately narrow — a question, a full stop or a
 *  list is a real final answer and is left alone. */
export function endsOnAnnouncement(text: string | undefined | null): boolean {
  if (!text) return false;
  return /[:：]\s*$/.test(text);
}

export async function runChatToolLoop(
  opts: ChatToolLoopOpts,
  deps: {
    callAIWithTools: NonNullable<LiveDispatchDeps['callAIWithTools']>;
    executeTool: NonNullable<LiveDispatchDeps['executeTool']>;
    /** Host-private direct-chat seam; workflow callers retain their wrapped callback. */
    toolRoundObserver?: ToolRoundObserver;
  },
): Promise<ChatToolLoopResult> {
  const { provider, model, credentialRef, systemPrompt, tools, agentId, persona } = opts;
  try {
  const maxRounds = typeof opts.maxRounds === 'number' && opts.maxRounds > 0 ? Math.floor(opts.maxRounds) : DEFAULT_MAX_TOOL_ROUNDS;
  const messages: AiCallMessage[] = [...opts.messages, ...(opts.carried?.messages ?? [])];
  // ADR 0834 correction: the approval gates key each actual call by a private occurrence
  // (a namespace per loop + an ordinal), never by the provider's call id, which repeats
  // across model rounds and fallback loops. The key never reaches an event or a provider.
  const approvalNamespace = randomUUID();
  let approvalOrdinal = 0;
  let occurrenceKey: string | undefined;
  // ADR 1156 P2 — the host-run round precedes the first model call, so a native session has
  // no reply to accept and none to match its results to (it refuses both, and it should). It
  // reaches the model as plain history through `messages`, which that session reads on its first round.
  let hostRound = false;
  let semanticSequence = 0;
  const appendDirective = (message: AiCallMessage): void => {
    messages.push(message);
    deps.toolRoundObserver?.append({ sequence: semanticSequence++, kind: 'host-directive', message });
  };
  const appendModel = (message: AiCallMessage): void => {
    messages.push(message);
    if (!hostRound) deps.toolRoundObserver?.append({ sequence: semanticSequence++, kind: 'model-representation' });
  };
  const appendOutcome = (callId: string, content: string, result = content): void => {
    messages.push({ role: 'user', content });
    if (!hostRound) deps.toolRoundObserver?.append({ sequence: semanticSequence++, kind: 'tool-result-representation', callId, result });
  };
  // ADR 0132 — a per-conversation capability scope offers the model only the
  // `enabled` tools (the agent's full compiled `tools` stays available for the
  // execution-time lookup + the defensive in-loop scope check below). A `null`
  // set ⇒ the unchanged full surface.
  const scopeEnabled = opts.capabilityScope ? new Set(opts.capabilityScope.enabled) : null;
  const offeredTools = scopeEnabled ? tools.filter((t) => scopeEnabled.has(t.def.name)) : tools;
  const toolDefs = offeredTools.map((t) => t.def);
  // ADR 0132 Phase 3 — tools enabled but gated behind per-conversation approval.
  // A call to one is NOT executed; it is collected as a pending approval (the
  // in-process loop cannot suspend mid-iteration) and the model is told it is
  // pending so the turn completes. The conversation surfaces an interrupt.approval
  // card; on approve the agent re-attempts and the loop executes it (the fold
  // happens upstream, in conversationToolLoop).
  const requireApprovalSet = opts.capabilityScope ? new Set(opts.capabilityScope.requireApproval) : null;
  const pendingApprovals: PendingToolApproval[] = [...(opts.carried?.pendingApprovals ?? [])];
  // ADR 0135 — the within-turn set of tool names already run, fed to the firewall to
  // detect risky COMBINATIONS (read-then-egress). Accumulated across this turn's rounds.
  const firewallSeen: string[] = [...(opts.carried?.toolsRun ?? [])];
  const events: AgentEvent[] = [];
  const admit = (tool: string, outcome: ToolAdmissionOutcome): void => {
    if (opts.onAdmission) { try { opts.onAdmission({ tool, outcome }); } catch { /* observation only */ } }
  };
  const emit = async (e: AgentEvent): Promise<void> => {
    events.push(e);
    if (occurrenceKey !== undefined && e.type === 'agent.toolReturned') opts.onCallReturned?.(occurrenceKey, e);
    if (opts.onEvent) { try { await opts.onEvent(e); } catch { /* best-effort observability */ } }
  };
  await emit({ type: 'agent.reasoned', agentId, reasoning: `${persona} ran a ${provider}/${model} tool-using turn over ${tools.length} permitted tool(s).` });

  let lastText = '';
  let lastData: unknown;
  const priorRounds = opts.carried?.rounds ?? 0;
  let rounds = priorRounds;
  // ADR 1006 — the one validator-fed repair of a refused `openwop:ask-user`.
  let clarifyRepaired = false;
  // ADR 1011 — the one repair of a round cut off by the output limit.
  let truncationRepaired = false;
  // ADR 1006 — the ask this round ended on; the node suspends on it.
  let pendingAsk: PendingClarification | undefined;
  // ADR 1001 D4 — any tool ran this turn (its output is untrusted context).
  let toolOutputSeen = opts.carried?.guards.toolOutputSeen ?? false;
  // ADR 1009 P2 — the turn has read OUTSIDE content (the narrowed D4 rule, user
  // decision 2026-12-21). It decides the untrusted-write hold and who may answer a
  // clarification. Reads of the workspace's own data do not set it.
  let outsideSeen = opts.carried?.guards.outsideSeen ?? opts.untrustedHold?.startUntrusted === true;
  const holdMode: UntrustedHoldMode = opts.untrustedHold?.mode ?? defaultHoldMode();
  const originOf = opts.toolOrigin ?? ((name: string) => builtinAgentTool(name)?.contentOrigin);
  let holdApprovedSpent = false;
  let pendingHold: { call: { id: string; name: string; input: Record<string, unknown> }; digest: string } | undefined;
  // ADR 1001 D7 — a tool ended the turn (`openwop:ask-user`); its reply.
  let endTurnText: string | undefined;
  // ADR 0796 — the one-per-turn "you announced it, now call it" follow-up.
  let announceNudged = opts.carried?.guards.announceNudged ?? false;
  // ADR 0975 D6 / CC-AGENT-3 / #5932 — the repeat guard. Each call that RAN to a
  // finished success (name + args hash) is remembered with the turn's write
  // generation at that point. A later identical call is answered with a note, not
  // re-executed, while that generation still holds: nothing has written since, so
  // the earlier result still stands. Any write (or a tool whose effect is unknown)
  // starts a new generation, because a read after a write may differ.
  // MEASURED: kicktodo.com 2026-10-25, five identical `kicktodo.candidates` calls
  // (ADR 0975 D6); prod f1b882654 2026-11-13, get-brief / validate alternating
  // (CC-AGENT-3); casavoga-prod 370f6666, A,B,A,B for all five rounds (#5932). The
  // last case passed the old pair of rules whenever one of the two calls was a
  // write: the write cleared the read set, and each call differed from the one
  // before. Under this rule the repeated write meets an unchanged generation.
  // Residual: two DIFFERENT writes alternating (A,B,A,B, both writes) still run,
  // because each changes what the other reads; the round budget ends that turn
  // with the typed `tool_rounds_exhausted`.
  const ranAtGeneration = new Map<string, number>(opts.carried?.guards.ranAtGeneration);
  let writeGeneration = opts.carried?.guards.writeGeneration ?? 0;
  const effectOf = opts.toolEffect ?? ((name: string) => builtinAgentTool(name)?.effect);
  const turnWrites: string[] = [...(opts.carried?.guards.turnWrites ?? [])]; // #5908 — successful `write` calls this turn, for turnWritesNote
  // CC-CHAN-1 — refusals this turn. A plan/feature refusal does not depend on the
  // arguments, so a later call to that TOOL is answered from it; any other
  // `forbidden` answers only an identical repeat. MEASURED live on 373d4863a: the
  // Channel Generator called a plan-refused tool five times and spent the turn.
  const refusedTools = new Map<string, string>(opts.carried?.guards.refusedTools);
  const refusedCalls = new Map<string, string>(opts.carried?.guards.refusedCalls);
  // Did the model end the turn with an answer (vs. running out of rounds)?
  let answered = false;
  // Native web-search/grounding sources accumulated across rounds, deduped by
  // URL, appended as a Sources footer (ADR 0101 Phase 2).
  const citationsByUrl = new Map<string, AiCitation>(opts.carried?.guards.citationsByUrl);
  // ADR 0773 B.7 — a tool that reports unfinished work (`continueTurn`) earns the
  // turn a follow-up when the model stops early, and the rounds to act on it.
  // A continued turn has what its first attempt left (a failed model call spends none).
  let roundBudget = Math.max(1, opts.carried?.roundsLeft ?? maxRounds);
  let pendingContinuation: string | undefined = opts.carried?.guards.pendingContinuation;
  let continuations = opts.carried?.guards.continuations ?? 0;
  // ADR 1156 P2 (D11) — the approved calls are a round the model did not spend.
  const approvedCalls = opts.approvedCalls && opts.approvedCalls.length > 0 ? opts.approvedCalls : undefined;
  if (approvedCalls) {
    roundBudget += 1;
    await emit({ type: 'agent.reasoned', agentId, reasoning: `${persona} ran ${approvedCalls.length} call(s) the person approved before replying.` });
  }
  for (let round = 0; round < roundBudget; round += 1) {
    // ADR 1238 D3 — the deadline has already written this turn's failure and nothing
    // the loop does now is recorded, so another round only spends a provider call
    // (prod 2026-12-20: 2 of 5 Gemini calls started after the deadline). The
    // approved-calls round is exempt: it calls no model, and its approvals are
    // already spent, so skipping it would settle their cards "refused" (ADR 1156).
    // Held calls are kept, as every other early stop keeps them, so the person is
    // still asked about them (ADR 0834 D6).
    if (!(round === 0 && approvedCalls) && opts.turnAbandoned?.()) {
      log.warn('tool_loop_stopped_abandoned', { agentId, provider, model, round: priorRounds + round + 1, reasonCode: 'turn_deadline_exceeded' });
      return {
        finalText: lastText, finalData: lastData, events, rounds,
        error: { code: 'turn_abandoned', message: 'The turn passed its deadline, so no further round was started.' },
        ...(pendingApprovals.length ? { pendingApprovals } : {}),
      };
    }
    rounds = priorRounds + round + 1;
    let out: AiToolCallResult;
    if (round === 0 && approvedCalls) {
      out = { toolCalls: approvedCalls, finishReason: 'tool-call' };
      hostRound = true;
    } else try {
      // ADR 1003 D3 — rounds after the first repeat this turn's tools + system
      // byte-for-byte, so they may carry a conversation cache breakpoint.
      out = await deps.callAIWithTools({ provider, model, systemPrompt, messages: [...messages], credentialRef, tools: toolDefs, ...(opts.webSearch ? { webSearch: true } : {}), ...(round > 0 ? { cacheConversation: true } : {}) });
    } catch (err) {
      const code = managedLimitCode(err) ?? (err as { code?: string })?.code ?? 'provider_error';
      // ADR 1238 D2 — this return was the turn's only record of the failure, and it
      // logged nothing. Code and round only; the message can carry provider text.
      log.warn('tool_loop_round_failed', { agentId, provider, model, round: rounds, code });
      return {
        finalText: lastText, finalData: lastData, events, rounds,
        error: { code, message: err instanceof Error ? err.message : String(err) },
        carry: { messages: messages.slice(opts.messages.length), toolsRun: [...firewallSeen], pendingApprovals: [...pendingApprovals],
          rounds: priorRounds + round - (approvedCalls ? 1 : 0), roundsLeft: roundBudget - round,
          guards: { continuations, pendingContinuation, announceNudged, toolOutputSeen, outsideSeen, writeGeneration, ranAtGeneration, refusedTools, refusedCalls, turnWrites, citationsByUrl } },
      };
    }
    const calls = out.toolCalls ?? [];
    // ADR 1011 (RFC 0256 §B) — completion is read before anything in the round is
    // used. A safety stop is not retried, and its text may echo the prompt.
    if (calls.length > 0 && out.finishReason === 'content-filter') {
      for (const call of calls) { admit(call.name, 'refused'); await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'error', error: { code: TOOL_CALL_REFUSED, message: 'The provider stopped this round; the tool did not run.' } }); }
      return {
        finalText: lastText, finalData: lastData, events, rounds,
        error: { code: TOOL_CALL_REFUSED, message: `${provider} refused the round that asked for ${calls.length} tool call(s).` },
        ...(pendingApprovals.length ? { pendingApprovals } : {}),
      };
    }
    // Which call the limit cut cannot be told, so none of the round's calls run.
    if (calls.length > 0 && out.finishReason === 'length') {
      for (const call of calls) { admit(call.name, 'invalid'); await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'error', error: { code: TOOL_CALL_TRUNCATED, message: 'The output limit cut this round; the tool did not run.' } }); }
      if (truncationRepaired || round >= roundBudget - 1) {
        return {
          finalText: lastText, finalData: lastData, events, rounds,
          error: { code: TOOL_CALL_TRUNCATED, message: `${persona}'s tool call was cut off by the output limit, so no tool ran.` },
          ...(pendingApprovals.length ? { pendingApprovals } : {}),
        };
      }
      truncationRepaired = true;
      deps.toolRoundObserver?.discardModel();
      appendDirective({ role: 'user', content: TRUNCATED_CALLS_NOTE });
      continue;
    }
    if (out.finishReason === 'content-filter') deps.toolRoundObserver?.discardModel();
    else if (!hostRound) deps.toolRoundObserver?.acceptModel(); // a host-run round has no model reply
    if (typeof out.content === 'string' && out.content) lastText = out.content;
    if (out.data !== undefined) lastData = out.data;
    for (const c of out.citations ?? []) { if (c.url && !citationsByUrl.has(c.url)) citationsByUrl.set(c.url, c); }
    // ADR 1009 P2 / ADR 1012 — a provider web search that returned sources put the
    // open web in front of the model before it wrote this round's calls.
    if ((out.citations?.length ?? 0) > 0) {
      if (!outsideSeen) await opts.onOutsideContent?.();
      outsideSeen = true;
    }
    if (calls.length === 0) {
      // ADR 0796 — an ANNOUNCED action with no tool call. A reply that ends on a
      // colon ("First batch — add the trigger:") is the model about to call a
      // tool and stopping instead; treating it as the final answer leaves the
      // user with a promise and nothing done (measured on the managed tier, ADR
      // 0773 G-10b: finish_reason `stop`, zero tool calls, three runs). Ask ONCE
      // per turn for the call, and only when a round is left to make it in.
      // ADR 0773 B.7 — a tool said its work is unfinished (a Pair draft that
      // planned 7 ops and drew 2) and the model stopped anyway. Send the tool's
      // own follow-up, at most MAX_CONTINUATIONS times per turn, each granting
      // CONTINUATION_ROUNDS more rounds up to a hard cap. Decided from this
      // turn's tool results only, so a replay takes the same branch.
      if (out.finishReason !== 'content-filter' && pendingContinuation && continuations < MAX_CONTINUATIONS && toolDefs.length > 0) {
        continuations += 1;
        roundBudget = Math.min(Math.max(roundBudget, round + 1 + CONTINUATION_ROUNDS), maxRounds + MAX_CONTINUATIONS * CONTINUATION_ROUNDS - priorRounds);
        if (out.content) appendModel({ role: 'assistant', content: defangUntrustedFence(out.content) });
        // Stays armed: only a tool result says the work moved on. Disarming here
        // made the second follow-up unreachable when the model answered the first
        // with another announcement and no call (MEASURED, managed tier case 4,
        // 2026-10-05). MAX_CONTINUATIONS is the bound, not this flag.
        appendDirective({ role: 'user', content: pendingContinuation });
        await emit({ type: 'agent.reasoned', agentId, reasoning: `${persona} stopped with its plan unfinished; asked once to continue.` });
        log.info('unfinished_plan_followup', { agentId, round, continuations, roundBudget });
        continue;
      }
      if (out.finishReason !== 'content-filter' && !announceNudged && toolDefs.length > 0 && round < roundBudget - 1 && endsOnAnnouncement(out.content)) {
        announceNudged = true;
        appendModel({ role: 'assistant', content: defangUntrustedFence(out.content!) });
        appendDirective({ role: 'user', content: ANNOUNCED_WITHOUT_CALL_NUDGE });
        await emit({ type: 'agent.reasoned', agentId, reasoning: `${persona} announced an action without calling a tool; asked once to make the call.` });
        // Counts only. The event above reaches the run's stream, not the log, so
        // a live eval could not tell whether this ever fired (ADR 0773 G-10b).
        log.info('announced_without_call_followup', { agentId, round, replyChars: out.content!.length });
        continue;
      }
      answered = true;
      break; // model produced a final answer
    }
    // The model's own calls go into the transcript before their results, even in
    // a round with no text. Without this turn the next round read a bare
    // "Result of X" as something the person pasted, and after an approved gated
    // call the agent denied making it (casavoga-prod, 2026-11-13, three runs).
    appendModel({ role: 'assistant', content: defangUntrustedFence(toolCallTurn(out.content, calls)) });
    const roundWrites: string[] = [];
    for (const call of calls) {
      const approvalOccurrenceKey = `${approvalNamespace}:${++approvalOrdinal}`;
      occurrenceKey = approvalOccurrenceKey;
      // ADR 1001 D7 — the turn already ended on an earlier call this round: the
      // rest are recorded as not performed, never run behind the person's back.
      if (endTurnText !== undefined) {
        admit(call.name, 'ended-turn');
        await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'forbidden', error: { code: 'turn_ended', message: pendingHold ? 'The turn paused for an approval before this call ran.' : 'The turn ended on a question before this call ran.' } });
        // A run continues after the answer, so the model must not assume it ran.
        appendOutcome(call.id, pendingHold
          ? `Tool "${call.name}" was not run: your turn paused for an approval first. Call it again if you still need it.`
          : `Tool "${call.name}" was not run: your turn ended on your question. Call it again if you still need it.`);
        continue;
      }
      // ADR 1006 — the run lane's ask. It stays in the loop instead of going
      // through `executeTool`: a run's tool results are served from the replay
      // log, so an ask must be a pure function of the recorded model round, and
      // it spends no effect ordinal. No gate applies: asking a person has no
      // effect, the lift is the validator, and who may answer is decided at the
      // node (ADR 1001 D4). A chat ask takes the ordinary path below.
      if (opts.clarification && call.name === ASK_USER_TOOL) {
        const c = opts.clarification;
        const askRound = c.roundsUsed + 1;
        if (c.roundsUsed >= c.cap) {
          admit(call.name, 'refused');
          await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'forbidden', error: { code: 'clarification_cap', message: `Clarification cap (${c.cap}) reached.` } });
          await emit({ type: 'agent.reasoned', agentId, reasoning: `${persona} asked a clarification beyond the cap of ${c.cap} for this step.` });
          return {
            finalText: lastText, finalData: lastData, events, rounds,
            error: { code: 'cap_breached', message: `clarificationRounds cap (${c.cap}) breached: round ${askRound} refused.` },
            capBreach: { kind: 'clarification', limit: c.cap, observed: askRound },
          };
        }
        const lifted = liftClarification(call.input);
        if (!lifted.ok) {
          const message = scrubSecretShaped(lifted.reason);
          admit(call.name, 'invalid');
          await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'error', error: { code: 'ask_invalid', message } });
          // The authoring-path rule: ONE error-fed repair, then a typed failure.
          if (clarifyRepaired) {
            return {
              finalText: lastText, finalData: lastData, events, rounds,
              error: { code: 'clarification_ask_invalid', message: `The clarification request was refused twice: ${message}` },
            };
          }
          clarifyRepaired = true;
          appendOutcome(call.id, `Tool "${call.name}" refused your question (${message}). Fix it and ask again, or finish without asking.`);
          continue;
        }
        const argsHash = computeArgsHash(call.input);
        admit(call.name, 'ended-turn');
        await emit({ type: 'agent.toolCalled', agentId, toolName: call.name, callId: call.id, argsHash, transport: 'native' });
        await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'ok', durationMs: 0 });
        await emit({ type: 'agent.reasoned', agentId, reasoning: `${persona} asked ${lifted.questions.length} clarification question(s) (round ${askRound} of ${c.cap}).` });
        const askText = renderAskText(lifted.questions);
        appendModel({ role: 'assistant', content: defangUntrustedFence(askText) });
        endTurnText = askText;
        pendingAsk = {
          questions: lifted.questions, data: lifted.data, resumeSchema: lifted.resumeSchema, digest: lifted.digest,
          correlationId: clarificationCorrelationId(c.runId, c.nodeId, askRound), round: askRound, messages: [], untrusted: c.untrusted || outsideSeen,
        };
        continue;
      }
      const compiled = tools.find((t) => t.def.name === call.name);
      // §A14 — a call to a tool not on the allowlist is refused, never executed.
      if (!compiled) {
        admit(call.name, 'refused');
        await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'forbidden', error: { code: 'not_on_allowlist', message: 'This tool is not on the agent\'s allowlist.' } });
        appendOutcome(call.id, `Tool "${call.name}" is not permitted for this agent.`);
        continue;
      }
      {
        const refusedCode = refusedTools.get(call.name) ?? refusedCalls.get(`${call.name}\u0000${computeArgsHash(call.input)}`);
        if (refusedCode !== undefined) {
          admit(call.name, 'refused');
          await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'forbidden', error: { code: 'repeated_refusal', message: `Already refused this turn (${refusedCode}).` } });
          log.info('tool_refusal_repeat_suppressed', { agentId, toolName: call.name, code: refusedCode, round });
          appendOutcome(call.id, repeatedRefusalNote(call.name, refusedCode));
          continue;
        }
      }
      // ADR 0132 — per-conversation capability scope (the fourth AND-term). A call
      // to a tool NOT in this conversation's effective `enabled` set is refused
      // before it executes — even if the agent's permissions (ADR 0102) would
      // allow it. The model is only offered `enabled` tools above, so this is the
      // defensive boundary for a forced/hallucinated call to a disabled-but-
      // permitted tool. NARROWING only: the scope is intersected with the ceiling
      // at resolution time, so it can never grant beyond the agent's permissions.
      // The forbidden verdict is recorded (RFC 0064) so replay reuses it verbatim.
      if (scopeEnabled && !scopeEnabled.has(call.name)) {
        admit(call.name, 'refused');
        await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'forbidden', error: { code: 'not_in_conversation_scope', message: 'This tool is not enabled for this conversation.' } });
        appendOutcome(call.id, `Tool "${call.name}" is not enabled for this conversation.`);
        continue;
      }
      // ADR 1011 (RFC 0256 §B) — arguments are validated before any gate, so a
      // person is never asked to approve a call that would then be refused.
      const v = call.argumentsInvalid ? { ok: false, errors: 'not a JSON object' } : compiled.validate(call.input);
      if (!v.ok) {
        admit(call.name, 'invalid');
        // RFC 0064 §E — an argument-validation failure is a non-success where the
        // tool NEVER RAN and is NOT a gate case: it MUST carry `error` populated +
        // `status:'error'` (the old `status:'invalid_args'` was never a valid wire
        // enum member — `ok|error|forbidden|rate_limited`), with NO `durationMs`.
        await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'error', error: { code: 'invalid_args', message: scrubSecretShaped(`arguments failed validation: ${v.errors ?? 'invalid'}`) } });
        appendOutcome(call.id, `Tool "${call.name}" arguments failed validation: ${v.errors ?? 'invalid'}.`);
        continue;
      }
      // ADR 0999 D3.2 (TOC2CD-3) — under a `lossy` decision, refuse an input that
      // carries a compaction marker back to a tool: it is a stand-in for rows the
      // model never saw, and a write path that filters malformed elements would
      // persist the SHORTENED list. Emitted exactly like `invalid_args` — the tool
      // never ran, so `status:'error'` with no `durationMs`. Checked BEFORE the
      // approval / permission / firewall gates (review L6): it is a pure function of
      // the input, and queueing a marker-carrying call for human approval would ask
      // a person to approve a write that is then refused.
      const markerPath = opts.compaction?.mode === 'lossy' ? findCompactionMarkerPath(call.input) : undefined;
      if (markerPath) {
        admit(call.name, 'invalid');
        await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'error', error: { code: COMPACTION_MARKER_IN_INPUT, message: scrubSecretShaped(`input contains a compaction marker at ${markerPath}`) } });
        appendOutcome(call.id, `Result of ${call.name}: ${compactionMarkerRefusal(call.name, markerPath)}`);
        continue;
      }
      // ADR 0132 Phase 3 — per-conversation approval gate. The tool is enabled but
      // requires a human approval first: do NOT execute it. Collect it as a pending
      // approval (deduped by name — one card per tool this turn) and tell the model
      // it was requested, not performed, so the turn completes gracefully. The
      // conversation surfaces an interrupt.approval card; on approve the agent
      // re-attempts and the loop (with the decision folded out of requireApproval
      // upstream) executes it. NARROWING only — approval never grants beyond the
      // ceiling. Recorded as agent.toolReturned{forbidden} is wrong here (it is not
      // forbidden, it is deferred), so it carries a distinct message + the pending
      // list; the requested/resolved decision is recorded by the conversation.
      // ADR 1156 D6 — the person declined exactly this call on its card: refuse it now
      // (asking again would raise no card; the decision for these arguments stands).
      if (opts.approvalGrant?.declined?.(call.name, call.input)) {
        admit(call.name, 'refused');
        await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'forbidden', error: { code: 'approval_declined', message: 'The person declined this exact request.' } });
        appendOutcome(call.id, `Tool "${call.name}": the person declined this exact request. Do not retry it with the same arguments; ask what they would like instead.`);
        continue;
      }
      if (requireApprovalSet && requireApprovalSet.has(call.name) && !opts.approvalGrant?.check(call.name, 'baseline', call.input, approvalOccurrenceKey)) {
        if (!pendingApprovals.some((p) => p.toolName === call.name)) {
          // ADR 0834 D2 (FW2-CD-5) — the owner's OWN scope ask is user-level: approving
          // it must not satisfy a later workspace/platform ask on the same tool.
          pendingApprovals.push({ toolName: call.name, callId: call.id, input: call.input, origin: 'baseline' });
        }
        admit(call.name, 'held');
        await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'forbidden', error: { code: 'approval_required', message: 'This tool needs a person\'s approval in this conversation.' } });
        appendOutcome(call.id, `Tool "${call.name}" requires human approval for this conversation. The action was requested for review, not performed. Do not retry it; explain that it is awaiting approval.`);
        continue;
      }
      // ADR 0102 — per-tool read/write permission gate (host-local guardrail).
      // Fail-closed for an agent that opted into a tool allowlist; ungated
      // otherwise. Runs in SHADOW mode by default: whenever the agent carries
      // `permissions`, the verdict is always computed + logged (so ops can
      // validate real tool names against the seeded allowlists with the gate
      // OFF), but a denied call is only BLOCKED when the env flag is on. The
      // verdict is recorded in `agent.toolReturned{forbidden}` so a replay reuses
      // it deterministically (no re-resolution).
      if (opts.toolPermissions && opts.toolPermissions.length > 0) {
        const perm = evaluateToolPermissionSet(call.name, opts.toolPermissions);
        if (!perm.allowed) {
          const enforcing = agentToolPermissionsEnabled();
          log.info('agent_tool_permission_denied', { agentId, toolName: call.name, reason: perm.reason, enforced: enforcing });
          if (enforcing) {
            admit(call.name, 'refused');
            await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'forbidden', error: { code: 'agent_guardrail_denied', message: scrubSecretShaped(`Blocked by the agent's guardrails (${perm.reason}).`) } });
            appendOutcome(call.id, `Tool "${call.name}" is blocked by ${persona}'s guardrails (${perm.reason}).`);
            continue;
          }
        }
      }
      // ADR 0135 — Capability Firewall: the LAST gate (most context). Evaluate the
      // COMBINATION of capability classes this turn has exercised vs the tool about to
      // run. `deny` → forbidden; `require-approval` → the same per-tool deferral as the
      // ADR 0132 approval (collected as a pending approval, recorded upstream). Runs
      // after the per-tool gates; narrows only.
      if (opts.firewall) {
        const fw = opts.firewall.evaluate(firewallSeen, call.name, call.input, approvalOccurrenceKey);
        if (fw.decision === 'deny') {
          // CGOV-6: operator-alertable audit on a firewall denial (mirrors the
          // ADR 0102 perm gate's `agent_tool_permission_denied`). No secret material
          // (tool name + reason only); the verdict is also recorded as a run event.
          log.info('capability_firewall_blocked', { agentId, toolName: call.name, decision: 'deny', reason: fw.reason });
          // ADR 0397 Phase 1 — decision observability (best-effort, host records it).
          try { opts.onFirewallDecision?.({ toolName: call.name, decision: 'deny', ...(fw.reason ? { reason: fw.reason } : {}), ...(fw.ruleId ? { ruleId: fw.ruleId } : {}) }); } catch { /* observability never breaks the turn */ }
          admit(call.name, 'refused');
          await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'forbidden', error: { code: 'capability_firewall_denied', message: scrubSecretShaped(fw.reason ?? 'risky combination') } });
          appendOutcome(call.id, `Tool "${call.name}" is blocked by the capability firewall: ${fw.reason ?? 'risky combination'}.`);
          continue;
        }
        if (fw.decision === 'require-approval') {
          log.info('capability_firewall_blocked', { agentId, toolName: call.name, decision: 'require-approval', reason: fw.reason });
          try { opts.onFirewallDecision?.({ toolName: call.name, decision: 'require-approval', ...(fw.reason ? { reason: fw.reason } : {}), ...(fw.ruleId ? { ruleId: fw.ruleId } : {}) }); } catch { /* observability never breaks the turn */ }
          const held = pendingApprovals.find((p) => p.toolName === call.name);
          if (!held) pendingApprovals.push({ toolName: call.name, callId: call.id, input: call.input, ...(fw.origin ? { origin: fw.origin } : {}) });
          else if (fw.origin === 'policy') held.origin = 'policy';
          admit(call.name, 'held');
          await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'forbidden', error: { code: 'capability_firewall_approval_required', message: scrubSecretShaped(fw.reason ?? 'risky combination') } });
          appendOutcome(call.id, `Tool "${call.name}" requires approval (capability firewall: ${fw.reason ?? 'risky combination'}). Requested for review, not performed; do not retry — explain it is awaiting approval.`);
          continue;
        }
      }
      // ADR 1009 P2b (RFC 0256 §C) — the untrusted-write hold, after every other gate
      // (a call another gate refuses is never put to a person). The turn has read
      // outside content and this call can change something (`effect` is not `read`;
      // an unlabelled tool counts as a write): the run's creator decides it.
      if (holdMode !== 'off' && outsideSeen && effectOf(call.name) !== 'read') {
        const digest = holdCallDigest(call.name, call.input);
        const decided = opts.untrustedHold;
        if (decided?.declined && decided.declined.name === call.name && decided.declined.digest === digest) {
          admit(call.name, 'refused');
          await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'forbidden', error: { code: HOLD_DECLINED, message: 'The person who started this run declined this exact call.' } });
          appendOutcome(call.id, declinedOutcome(call.name));
          continue;
        }
        const approvedHere = !holdApprovedSpent && decided?.approved !== undefined && decided.approved.name === call.name && decided.approved.digest === digest;
        if (approvedHere) {
          holdApprovedSpent = true; // one approval, one call
        } else if (holdMode === 'card') {
          if (!opts.approvalGrant?.check(call.name, 'policy', call.input, approvalOccurrenceKey)) {
            const held = pendingApprovals.find((p) => p.toolName === call.name);
            if (!held) pendingApprovals.push({ toolName: call.name, callId: call.id, input: call.input, origin: 'policy' });
            else held.origin = 'policy';
            admit(call.name, 'held');
            await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'forbidden', error: { code: HOLD_APPROVAL_REQUIRED, message: 'This call needs the person\'s approval: the turn read content from outside the workspace.' } });
            appendOutcome(call.id, cardOutcome(call.name));
            continue;
          }
        } else if (holdMode === 'suspend') {
          admit(call.name, 'held');
          await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'forbidden', error: { code: HOLD_APPROVAL_REQUIRED, message: 'This call waits for the person who started the run: the turn read content from outside the workspace.' } });
          appendOutcome(call.id, heldOutcome(call.name));
          pendingHold = { call: { id: call.id, name: call.name, input: call.input }, digest };
          endTurnText = heldOutcome(call.name);
          continue;
        } else {
          admit(call.name, 'refused');
          await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'forbidden', error: { code: HOLD_NO_APPROVER, message: 'Refused: the turn read content from outside the workspace and no person can approve this call.' } });
          appendOutcome(call.id, refusedOutcome(call.name));
          refusedCalls.set(`${call.name}\u0000${computeArgsHash(call.input)}`, HOLD_NO_APPROVER);
          continue;
        }
      }
      const callKey = `${call.name}\u0000${computeArgsHash(call.input)}`;
      if (ranAtGeneration.get(callKey) === writeGeneration) {
        admit(call.name, 'suppressed-repeat');
        await emit({ type: 'agent.reasoned', agentId, reasoning: `${persona} repeated ${call.name} with the same arguments; the earlier result was kept, not re-run.` });
        log.info('tool_call_repeat_suppressed', { agentId, toolName: call.name, round });
        appendOutcome(call.id, repeatedCallNote(call.name));
        continue;
      }
      // ADR 0834 (2026-12-17) — the last step before the call runs: a one-call approval is
      // taken out of the ledger first, so two turns at once cannot both run on it.
      if (opts.approvalGrant && !(await opts.approvalGrant.claimForRun(approvalOccurrenceKey))) {
        log.info('tool_approval_claim_lost', { agentId, toolName: call.name, round });
        admit(call.name, 'refused');
        await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'forbidden', error: { code: 'approval_no_longer_available', message: APPROVAL_GONE_MESSAGE } });
        appendOutcome(call.id, `Tool "${call.name}" did not run: ${APPROVAL_GONE_MESSAGE} Do not retry it in this reply; tell the person.`);
        continue;
      }
      firewallSeen.push(call.name); // ADR 0135 — this tool's classes now count toward later combinations this turn
      admit(call.name, 'executed'); // dispatched: whatever the tool then returns, it ran
      await emit({ type: 'agent.toolCalled', agentId, toolName: call.name, callId: call.id, argsHash: computeArgsHash(call.input), transport: 'native' });
      const startedAt = Date.now();
      let execOut: Awaited<ReturnType<ExecuteAgentTool>>;
      try {
        execOut = await deps.executeTool({ name: call.name, input: call.input, callId: call.id });
        // ADR 1001 D4 — a tool result is untrusted input to the model; a
        // question asked after reading one may echo it.
        toolOutputSeen = true;
      } catch (err) {
        // ADR 0764 (CHATCD-3) — a lost lease abandons the node; it is never a tool result.
        if (err instanceof LeaseLostError) throw err;
        // RFC 0064 §E — carry the thrown error's structured code (the
        // `featureSurfaces` capability gate, `AiProviderError`, `OpenwopError`)
        // so a capability-precondition failure is nameable + duration-suppressed
        // below; unstructured throws fall back to `tool_execution_failed`.
        execOut = { content: `tool_execution_failed: ${err instanceof Error ? err.message : String(err)}`, isError: true, errorCode: extractToolErrorCode(err), fromThrow: true };
      }
      // ADR 1009 P2 — a tool that brings in outside content (or has no label) makes
      // the rest of the turn untrusted, whatever it returned: a failed read may still
      // have read. Set after the call, so the call itself is judged on what came before.
      if (originOf(call.name) !== 'workspace') outsideSeen = true;
      // ADR 0773 B.7 — the latest word from a tool that tracks unfinished work:
      // a string arms the follow-up, `null` (the work is done) disarms it.
      if (!execOut.isError && execOut.continueTurn !== undefined) pendingContinuation = execOut.continueTurn || undefined;
      if (!execOut.isError && execOut.endTurn) endTurnText = execOut.endTurn.text;
      // A failed call may be retried as-is (transient), and a call that reported
      // unfinished work (`continueTurn`, ADR 0773 B.7) is MEANT to be made again;
      // only a finished success counts as "already answered". A write (even a
      // failed one, which may have half-applied) starts a new generation.
      if (effectOf(call.name) !== 'read') writeGeneration += 1;
      if (!execOut.isError && !execOut.continueTurn) ranAtGeneration.set(callKey, writeGeneration);
      if (execOut.notOwner) opts.onCallNotOwner?.(approvalOccurrenceKey);
      if (execOut.isError) {
        // RFC 0064 §F — a failure MUST carry `error` populated + `status:'error'`
        // (a bare `status:'error'` with no `error` is the WFAU-4 gap: a failure a
        // consumer cannot distinguish from an empty success). `error` ⊥ `outcome`
        // (this host never sets `outcome` on tool-return — the result goes to the
        // model via compaction, not the wire). The code is DERIVED (a swallowed
        // throw's structured code, else the code the tool stringified into its
        // content JSON, else generic) so a real failure code reaches the wire, not
        // a blanket `tool_execution_failed`. `durationMs` is present iff the tool
        // ACTUALLY RAN: a capability-precondition never ran, so it is absent (like
        // `forbidden`/`rate_limited`). `message` is SR-1-redacted.
        const code = deriveToolErrorCode(execOut);
        const toolRan = !CAPABILITY_PRECONDITION_CODES.has(code);
        const refusal = refusalOf(code, execOut.content);
        if (refusal?.toolWide) refusedTools.set(call.name, refusal.code);
        else if (refusal) refusedCalls.set(callKey, refusal.code);
        // C6 (2026-12-20) — an abandoned turn's events are never stored, so a log line is the
        // only trace of what each round's call did. Ids and the code only.
        log.info('tool_call_returned', { agentId, toolName: call.name, round, status: 'error', code });
        await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'error', error: { code, message: scrubSecretShaped(execOut.content) }, ...(toolRan ? { durationMs: Date.now() - startedAt } : {}) });
      } else {
        log.info('tool_call_returned', { agentId, toolName: call.name, round, status: 'ok' });
        await emit({ type: 'agent.toolReturned', agentId, toolName: call.name, callId: call.id, status: 'ok', durationMs: Date.now() - startedAt });
        if (effectOf(call.name) === 'write') roundWrites.push(call.name);
      }
      const compactedContent = toModelToolResult(
        call.name,
        applyToolResultTransform(execOut.content, { decision: opts.compaction, toolName: call.name, ...(opts.tenantId ? { tenantId: opts.tenantId } : {}), ...(execOut.isError ? { isError: true } : {}) }),
        execOut.isError,
        // TOC2CD-14 — a caught throw's message is arbitrary text: always fenced.
        // TOC2CD-11 — a `toolError` helper vouched for the error's host `message`.
        {
          ...(execOut.fromThrow ? { fromThrow: true, ...(execOut.errorCode ? { code: execOut.errorCode } : {}) } : {}),
          ...(execOut.hostMessage ? { hostVouched: true } : {}),
        },
      );
      // `compactedContent` is ALREADY fenced when the tool declares
      // `contentTrust: 'untrusted'` — `toModelToolResult` above is the single
      // decision point (its docstring owns the RFC 0021 threat model).
      //
      // There used to be a SECOND, unconditional `fenceUntrustedBlock(...)` here.
      // It was removed deliberately, not by accident: two mechanisms answering
      // "is this result untrusted?" disagreed on 13 tools, and because the outer
      // fence defangs its argument, the inner fence's markers were mangled into
      // `BEGIN_UNTRUSTED_CONTENT` inside every untrusted result. Re-adding a
      // blanket fence here would make `contentTrust` decorative on this path
      // again and re-wrap closed catalogs (`slides.catalog`,
      // `app-builder.catalog`) in a distrust warning about the very vocabulary
      // the model must author against.
      appendOutcome(call.id, `Result of ${call.name}: ${compactedContent}`, compactedContent);
    }
    occurrenceKey = undefined;
    hostRound = false;
    if (roundWrites.length > 0) {
      turnWrites.push(...roundWrites);
      messages.push({ role: 'user', content: turnWritesNote(turnWrites) });
    }
    if (round === 0 && approvedCalls) messages.push({ role: 'user', content: APPROVED_CALLS_NOTE });
    // ADR 1006 — a run-lane ask ends the loop and the node suspends on it. A tool
    // the firewall HELD this turn must still escalate (ADR 0150): the caller
    // checks these before the ask.
    if (pendingAsk) {
      return {
        finalText: lastText, finalData: lastData, events, rounds,
        pendingClarification: { ...pendingAsk, messages: [...messages] },
        ...(pendingApprovals.length ? { pendingApprovals } : {}),
      };
    }
    // ADR 1009 P2b — a call held for the run's creator ends the loop the same way;
    // the node checkpoints and suspends on it.
    if (pendingHold) {
      return {
        finalText: lastText, finalData: lastData, events, rounds,
        pendingTrustHold: { ...pendingHold, messages: [...messages] },
        ...(pendingApprovals.length ? { pendingApprovals } : {}),
      };
    }
    // ADR 1001 D7 — the turn ends here, before another model call, with the
    // tool's reply as its answer (not `tool_rounds_exhausted`).
    if (endTurnText !== undefined) {
      lastText = endTurnText;
      answered = true;
      break;
    }
  }
  // WSRCH-3 — observability for provider-native web search: when a turn ASKED for
  // web search, emit a structured line an operator can alert on (did search fire,
  // how many sources came back, was it grounded). `grounded:false` with
  // `webSearchRequested:true` is the "answered confidently without researching"
  // signal this ADR 0101 work set out to make visible.
  if (opts.webSearch) {
    log.info('web_search_grounding', {
      agentId, provider, model, rounds,
      webSearchRequested: true,
      citationCount: citationsByUrl.size,
      grounded: citationsByUrl.size > 0,
    });
  }
  // ADR 0975 D6 — out of rounds without an answer is a typed failure, never a
  // success (CLAUDE.md: "invalid model output is a typed failure"). A turn that
  // deferred a tool for approval or produced structured data still answered.
  // CC-CHAT-1 (2026-11-12): `answered` is the test, not "said something" — the
  // text a model writes BESIDE its tool calls ("I'll start generation once they
  // return.") is a preamble, never the turn's answer. MEASURED live on 373d4863a:
  // that preamble was rendered as a successful reply with nothing done. The text
  // is kept for context; the error is what the turn reports.
  if (!answered && lastData === undefined && pendingApprovals.length === 0) {
    log.warn('tool_rounds_exhausted', { agentId, provider, model, rounds, hadText: lastText.trim().length > 0 });
    return {
      finalText: lastText, finalData: lastData, events, rounds,
      error: {
        code: TOOL_ROUNDS_EXHAUSTED,
        message: lastText.trim()
          ? `${persona} used all ${rounds} tool rounds before finishing; the last step it described was not completed.`
          : `${persona} used all ${rounds} tool rounds without giving an answer.`,
      },
    };
  }
  return {
    finalText: appendSourcesFooter(lastText, [...citationsByUrl.values()]),
    finalData: lastData, events, rounds,
    ...(pendingApprovals.length ? { pendingApprovals } : {}),
  };
  } finally { deps.toolRoundObserver?.dispose(); }
}

/** Append a compact markdown Sources list for native web-search/grounding
 *  citations (ADR 0101 Phase 2). No-op when there are none, or when the model's
 *  own text already linked them. Shared by the tool loop AND the single-
 *  completion conversation reply, so plain grounded chat surfaces sources too.
 *  The param is a minimal structural type so both the executor `AiCitation` and
 *  the provider `Citation` satisfy it without cross-layer coupling. */
export function appendSourcesFooter(text: string, citations: ReadonlyArray<{ url: string; title?: string }>): string {
  if (citations.length === 0) return text;
  const fresh = citations.filter((c) => !text.includes(c.url));
  if (fresh.length === 0) return text;
  const list = fresh.map((c) => `- [${c.title ?? c.url}](${c.url})`).join('\n');
  return text ? `${text}\n\n**Sources**\n${list}` : `**Sources**\n${list}`;
}

/**
 * XCH-DISP-1 — the tools round has no structured-output mode, so a handoff agent
 * with a return schema is told its contract in the system prompt, generated at
 * call time from the SAME schema §D validates against (never a hand-kept copy).
 * Without it the model only knew the shape if its prompt happened to restate it.
 */
function withReturnContract(agent: ResolvedAgentManifest): string {
  const schema = agent.handoff?.returnSchema;
  if (!schema) return agent.systemPrompt;
  return `${agent.systemPrompt}\n\n## Return contract\nWhen you have finished using tools, reply with ONE JSON object and nothing else, conforming EXACTLY to this JSON Schema (it is validated before anything uses it):\n${JSON.stringify(schema)}`;
}

/**
 * A bounded observe→act loop for a tool-using agent turn. Each round offers the
 * §A14-filtered tools to the model; for every tool the model calls the host:
 *   - refuses a call outside the allowlist (`agent.toolReturned{status:'forbidden'}`);
 *   - validates args against the tool's `inputSchema` BEFORE executing
 *     (`status:'invalid_args'` on failure — the `mcp-server-untrusted-args`
 *     posture applied to the native transport);
 *   - otherwise emits `agent.toolCalled` (argsHash, transport) → executes via the
 *     injected `executeTool` → emits `agent.toolReturned{status, durationMs}` (RFC 0064).
 * The loop ends when the model stops calling tools or `maxToolRounds` is hit;
 * then it applies §F confidence escalation + §D return-schema validation exactly
 * like the single-shot path.
 */
export async function runToolLoop(
  agent: ResolvedAgentManifest,
  req: AgentDispatchRequest,
  deps: LiveDispatchDeps,
  ctx: ToolLoopCtx,
): Promise<AgentDispatchResult> {
  const { provider, model, credentialRef, threshold, toolSurface, tools } = ctx;
  const validate = req.validateHandoff !== false;
  const initial = await buildInitialMessages(agent, req, deps);
  // ADR 1009 P2 (narrowed 2026-12-21) — only outside content marks the run.
  if (initial.consumedOutside) await deps.onUntrustedContext?.();

  // ADR 0102 — resolve the standing agent's tool permissions (empty for a
  // pack/manifest agent or when no tenant is supplied ⇒ the gate stays ungated).
  // ADR 0775 D3 — keyed by the id the dispatch was ADDRESSED by (a `host:`
  // roster id names the exact member) and the registry id (every member sharing
  // it binds); the registry id alone never resolved a roster agent (`ARWF-4`).
  const toolPermissions = deps.tenantId
    ? await resolveAgentToolPermissionSet(deps.tenantId, deps.agentAddressedId ?? agent.agentId, agent.agentId)
    : undefined;

  // Delegate the observe→act loop to the SHARED core (runChatToolLoop) — the one
  // owner of §A14 per-call enforcement + RFC 0064 tool-event emission. This path
  // keeps the agent-specific TAIL below (§F confidence, §D return-schema, RFC 0090
  // verifier, persistTurnSummary) that the chat path does not need.
  const loop = await runChatToolLoop(
    {
      // ADR 0680 D3 — attribute the compaction savings telemetry.
      tenantId: deps.tenantId,
      provider, model, credentialRef,
      // ADR 1001 D5 — the ask block says only when to ask and how many asks are
      // left, and is present only when the run opted in.
      systemPrompt: req.clarification
        ? `${withReturnContract(agent)}\n\n${clarificationPromptBlock(req.clarification.cap - req.clarification.roundsUsed)}`.trimEnd()
        : withReturnContract(agent),
      // ADR 1001 D3.4 — a continuation rebuilds the FIRST message live (recall,
      // memory and context re-resolve, so a revoked grant holds) and appends
      // the checkpointed tail plus the fenced answer.
      messages: req.resumeFrom
        ? [...initial.messages, ...req.resumeFrom.transcriptTail, { role: 'user', content: req.resumeFrom.answerMessage }]
        : initial.messages,
      // D4 — untrusted CONTEXT (the first message, or an earlier round's tool
      // output in the continued transcript). A person's answer is not counted
      // here: it decides who may answer the NEXT question only via context.
      ...(req.clarification ? { clarification: { roundsUsed: req.clarification.roundsUsed, cap: req.clarification.cap, runId: req.clarification.runId, nodeId: req.clarification.nodeId, untrusted: initial.consumedOutside || req.clarification.untrustedContext === true } } : {}),
      // ADR 1006 — the ask is the host's to grant, frozen per run (ADR 1001 D5),
      // so it does not ride the agent's allowlist. The loop handles the call
      // before `validate` could run; the lift is its validator.
      tools: req.clarification ? [...tools, { def: { name: ASK_USER_TOOL, ...askUserContract() }, validate: () => ({ ok: true }) }] : tools,
      agentId: agent.agentId,
      persona: agent.persona,
      ...(typeof deps.maxToolRounds === 'number' ? { maxRounds: deps.maxToolRounds } : {}),
      ...(req.compaction ? { compaction: req.compaction } : {}),
      ...(toolPermissions ? { toolPermissions } : {}),
      // ADR 0150 — the RUN lane's capability firewall (built by the host caller,
      // e.g. agentRunnerNode). A `deny` blocks the call; a `require-approval` is
      // collected as a pending approval (surfaced as an escalation below).
      ...(deps.firewall ? { firewall: deps.firewall } : {}),
      ...(deps.onAdmission ? { onAdmission: deps.onAdmission } : {}),
      ...(deps.toolEffect ? { toolEffect: deps.toolEffect } : {}),
      ...(deps.toolOrigin ? { toolOrigin: deps.toolOrigin } : {}),
      ...(deps.onUntrustedContext ? { onOutsideContent: deps.onUntrustedContext } : {}),
      // ADR 1009 P2b — the hold. A turn continued from a pause starts as untrusted
      // as the transcript it continues; an approved held call runs first, as a host
      // round (the ADR 1156 shape), and the approval lets exactly that call through.
      untrustedHold: {
        mode: deps.untrustedHold?.mode ?? defaultHoldMode(),
        startUntrusted: deps.untrustedHold?.startUntrusted === true || initial.consumedOutside
          || req.clarification?.untrustedContext === true || req.resumeFrom?.outsideSeen === true,
        ...(req.trustDecision?.approved ? { approved: { name: req.trustDecision.call.name, digest: holdCallDigest(req.trustDecision.call.name, req.trustDecision.call.input) } } : {}),
        ...(req.trustDecision && !req.trustDecision.approved ? { declined: { name: req.trustDecision.call.name, digest: holdCallDigest(req.trustDecision.call.name, req.trustDecision.call.input) } } : {}),
      },
      ...(req.trustDecision?.approved ? { approvedCalls: [{ id: `${req.trustDecision.call.id}-approved`, name: req.trustDecision.call.name, input: req.trustDecision.call.input }] } : {}),
    },
    { callAIWithTools: deps.callAIWithTools!, executeTool: deps.executeTool! },
  );
  const events = loop.events;

  // ADR 0433 — the LIVE path echoes provenance identically to the
  // deterministic seam, so an audit cannot tell them apart by attribution.
  const liveProvenance = echoProvenance(req.provenance);
  const finish = (status: AgentDispatchResult['status'], extra: Partial<AgentDispatchResult>): AgentDispatchResult => ({
    agentId: agent.agentId,
    persona: agent.persona,
    modelClass: agent.modelClass,
    status,
    toolSurface,
    confidence: 1,
    threshold,
    events,
    live: true,
    ...(liveProvenance ? { provenance: liveProvenance } : {}),
    provider,
    model,
    ...extra,
  });

  if (loop.error) {
    return finish('failed', { error: loop.error, ...(loop.capBreach ? { capBreach: loop.capBreach } : {}) });
  }

  // ADR 0150 — a SENSITIVE tool the firewall held for approval (the RUN lane has
  // no interactive approval card) surfaces as an ESCALATED outcome: the turn
  // stopped short of the side-effect and a human must see WHICH tool + WHY, never
  // a silent "completed" that dropped the action. The escalation carries the held
  // tool names in the result so the runner can render them honestly. Evaluated
  // BEFORE the §F/§D/verifier tail — a held approval means the turn could not
  // fully act, so escalate first.
  if (loop.pendingApprovals?.length) {
    const heldTools = loop.pendingApprovals.map((p) => p.toolName);
    events.push({ type: 'agent.decided', agentId: agent.agentId, decision: 'escalate', reason: 'awaiting_approval', heldTools });
    return finish('escalated', {
      result: {
        status: 'awaiting_approval',
        heldTools,
        message: `This turn requested ${heldTools.length === 1 ? 'a tool that requires' : 'tools that require'} human approval (${heldTools.join(', ')}). It was not performed — a person must approve it from a chat where an approval card can be shown.`,
        ...(loop.finalText ? { text: loop.finalText } : {}),
      },
    });
  }

  // ADR 1009 P2b — the turn stopped on a call held for the run's creator. Like a
  // clarification, nothing is final; the node checkpoints and suspends.
  if (loop.pendingTrustHold) {
    events.push({ type: 'agent.decided', agentId: agent.agentId, decision: 'escalate', reason: 'awaiting_approval' });
    return finish('escalated', { trustHold: loop.pendingTrustHold });
  }

  // ADR 1001 D1 — the turn stopped to ask a person. Nothing is final yet, so
  // the §F/§D/verifier tail and the turn summary are skipped; the node
  // checkpoints and suspends, and the continuation runs the tail.
  if (loop.pendingClarification) {
    events.push({ type: 'agent.decided', agentId: agent.agentId, decision: 'escalate', reason: 'awaiting_input' });
    return finish('escalated', { clarification: loop.pendingClarification });
  }

  // XCH-DISP-1 — a tool-using turn is never sent a `responseSchema` (the tools
  // round has no structured-output mode), and the real tools adapters return the
  // final answer as TEXT, never `data`. So for a handoff agent with a return
  // schema (the KickTodo Replan Composer, the convened specialists) `finalData`
  // was always undefined and §D validation failed every live turn. Recover the
  // structured return from the final text with the same lenient parse the
  // single-call structured path uses; §D below still judges it.
  let lastData = loop.finalData;
  if (lastData === undefined && agent.handoff?.returnSchema && loop.finalText) {
    const parsed = tryLenientParse(loop.finalText);
    if (parsed && parsed.data !== null && typeof parsed.data === 'object') lastData = parsed.data;
  }
  const result = agent.handoff?.returnSchema ? lastData : { content: loop.finalText };
  const confidence = confidenceFromData(lastData) ?? (typeof req.simulateConfidence === 'number' ? req.simulateConfidence : 1);

  // §F confidence escalation.
  if (confidence < threshold) {
    events.push({ type: 'agent.decided', agentId: agent.agentId, decision: 'escalate', confidence });
    return finish('escalated', { confidence });
  }
  // §D return-schema validation against the real model output.
  if (validate && agent.handoff?.returnSchema && agent.handoff.validateReturn) {
    const r = agent.handoff.validateReturn(result);
    if (!r.ok) {
      events.push({ type: 'agent.decided', agentId: agent.agentId, decision: 'final', confidence });
      return finish('failed', { confidence, error: { code: 'return_schema_violation', message: r.errors ?? 'return schema validation failed' } });
    }
  }
  // RFC 0090 — independent verifier before commit; a gating fail escalates.
  const verdict = await runVerifier(agent, deps, events, result);
  if (verdict.gated) {
    events.push({ type: 'agent.decided', agentId: agent.agentId, decision: 'escalate', confidence });
    return finish('escalated', { confidence });
  }
  events.push({ type: 'agent.decided', agentId: agent.agentId, decision: 'final', confidence });
  // ADR 1001 review H4 — a continuation's result was shaped by a person's answer
  // (anyone with approvals:respond, for an unrestricted ask): the summary is
  // untrusted-derived, so it is recalled fenced, never as trusted memory.
  await persistTurnSummary(agent, req, deps, result, initial.consumedUntrusted || !!req.resumeFrom);
  return finish('completed', { confidence, result });
}

/** Read-only inventory of installed manifest agents (registry-backed). */
export function listManifestAgents(): ResolvedAgentManifest[] {
  return [...getAgentRegistry().list()];
}
