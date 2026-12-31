/**
 * ADR 1246 D5 — scheduled launch: one one-shot job per campaign on the ONE
 * scheduler (`registerJob` + the daemon), never a second timer or a run that waits.
 *
 * - The job starts the same launch chain Go Live starts (`LAUNCH_CHAIN_ID`), as
 *   the person who scheduled it, tagged with the campaign by the one tag writer.
 * - Nothing is decided when it is scheduled. The fire gate decides when it is
 *   due, before any run, budget or approval: the toggles, the campaign (still
 *   there, not closed, not live already, no launch run going), the launch plan
 *   (`launchPlan`, the same check Go Live makes) and the person's write on the
 *   campaign's org. The run's own first node checks the plan again, and turning
 *   ads on still goes through the spend gate and the autonomy policy.
 * - The job id is under a prefix only this feature mints (ADR 0908 D2), so the
 *   generic scheduler routes cannot retarget or rewrite it. Scheduling again
 *   replaces the time; cancelling deletes the job; Go Live cancels it.
 * - The job IS the launch time. The campaign row holds no copy (see the ADR's
 *   D5 correction note), so the two can never disagree.
 */
import { deleteJob, getJob, registerJob, MAX_FUTURE_HORIZON_MS, ONE_SHOT_CRON, type ScheduledJob, type ScheduleSkipReason } from '../../host/schedulingService.js';
import { assertRunOrgScope } from '../../host/accessControlService.js';
import { getChainBackedWorkflow } from '../../host/chainBackedWorkflows.js';
import { OpenwopError } from '../../types.js';
import { getCampaign } from '../campaign-orchestration/campaignService.js';
import { CAMPAIGN_RUN_TAG_KEY, stampCampaignRun } from '../campaign-orchestration/campaignRunTag.js';
import { stopOf, type MarketingCampaign } from '../campaign-orchestration/types.js';
import { AUTOPILOT_TOGGLE, LAUNCH_CHAIN_ID } from './ids.js';

export const LAUNCH_JOB_PREFIX = 'campaign-launch:';
export const LAUNCH_JOB_PURPOSE = 'campaign-autopilot.scheduled-launch';
/** The earliest a launch may be scheduled: a minute ahead (the daemon polls every 30 s). */
export const MIN_LAUNCH_LEAD_MS = 60_000;

export function launchJobId(tenantId: string, campaignId: string): string {
  return `${LAUNCH_JOB_PREFIX}${tenantId}:${campaignId}`;
}

/** What the Launch step shows about a scheduled launch. */
export interface ScheduledLaunch {
  /** When it fires (pending) or was due (fired / skipped). ISO. */
  launchAt: string;
  scheduledBy: string;
  /** `pending`: not due yet. `started`: the launch run started. `skipped`: it was
   *  due and did not start (`skipReason` says why). */
  state: 'pending' | 'started' | 'skipped';
  runId?: string;
  skipReason?: ScheduleSkipReason;
}

export function ownsLaunchJob(job: ScheduledJob): boolean {
  const md = job.metadata ?? {};
  return md.purpose === LAUNCH_JOB_PURPOSE && typeof md.campaignId === 'string'
    && job.jobId === launchJobId(job.tenantId, md.campaignId);
}

/** The campaign's scheduled launch, or null when none was set (or it was cancelled). */
export async function readScheduledLaunch(tenantId: string, campaignId: string): Promise<ScheduledLaunch | null> {
  const job = await getJob(launchJobId(tenantId, campaignId));
  if (!job || job.tenantId !== tenantId || !ownsLaunchJob(job)) return null;
  const md = job.metadata ?? {};
  const dueAt = typeof md.launchAt === 'string' ? md.launchAt : (job.nextFireAt !== undefined ? new Date(job.nextFireAt).toISOString() : null);
  if (!dueAt) return null;
  const scheduledBy = typeof md.orgScopeSubject === 'string' ? md.orgScopeSubject : '';
  if (job.nextFireAt !== undefined) return { launchAt: dueAt, scheduledBy, state: 'pending' };
  // Spent. A skip recorded after the last run is what happened to this slot.
  const skippedLast = job.lastSkipReason !== undefined && job.lastSkipReason !== 'no-next-fire'
    && (!job.lastRunAt || (job.lastSkippedAt !== undefined && job.lastSkippedAt >= job.lastRunAt));
  if (skippedLast) return { launchAt: dueAt, scheduledBy, state: 'skipped', skipReason: job.lastSkipReason! };
  return { launchAt: dueAt, scheduledBy, state: 'started', ...(job.lastRunId ? { runId: job.lastRunId } : {}) };
}

/** A campaign that can never be launched (closed) or needs no launch (live). */
export function closedReason(campaign: MarketingCampaign): string | null {
  const closed = stopOf(campaign) ?? campaign.status;
  if (closed === 'completed' || closed === 'archived' || closed === 'paused') return 'campaign_closed';
  if (campaign.status === 'active') return 'campaign_live';
  return null;
}

/**
 * Set (or move) the campaign's launch time. The caller has already checked
 * `workspace:write` on the campaign (the route's `loadCampaignScoped`).
 */
export async function scheduleLaunch(
  input: { tenantId: string; campaign: MarketingCampaign; actingUserId: string; launchAt: string; personalTenant?: string },
  now: number = Date.now(),
): Promise<ScheduledLaunch> {
  const { tenantId, campaign, actingUserId } = input;
  if (!campaign.briefId) throw new OpenwopError('validation_error', 'This campaign has no brief.', 422, { reason: 'brief_missing' });
  const closed = closedReason(campaign);
  if (closed === 'campaign_live') throw new OpenwopError('conflict', 'This campaign is live already.', 409, { reason: 'campaign_live' });
  if (closed) throw new OpenwopError('conflict', 'This campaign is closed.', 409, { reason: 'campaign_closed', status: stopOf(campaign) ?? campaign.status });
  const at = Date.parse(input.launchAt);
  if (!Number.isFinite(at) || !/^\d{4}-\d{2}-\d{2}T/.test(input.launchAt)) {
    throw new OpenwopError('validation_error', 'Give the launch time as an ISO date and time.', 400, { field: 'launchAt', reason: 'launch_at_invalid' });
  }
  if (at < now + MIN_LAUNCH_LEAD_MS) {
    throw new OpenwopError('validation_error', 'Pick a launch time at least a minute from now.', 400, { field: 'launchAt', reason: 'launch_at_past' });
  }
  if (at - now > MAX_FUTURE_HORIZON_MS) {
    throw new OpenwopError('validation_error', 'That launch time is too far ahead.', 400, { field: 'launchAt', reason: 'launch_at_too_far' });
  }
  const launchAt = new Date(at).toISOString();
  const jobId = launchJobId(tenantId, campaign.id);
  // A spent job is replaced, not re-armed in place: the scheduler keeps a spent
  // one-shot for a slot at or before its fire time (ADR 0787 D6).
  const prior = await getJob(jobId);
  if (prior && prior.tenantId === tenantId && prior.nextFireAt === undefined) await deleteJob(jobId);
  const res = await registerJob({
    jobId,
    tenantId,
    cronExpr: ONE_SHOT_CRON,
    firstFireAtMs: at,
    workflowId: LAUNCH_CHAIN_ID,
    enabled: true,
    featureId: AUTOPILOT_TOGGLE,
    metadata: {
      purpose: LAUNCH_JOB_PURPOSE,
      campaignId: campaign.id,
      orgId: campaign.orgId,
      launchAt,
      // The run acts for the person who scheduled it, as a Go Live click would.
      actingUserId,
      orgScopeSubject: actingUserId,
      ...(input.personalTenant ? { personalTenant: input.personalTenant } : {}),
      // The one tag writer. No inputs: every launch node reads the campaign from it.
      [CAMPAIGN_RUN_TAG_KEY]: stampCampaignRun(campaign, { role: 'stage' }),
    },
    inputs: {},
  }, now);
  if (!res.ok) {
    throw new OpenwopError('validation_error', `The launch time was refused: ${res.error.message}`, 400, { field: 'launchAt', reason: 'launch_schedule_refused', code: res.error.code });
  }
  return { launchAt, scheduledBy: actingUserId, state: 'pending' };
}

/** Remove the campaign's scheduled launch. True when there was one to remove. */
export async function cancelScheduledLaunch(tenantId: string, campaignId: string): Promise<boolean> {
  const jobId = launchJobId(tenantId, campaignId);
  const job = await getJob(jobId);
  if (!job || job.tenantId !== tenantId || !ownsLaunchJob(job)) return false;
  return deleteJob(jobId);
}

/** Hooks the gate reads that the feature wires at boot (the launch plan and the live-run check need deps). */
export interface LaunchFireChecks {
  planReady: (tenantId: string, campaign: MarketingCampaign, actingUserId: string) => Promise<boolean>;
  hasLiveLaunchRun: (tenantId: string, campaignId: string) => Promise<boolean>;
}
let fireChecks: LaunchFireChecks | null = null;
export function setLaunchFireChecks(checks: LaunchFireChecks): void { fireChecks = checks; }

/**
 * The fire gate: answers why the due launch must not start, or null to start it.
 * Every check is the one Go Live makes, asked now rather than when it was set.
 */
export async function launchFireGate(job: ScheduledJob): Promise<ScheduleSkipReason | null> {
  if (!fireChecks) return 'dispatch-error';
  const { resolveOne } = await import('../../host/featureToggles/service.js');
  const actor = typeof job.metadata?.orgScopeSubject === 'string' ? job.metadata.orgScopeSubject : '';
  for (const id of ['campaign-orchestration', AUTOPILOT_TOGGLE]) {
    const t = await resolveOne(id, { tenantId: job.tenantId, ...(actor ? { userId: actor } : {}) });
    if (!t?.enabled) return t?.blockedBy === 'plan' ? 'plan-lapsed' : 'feature-disabled';
  }
  const campaignId = String(job.metadata?.campaignId ?? '');
  const campaign = await getCampaign(job.tenantId, campaignId);
  if (!campaign || campaign.orgId !== job.metadata?.orgId) return 'launch-not-ready';
  if (closedReason(campaign)) return 'launch-not-ready';
  // The person it acts as must still be able to launch THIS campaign.
  if (!actor) return 'client-access-lost';
  try {
    await assertRunOrgScope(job.tenantId, actor, campaign.orgId, 'workspace:write', { cause: true });
  } catch {
    return 'client-access-lost';
  }
  if (await fireChecks.hasLiveLaunchRun(job.tenantId, campaign.id)) return 'launch-not-ready';
  if (!(await fireChecks.planReady(job.tenantId, campaign, actor))) return 'launch-not-ready';
  if (!getChainBackedWorkflow(LAUNCH_CHAIN_ID)) return 'workflow-unresolved';
  return null;
}
