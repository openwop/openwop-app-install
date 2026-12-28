/**
 * Standing goals service (RFC 0097) — host-sample, best-effort.
 *
 * Invariants:
 *   - `goal-continuation-bounded` — create REQUIRES RFC 0058 bounds when
 *     `requiresBounds` is advertised (422 otherwise).
 *   - `goal-completion-judge-only` — a client may never write a completion
 *     verdict (`state: satisfied`); only the verifier judge transitions a goal
 *     to a terminal verdict. The generic update path refuses client state writes;
 *     pause/resume/abandon are the only client-driven transitions.
 */

import { randomUUID } from 'node:crypto';
import { DurableCollection, hostExtStorage } from '../../host/hostExtPersistence.js';
import { getJob, registerJob, setJobEnabled, type ScheduledJob, type ScheduleSkipReason } from '../../host/schedulingService.js';
import { subjectKeyForms } from '../../host/subjectErasureRedaction.js';
import { createLogger } from '../../observability/logger.js';
import type { SubjectExportSections } from '../../host/subjectExport.js';
import { emitGoalClosed, emitGoalEvaluated } from './goalEvents.js';
import { resolveGoalVerifier } from './goalVerifiers.js';
import {
  hasBounds,
  toWireGoal,
  type Goal,
  type GoalBounds,
  type GoalEvidence,
  type GoalRow,
  type GoalState,
  type GoalVerdict,
} from './types.js';
import { resolveOne } from '../../host/featureToggles/service.js';
import { GOALS_TOGGLE } from './access.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { declareCollection } from '../../host/dataCatalog.js';
import type { FeatureDataSections } from '../../host/featureDataExport.js';

// KT-D1 (account-deletion cascade): the tenant lives NESTED at `owner.tenant`,
// invisible to the generic purge's top-level-`tenantId` probe — `tenantOf`
// makes goals rows purge (and tenant-index) correctly on account deletion.
const goals = new DurableCollection<GoalRow>(
  'goals',
  (g) => `${g.owner.tenant}::${g.id}`,
  undefined,
  (g) => g.owner.tenant,
);
declareCollection('goals', { // ADR 1169 P2
  owner: 'goals', description: 'A standing goal: objective, state, completion judge and last verdict, continuation and its armed scheduler job, bounds, progress with contributing runs, and the owning tenant, workspace and principal', tenantKey: 'indexed', pii: ['owner.principal', 'objective'], erasure: 'eraser', eraser: 'eraseGoalsForSubject', retention: { kind: 'permanent', reason: 'no delete path in code; deleted by subject erasure or tenant teardown' }, references: [{ field: 'host.armedJobRef', target: 'scheduler:job', onDelete: 'keep' }, { field: 'progress.contributingRunIds', target: 'run', onDelete: 'keep' }, { field: 'owner.workspace', target: 'access-orgs', onDelete: 'keep' }],
});
// CHAN-F19 follow-up C (ADR 0464 §9) — the owner principal and the free-text objective; eraseGoalsForSubject deletes the subject's goals.
declarePiiFields('goals', ['owner.principal', 'objective'], { maskGloballyByFieldName: false });

const nowIso = (): string => new Date().toISOString();

const log = createLogger('goals.service');

/** Bounded CAS retries for judge/binding writes (optimistic concurrency). */
const CAS_ATTEMPTS = 4;

export const GOAL_CONTINUATION_PURPOSE = 'goal-continuation';

/** ADR 0412 P4 — the deterministic continuation-job id for one goal. */
export function continuationJobId(tenant: string, goalId: string): string {
  return `${GOAL_CONTINUATION_JOB_PREFIX}${tenant}:${goalId}:continuation`;
}

/** ADR 0908 D2 — the id prefix only goals mints; the scheduler route refuses it. */
export const GOAL_CONTINUATION_JOB_PREFIX = 'goal:';

/** Best-effort disarm — a terminal/paused goal must leave NO active scheduled
 *  work under a retired identity. Never fails the transition that invoked it. */
async function disarmContinuation(tenant: string, goalId: string, jobRef?: string): Promise<void> {
  try {
    await setJobEnabled(jobRef ?? continuationJobId(tenant, goalId), false);
  } catch (err) {
    log.warn('goal_continuation_disarm_failed', { goalId, error: err instanceof Error ? err.message : String(err) });
  }
}

/** Mandatory-bounds posture (RFC 0097 §E). */
export function requiresBounds(): boolean {
  return process.env.OPENWOP_GOALS_REQUIRE_BOUNDS !== 'false';
}

/** Wire-projected list — every external consumer (routes, agent tool, surface)
 *  sees the strict `goal.schema.json` shape; host-private sidecar state never
 *  leaves the service. */
export async function listGoals(tenant: string, state?: GoalState, opts: { includeFixture?: boolean } = {}): Promise<Goal[]> {
  const rows = await goals.listByPrefix(`${tenant}::`);
  return rows
    .filter((g) => g.owner.tenant === tenant)
    // ADR 0908 D4 — the conformance fixture is the harness's: only an operator
    // credential is shown it (a row seeded into a real tenant before the fix is
    // hidden from every person, the chat tool included).
    .filter((g) => opts.includeFixture === true || !isFixtureGoal(g))
    .filter((g) => (state ? g.state === state : true))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map(toWireGoal);
}

export async function getGoal(tenant: string, id: string, opts: { includeFixture?: boolean } = {}): Promise<Goal | null> {
  const row = await getGoalRow(tenant, id);
  if (!row || (isFixtureGoal(row) && opts.includeFixture !== true)) return null;
  return toWireGoal(row);
}

/** ADR 0908 D4 — the one conformance fixture row (`ensureDemoGoal`). */
export const FIXTURE_GOAL_ID = 'demo-standing-goal';
export function isFixtureGoal(row: Pick<Goal, 'id'>): boolean {
  return row.id === FIXTURE_GOAL_ID;
}

/** ADR 0908 (`GL2CD-9`) — may this principal act on this goal at all? The arm
 *  route asks it FIRST, so its own refusals never reveal a goal the caller
 *  cannot see. */
export async function goalIsMutable(tenant: string, id: string, actingPrincipal: ActingPrincipal): Promise<boolean> {
  return (await mutableRow(tenant, id, actingPrincipal)) !== null;
}

/** A row a mutation may act on: present, not the fixture, and not refused to
 *  this principal. The fixture is never mutated by anyone (ADR 0908 D4). */
async function mutableRow(tenant: string, id: string, actingPrincipal: ActingPrincipal): Promise<GoalRow | null> {
  const row = await getGoalRow(tenant, id);
  if (!row || isFixtureGoal(row) || principalDenied(row, actingPrincipal)) return null;
  return row;
}

/** Internal row read (keeps the host sidecar) — service-private by convention. */
async function getGoalRow(tenant: string, id: string): Promise<GoalRow | null> {
  const g = await goals.get(`${tenant}::${id}`);
  return g && g.owner.tenant === tenant ? g : null;
}

/**
 * ADR 0412 P5 — principal ownership gate for MUTATIONS. A goal created with an
 * `owner.principal` is mutable only by that acting principal; the denial is
 * indistinguishable from absent (uniform 404 — no existence oracle). Reads stay
 * tenant-scoped (workspace visibility); principal-less goals (the demo row, the
 * wildcard conformance bearer) keep the prior tenant-only behavior. Run-scoped
 * surface callers are tenant-trusted (CTI-1) and pass no acting principal.
 */
/** Every spelling of the acting person (ADR 0908 D1 / `GL2WF-10`): routes pass
 *  `callerOwnerSpellings(req)`; a service caller may pass one id. */
export type ActingPrincipal = string | readonly string[] | undefined;

function principalDenied(row: GoalRow, actingPrincipal: ActingPrincipal): boolean {
  const owner = row.owner.principal;
  // An ABSENT acting principal is an internal tenant-trusted caller (a system
  // run with no person; CTI-1). HTTP routes always pass the caller's spellings,
  // and the run surface passes the run's person (ADR 0908 D6), so a supplied
  // set that does not name the owner is the only denial.
  if (typeof owner !== 'string' || owner.length === 0 || actingPrincipal === undefined) return false;
  const spellings = typeof actingPrincipal === 'string' ? [actingPrincipal] : actingPrincipal;
  return !spellings.includes(owner);
}

/** Thrown when create is missing RFC 0058 bounds and `requiresBounds` is on (→ 422). */
export class BoundsRequiredError extends Error {
  constructor() {
    super('A standing goal MUST carry RFC 0058 bounds (maxLoopIterations / runTimeoutMs / maxCostUsd).');
  }
}

/** Thrown when a client tries to write a judge-owned completion verdict (→ 422). */
export class JudgeOnlyStateError extends Error {
  constructor(public readonly state: string) {
    super(`A client MUST NOT set goal state \`${state}\` — completion is the judge's verdict.`);
  }
}

/** ADR 0908 D9 — a create/update the host will not store. `status` is the HTTP
 *  status the route maps it to: 422 for an unadvertised judge or mode, 400 for a
 *  malformed field. */
export class GoalInputError extends Error {
  constructor(message: string, public readonly status: 400 | 422, public readonly field: string) {
    super(message);
  }
}

/** The judges and continuation modes this host ADVERTISES (`discovery.ts`
 *  `agents.goals`) — create accepts nothing else (ADR 0908 D9). */
export const HONOURED_JUDGES: ReadonlySet<string> = new Set(['verifier']);
export const HONOURED_MODES: ReadonlySet<string> = new Set(['schedule', 'manual']);
export const MAX_OBJECTIVE_LENGTH = 2000;
const BOUND_KEYS: ReadonlySet<string> = new Set(['maxLoopIterations', 'runTimeoutMs', 'maxCostUsd']);

export function validateObjective(objective: unknown): string {
  if (typeof objective !== 'string' || objective.trim().length === 0) {
    throw new GoalInputError('Field `objective` is required.', 400, 'objective');
  }
  if (objective.length > MAX_OBJECTIVE_LENGTH) {
    throw new GoalInputError(`Field \`objective\` must be at most ${MAX_OBJECTIVE_LENGTH} characters.`, 400, 'objective');
  }
  return objective;
}

function validateBounds(bounds: GoalBounds | undefined): void {
  if (bounds === undefined) return;
  if (!bounds || typeof bounds !== 'object' || Array.isArray(bounds)) {
    throw new GoalInputError('Field `bounds` must be an object.', 400, 'bounds');
  }
  for (const [k, v] of Object.entries(bounds)) {
    if (!BOUND_KEYS.has(k)) throw new GoalInputError(`Unknown bound \`${k}\` (RFC 0058: maxLoopIterations, runTimeoutMs, maxCostUsd).`, 400, `bounds.${k}`);
    const ok = k === 'maxCostUsd'
      ? typeof v === 'number' && Number.isFinite(v) && v >= 0
      : typeof v === 'number' && Number.isInteger(v) && v > 0;
    if (!ok) throw new GoalInputError(`Bound \`${k}\` must be ${k === 'maxCostUsd' ? 'a non-negative number' : 'a positive integer'}.`, 400, `bounds.${k}`);
  }
}

/**
 * ADR 0908 D9 — one closed-world check for EVERY lane (route, run surface,
 * KickTodo). The bounds-required check runs first, so the conformance leg that
 * posts an unbounded `check: 'host'` goal still sees 422 for the right reason.
 */
export function validateGoalInput(input: CreateGoalInput): void {
  if (requiresBounds() && !hasBounds(input.bounds)) throw new BoundsRequiredError();
  validateObjective(input.objective);
  if (!HONOURED_JUDGES.has(input.completion.check)) {
    throw new GoalInputError(`\`completion.check: "${input.completion.check}"\` is not supported on this host — use \`"verifier"\` with a \`completion.verifierRef\`.`, 422, 'completion.check');
  }
  if (input.completion.check === 'verifier' && !input.completion.verifierRef) {
    throw new GoalInputError('A verifier goal needs `completion.verifierRef` — without one it can never complete.', 400, 'completion.verifierRef');
  }
  if (!HONOURED_MODES.has(input.continuation.mode)) {
    throw new GoalInputError(`\`continuation.mode: "${input.continuation.mode}"\` is not supported on this host — use \`"schedule"\` or \`"manual"\`.`, 422, 'continuation.mode');
  }
  if (input.continuation.armRef !== undefined) {
    throw new GoalInputError('`continuation.armRef` is written by arming, never by the client.', 400, 'continuation.armRef');
  }
  validateBounds(input.bounds);
}

export interface CreateGoalInput {
  objective: string;
  completion: { check: 'verifier' | 'host'; verifierRef?: string };
  continuation: { mode: 'schedule' | 'commitment' | 'heartbeat' | 'manual'; armRef?: string };
  bounds?: GoalBounds;
  owner: { tenant: string; workspace?: string; principal?: string };
}

export async function createGoal(input: CreateGoalInput): Promise<Goal> {
  validateGoalInput(input);
  const goal: Goal = {
    id: `goal:${randomUUID()}`,
    objective: input.objective,
    state: 'active',
    completion: { check: input.completion.check, ...(input.completion.verifierRef ? { verifierRef: input.completion.verifierRef } : {}) },
    continuation: { mode: input.continuation.mode },
    bounds: input.bounds ? { ...input.bounds } : {},
    progress: { iterations: 0, contributingRunIds: [] },
    owner: { tenant: input.owner.tenant, ...(input.owner.workspace ? { workspace: input.owner.workspace } : {}), ...(input.owner.principal ? { principal: input.owner.principal } : {}) },
    createdAt: nowIso(),
  };
  await goals.put(goal);
  return goal;
}

/** Judge-owned terminal states a client may never write directly. */
const JUDGE_OWNED_STATES: ReadonlySet<string> = new Set(['satisfied', 'escalated', 'bound-exceeded']);

/**
 * Generic update. Refuses any client-supplied completion verdict
 * (`goal-completion-judge-only`); a bare `state` that is judge-owned throws.
 * Non-verdict edits (objective, continuation) are accepted.
 */
export async function updateGoal(
  tenant: string,
  id: string,
  body: Record<string, unknown>,
  actingPrincipal?: ActingPrincipal,
): Promise<Goal | null> {
  if (typeof body.state === 'string' && JUDGE_OWNED_STATES.has(body.state)) {
    throw new JudgeOnlyStateError(body.state);
  }
  if (body.objective !== undefined) validateObjective(body.objective);
  // GOALS-1 (grade-gate fix): CAS, not last-write-wins — a client edit racing
  // the judge write must never clobber a just-persisted verdict/sidecar.
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const g = await mutableRow(tenant, id, actingPrincipal);
    if (!g) return null;
    const next: GoalRow = {
      ...g,
      ...(typeof body.objective === 'string' ? { objective: body.objective } : {}),
      updatedAt: nowIso(),
    };
    if (await goals.compareAndSwap(g, next)) return toWireGoal(next);
  }
  throw new ConcurrentGoalUpdateError(id);
}

/** Client-driven lifecycle transitions (NOT completion verdicts). */
export async function transitionGoal(
  tenant: string,
  id: string,
  action: 'pause' | 'resume' | 'abandon',
  actingPrincipal?: ActingPrincipal,
): Promise<Goal | null> {
  // ADR 0412 P4 — pause/resume are REAL arming toggles now (the historical
  // "arming flag is a no-op" comment is retired): they enable/disable the
  // armed continuation job; abandon is the one client terminal (distinct from
  // the judge's `satisfied`/`escalated`) and disarms for good.
  // GOALS-1 (grade-gate fix): CAS, not last-write-wins.
  let g: GoalRow | null = null;
  let next: GoalRow | null = null;
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    g = await mutableRow(tenant, id, actingPrincipal);
    if (!g) return null;
    // ADR 0908 (`GL2CD-1`) — a client transition never overwrites a verdict.
    // Pause/resume act only on an active goal; abandoning a goal that is
    // already terminal is a no-op that returns it unchanged.
    if (g.state !== 'active') {
      if (action === 'abandon') return toWireGoal(g);
      throw new GoalNotActiveError(g.state);
    }
    const state: GoalState = action === 'abandon' ? 'abandoned' : 'active';
    next = { ...g, state, updatedAt: nowIso() };
    if (await goals.compareAndSwap(g, next)) break;
    next = null;
  }
  if (!g || !next) throw new ConcurrentGoalUpdateError(id);
  log.info('goal_transition', { goalId: id, action, from: g.state, to: next.state }); // GOALS-2
  if (g.host?.armedJobRef) {
    if (action === 'pause' || action === 'abandon') await disarmContinuation(tenant, id, g.host.armedJobRef);
    else if (action === 'resume' && g.state === 'active') {
      try {
        await setJobEnabled(g.host.armedJobRef, true);
      } catch (err) {
        log.warn('goal_continuation_rearm_failed', { goalId: id, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  // ADR 0412 P3 — closing event only on a REAL transition into the terminal
  // (a repeated abandon must not re-emit).
  if (next.state === 'abandoned' && g.state === 'active') await emitGoalClosed(tenant, id, 'abandoned');
  return toWireGoal(next);
}

/** Thrown when arming is requested on a goal whose continuation mode is not
 *  `schedule` (→ 409). `manual` needs no job; `commitment`/`heartbeat` are
 *  deliberately un-wired (dropped from the advertisement at P5). */
export class ContinuationModeError extends Error {
  constructor(public readonly mode: string) {
    super(`Continuation mode \`${mode}\` cannot be armed — only \`schedule\` continuation uses the scheduler.`);
  }
}

/** Thrown when a route or run-surface arm would replace a continuation a
 *  feature armed (→ 409; ADR 0908 D2). */
export class FeatureArmedContinuationError extends Error {
  constructor() {
    super('This goal\'s continuation was set up by the feature that created the goal; change it there.');
  }
}

/** Thrown when the scheduler refuses the continuation job (horizon/conflict → 422). */
export class ScheduleRegistrationError extends Error {}

/**
 * ADR 0412 P4 — arm `schedule` continuation: create/upsert the goal's ONE
 * deterministic scheduler job (`goal:<tenant>:<goalId>:continuation`) firing
 * the CONSUMER-supplied checkpoint workflow on the supplied cadence. Goals
 * owns the job lifecycle (arm/pause/resume/disarm-on-terminal); the checkpoint
 * semantics — which workflow, what cadence — belong to the consumer
 * (ADR 0414's daily loop is the first).
 */
export async function armContinuation(
  tenant: string,
  id: string,
  input: {
    workflowId: string;
    cronExpr: string;
    timezone?: string;
    inputs?: Record<string, unknown>;
    /** OPAQUE roster attribution for the continuation job, forwarded verbatim to
     *  `registerJob` (ADR 0442 P2). goals interprets nothing — a caller (e.g.
     *  KickTodo enroll) supplies its agent's `rosterId`/`agentId` so the fired
     *  daily loop shows under that agent's Schedules tab. Never re-resolved, so
     *  a fixed literal is replay/rename-safe. */
    rosterId?: string;
    agentId?: string;
    /** ADR 0908 D2 — the PERSON this continuation acts for, stamped as the job's
     *  `metadata.actingUserId` so the ADR 0815 cascade, the actor-inactive skip
     *  and the scheduler's subject eraser all see it. The route passes the
     *  person behind the credential; KickTodo passes none (its job names the
     *  participant in `inputs.ownerSubject`). */
    actingUserId?: string;
    /** The person behind a continuation armed by a key, or by a run with no actor (a
     *  sub-workflow): carried as the job's narrowing-only `orgScopeSubject` (never a grant; ADR 0879 D7). */
    causedBy?: string;
    /** The person's own personal workspace, when the goal lives there: forwarded to
     *  every fired run as its `personalTenant` (ADR 0627 D3). */
    personalTenant?: string;
  },
  actingPrincipal?: ActingPrincipal,
): Promise<Goal | null> {
  const row = await mutableRow(tenant, id, actingPrincipal);
  if (!row) return null;
  if (row.state !== 'active') throw new GoalNotActiveError(row.state);
  if (row.continuation.mode !== 'schedule') throw new ContinuationModeError(row.continuation.mode);

  const jobId = continuationJobId(tenant, id);
  // ADR 0908 D2 (`GL2CD-8`) — a continuation a FEATURE armed (it seeded per-fire
  // `inputs`) is replaced only by a caller that supplies inputs again (that
  // feature's own re-arm); the route and the run surface never can, so neither
  // can silently drop the inputs the ADR 0815 cascade keys on.
  const prior = await getJob(jobId);
  if (prior && prior.tenantId === tenant && prior.inputs !== undefined && input.inputs === undefined) {
    throw new FeatureArmedContinuationError();
  }
  const res = await registerJob({
    jobId,
    tenantId: tenant,
    cronExpr: input.cronExpr,
    workflowId: input.workflowId,
    enabled: true,
    // Core-shrink Wave 1 (ADR 0820 §7 / G6) — goals has a toggle now, so the
    // daemon resolves it (toggle + plan) at every fire and auto-pauses on a
    // plan lapse, like every other feature-owned job.
    featureId: GOALS_TOGGLE,
    metadata: { goalId: id, purpose: GOAL_CONTINUATION_PURPOSE, ...(input.actingUserId !== undefined ? { actingUserId: input.actingUserId } : {}), ...(input.causedBy !== undefined ? { orgScopeSubject: input.causedBy } : {}), ...(input.personalTenant !== undefined ? { personalTenant: input.personalTenant } : {}) },
    // Per-fire inputs so the continuation workflow's declared variables are
    // seeded on every scheduled tick (not just when a live request supplies
    // them). Without this a `variables[]`-declaring loop runs blind.
    ...(input.inputs !== undefined ? { inputs: input.inputs } : {}),
    ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
    // ADR 0442 P2 — opaque roster attribution (populates both the daemon's
    // `rosterId` run-metadata key and the `{kind:'agent'}` ownerScope, lighting
    // up the agent's Schedules + Activity tabs). Additive; other callers omit it.
    ...(input.rosterId !== undefined ? { rosterId: input.rosterId } : {}),
    ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
  });
  if (!res.ok) throw new ScheduleRegistrationError(res.error.message);

  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const fresh = attempt === 0 ? row : await getGoalRow(tenant, id);
    if (!fresh) return null;
    const next: GoalRow = {
      ...fresh,
      continuation: { ...fresh.continuation, armRef: jobId },
      host: { ...fresh.host, armedJobRef: jobId },
      updatedAt: nowIso(),
    };
    if (await goals.compareAndSwap(fresh, next)) return toWireGoal(next);
  }
  throw new ConcurrentGoalUpdateError(id);
}

/** Thrown when a judge evaluation is requested on a non-active goal with NEW
 *  evidence (same-evidence re-evaluation replays the recorded verdict instead). */
export class GoalNotActiveError extends Error {
  constructor(public readonly state: GoalState) {
    super(`Goal is \`${state}\` — a judge may only evaluate an active goal.`);
  }
}

/** Thrown when `completion.verifierRef` names no registered verifier (→ 409).
 *  Fail-closed: an absent judge never completes a goal. */
export class VerifierUnavailableError extends Error {
  constructor(public readonly ref: string | undefined) {
    super(`No goal verifier is registered for ref \`${ref ?? '<unset>'}\`.`);
  }
}

/** Thrown when the verifier throws or returns a malformed verdict (→ 502).
 *  Fail-closed: a broken judge never completes a goal (typed failure, never
 *  success-with-empty). */
export class VerifierFailedError extends Error {}

/** ADR 0908 D5 — the run named as contributing does not exist in the goal's
 *  tenant (→ 404; a foreign run is indistinguishable from an unknown one). */
export class RunNotFoundError extends Error {
  constructor(public readonly runId: string) {
    super('Run not found.');
  }
}

/** Thrown when a CAS write loses `CAS_ATTEMPTS` races in a row (→ 409). */
export class ConcurrentGoalUpdateError extends Error {
  constructor(id: string) {
    super(`Concurrent updates on goal \`${id}\` — retry the operation.`);
  }
}

/** Thrown when an RFC 0058 bound is crossed (ADR 0412 P2) — the goal has been
 *  transitioned to `bound-exceeded` and the judge was NOT invoked (fail-closed
 *  on spend). */
export class GoalBoundExceededError extends Error {
  constructor(public readonly breach: 'iterations' | 'wallclock' | 'cost') {
    super(`Goal bound exceeded (${breach}) — the goal is now \`bound-exceeded\`.`);
  }
}

/** ADR 0412 P2 — which RFC 0058 bound (if any) `row` has crossed at `atMs`. */
function breachedBound(row: GoalRow, atMs: number): 'iterations' | 'wallclock' | 'cost' | null {
  const b = row.bounds;
  if (typeof b.maxLoopIterations === 'number' && (row.progress?.iterations ?? 0) >= b.maxLoopIterations) {
    return 'iterations';
  }
  if (typeof b.runTimeoutMs === 'number' && atMs - Date.parse(row.createdAt) > b.runTimeoutMs) {
    return 'wallclock';
  }
  if (typeof b.maxCostUsd === 'number' && (row.host?.accumulatedCostUsd ?? 0) > b.maxCostUsd) {
    return 'cost';
  }
  return null;
}

/** Transition an active row to `bound-exceeded` (CAS, best-effort retries). */
async function transitionBoundExceeded(tenant: string, id: string): Promise<void> {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const fresh = await getGoalRow(tenant, id);
    if (!fresh || fresh.state !== 'active') return;
    const next: GoalRow = { ...fresh, state: 'bound-exceeded', updatedAt: nowIso() };
    if (await goals.compareAndSwap(fresh, next)) {
      await emitGoalClosed(tenant, id, 'bound-exceeded'); // ADR 0412 P3
      await disarmContinuation(tenant, id, fresh.host?.armedJobRef); // ADR 0412 P4
      return;
    }
  }
  throw new ConcurrentGoalUpdateError(id);
}

/**
 * ADR 0412 P1/P2 — bind a contributing run to a goal (dedup append, CAS), and
 * accumulate its reported spend against `bounds.maxCostUsd` (the cost-
 * accounting answer to ADR 0412 OQ2: cost attaches to the contributing run at
 * bind time; re-binding the same run never double-counts). Crossing the cost
 * bound transitions an active goal to `bound-exceeded` in the same CAS write.
 * Returns the wire goal, or null when the goal is not visible to `tenant`.
 */
export async function bindContributingRun(
  tenant: string,
  id: string,
  runId: string,
  costUsd?: number,
  actingPrincipal?: ActingPrincipal,
): Promise<Goal | null> {
  const visible = await mutableRow(tenant, id, actingPrincipal);
  if (!visible) return null;
  // `GL2CD-11` — a run already counted stays idempotent even after retention
  // deleted it: the duplicate check precedes the lookup.
  if ((visible.progress?.contributingRunIds ?? []).includes(runId)) return toWireGoal(visible);
  // ADR 0908 D5 — a contributing run is a run of THIS goal's tenant (an unknown
  // id and a foreign one are the same not-found), and the cost counted is never
  // below what the host stamped on it (ADR 0476). A run still in flight has no
  // stamp yet, so only the asserted cost counts for it (OQ-3).
  const run = await hostExtStorage().getRun(runId);
  if (!run || run.tenantId !== tenant) throw new RunNotFoundError(runId);
  const stamped = typeof run.metadata?.costUsd === 'number' && Number.isFinite(run.metadata.costUsd) ? run.metadata.costUsd : 0;
  const counted = Math.max(stamped, costUsd ?? 0);
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const row = await mutableRow(tenant, id, actingPrincipal);
    if (!row) return null;
    const ids = row.progress?.contributingRunIds ?? [];
    if (ids.includes(runId)) return toWireGoal(row); // idempotent: cost counted once
    const accumulated = (row.host?.accumulatedCostUsd ?? 0) + counted;
    const costExceeded =
      row.state === 'active' && typeof row.bounds.maxCostUsd === 'number' && accumulated > row.bounds.maxCostUsd;
    const next: GoalRow = {
      ...row,
      state: costExceeded ? 'bound-exceeded' : row.state,
      progress: { iterations: row.progress?.iterations ?? 0, contributingRunIds: [...ids, runId] },
      ...(counted > 0 || costUsd !== undefined ? { host: { ...row.host, accumulatedCostUsd: accumulated } } : {}),
      updatedAt: nowIso(),
    };
    if (await goals.compareAndSwap(row, next)) {
      // ADR 0412 P3/P4 — a bind-time cost flip is a real closure: announce + disarm.
      if (costExceeded) {
        await emitGoalClosed(tenant, id, 'bound-exceeded');
        await disarmContinuation(tenant, id, row.host?.armedJobRef);
      }
      return toWireGoal(next);
    }
  }
  throw new ConcurrentGoalUpdateError(id);
}

export interface EvaluateGoalResult {
  goal: Goal;
  verdict: GoalVerdict;
  /** True when the recorded verdict for the SAME evidence snapshot was returned
   *  without re-invoking the verifier (replay never recomputes — ADR 0412 P3
   *  invariant, enforced from P1). */
  replayed: boolean;
}

/**
 * ADR 0412 P1 — the judge-write path. Resolves the goal's registered verifier,
 * judges the OPAQUE immutable evidence snapshot, persists `lastVerdict` (CAS),
 * and transitions `active → satisfied|escalated` per the verdict. The stored
 * row records the evidence ref+hash (host-private sidecar) as the idempotency/
 * replay key.
 *
 * (ADR 0412 correction note: the orphaned last-write-wins `putGoal` was NOT
 * reused as planned — a judge write racing a client update needs CAS; this
 * function replaces it.)
 */
export async function evaluateGoal(
  tenant: string,
  id: string,
  evidence: GoalEvidence,
  actingPrincipal?: ActingPrincipal,
): Promise<EvaluateGoalResult | null> {
  // Denial precedes the replay short-circuit: a foreign principal must not
  // read the recorded verdict either. The fixture is never judged (D4).
  const row = await mutableRow(tenant, id, actingPrincipal);
  if (!row) return null;

  // Same-evidence re-evaluation (retry/replay) → recorded verdict, no re-judging.
  const recorded = row.completion.lastVerdict;
  if (recorded && row.host?.lastEvidence?.snapshotHash === evidence.snapshotHash) {
    return { goal: toWireGoal(row), verdict: recorded, replayed: true };
  }
  if (row.state !== 'active') throw new GoalNotActiveError(row.state);

  // ADR 0412 P2 — pre-judge bound check (fail-closed on spend): a goal past an
  // RFC 0058 bound transitions to `bound-exceeded` WITHOUT invoking the judge.
  const breach = breachedBound(row, Date.now());
  if (breach) {
    await transitionBoundExceeded(tenant, id);
    throw new GoalBoundExceededError(breach);
  }

  const ref = row.completion.verifierRef;
  const verifier = ref ? resolveGoalVerifier(ref) : undefined;
  if (!verifier) throw new VerifierUnavailableError(ref);

  let raw: Awaited<ReturnType<typeof verifier>>;
  try {
    raw = await verifier({ goal: toWireGoal(row), evidence });
  } catch (err) {
    throw new VerifierFailedError(
      `Goal verifier \`${ref}\` failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (
    typeof raw?.satisfied !== 'boolean' ||
    typeof raw.confidence !== 'number' ||
    !Number.isFinite(raw.confidence) ||
    typeof raw.runId !== 'string' ||
    raw.runId.length === 0
  ) {
    throw new VerifierFailedError(`Goal verifier \`${ref}\` returned a malformed verdict.`);
  }
  const verdict: GoalVerdict = { satisfied: raw.satisfied, confidence: raw.confidence, runId: raw.runId };

  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const fresh = attempt === 0 ? row : await getGoalRow(tenant, id);
    if (!fresh) return null;
    if (fresh.state !== 'active') throw new GoalNotActiveError(fresh.state);
    // ADR 0412 P2 — each non-replayed evaluation is one continuation iteration.
    // Exact-bound termination: an unsatisfied, non-escalated verdict that LANDS
    // on `maxLoopIterations` flips to `bound-exceeded` (the loop may not
    // continue); a satisfied verdict on the final allowed iteration still wins.
    const iterations = (fresh.progress?.iterations ?? 0) + 1;
    let nextState: GoalState = raw.satisfied ? 'satisfied' : raw.escalate === true ? 'escalated' : 'active';
    if (
      nextState === 'active' &&
      typeof fresh.bounds.maxLoopIterations === 'number' &&
      iterations >= fresh.bounds.maxLoopIterations
    ) {
      nextState = 'bound-exceeded';
    }
    const next: GoalRow = {
      ...fresh,
      state: nextState,
      completion: { ...fresh.completion, lastVerdict: verdict },
      progress: { iterations, contributingRunIds: fresh.progress?.contributingRunIds ?? [] },
      host: { ...fresh.host, lastEvidence: { ...evidence, at: nowIso() } },
      updatedAt: nowIso(),
    };
    if (await goals.compareAndSwap(fresh, next)) {
      // GOALS-2 (grade-gate fix) — structured, content-free verdict log for
      // prod debuggability (ids + verdict only; no objective/evidence bodies).
      log.info('goal_evaluated', { goalId: id, satisfied: verdict.satisfied, state: nextState, iterations });
      // ADR 0412 P3 — content-free lifecycle events, ONLY on the non-replayed
      // judge write (a replayed evaluation returns above and never re-emits).
      await emitGoalEvaluated(tenant, id, verdict, iterations);
      if (nextState !== 'active') {
        await emitGoalClosed(tenant, id, nextState);
        await disarmContinuation(tenant, id, fresh.host?.armedJobRef); // ADR 0412 P4
      }
      return { goal: toWireGoal(next), verdict, replayed: false };
    }
  }
  throw new ConcurrentGoalUpdateError(id);
}

/** Idempotently ensure a canonical demo active goal exists for `tenant`, so the
 *  `goal-standing-continuation` state-guard leg (soft-skips on empty list) is
 *  non-vacuous for whatever tenant the driver authenticates as. */
export async function ensureDemoGoal(tenant: string): Promise<void> {
  // ADR 0908 D4 — only an operator credential reaches this (the route checks).
  // Re-seeded when no longer `active`: a fixture flipped terminal would leave
  // `?state=active` empty and the judge-only leg vacuous. No wall-clock bound,
  // for the same reason; and nothing may mutate it (`mutableRow`).
  const existing = await getGoalRow(tenant, FIXTURE_GOAL_ID);
  if (existing?.state === 'active') return;
  await goals.put({
    id: FIXTURE_GOAL_ID,
    objective: 'Keep the weekly digest under 5 bullets',
    state: 'active',
    completion: { check: 'verifier' },
    continuation: { mode: 'schedule' },
    bounds: { maxLoopIterations: 10 },
    progress: { iterations: 0, contributingRunIds: [] },
    owner: { tenant },
    createdAt: nowIso(),
  });
}

/**
 * ADR 0908 D8 — the fire-time bound gate for a goal's continuation job. The job
 * is recognised by its server-owned id (`continuationJobId`; the scheduler route
 * refuses a `goal:` id from any other door), never by client metadata. Refuses
 * a missing or non-active goal; a goal past an RFC 0058 bound is closed through
 * the judge's own path (`transitionBoundExceeded`: `bound-exceeded` + disarm +
 * `host.goals.closed`). Iterations advance only at an evaluation, so for a goal
 * nobody judges this enforces the wall-clock and cost bounds.
 */
export function ownsGoalContinuationJob(job: ScheduledJob): boolean {
  const goalId = job.metadata?.goalId;
  return typeof goalId === 'string' && job.jobId === continuationJobId(job.tenantId, goalId);
}

export async function goalContinuationFireGate(job: ScheduledJob, now: number = Date.now()): Promise<ScheduleSkipReason | null> {
  const goalId = job.metadata?.goalId;
  if (typeof goalId !== 'string') return 'goal-closed';
  // Core-shrink Wave 1 — a continuation armed before `featureId` was stamped
  // carries none, so the daemon's owning-feature gate skips it. Ask the same
  // question here (toggle + plan, fail-closed). A stamped job was already asked.
  if (!job.featureId) {
    const access = await resolveOne(GOALS_TOGGLE, { tenantId: job.tenantId });
    if (access?.blockedBy === 'plan') return 'plan-lapsed';
    if (access?.enabled !== true) return 'feature-disabled';
  }
  const row = await getGoalRow(job.tenantId, goalId);
  if (!row || isFixtureGoal(row) || row.state !== 'active') {
    // `GL2CD-7` — a job that outlived its goal (a failed best-effort disarm, an
    // old armed fixture) is disarmed here too, so it stops recording a skip on
    // every slot.
    await disarmContinuation(job.tenantId, goalId, job.jobId);
    return 'goal-closed';
  }
  if (breachedBound(row, now)) {
    await transitionBoundExceeded(job.tenantId, goalId);
    return 'goal-closed';
  }
  return null;
}

/**
 * ADR 0908 D7 — a person's goals go with them on a DSAR: every goal in the
 * tenant they own (any key form of the subject) is disarmed and deleted.
 */
export async function eraseGoalsForSubject(tenantId: string, subjectKey: string): Promise<{ rowsTouched: number }> {
  if (!tenantId || !subjectKey) return { rowsTouched: 0 };
  const { forms } = subjectKeyForms(subjectKey);
  let rowsTouched = 0;
  for (const row of await goals.listByPrefix(`${tenantId}::`)) {
    if (row.owner.tenant !== tenantId || typeof row.owner.principal !== 'string' || !forms.has(row.owner.principal)) continue;
    await disarmContinuation(tenantId, row.id, row.host?.armedJobRef);
    if (await goals.delete(`${tenantId}::${row.id}`)) rowsTouched += 1;
  }
  return { rowsTouched };
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseGoalsForSubject`, matched the
 * SAME way (`subjectKeyForms` against `owner.principal`, the tenant's prefix):
 * `goals`, each the wire goal (objective, state, completion, continuation,
 * bounds, progress, owner, times). The host-private sidecar (armed job ref,
 * judge bookkeeping) is left out, as `toWireGoal` does. Read only.
 */
export async function exportGoalsForSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const out = (await goals.listByPrefix(`${tenantId}::`))
    .filter((row) => row.owner.tenant === tenantId && typeof row.owner.principal === 'string' && forms.has(row.owner.principal))
    .map((row) => toWireGoal(row));
  return out.length ? { goals: out } : {};
}

export const __test = { collection: goals };

/** ADR 1227 P5 (ADR 0820 §7) — the workspace's goals, read only, for the portability door. */
export async function exportGoalsData(tenantId: string): Promise<FeatureDataSections> {
  return { goals: (await goals.listForTenantIndexed(tenantId)).filter((g) => g.owner.tenant === tenantId) };
}
