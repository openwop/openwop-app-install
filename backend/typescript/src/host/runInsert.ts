/**
 * ADR 0099 — the single run-insert seam.
 *
 * Every run-creation path funnels its `storage.insertRun` through here so that
 * cross-cutting run-start decisions (tool-output compaction, future contributors)
 * are frozen into `run.metadata` at creation EXACTLY ONCE, regardless of which
 * subsystem started the run (POST /v1/runs, the scheduler/heartbeat starter,
 * Kanban + trigger-bridge ingestion, MCP-initiated runs, CRM, sub-workflows, …).
 * This is the "single owner" the architecture wants — a new run-creation path
 * inherits the stamp by using this helper instead of `storage.insertRun`
 * directly, rather than silently missing it.
 *
 * The tenant is derived from the run itself (`run.tenantId`), so migrating a call
 * site is a one-line swap. `stampRunStartContext` never overwrites an existing
 * key, so a `:fork`-copied decision is preserved (read verbatim, never
 * re-resolved) and the stamp is a no-op when no contributor is registered or the
 * feature is OFF.
 *
 * ADR 0551 P1 adds a second thing this seam owns: the DISPATCH INTENT. A caller
 * that passes `enqueueDispatch` gets a dispatch-outbox row written in the same
 * atomic storage operation as the run itself, so "the run exists" and "something
 * will start it" become one fact instead of two. Being the single insert seam is
 * what makes that possible to state once rather than per route.
 */

import { applyRunLimits } from './runLimits.js';
import { CURRENT_ENGINE_VERSION } from '../storage/eventEra.js';
import { AdmissionRefusedError, type InsertRunOptions, type Storage } from '../storage/storage.js';
import type { RunRecord } from '../types.js';
import { stampRunStartContext, type RunStartContext } from './runStartContext.js';
import { extractRunAttribution } from './agentRunActivityIndex.js';
import { clientRunStamp, runClientStamp, RUN_CLIENT_STAMP_KEYS } from './runClientOrg.js';

const CLIENT_RUN_STAMP_KEY = RUN_CLIENT_STAMP_KEYS[1];
import { getOwned } from './workflowOwnership.js';
import { isHostExtPersistenceInitialized } from './hostExtPersistence.js';
import { registerInheritedRunMetadataKey } from './inheritedRunMetadata.js';
import { carryStartedByOther } from './runOwnerActor.js';
import { OpenwopError } from '../types.js';

// ADR 1132 — a sub-workflow CHILD run carries the client its parent run was
// for. The child DEFINITION is template-only (children expand with `params: {}`;
// their values arrive per run through the parent's inputMapping), so the client
// content a child sees is in its RUN, and that run must be the client's. This was
// registered only by the campaign-ops feature; it is core now, with the same
// projection: the org only, never approval or execution authority. An unreadable
// parent stamp refuses the child rather than start it unscoped.
registerInheritedRunMetadataKey(CLIENT_RUN_STAMP_KEY, (raw) => {
  const orgId = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>).orgId : undefined;
  if (typeof orgId !== 'string' || !orgId.trim()) {
    throw new OpenwopError('validation_error', 'The parent run\'s client stamp is invalid.', 422, { reason: 'campaign_client_unresolved' });
  }
  return { orgId };
});
import { getNodeRegistry } from '../executor/nodeRegistry.js';
import { pinMismatches } from './chainPinRule.js';
import {
  childWorkflowIds, featureDisabledFindings, findingTag, parseFeatureNeeds, requiredFeatureIds, requiredParamFindings,
  runPreflightMode, runPreflightRefusal, type ChainParamDecl, type FeatureAccessAnswer, type FeatureDisabledFinding, type RunPreflightFinding,
} from './runPreflight.js';
import { getChain } from './workflowChainPackLoader.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.runInsert');

/** grade-data D-3 — the node pins a definition carries: a chain expansion's
 *  (`expandedFrom.nodePins`, ADR 0766 D3) and a directly submitted definition's
 *  (`nodePins`, D-6). */
function definitionNodePins(def: WorkflowDefinition): Record<string, string> | undefined {
  const meta = def.metadata as { nodePins?: Record<string, string>; expandedFrom?: { nodePins?: Record<string, string> } } | undefined;
  const pins = { ...(meta?.expandedFrom?.nodePins ?? {}), ...(meta?.nodePins ?? {}) };
  return Object.keys(pins).length > 0 ? pins : undefined;
}
import { revisionHashOf } from './definitionHash.js';
import type { WorkflowDefinition } from '../executor/types.js';
import { reservePlanRun } from './planRunLimit.js';
import { recordAdmissionRefusal } from './admissionRefusals.js';

/**
 * ADR 0987 D3 — the admission every new run passes, at this one seam.
 *
 * - `plan`: `'charge'` takes one unit of the tenant's monthly plan run limit
 *   (ADR 0821, `reservePlanRun`) immediately before the insert, after every
 *   refusal the caller made, and gives it back when the insert throws. A lane
 *   that does not count says why: `'exempt:<reason>'`.
 * - `concurrency`: the D2 scope (a digest and its cap), counted by the store
 *   from run state inside the insert transaction. A full scope throws
 *   `AdmissionRefusedError` and nothing is written. Absent: the lane has no
 *   caller scope to count (a schedule, a webhook, a child run inside its
 *   parent's slot, Q1).
 *
 * One minted run is one unit, so a bulk creator (redrive) charges per run by
 * construction. A replay never reaches an insert, so it never counts.
 */
export interface RunAdmissionPolicy {
  plan: 'charge' | `exempt:${string}`;
  concurrency?: { key: string; cap: number };
}

/** A lane that charges the plan, with the caller's concurrency scope if it has one. */
export function chargedAdmission(concurrency?: { key: string; cap: number }): RunAdmissionPolicy {
  return concurrency ? { plan: 'charge', concurrency } : { plan: 'charge' };
}

/**
 * ADR 0551 P1 — how far in the future a new outbox row's `nextAttemptAt` sits.
 *
 * The in-process wakeup hint (`setImmediate(executeRun)`) and the durable worker
 * are two paths to the same dispatch, so without a window they can both fire and
 * two `executeRun` calls race on one run. The hint gets this long to move the run
 * out of `pending`; after that the worker treats the run as never started.
 *
 * This delay is a DE-DUPLICATION window, not the durability mechanism — the ROW
 * is. If the process dies at any point, the row is still there and still due.
 * It is short (an order of magnitude under the orphan sweeper's 120s grace)
 * because "eventual start" should mean seconds, not minutes.
 */
export const DISPATCH_OUTBOX_HINT_GRACE_MS = 10_000;

/**
 * ADR 0941 D2b — a post-insert observer. Fires AFTER `storage.insertRun`
 * commits, for every run created through this seam (fresh starts, `:fork`,
 * redrive and sub-workflow children alike), so a feature can index runs it
 * cares about without core importing it (the `registerRunStartContributor`
 * shape, on the write-after side).
 *
 * Hooks are keyed (a repeated boot overwrites the slot), MUST be idempotent,
 * and are fail-soft: a throw is logged and never fails the insert, which has
 * already committed. A hook must not write `run.metadata` (the row is stored);
 * a decision that belongs on the run is a run-start contributor instead.
 */
export type RunInsertedHook = (run: Readonly<RunRecord>, ctx: { derivedFromRun: boolean }) => Promise<void>;

const runInsertedHooks = new Map<string, RunInsertedHook>();

export function registerRunInsertedHook(key: string, fn: RunInsertedHook): void {
  runInsertedHooks.set(key, fn);
}

async function fireRunInsertedHooks(run: RunRecord, derivedFromRun: boolean): Promise<void> {
  for (const [key, hook] of runInsertedHooks) {
    try {
      await hook(run, { derivedFromRun });
    } catch (err) {
      log.warn('run_inserted_hook_failed', { key, runId: run.runId, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

/**
 * ADR 1268 (review finding on #7151) — a run-start GUARD: a feature's chance to
 * REFUSE a run that re-executes effects from recorded state, before its row is
 * written. It runs for a BRANCH fork and a REDRIVE only (`kind`): a branch fork
 * re-runs the nodes after its fork point against outputs the parent recorded, so
 * a check that lives in an earlier node (a paused sync, an erasure drop) is not
 * repeated and a fresh run id defeats the peer's idempotency dedupe. A replay
 * fork re-issues recorded effects deterministically and is never guarded, nor is
 * a fresh run or a sub-workflow child (their nodes run their own checks).
 *
 * Unlike a contributor or an inserted hook this is NOT fail-soft: a throw is the
 * refusal, and it propagates to the caller (an `OpenwopError` answers the fork
 * or redrive request with its own status). Keyed, so a repeated boot overwrites
 * the slot. A guard MUST be read-only.
 */
export type RunStartGuard = (run: Readonly<RunRecord>, ctx: { kind: 'branch-fork' | 'redrive' }) => Promise<void>;

const runStartGuards = new Map<string, RunStartGuard>();

export function registerRunStartGuard(key: string, fn: RunStartGuard): void {
  runStartGuards.set(key, fn);
}

/** Which guarded kind this insert is, if any (see {@link RunStartGuard}). */
function guardedKindOf(run: RunRecord, derivedFromRun: boolean): 'branch-fork' | 'redrive' | null {
  if (run.forkMode === 'branch') return 'branch-fork';
  const redriveOf = (run.metadata as Record<string, unknown> | undefined)?.redriveOf;
  if (derivedFromRun && !run.forkMode && typeof redriveOf === 'string' && redriveOf.length > 0) return 'redrive';
  return null;
}

/** How deep D3 follows child definitions (`core.subWorkflow` / `core.dispatch`). */
const PREFLIGHT_CHILD_DEPTH = 4;

/**
 * The run admission preflight ADR (D3) — the run's required, toggle-gated
 * features that are off for it. Resolves what the pure helpers need: the child
 * definitions (registry, cross-instance), each node's declared reads, each
 * chain's `x-requiresFeatures`, and each feature's access for the run's subject
 * (`resolveOne`: toggle AND plan, with the run's ADR 1108 exemption re-checked,
 * the same subject the in-run `ctx.features` gate uses). Modules are imported
 * lazily so the admission seam takes on no static edge to the toggle service.
 */
async function requiredFeatureFindings(run: RunRecord, definition: WorkflowDefinition): Promise<FeatureDisabledFinding[]> {
  const [{ getRegisteredWorkflowAsync }, { nodeFeatureDecl }, { resolveOne }, { getToggleDefault }, { planExemptScopeOfRun, scopeToggleSubject }] = await Promise.all([
    import('./workflowsRegistry.js'),
    import('./nodeFeatureRequirements.js'),
    import('./featureToggles/service.js'),
    import('./featureToggles/registry.js'),
    import('./operatorPlanExemption.js'),
  ]);
  const defs: WorkflowDefinition[] = [definition];
  const seen = new Set<string>([definition.workflowId]);
  let frontier: WorkflowDefinition[] = [definition];
  for (let depth = 0; depth < PREFLIGHT_CHILD_DEPTH && frontier.length > 0; depth++) {
    const next: WorkflowDefinition[] = [];
    for (const def of frontier) {
      for (const id of childWorkflowIds(def)) {
        if (seen.has(id)) continue;
        seen.add(id);
        const child = await getRegisteredWorkflowAsync(id).catch(() => null);
        if (child) { defs.push(child); next.push(child); }
      }
    }
    frontier = next;
  }
  const required = requiredFeatureIds(defs, nodeFeatureDecl, (chainId) => parseFeatureNeeds(getChain(chainId)?.chain['x-requiresFeatures']));
  if (required.length === 0) return [];
  const subject = scopeToggleSubject(planExemptScopeOfRun(run.tenantId, run.metadata as Record<string, unknown> | undefined));
  const answers = new Map<string, FeatureAccessAnswer | null>();
  for (const id of required) {
    const def = getToggleDefault(id);
    if (!def) { answers.set(id, null); continue; } // always-on or unknown: drops out
    const label = def.label ?? id;
    try {
      const a = await resolveOne(id, subject);
      answers.set(id, a?.enabled
        ? { label, enabled: true }
        : { label, enabled: false, ...(a?.blockedBy === 'plan' || a?.blockedBy === 'unresolved' ? { blockedBy: a.blockedBy } : {}) });
    } catch {
      answers.set(id, { label, enabled: false, blockedBy: 'unresolved' });
    }
  }
  return featureDisabledFindings(required, (id) => answers.get(id) ?? null);
}

export async function insertRunWithStartContext(
  storage: Storage,
  run: RunRecord,
  ctx: Partial<RunStartContext> & {
    /** ADR 0474 — the definition this run was created against; stamps
     *  `run.metadata.definitionRevision` (the lifecycle-stripped content
     *  hash) so replay/`:fork`/resume can re-resolve the EXACT definition.
     *  Never overwrites (a fork-copied pin is preserved verbatim). */
    definition?: WorkflowDefinition;
    /**
     * ADR 0551 P1 — this run is ACCEPTED WORK: the caller is about to promise a
     * start (a `201`, a scheduled fire) and will kick the in-process wakeup
     * hint. Appends a dispatch-outbox row in the SAME atomic storage operation
     * as the run insert, so the promise survives losing this process.
     *
     * Set it only where the run's definition is re-resolvable from the catalog
     * or its pinned revision (`resolveRunDefinition`) — the durable worker has
     * nothing but the run record to work from, so a run started against an
     * ad-hoc in-memory definition (the workflow-debug lane) must NOT enqueue;
     * it would be re-dispatched against the wrong definition.
     */
    enqueueDispatch?: boolean;
    /** Keys that started this run without being its actor (`host/runLimits.ts`). */
    limitKeys?: readonly string[];
    /**
     * ADR 0549 H56 — the caller holds an HTTP `Idempotency-Key` claim for this
     * run: commit it `completed` in the SAME storage transaction as the run
     * insert (see `InsertRunOptions.idempotencyCommit`). Passed through
     * verbatim; this seam adds nothing to it — it exists so that a caller
     * cannot insert the run in one write and commit the ledger in another,
     * which is the two-window duplicate H56 closes.
     */
    idempotencyCommit?: InsertRunOptions['idempotencyCommit'];
    /** ADR 0987 D3 — this run's admission. REQUIRED: a lane that is exempt says
     *  so (`plan: 'exempt:<reason>'`), so an exemption is visible in the code
     *  rather than an omission. See `RunAdmissionPolicy`. */
    admission: RunAdmissionPolicy;
  },
): Promise<void> {
  // First: everything below reads who the run acts for.
  applyRunLimits(run, ctx.definition, ctx.limitKeys);
  // A run started from inside a run its actor did not start keeps that mark,
  // whichever lane creates it (`runOwnerActor.ts`).
  run.metadata = carryStartedByOther(run.metadata);
  if (ctx.definition && (run.metadata as Record<string, unknown> | undefined)?.definitionRevision === undefined) {
    run.metadata = { ...(run.metadata ?? {}), definitionRevision: revisionHashOf(ctx.definition) };
  }
  // grade-data D-3 — the definition says which node versions it was built
  // against; say so on the run when this host runs a DIFFERENT one, instead of
  // running, forking and exporting it silently. Stamped once, like the revision
  // pin above: a fork keeps its parent's record verbatim. Only node modules
  // already loaded are compared (a pack node resolves lazily; an unloaded one is
  // unknown here, not a mismatch). A pin names the NODE's version, never its pack's.
  if (ctx.definition && (run.metadata as Record<string, unknown> | undefined)?.nodePinMismatches === undefined) {
    const registry = getNodeRegistry();
    const mismatches = pinMismatches(definitionNodePins(ctx.definition), (typeId) => {
      const installed = registry.get(typeId);
      return installed?.nodeVersion ?? installed?.version;
    });
    if (mismatches.length > 0) {
      run.metadata = { ...(run.metadata ?? {}), nodePinMismatches: mismatches };
      log.warn('run_node_pin_mismatch', { runId: run.runId, workflowId: run.workflowId, mismatches });
    }
  }
  // ADR 1132 D4 — a run launched from a client's definition is that client's run:
  // its snapshot and events carry the definition's frozen params, so ADR 1121's
  // floor must see the client. Stamped once, only when the run names no client
  // already (a fork keeps its parent's stamp; a campaign run keeps its own). A
  // failed ownership read fails the insert rather than leave the run open.
  if (runClientStamp(run.metadata as Record<string, unknown> | undefined) === undefined && isHostExtPersistenceInitialized()) {
    const clientOrgId = (await getOwned(run.tenantId, run.workflowId))?.clientOrgId;
    if (clientOrgId) run.metadata = { ...(run.metadata ?? {}), ...clientRunStamp(clientOrgId) };
  }
  // ADR 1268 — feature guards on a branch fork or redrive (see RunStartGuard).
  // Before the preflight and the plan reservation: a refused run charges nothing.
  const guardedKind = runStartGuards.size > 0 ? guardedKindOf(run, ctx.derivedFromRun === true) : null;
  if (guardedKind) {
    for (const guard of runStartGuards.values()) await guard(run, { kind: guardedKind });
  }
  // Run admission preflight D1/D2 (P0) + D3 (P1). Shadow by default (see
  // runPreflight.ts): the findings are recorded on the run and logged; only
  // `OPENWOP_RUN_PREFLIGHT=enforce` refuses, and it refuses BEFORE the row is
  // written. Scope by run kind (D1):
  //  - D2 required params: FRESH runs only. A replay reads recorded outputs, a
  //    fork inherits its parent's inputs and a child receives them at dispatch.
  //  - D3 required features: fresh runs, sub-workflow children and BRANCH forks
  //    (they re-execute nodes, and a disabled feature would fail there too).
  //    Never a replay (`forkMode: 'replay'`, or a derived run with no fork mode,
  //    e.g. a redrive), which must stay deterministic.
  const preflightMode = runPreflightMode();
  if (preflightMode !== 'off' && ctx.definition) {
    const findings: RunPreflightFinding[] = [];
    if (!ctx.derivedFromRun && !run.parentRunId && !run.forkMode) {
      const supplied = {
        ...(run.configurable && typeof run.configurable === 'object' ? run.configurable : {}),
        ...(run.inputs && typeof run.inputs === 'object' && !Array.isArray(run.inputs) ? (run.inputs as Record<string, unknown>) : {}),
      };
      findings.push(...requiredParamFindings(ctx.definition, supplied, (chainId) => {
        const parameters = getChain(chainId)?.chain.parameters as ChainParamDecl | undefined;
        return parameters ?? null;
      }));
    }
    const featureScope = run.forkMode === 'branch' || (!run.forkMode && !ctx.derivedFromRun);
    if (featureScope) findings.push(...await requiredFeatureFindings(run, ctx.definition));
    if (findings.length > 0) {
      log.warn('run_preflight_findings', { runId: run.runId, workflowId: run.workflowId, mode: preflightMode, findings: findings.map(findingTag) });
      if (preflightMode === 'enforce') throw runPreflightRefusal(findings);
      run.metadata = { ...(run.metadata ?? {}), preflightFindings: findings };
    }
  }
  // ADR 0099 Phase 2 — derive the attributed agent (for per-agent lossy opt-in)
  // from the run's own attribution block, via the shared convention reader.
  // `agentProfile` is keyed by ROSTER id (upsertAgentProfile(tenantId, rosterId)),
  // so the rosterId is the profile-lookup key.
  // version-negotiation.md §Engine version -- the WRITER's version, at write
  // time, unconditionally: a fork's row is written now, by this engine, so a
  // parent-copied value would describe the wrong writer. (Contrast
  // `definitionRevision` above, which is a pin and must NOT be overwritten.)
  run.metadata = { ...(run.metadata ?? {}), engineVersion: CURRENT_ENGINE_VERSION };
  const attribution = extractRunAttribution(run.metadata);
  const agentId = ctx.agentId ?? attribution?.rosterId;
  run.metadata = await stampRunStartContext(run.metadata, {
    tenantId: ctx.tenantId ?? run.tenantId,
    ...(agentId ? { agentId } : {}),
    // ADR 0604 (TOCWF-1) — forwarded so a per-run-decision contributor can tell
    // a fresh metadata blob from a `:fork`-copied one. See RunStartContext.
    ...(ctx.derivedFromRun ? { derivedFromRun: true } : {}),
    // ADR 0942 D4 / D10.4 — lineage, read from the row being inserted (host-written).
    ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
    ...(run.forkMode ? { forkMode: run.forkMode } : {}),
    // ADR 0831 P2 — read-only view of the blob being stamped.
    metadata: run.metadata ?? {},
    // ADR 0943 D2 — read-only, for per-node decisions (agent bindings).
    ...(ctx.definition ? { definition: ctx.definition } : {}),
    // ADR 0959 D8 — which workflow this run is (the playbook stamp keys on it).
    workflowId: run.workflowId,
  });
  const opts: InsertRunOptions = {
    ...(ctx.enqueueDispatch ? { dispatchOutbox: { nextAttemptAt: Date.now() + DISPATCH_OUTBOX_HINT_GRACE_MS } } : {}),
    ...(ctx.idempotencyCommit ? { idempotencyCommit: ctx.idempotencyCommit } : {}),
    ...(ctx.admission.concurrency ? { admission: ctx.admission.concurrency } : {}),
  };
  // ADR 0987 D3 — the monthly plan unit is taken here, last, so a refusal the
  // caller made above never consumes one; an insert that throws (a concurrency
  // refusal, a peer's identical deterministic run, a storage error) returns it.
  const reservation = ctx.admission.plan === 'charge' ? await reservePlanRun(run.tenantId) : null;
  try {
    await storage.insertRun(run, Object.keys(opts).length > 0 ? opts : undefined);
  } catch (err) {
    await reservation?.release().catch(() => undefined);
    // ADR 0987 D6 — counted here, at the one seam every lane's insert passes (D3),
    // so a lane that answers the refusal its own way is still counted.
    if (err instanceof AdmissionRefusedError) recordAdmissionRefusal('concurrency', 'at_cap');
    throw err;
  }
  if (runInsertedHooks.size > 0) await fireRunInsertedHooks(run, ctx.derivedFromRun === true);
}
