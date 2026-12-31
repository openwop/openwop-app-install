/**
 * SubWorkflow dispatcher — engine-level shim that the `core.subWorkflow`
 * node (registered in bootstrap/nodes.ts) calls to spawn a child run,
 * wait for it to terminate, apply RFC 0022 §B inputMapping/outputMapping,
 * and return the child's terminal state.
 *
 * Why a separate module: `core.subWorkflow` is a scheduler primitive
 * per `spec/v1/node-packs.md §"Reserved Core OpenWOP node typeIds"` —
 * it composes whole runs the way `core.delay` composes setTimeout. The
 * node module's `execute(ctx)` needs access to:
 *   - the RunRecord storage adapter (for child insertRun + getRun
 *     polling),
 *   - the workflow catalog (to look up the child workflow's
 *     definition by id),
 *   - the executeRun entrypoint (to actually run the child).
 *
 * None of these are on NodeContext today (they're closures bound in
 * runs.ts at request time). Rather than broaden NodeContext for this
 * one typeId, this module exposes a process-local injection point:
 * `setSubWorkflowDispatcher(deps)` is called once at boot from
 * `index.ts`; `dispatchSubWorkflow(...)` is called from the node's
 * execute(). If the dispatcher is unset (e.g., the bootstrap path
 * didn't wire it), calls fail loudly so the gap is obvious.
 *
 * @see RFCS/0022-dispatch-input-output-mapping.md §A + §B
 * @see spec/v1/node-packs.md §`core.subWorkflow`
 * @see host/variablesRuntime.ts (per-run variable bag the mappings
 *      project against)
 */

import { limitsForChildRun } from '../host/runLimits.js';
import { randomUUID } from 'node:crypto';
import { chargedAdmission, insertRunWithStartContext } from '../host/runInsert.js';
import { stripReservedRunMetadata } from '../host/runDispatch.js';
import { parentStepStamp } from './childInDoubt.js';
import { inheritedRunMetadata } from '../host/inheritedRunMetadata.js';
import { scoreOnlineEvalsOnTerminal } from '../host/workflowEvalOnline.js';
import { stampRunCostOnTerminal } from '../observability/costEmitter.js';
import { foldWorkflowSpendOnTerminal } from '../host/workflowBudgets.js';
import { resolveLaunchWorkflow } from '../host/resolveLaunchDefinition.js';
import { WorkflowFeatureRefusedError } from '../host/workflowFeatureGate.js';
import type { Storage } from '../storage/storage.js';
import type { HostAdapterSuite } from '../host/index.js';
import type { RunRecord } from '../types.js';
import { childPlanExemptionStamp } from '../host/operatorPlanExemption.js';
import {
  deferredConfigurableInputs,
  finishedRunVariables,
  seedRunVariables,
  snapshotRunVariables,
  setRunVariable,
} from '../host/variablesRuntime.js';

interface DispatcherDeps {
  storage: Storage;
  hostSuite: HostAdapterSuite;
  /** Late-bound to break the circular module dependency between
   *  bootstrap/nodes.ts (registers core.subWorkflow) and
   *  executor/executor.ts (exports executeRun). The bootstrap path
   *  passes `executeRun` here at boot. */
  executeRun: (storage: Storage, run: RunRecord, definition: unknown, options?: unknown) => Promise<unknown>;
}

let deps: DispatcherDeps | null = null;

export function setSubWorkflowDispatcher(d: DispatcherDeps): void {
  deps = d;
}

export interface SubWorkflowOpts {
  parentRunId: string;
  parentTenantId: string;
  parentScopeId?: string;
  /** Per RFC 0022 §B — child workflow id to spawn. */
  childWorkflowId: string;
  /** Per RFC 0022 §B — `{childVar: parentVarName}`. The dispatcher
   *  reads the parent's variable bag at dispatch-time and seeds the
   *  child bag with `child[k] = parent[v]`. One-shot fold; mid-run
   *  mutations to the parent bag MUST NOT propagate. */
  inputMapping?: Record<string, string>;
  /** RFC 0126 — per-item literal child inputs for a data-parallel fan-out slot.
   *  Merged OVER the `inputMapping` projection (per-item value wins on a key
   *  collision — RFC 0126 G1 "most-specific-wins"). Literal values, not a
   *  parent-variable mapping. */
  perItemInputs?: Record<string, unknown>;
  /** Per RFC 0022 §A — `{parentVar: childVarName}`. Applied AFTER the
   *  child reaches terminal `completed`; skipped on failed/cancelled
   *  per RFC 0022 §B HVMAP-1b. */
  outputMapping?: Record<string, string>;
  /** Per `spec/v1/node-packs.md §core.subWorkflow`: `false` is "reserved for a
   *  future asynchronous variant; v1 hosts MAY refuse `false`" — and the
   *  `core.subWorkflow` node (bootstrap/nodes.ts) now EXERCISES that MAY,
   *  failing the node with `validation_error` before this dispatcher runs
   *  (ENG-9 resolved by decision: refusing loudly beats the prior silent
   *  accept-and-await, and inventing detached semantics for a reserved field
   *  would be an unspecified wire claim). This dispatcher therefore always
   *  awaits the child's terminal/suspended state, preserving the parent↔child
   *  cascade contract and output mapping. Detached mode lands if/when the
   *  spec defines the async variant. */
  waitForCompletion?: boolean;
  /** Per RFC 0022 §B HVMAP-1b — `'fail-parent' | 'continue'`. When
   *  the child terminates non-completed, decide whether the
   *  subWorkflow node fails or succeeds. */
  onChildFailure?: 'fail-parent' | 'continue';
  /** Per `node-packs.md §core.subWorkflow`: the child run snapshot
   *  carries `parentNodeId` pointing back at the parent's
   *  subWorkflow node (so a tree of runs can be reconstructed). */
  parentNodeId: string;
  /** ADR 0706 — the parent run's `configurable.credentialRefs`, copied onto the
   *  child run's `configurable` so `prepareRunSecrets` resolves the SAME secrets
   *  for the child. Without this a child run starts with an EMPTY secret set
   *  and any BYOK dispatch inside it dies `byok_required` even though the
   *  parent was granted the key — the lesson-batch child of the Challenge
   *  Factory did exactly that. Same tenant, same run tree, same authority; the
   *  refs are names and are recorded on the child run record (replay-neutral).
   *  Never widened: only refs the PARENT already carries. */
  parentCredentialRefs?: readonly string[];
  /** ADR 0903 — the parent run's `configurable.ai.provider` / `.model`, copied onto the
   *  child's `configurable.ai` so its nodes that name no provider use the parent's choice. */
  parentAi?: { provider: string; model?: string };
  /** ADR 0829 D2 — metadata stamped on the child run record at creation (the
   *  structured handoff record, under `openwop-handoff`). Written once with the
   *  run, so replay and `:fork` read it back; never recomputed. */
  childMetadata?: Record<string, unknown>;
}

/** Process-local parent-node linkage. RunRecord's persisted schema
 *  doesn't carry parentNodeId today; tracking it in-memory keeps the
 *  child snapshot's linkage observable without a sqlite/postgres
 *  schema bump. Survives only within the process — same posture as
 *  the variables-runtime bag from earlier this session. */
const childParentNodeId = new Map<string, string>();

export function getChildParentNodeId(childRunId: string): string | undefined {
  return childParentNodeId.get(childRunId);
}

export interface SubWorkflowResult {
  childRunId: string;
  /** Includes non-terminal `waiting-*` / `paused` so callers can map a
   *  child suspension to a parent-side suspension per the
   *  `openwop-interrupt-parent-child` profile (interrupt-profiles.md).
   *  Callers MUST handle non-terminal child status: typically by
   *  returning `NodeOutcome.suspended` from the parent's subWorkflow
   *  node so the cascade contract holds (parent cancel → child cancel,
   *  child resolve → parent resume). */
  childStatus: string;
  childVariables: Record<string, unknown>;
  /** Per RFC 0022 §B HVMAP-1b — `true` when outputMapping was
   *  skipped because the child terminated non-completed. */
  outputMappingSkipped: boolean;
  /** ADR 0964 D1 — exactly the parent-bag writes `outputMapping` applied (undefined
   *  child values skipped). Absent for a non-terminal child. */
  parentVariableWrites?: Record<string, unknown>;
  /** When the child is in a `waiting-*` state (not terminal), this
   *  carries the open child-side interrupt the parent's subWorkflow
   *  node SHOULD echo into its own NodeOutcome.suspended payload. */
  childInterruptKind?: 'approval' | 'clarification' | 'refinement' | 'cancellation' | 'external-event';
  childInterruptNodeId?: string;
  /** RFC 0037 §"Handoff state machine" — set when `executeRun` threw
   *  AFTER the child run was created (child ran at least one node before
   *  failing). The dispatch already succeeded; the child died at runtime.
   *  Carriers MAY surface this on `core.workflowChain.event { phase: "child.failed" }`
   *  per the spec's `running → failed` transition. Distinct from a
   *  pre-creation failure, which throws `DispatchCreationError` instead. */
  childRuntimeError?: { code: string; message: string };
  /** RFC 0257 §B (ADR 1027) — the child completed but reached no terminal: its
   *  `run.completed.skippedTerminals`, read from the child's recorded log. Absent
   *  for any other outcome. */
  childSkippedTerminals?: string[];
}

/** RFC 0037 §"Handoff state machine" — distinct error class for the
 *  `dispatching → failed` transition (creation failed BEFORE the child
 *  ran any node). Thrown by `dispatchSubWorkflow` when the dispatcher
 *  rejects pre-creation: ancestor cycle, depth-cap exceeded, unknown
 *  child workflow, storage.insertRun failure, etc.
 *
 *  Throws from `executeRun` (child ran briefly then died) are NOT
 *  surfaced as DispatchCreationError — they're caught inside
 *  dispatchSubWorkflow and converted to a normal return with
 *  `childStatus: 'failed' + childRuntimeError`. Callers can then emit
 *  the correct `core.workflowChain.event { phase: "child.failed" }`
 *  per RFC 0037's `running → failed` row instead of misattributing the
 *  failure to `dispatching → failed`. */
export class DispatchCreationError extends Error {
  readonly code: string;
  constructor(message: string, code = 'dispatch_creation_failed') {
    super(message);
    this.name = 'DispatchCreationError';
    this.code = code;
  }
}

/** Maximum sub-workflow nesting depth. A workflow A whose subWorkflow
 *  targets B which subWorkflows back to A (or self → self) would
 *  recurse infinitely without a bound; each spawn is a separate run
 *  so the per-run `recursionLimit` cap doesn't catch the
 *  cross-workflow case. 32 is generous for legitimate fan-out
 *  patterns and tight enough to stop a hand-crafted DoS fixture
 *  before it exhausts memory/CPU. Override via env if a real
 *  deployment needs deeper nesting. */
const MAX_SUBWORKFLOW_DEPTH = Number(process.env.OPENWOP_MAX_SUBWORKFLOW_DEPTH) || 32;

/** Spawn a child run, wait for terminal, apply output mapping back to
 *  parent's variable bag, return child snapshot. Throws if the
 *  dispatcher isn't initialized, the child workflow isn't found, the
 *  ancestor chain exceeds MAX_SUBWORKFLOW_DEPTH, or the same
 *  workflowId appears more than once in the ancestor chain (cycle). */
export async function dispatchSubWorkflow(
  opts: SubWorkflowOpts,
): Promise<SubWorkflowResult> {
  if (!deps) {
    throw new DispatchCreationError(
      'subWorkflow dispatcher not initialized — bootstrap path missing setSubWorkflowDispatcher() call',
      'dispatcher_not_initialized',
    );
  }
  const { storage, hostSuite, executeRun } = deps;

  // Walk the parent chain to enforce depth + cycle invariants
  // BEFORE allocating the child run. Reading parent → ancestor →
  // root via storage; bounded by MAX_SUBWORKFLOW_DEPTH so even a
  // hand-crafted chain can't pathologically slow this check.
  //
  // ENG-9: this is safe under parallel sibling dispatch — depth + cycle are
  // properties of the IMMUTABLE persisted ancestor chain (parent.parentRunId,
  // already committed before the parent's subWorkflow node runs), not of
  // concurrently-dispatching siblings, so two siblings compute the same
  // ancestor depth independently. No insert-time race to guard.
  const ancestorWorkflowIds: string[] = [];
  let cursorRunId: string | undefined = opts.parentRunId;
  let parentMetadata: Record<string, unknown> | undefined;
  while (cursorRunId && ancestorWorkflowIds.length < MAX_SUBWORKFLOW_DEPTH) {
    const ancestor = await storage.getRun(cursorRunId);
    if (!ancestor) {
      if (cursorRunId === opts.parentRunId) throw new DispatchCreationError('subWorkflow: parent not found in this tenant', 'subworkflow_parent_not_found');
      break;
    }
    if (ancestor.tenantId !== opts.parentTenantId) throw new DispatchCreationError('subWorkflow: parent not found in this tenant', 'subworkflow_parent_not_found');
    if (cursorRunId === opts.parentRunId) parentMetadata = ancestor.metadata as Record<string, unknown> | undefined;
    ancestorWorkflowIds.push(ancestor.workflowId);
    cursorRunId = ancestor.parentRunId;
  }
  if (ancestorWorkflowIds.length >= MAX_SUBWORKFLOW_DEPTH) {
    throw new DispatchCreationError(
      `subWorkflow: ancestor chain depth ${ancestorWorkflowIds.length} exceeds MAX_SUBWORKFLOW_DEPTH=${MAX_SUBWORKFLOW_DEPTH}`,
      'subworkflow_depth_exceeded',
    );
  }
  if (ancestorWorkflowIds.includes(opts.childWorkflowId)) {
    throw new DispatchCreationError(
      `subWorkflow: cycle detected — child workflow '${opts.childWorkflowId}' already in ancestor chain (${ancestorWorkflowIds.join(' → ')})`,
      'subworkflow_cycle_detected',
    );
  }

  // Look up the child workflow definition.
  // ADR 0474 P1b (review F1) — nested children are production launches too:
  // published-when-present, else the parent's edit lane leaks into production.
  // ADR 0820 §7 / G6 — a child owned by a feature the tenant may not use is a
  // typed dispatch failure (never a silent not-found).
  // ADR 1108 — a child of a run whose operator plan exemption still holds is
  // launched (and stamped, below) under it; every other parent gets `{}` as before.
  const childExemption = childPlanExemptionStamp(opts.parentTenantId, parentMetadata);
  let wf: Awaited<ReturnType<typeof resolveLaunchWorkflow>>;
  try {
    wf = await resolveLaunchWorkflow(hostSuite.workflowCatalog, opts.parentTenantId, opts.childWorkflowId, childExemption.planExempt ? { subject: { planExempt: true } } : {});
  } catch (err) {
    if (err instanceof WorkflowFeatureRefusedError) {
      throw new DispatchCreationError(`subWorkflow: ${err.message}`, 'subworkflow_feature_refused');
    }
    throw err;
  }
  if (!wf) {
    throw new DispatchCreationError(
      `subWorkflow: child workflow '${opts.childWorkflowId}' not found in catalog`,
      'subworkflow_child_not_found',
    );
  }

  // Build initial child inputs from inputMapping (RFC 0022 §B
  // one-shot fold). Read the parent's variable bag NOW; later
  // mid-run mutations to the parent bag must not propagate.
  const parentVars = snapshotRunVariables(opts.parentRunId) ?? {};
  const childInputs: Record<string, unknown> = {};
  if (opts.inputMapping) {
    for (const [childKey, parentKey] of Object.entries(opts.inputMapping)) {
      if (typeof childKey !== 'string' || typeof parentKey !== 'string') continue;
      childInputs[childKey] = parentVars[parentKey];
    }
  }
  // RFC 0126 — per-item literal inputs override the mapping projection (G1).
  // ADR 1020 D1 — an `undefined` per-item value is not a literal: JSON cannot
  // carry one, so a recorded decision drops the key and the mapping wins. Live,
  // it used to ERASE the mapped value instead (a deferred chain expansion
  // freezes an unset `{{params.X}}` in config to `undefined`), which sent every
  // Campaign Studio channel child `briefId: undefined`. Skip it, so live
  // matches recorded. `null`, `''` and other real values still override.
  if (opts.perItemInputs) {
    for (const [k, v] of Object.entries(opts.perItemInputs)) {
      if (v === undefined) continue;
      childInputs[k] = v;
    }
  }

  // ADR 0787 D5 — the stamps are read again AFTER the parent's values were taken. A
  // colleague who closes a gate marks the waiting parent before their value reaches it
  // (`markClosedByOther`), so a child that was handed that value is always marked too.
  const parentNow = await storage.getRun(opts.parentRunId);
  const inheritedStamps = inheritedRunMetadata((parentNow?.metadata as Record<string, unknown> | undefined) ?? parentMetadata);

  // ADR 0832 D3 (review B1) — a child run carries no actor (it must not inherit
  // the parent person's credentials or recall), which made every nested chain a
  // system run that stepped around the seam's org floor. The parent's person
  // rides along as the child's org-scope subject instead: it narrows, it never
  // grants. The handoff metadata is stripped of reserved keys first, so it cannot
  // name a subject when the parent has no person (grade `L3`).
  const parentPerson = typeof parentMetadata?.actingUserId === 'string' && parentMetadata.actingUserId
    ? parentMetadata.actingUserId
    : typeof parentMetadata?.orgScopeSubject === 'string' && parentMetadata.orgScopeSubject ? parentMetadata.orgScopeSubject : undefined;

  // ADR 1211 D5.1 — a child opens the project files its parent could: the parent acted
  // for a person, or the person it names started it.
  const parentPersonStarted = parentPerson !== undefined && (parentPerson === parentMetadata?.actingUserId || parentMetadata?.orgScopeSubjectStartedRun === true);

  // Spawn child run.
  const childRunId = randomUUID();
  const now = new Date().toISOString();
  const childRun: RunRecord = {
    runId: childRunId,
    workflowId: opts.childWorkflowId,
    tenantId: opts.parentTenantId,
    scopeId: opts.parentScopeId,
    status: 'pending',
    inputs: childInputs,
    // ADR 0941 D2b — registered host stamps (the campaign run tag + frozen goal)
    // are projected from the PARENT ROW, after the handoff strip.
    metadata: { ...stripReservedRunMetadata(opts.childMetadata), ...inheritedStamps, ...limitsForChildRun(parentMetadata), ...(parentPerson ? { orgScopeSubject: parentPerson } : {}), ...(parentPersonStarted ? { orgScopeSubjectStartedRun: true } : {}), ...childExemption, ...parentStepStamp(opts.parentRunId) },
    configurable: {
      ...(opts.parentCredentialRefs && opts.parentCredentialRefs.length > 0 ? { credentialRefs: [...opts.parentCredentialRefs] } : {}),
      ...(opts.parentAi ? { ai: { ...opts.parentAi } } : {}),
    },
    parentRunId: opts.parentRunId,
    createdAt: now,
    updatedAt: now,
  };
  try {
    // ADR 0987 D3 / Q1 — a child is a new run for the monthly plan, but takes no
    // concurrency slot: it runs inside its parent's, and a parent with N children
    // would otherwise deadlock against a cap below N + 1. A plan refusal is a
    // pre-creation failure like any other insert failure below.
    await insertRunWithStartContext(storage, childRun, { definition: wf.definition, admission: chargedAdmission() });
  } catch (err) {
    // Storage failure during insertRun is a pre-creation failure per
    // RFC 0037 §"Handoff state machine" (child run was never persisted),
    // surfaced as a DispatchCreationError.
    throw new DispatchCreationError(
      `subWorkflow: child run insertion failed for workflow '${opts.childWorkflowId}': ${err instanceof Error ? err.message : String(err)}`,
      'subworkflow_insert_failed',
    );
  }
  childParentNodeId.set(childRunId, opts.parentNodeId);

  // Seed child variable bag — inputMapping wins over the workflow's
  // defaultValues per RFC 0022 §B HVMAP-2.
  // CC-JOURNEY-1: a deferred child reads prefixed variables; its per-item inputs
  // arrive under the bare param names, so translate them through the aliases.
  seedRunVariables(childRunId, wf.definition.variables, deferredConfigurableInputs(wf.definition, undefined, childInputs));

  // Run the child to terminal. executeRun is synchronous-Promise:
  // returns when the run reaches terminal status (completed / failed /
  // cancelled) or suspends. For the subWorkflow conformance case the
  // child reaches terminal because it has no interrupts.
  //
  // RFC 0037 §"Handoff state machine" — executeRun throwing means the
  // child STARTED but died mid-execution (the child run record exists in
  // storage at this point; the dispatch already "succeeded"). Catch and
  // convert the throw to a `childStatus: 'failed'` return with
  // `childRuntimeError` populated, so callers emit the correct
  // `running → failed` transition (`child.failed` phase) instead of
  // misattributing to the `dispatching → failed` transition.
  let childRuntimeError: { code: string; message: string } | undefined;
  try {
    // ADR 0903 D9 — the same provider policy every other run path passes. Without
    // it the executor builds no AI adapter, so a child's nodes had no `ctx.callAI`
    // (measured live 2026-10-18: every Campaign Studio channel child failed
    // `capability_missing` once it got far enough to call a model).
    await executeRun(storage, childRun, wf.definition, { policyResolver: hostSuite.providerPolicyResolver });
  } catch (err) {
    childRuntimeError = {
      code: 'child_runtime_error',
      message: err instanceof Error ? err.message : String(err),
    };
    // Persist the child as failed so finalChild.status below reflects it
    // (in case executeRun didn't update the RunRecord before throwing).
    try {
      await storage.updateRun(childRunId, { status: 'failed', updatedAt: new Date().toISOString() });
      // ADR 0480 (code-review M1) — a child run failed by a dispatcher throw
      // is a production outcome the executor terminal sites never saw.
      // ADR 0482 review H2 — its spend is money: stamp + fold too.
      void scoreOnlineEvalsOnTerminal(storage, childRunId);
      void stampRunCostOnTerminal(storage, childRunId)
        .then((usd) => foldWorkflowSpendOnTerminal(storage, childRunId, usd));
    } catch {
      // Update failure here doesn't change the dispatch contract — the
      // caller will read the latest snapshot via storage.getRun below.
    }
  }

  // Read final child state.
  const finalChild = await storage.getRun(childRunId);
  const childStatus = finalChild?.status ?? 'failed';
  const childVariables = snapshotRunVariables(childRunId) ?? {};

  // Non-terminal child status (waiting-approval / waiting-external /
  // paused / waiting-input) means the child suspended on an interrupt.
  // Per `interrupt-profiles.md §openwop-interrupt-parent-child` the
  // parent's subWorkflow node MUST suspend too so cancel/resume
  // cascades. Surface the open child-side interrupt so the node module
  // can echo it into NodeOutcome.suspended.
  const TERMINAL: readonly string[] = ['completed', 'failed', 'cancelled'];
  if (!TERMINAL.includes(childStatus)) {
    const open = await storage.listOpenInterrupts(childRunId);
    const first = open[0];
    return {
      childRunId,
      childStatus,
      childVariables,
      outputMappingSkipped: false,
      ...(first ? { childInterruptKind: first.kind as SubWorkflowResult['childInterruptKind'] } : {}),
      ...(first ? { childInterruptNodeId: first.nodeId } : {}),
    };
  }

  return { ...await foldChildTerminal(storage, { ...opts, childRunId, childStatus, childVariables }), ...(childRuntimeError ? { childRuntimeError } : {}) };
}

/** ADR 0964 D3 — the outcome of a child that finished AFTER its parent began waiting for
 *  it, folded like one that finished at once. Read from storage: only a finished child of
 *  this very run counts. */
export async function collectFinishedChild(opts: { parentRunId: string; parentTenantId: string; childRunId: string; outputMapping?: Record<string, string> }): Promise<SubWorkflowResult> {
  if (!deps) throw new Error('subWorkflow: dispatcher not wired');
  const { storage } = deps;
  const child = await storage.getRun(opts.childRunId);
  if (!child || child.parentRunId !== opts.parentRunId || child.tenantId !== opts.parentTenantId || !['completed', 'failed', 'cancelled'].includes(child.status)) {
    throw new Error(`subWorkflow: run '${opts.childRunId}' is not a finished child of this run`);
  }
  const childVariables = await finishedRunVariables(child.runId);
  if (!childVariables && child.status === 'completed' && opts.outputMapping) throw new Error(`subWorkflow: the results of child run '${child.runId}' are no longer stored`);
  return foldChildTerminal(storage, { ...opts, childStatus: child.status, childVariables: childVariables ?? {} });
}

/** What a finished child gives its parent, whichever way the parent learned of it. */
async function foldChildTerminal(
  storage: Storage,
  opts: { parentRunId: string; childRunId: string; childStatus: string; childVariables: Record<string, unknown>; outputMapping?: Record<string, string> },
): Promise<SubWorkflowResult> {
  const { childRunId, childStatus, childVariables } = opts;
  // Apply outputMapping per RFC 0022 §A. SKIPPED when child terminates
  // non-completed per HVMAP-1b.
  let outputMappingSkipped = false;
  let parentVariableWrites: Record<string, unknown> = {};
  if (childStatus === 'completed' && opts.outputMapping) {
    parentVariableWrites = foldChildOutputMapping(opts.parentRunId, opts.outputMapping, childVariables);
  } else if (opts.outputMapping) {
    outputMappingSkipped = true;
  }

  const childSkippedTerminals = childStatus === 'completed' ? await readSkippedTerminals(storage, childRunId) : undefined;
  return {
    childRunId,
    childStatus,
    childVariables,
    outputMappingSkipped,
    parentVariableWrites,
    ...(childSkippedTerminals ? { childSkippedTerminals } : {}),
  };
}

/**
 * RFC 0257 §B — the marker the child's `run.completed` recorded, if any. Read from
 * the log (the v1 spelling, so the major-2 vendor box never applies), not
 * recomputed: the log is the fact a replay re-reads.
 */
async function readSkippedTerminals(storage: Storage, childRunId: string): Promise<string[] | undefined> {
  const events = await storage.listEvents(childRunId, { contract: 1 });
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.type !== 'run.completed') continue;
    const st = (ev.payload as { skippedTerminals?: unknown } | null)?.skippedTerminals;
    return Array.isArray(st) && st.length > 0 && st.every((x) => typeof x === 'string') ? [...(st as string[])] : undefined;
  }
  return undefined;
}

/**
 * ADR 0964 D1 — the ONE fold of a completed child's variables into its parent: RFC
 * 0022 `outputMapping` (`parentVar ← childVar`). A child value that is `undefined` is
 * skipped (`node-packs.md` §core.subWorkflow: "MUST NOT overwrite parent variables for
 * entries whose child source is `undefined`"; before this fold the dispatcher wrote it).
 * Returns exactly the writes it applied, which the node records in its outputs as
 * `parentVariableWrites`, so a replay that SERVES the node can re-apply them
 * without re-running the child.
 */
export function foldChildOutputMapping(
  parentRunId: string,
  outputMapping: Record<string, unknown>,
  childVariables: Record<string, unknown>,
): Record<string, unknown> {
  const writes: Record<string, unknown> = {};
  for (const [parentKey, childKey] of Object.entries(outputMapping)) {
    if (typeof parentKey !== 'string' || typeof childKey !== 'string') continue;
    const value = childVariables[childKey];
    if (value === undefined) continue;
    setRunVariable(parentRunId, parentKey, value);
    writes[parentKey] = value;
  }
  return writes;
}
