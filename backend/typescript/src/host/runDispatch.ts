/**
 * Shared run construction + background dispatch — the core seam every run
 * creator uses, so the `RunRecord` shape and the inline-dispatch policy live in
 * ONE place instead of being re-hand-rolled per route. Used by `POST /v1/runs`
 * (`routes/runs.ts`) and the AI workflow-author `draft` route (ADR 0072); any
 * future run creator should compose these too.
 *
 * Split in two so a caller keeps its own ordering of the HTTP concerns that sit
 * BETWEEN record creation and dispatch (idempotency caching, rate-limit slot
 * reservation, audit, the 201 response):
 *   - `buildRunRecord(...)` — the pure `RunRecord` constructor.
 *   - `dispatchRunInBackground(...)` — the `setImmediate(executeRun)` tail.
 */

import { RUN_LIMITS_METADATA_KEY } from './runLimits.js';
import { randomUUID } from 'node:crypto';
import type { RunOwnerStamp } from './runOwner.js';
import type { RunRecord } from '../types.js';
import type { WorkflowDefinition } from '../executor/types.js';
import type { Storage } from '../storage/storage.js';
import type { HostAdapterSuite } from './index.js';
import { executeRun, emitTerminalFailure } from '../executor/executor.js';
import { getEventLog } from '../executor/eventLog.js';
import { createLogger } from '../observability/logger.js';
import { ATTRIBUTION_KEYS } from './agentRunActivityIndex.js';
import { CALLER_AI_DEFAULT_KEYS, CALLER_LINKAGE_KEYS, PARENT_STEP_KEY } from './runLinkage.js';
import { RUN_START_GRANT_METADATA_KEY } from './runStartGrant.js';
import { STARTED_BY_OTHER_KEY } from './runOwnerActor.js';
import { PROMOTION_READ_PREFIX } from './experiments/promotionReadKey.js';
import { unwindOnDispatchTerminal } from './compensationRuntime.js';

const log = createLogger('run-dispatch');


/** ADR 0474/0476/0477 — metadata keys only the host may write at run creation.
 *  `costUsd`/`costTokens` are the ADR 0476 terminal cost stamps: a client
 *  inventing spend at create time would poison fleet stats forever (the
 *  terminal stamp never overwrites). `debug`/`eval`/`redriveOf` are PROVENANCE
 *  stamps (grade-code M5): they gate fleet-stats segmentation, the promote
 *  gate, and the diagnose tool's framing — a client forging them could hide a
 *  run from stats or fake a redrive lineage. The debug/eval/redrive routes
 *  stamp them HOST-SIDE post-strip (the `launchResolved` pattern).
 *
 *  ADR 0604 (review M6) — `compaction` joins them. It is the ADR 0099 per-run
 *  frozen decision, resolved ONCE at creation by a run-start contributor that
 *  reads the tenant toggle. Proved by a three-hop trace, not by reading:
 *  `POST /v1/runs {"metadata":{"compaction":{"mode":"lossy","head":0,"tail":0}}}`
 *  reached `runStartContext`'s no-overwrite merge and froze a LOSSY decision
 *  with the tenant toggle OFF — i.e. "a client could pin a decision the host
 *  never made", the exact rationale written three lines above this constant.
 *  Pre-existing, but ADR 0604 doubles its weight: `lossy` is now the only mode
 *  with any effect, and it has no SPA editor, so the ONLY way to reach it was
 *  to bypass the operator. FALSIFIED FIRST: `compaction` has exactly one writer
 *  in `src/**` (`features/tool-output-compaction/decision.ts`) and no
 *  legitimate caller supplies it through `metadata`.
 *
 *  The redrive route re-stamps it post-strip from the STORED SOURCE ROW (never
 *  from the request), which is how a metadata-copying creator keeps inheriting
 *  a decision it must not let a client forge. */
// `personalTenant` (ADR 0627 D3 / review S2) is reserved because it GRANTS: a
// req-less tenant gate treats `personalTenant === tenantId` (personal-shaped)
// as implicit ownership, so a client-supplied value must never survive into the
// run row — it is stamped from `req.personalTenant` below, or not at all.
// `owner` (RFC 0165 §B, ADR 0625) is reserved for the same reason.
// `traceContext` (RFC 0207) is reserved for the SHAPE reason, not a grant one:
// it is the W3C trace context the run was CREATED under, read verbatim by the
// outbound MCP/A2A carriers (`host/traceContext.ts`). It is correlation and
// never authority, so a forged value grants nothing — but it would silently
// re-parent this host's cross-host calls onto a trace the caller chose while
// the observability stack reported it as the one the request arrived on. It is
// stamped host-side from the request's own `traceparent` header, or not at all.
// `teamLedger` (ADR 0831 P2) is the frozen team-ledger version a run acts on.
// Run-start contributors never overwrite an existing key, so a client-supplied
// value would WIN and pin the run to a version (or a ledger) of the caller's
// choosing. Only the contributor may write it.
// `orgScopeSubject` (ADR 0832 D3) is reserved although it only NARROWS: it names
// whose org memberships bound an actorless run, so a caller who could set it
// would choose that bound. It is stamped from `startWorkflowRun`'s explicit
// parameter (or the sub-workflow dispatcher, from the parent row), or not at all.
// `intentLedger` / `intentLedgerApprovals` (ADR 0896 D3) are the mission-contract
// stamps: each carries the run's TTL anchor (`resolvedAt`), so a caller who could
// supply one would choose when an approved mission expires — a far-future anchor
// never expires, a past one ends the mission at once. Only the conversation tool
// gate writes them (`storage.updateRun`, not a strip site); `:fork` copies them.
// `openwop-app.playbook` (ADR 0959 D8) names which playbook version made a run; only the
// campaign-playbooks run-start contributor writes it, from a host-written index.
// `clientContext` (ADR 0944 D5) references the client-context snapshot a run's
// agents read. A caller who could set it would point a run at a snapshot of their
// choosing; only the campaign-ops run-start contributor writes it.
// `openwop-app.agentBindings` (ADR 0943 D2) names the agent and key each agent-runner
// node runs as; a caller who could set it would pick the agent (and the key) of
// any node. Only the campaign-ops run-start contributor writes it.
// `campaignGoal` (ADR 0941 D2b) is the campaign's goal frozen at run start; the
// spend caps and experiment guardrails read it, so a caller who could supply one
// would choose the limits their own run is held to. Only the campaign run-start
// contributor writes it; `:fork` and sub-workflow children copy it.
// `campaignAutonomy` / `campaignForkPosture` (ADR 0942 D4, D10.4) are the campaign's
// autonomy policy frozen at run start and the attended posture of a branch fork or
// redrive. A caller who could supply either would choose its own HITL level.
// ADR 0957: a report's calendar period is resolved by the host at insertion;
// callers cannot supply that decision, while forks retain the stored value.
// `openwop-app.agentClarification` (ADR 1001 D5) lets an agent node pause the run
// to ask a person a question. Only the agent-clarification run-start contributor
// writes it, from the tenant's toggle; a caller who could set it would turn the
// feature on for their own run.
// `planExempt` (ADR 1108) GRANTS: it carries the listed operator's plan
// exemption into the req-less lanes. Stamped from `isListedSuperadmin(req)` at
// the creating request (`planExemptStampOf`), or not at all.
// `planExemptPersonalTenant` (ADR 1108 D7) is an actorless run's record of its
// operator's personal tenant, read ONLY by the exemption's re-check; the dispatcher
// writes it from the parent row, and `startWorkflowRun` for an actorless start (an
// experiment promotion). Reserved so no caller can pick that person.
// `orgScopeSubjectStartedRun` (ADR 1211 D5.1) says that person started the run in
// person, which lets it open the project files they can open. Host-stamped only.
// `openwop-app.runLimits` (ADR 0787, 2026-12-26) lists the keys whose limits bind the
// run (`host/runLimits.ts`). Only that module writes it: a caller who could set it could
// pick, or drop, the limits of their own run.
// `openwop-app.parentStep` (ADR 1011) says which step of the parent run started a
// sub-workflow child. The dispatcher writes it after this strip.
const RESERVED_RUN_METADATA_KEYS = ['definitionRevision', 'definitionResolvedFrom', 'launchResolved', 'costUsd', 'costTokens', 'costByNode', 'costStampV', 'costInheritedUsd', 'costByModel', 'debug', 'eval', 'redriveOf', 'onlineEvalScored', 'compaction', 'personalTenant', 'owner', 'traceContext', 'nodePinMismatches', 'teamLedger', 'orgScopeSubject', 'orgScopeSubjectStartedRun', 'intentLedger', 'intentLedgerApprovals', 'campaignGoal', 'campaignAutonomy', 'campaignForkPosture', 'openwop-app.experiments', 'openwop-app.agentBindings', 'clientContext', 'openwop-app.playbook', 'openwop-app.clientReportPeriod', 'openwop-app.agentClarification', 'planExempt', 'planExemptPersonalTenant', 'openwop-app.keyIssuer', RUN_LIMITS_METADATA_KEY, PARENT_STEP_KEY] as const;
/**
 * The run-attribution blocks (`heartbeat`/`schedule`/`kanban`/`approval`) are
 * host-written: the scheduler, the kanban trigger, the heartbeat and approval
 * claims compose them and reach `buildRunRecord`/`startWorkflowRun` WITH them,
 * so they cannot sit in `RESERVED_RUN_METADATA_KEYS` (that strip runs on host
 * paths too). What must not happen is a CALLER supplying one: `POST /runs`
 * spread request metadata into the run, and `recordRunAttribution` then indexed
 * it under any agent's roster id (and ADR 0831's team-ledger stamp derives its
 * project binding from these blocks). Apply this where caller metadata enters —
 * the scheduler route's `clientMetadata` is the same rule for jobs.
 */
/** ADR 0852 D2 — campaign attribution, written by the campaign agent tools and
 *  read by the run → project binding; never accepted from a caller. Not part of
 *  `ATTRIBUTION_KEYS`, which also drives the agent-activity index. */
// ADR 0921 D3 / 0925 — `openwop-app.campaignOps` is the campaign-ops run stamp
// (client, approval, approved change-set hash). Only the campaign-ops run starters
// write it; the execute surface trusts it to name the approved run, so a caller
// who could set it could carry out an approved change from a run of their own.
// ADR 0954 D2 — `crmLeadIntel` names the client and lead a grading run is for;
// the CRM `gradeLead` surface op trusts it, so a caller who could set it could
// grade another client's lead from a run of their own.
const CAMPAIGN_ATTRIBUTION_KEYS = ['campaignOrchestration', 'campaignChannel', 'openwop-app.campaignOps', 'crmLeadIntel'] as const;

/**
 * ADR 0075 §D4 — `approverOrgId` is the org a run's group/role approvers resolve
 * on (`routes/interrupts.ts`, `approverResolution.ts`). Host-written only: POST
 * /runs derives it fail-closed from the tenant's orgs, and the campaign stamps
 * write it from the client a run is bound to. A caller who could set it chose the
 * org whose admins approve their run. `POST /runs` wrote the host value only when
 * the workflow had group/role gates, so on any other workflow the caller's value
 * survived the spread. Not reserved globally: host paths write it on purpose.
 */
export const APPROVER_SCOPE_KEYS = ['approverOrgId'] as const;

/**
 * RFC 0132 §A — the anonymous-actor markers. Only the host's anon lane writes them
 * (`runAnonReadTurn` through `runScopedToolTurn`, and the sample seam), straight
 * into `buildRunRecord`, never through a caller strip. Readers trust them as
 * host-minted: the `runOwner` fallback takes `anonPrincipal` as the run's owner
 * (and so who may read its payloads), `statedAnswers` takes them as proof of a real
 * visitor turn, and ADR 1264 D5 refuses a fork on them. A caller who could set them
 * could forge a visitor's turn, or name another visitor as owner. Not reserved
 * globally: the anon lane writes them on purpose.
 */
export const ANON_ACTOR_KEYS = ['anonPrincipal', 'principalKind'] as const;

/** The board-card block. `deliverReservedWorkItem` writes it through `startWorkflowRun`, and
 *  it says a person started the run from a card (ADR 1256 D2), so a caller never supplies it.
 *  Not one of `ATTRIBUTION_KEYS`, which also drive the agent-activity index. */
const CARD_START_KEY = 'kanbanWorkItem';

// ADR 0902 D2 — and the task-deck parent linkage (`runLinkage.ts`).
export function stripCallerAttribution(metadata: Record<string, unknown>): Record<string, unknown> {
  const out = { ...metadata };
  for (const k of ATTRIBUTION_KEYS) delete out[k];
  for (const k of CAMPAIGN_ATTRIBUTION_KEYS) delete out[k];
  delete out[CARD_START_KEY];
  for (const k of APPROVER_SCOPE_KEYS) delete out[k];
  for (const k of ANON_ACTOR_KEYS) delete out[k];
  for (const k of CALLER_LINKAGE_KEYS) delete out[k];
  // A caller never chooses the run's AI key (runLinkage.ts, CALLER_AI_DEFAULT_KEYS).
  for (const k of CALLER_AI_DEFAULT_KEYS) delete out[k];
  // ADR 0975 D8 — the start-grant stamp is what a feature's follow-up grant
  // trusts to say "this run was started under MY grant"; a caller who could
  // write it could continue a run the grant never admitted.
  delete out[RUN_START_GRANT_METADATA_KEY];
  // Written by "Run now" and what follows from it (`runOwnerActor.ts`), never by a caller.
  delete out[STARTED_BY_OTHER_KEY];
  return out;
}

export function stripReservedRunMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!metadata) return {};
  const out = { ...metadata };
  for (const k of RESERVED_RUN_METADATA_KEYS) delete out[k];
  // Host-written as-executed safety evidence; public and scheduler metadata
  // must never be able to fabricate a promotion replay's decision.
  for (const k of Object.keys(out)) if (k.startsWith(PROMOTION_READ_PREFIX)) delete out[k];
  return out;
}

export interface BuildRunRecordParams {
  workflowId: string;
  tenantId: string;
  inputs?: unknown;
  scopeId?: string;
  configurable?: Record<string, unknown>;
  /** Client-supplied metadata; `actingUserId` is merged in host-authoritatively. */
  metadata?: Record<string, unknown>;
  /** The authenticated human (ADR 0024 §4) — stamped onto `metadata.actingUserId`. */
  actingUserId?: string;
  /** The caller's OWN personal tenant (`req.personalTenant`, ADR 0015) — stamped
   *  onto `metadata.personalTenant` (ADR 0627 D3 / review S2) so the tool lane
   *  can apply the HTTP lane's implicit-owner rule without a request. */
  personalTenant?: string;
  /** ADR 1108 — `planExemptStampOf(req)`: stamped onto the reserved
   *  `metadata.planExempt` when the creating request is the listed operator. */
  planExempt?: true;
  /** RFC 0165 §B (ADR 0625) — the run's owner + Subject, minted by
   *  `host/runOwner.ts` from the caller; stamped onto the RESERVED
   *  `metadata.owner` key (a client value is stripped first). */
  owner?: RunOwnerStamp;
  callbackUrl?: string;
  idempotencyKey?: string;
  /** Pre-generated id (so the caller can build a response before dispatch); else minted. */
  runId?: string;
  /** Pre-stamped timestamp (else now). */
  now?: string;
}

/** Construct a `pending` RunRecord. Pure — does not touch storage. */
export function buildRunRecord(params: BuildRunRecordParams): RunRecord {
  const runId = params.runId ?? randomUUID();
  const now = params.now ?? new Date().toISOString();
  return {
    runId,
    workflowId: params.workflowId,
    tenantId: params.tenantId,
    scopeId: params.scopeId,
    status: 'pending',
    inputs: params.inputs ?? null,
    // ADR 0474 (review M1) — the revision pin keys are HOST-authoritative:
    // a client-supplied `definitionRevision` would be preserved by the insert
    // seam's never-overwrite rule and could pin a run to a definition it never
    // executed (poisoning resume/fork). Strip them before the authoritative
    // stamps land (the `actingUserId` discipline).
    metadata: {
      ...stripReservedRunMetadata(params.metadata),
      ...(params.actingUserId ? { actingUserId: params.actingUserId } : {}),
      ...(params.personalTenant ? { personalTenant: params.personalTenant } : {}),
      ...(params.planExempt === true ? { planExempt: true } : {}),
      ...(params.owner ? { owner: params.owner } : {}),
    },
    configurable: params.configurable ?? {},
    callbackUrl: params.callbackUrl,
    idempotencyKey: params.idempotencyKey,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Dispatch a run on the next tick (so the HTTP response returns first). Real
 * impls hand off to Cloud Tasks / Pub/Sub / SQS; `setImmediate` keeps the
 * single-instance reference runnable. Failures are logged AND fail the run
 * closed (never thrown).
 *
 * FAIL-CLOSED (board-chat "Timed out waiting for the conversation to start"
 * incident, 2026-07-09): a throw here used to be log-only, leaving the run
 * `pending` FOREVER — the chat FE then burned its full gate-open budget and
 * surfaced a blind timeout instead of the real cause. Now a dispatch failure
 * marks the run `failed` (only when the executor didn't already reach a
 * terminal state itself) and appends a `run.failed` event carrying the error,
 * so pollers fail fast with a named reason.
 */
export function dispatchRunInBackground(opts: {
  storage: Storage;
  run: RunRecord;
  definition: WorkflowDefinition;
  hostSuite: HostAdapterSuite;
}): void {
  setImmediate(() => {
    executeRun(opts.storage, opts.run, opts.definition, {
      policyResolver: opts.hostSuite.providerPolicyResolver,
    }).catch(async (err) => {
      const message = err instanceof Error ? err.message : String(err);
      log.error('inline dispatch failed', { runId: opts.run.runId, error: message });
      await failRunClosedOnDispatchError(opts.storage, opts.run.runId, message);
    });
  });
}

/** Mark a run whose background dispatch threw as `failed` (with a `run.failed`
 *  event carrying the cause) — ONLY when the executor didn't already reach a
 *  terminal state itself. Best-effort: a marking failure is logged, never
 *  thrown (the dispatch path must stay non-throwing). Exported for tests. */
export async function failRunClosedOnDispatchError(storage: Storage, runId: string, message: string): Promise<void> {
  try {
    const current = await storage.getRun(runId);
    if (current && !['completed', 'failed', 'cancelled'].includes(current.status)) {
      // The STATUS is not the only record of terminality — the event LOG is the
      // durable one, and `finalizeRun` appends the terminal event BEFORE it writes
      // the status. A throw between the two (MEASURED in production 2026-09-21:
      // run 2c4095e7 appended `run.completed` at +1.27 s, then its status write
      // hit `timeout exceeded when trying to connect`) left the row `running`,
      // and this path then appended `node.failed` + `run.dead_lettered` +
      // `run.failed` BEHIND `run.completed` and flipped a completed run to
      // `failed`. When the log is already closed, repair the row to match it
      // instead: never a second terminal. (Left `running`, the row would also be
      // re-executable by the ADR 0740 claim once its lease lapsed.)
      const logged = await terminalStatusFromLog(runId);
      if (logged) {
        log.error('dispatch failed after the run reached terminal — repairing status from the event log', { runId, logged, error: message });
        await storage.updateRun(runId, { status: logged, completedAt: new Date().toISOString() });
        return;
      }
      // Grade-data G6 — reuse the executor's canonical terminal-failure
      // sequence (node.failed then run.failed, one owner) instead of a
      // hand-emitted run.failed: node-graph consumers keying on node
      // terminals see a consistent shape either way.
      // RFC 0151 §B — same reason as the sweeper's path: usually a no-op (the
      // run never executed, so nothing is minted), but a resumed run with
      // committed effects would otherwise strand its plan.
      await unwindOnDispatchTerminal(storage, runId, 'dispatch-failed');
      await emitTerminalFailure({
        storage, runId, nodeId: '_dispatch',
        error: { code: 'dispatch_failed', message },
      });
    }
  } catch (markErr) {
    log.error('inline dispatch fail-closed marking failed', { runId, error: markErr instanceof Error ? markErr.message : String(markErr) });
  }
}

const TERMINAL_EVENT_STATUS: Readonly<Record<string, 'completed' | 'failed' | 'cancelled'>> = {
  'run.completed': 'completed',
  'run.failed': 'failed',
  'run.cancelled': 'cancelled',
};

/** The status a run's durable log already closed it with, or null. Reads only
 *  the tail: a terminal event is appended last, and this is a failure path. */
async function terminalStatusFromLog(runId: string): Promise<'completed' | 'failed' | 'cancelled' | null> {
  const eventLog = getEventLog();
  const max = await eventLog.getMaxSequence(runId);
  const tail = await eventLog.list(runId, { fromSeq: Math.max(-1, max - 50), limit: 51 });
  for (let i = tail.length - 1; i >= 0; i--) {
    const status = TERMINAL_EVENT_STATUS[tail[i]!.type];
    if (status) return status;
  }
  return null;
}
