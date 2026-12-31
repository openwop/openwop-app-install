/**
 * ADR 0908 D8 — fire-time gates a feature registers for the jobs it owns, in the
 * shape of `scheduledJobReadGates.ts`. The host owns the registry and imports no
 * feature; `fireJob` consults the gate that `owns` a job right after the
 * actor-inactive check and BEFORE the agent verdict, the budget and the run, so
 * a refused slot files no approval, spends no budget and mints nothing.
 *
 * A gate answers the skip reason to record, or `null` to let the fire proceed.
 * It may close the thing it guards (goals closes a goal past its bound) but must
 * never throw a fire into an error: a throwing gate is treated as a refusal.
 */
import { createLogger } from '../observability/logger.js';
import type { ScheduledJob, ScheduleSkipReason } from './schedulingService.js';

const log = createLogger('host.scheduledJobFireGates');

export interface ScheduledJobFireGate {
  /** Does this gate own `job`? Match on a server-owned marker, never on
   *  client-writable metadata alone. */
  owns: (job: ScheduledJob) => boolean;
  gate: (job: ScheduledJob, now: number) => Promise<ScheduleSkipReason | null>;
  /** The skip recorded when `gate` throws (an error reason, not a verdict). */
  refusal: ScheduleSkipReason;
  /** A job-id prefix only the feature mints (ADR 0908 D2). The generic scheduler
   *  route refuses an explicit id under it, and treats a job under it as
   *  feature-managed: no retarget, no re-enable, no metadata rewrite. */
  reservedJobIdPrefix?: string;
  /** ADR 0985 D3 — who manages a reserved job, for the scheduler route's 409s
   *  (`details.managedBy` + the message). Absent ⇒ the generic wording. */
  managedBy?: { id: string; message: string };
  /** ADR 0985 D2 — the cadence floor for jobs this gate owns, asked by the
   *  scheduler route before it applies a `cronExpr`/`timezone` edit. Returns a
   *  message to refuse with, or `null` to accept. The fire gate stays the backstop. */
  cadenceRefusal?: (cronExpr: string, timezone: string | undefined, now: number) => string | null;
  /** A person paused this job through the scheduler route (the one change that
   *  route allows on a reserved job). For a feature whose own row also says
   *  whether it is running, so the two agree. */
  onPaused?: (job: ScheduledJob) => Promise<void>;
  /** ADR 0908 D2 — a job that names only the person who CAUSED it
   *  pauses when they leave and skips while they are deactivated, like a job that acts
   *  as them. A feature that asks about that person in its own `gate` leaves this out. */
  pausesWithCauser?: true;
}

const gates = new Map<string, ScheduledJobFireGate>();

export function registerScheduledJobFireGate(name: string, gate: ScheduledJobFireGate): void {
  gates.set(name, gate);
}

/** Is `jobId` under a prefix a feature reserved (ADR 0908 D2)? */
export function isFeatureReservedJobId(jobId: string): boolean {
  for (const g of gates.values()) {
    if (g.reservedJobIdPrefix && jobId.startsWith(g.reservedJobIdPrefix)) return true;
  }
  return false;
}

/**
 * ADR 0787 D3 — a job a FEATURE built for one workflow. Its `configurable`
 * (e.g. a platform credential ref), seeded `inputs`, owning `featureId` or
 * feature marker were stamped server-side for THAT workflow; retargeting it would
 * hand them to a workflow the patcher chose. Change such a job through its
 * feature.
 */
export function isFeatureConfigured(job: ScheduledJob): boolean {
  const m = job.metadata ?? {};
  return job.configurable !== undefined || job.inputs !== undefined || job.featureId !== undefined
    || m.assistantLoop !== undefined || m.purpose !== undefined || m.tool !== undefined
    || isFeatureReservedJobId(job.jobId);
}

/**
 * Ids a service derives for jobs whose owner still manages them on the generic
 * scheduler route (an assistant loop, an imported or a personal schedule). The route
 * will not CREATE a job under a caller-chosen id of this shape; edits to one that
 * exists are unchanged, which is what `reservedJobIdPrefix` above would forbid.
 */
const derivedIds = new Map<string, (jobId: string) => boolean>();

export function registerDerivedScheduledJobIds(name: string, matches: (jobId: string) => boolean): void {
  derivedIds.set(name, matches);
}

/** Is `jobId` of a shape only a host service or feature derives? */
export function isDerivedScheduledJobId(jobId: string): boolean {
  for (const matches of derivedIds.values()) if (matches(jobId)) return true;
  return false;
}

/** The owner of a reserved job id (ADR 0985 D3), or `null` when no gate reserved it. */
export function reservedJobOwner(jobId: string): { id: string; message: string } | null {
  for (const [name, g] of gates) {
    if (g.reservedJobIdPrefix && jobId.startsWith(g.reservedJobIdPrefix)) {
      return g.managedBy ?? { id: name, message: 'This schedule is managed by its feature; change it there.' };
    }
  }
  return null;
}

/** ADR 0985 D2 — would the gate that owns `job` refuse this cadence? A message, or
 *  `null` (no gate owns it, or the owner has no floor, or the cadence is fine). */
export function scheduledJobCadenceRefusal(job: ScheduledJob, cronExpr: string, timezone: string | undefined, now: number): string | null {
  for (const g of gates.values()) {
    if (!g.owns(job) || !g.cadenceRefusal) continue;
    return g.cadenceRefusal(cronExpr, timezone, now);
  }
  return null;
}

/** Tell the feature that owns `job` a person paused it. The job is already off,
 *  so a failure here is logged and never undoes or fails the pause. */
export async function scheduledJobPaused(job: ScheduledJob): Promise<void> {
  for (const g of gates.values()) {
    if (!g.onPaused || !g.owns(job)) continue;
    try {
      await g.onPaused(job);
    } catch (err) {
      log.warn('schedule_pause_notify_failed', { jobId: job.jobId, tenantId: job.tenantId, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

/** Does the feature that owns `job` pause it with the person who caused it (ADR 0908 D2)? */
export function pausesWithCauser(job: ScheduledJob): boolean {
  for (const g of gates.values()) if (g.pausesWithCauser && g.owns(job)) return true;
  return false;
}

/** The skip reason a registered gate answers for `job`, or `null` to fire. */
export async function scheduledJobFireRefusal(job: ScheduledJob, now: number): Promise<ScheduleSkipReason | null> {
  for (const g of gates.values()) {
    if (!g.owns(job)) continue;
    try {
      return await g.gate(job, now);
    } catch (err) {
      // `GL2CD-4` — a gate that could not decide refuses this slot (fail closed)
      // under its own error reason, never the "closed" verdict it did not reach.
      log.warn('schedule_fire_gate_failed', { jobId: job.jobId, tenantId: job.tenantId, error: err instanceof Error ? err.message : String(err) });
      return g.refusal;
    }
  }
  return null;
}
