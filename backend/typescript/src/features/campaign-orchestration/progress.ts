/**
 * ADR 1154 D1/D2 — a campaign's place on the guided path, as a READ.
 *
 * Brief → Plan → Create → Review → Launch → Measure. Nothing here is stored and
 * nothing here moves a campaign: the step is folded from records the existing
 * chains, gates and people already write. There is no stage field, no
 * transition table and no driver. `CampaignStatus` stays the stored field; this
 * module never writes it.
 *
 * Two layers:
 *
 * - `foldProgress` is PURE. It takes the campaign row, its brief row and the
 *   number of reviews waiting, and returns the six steps and the current one.
 *   The home list uses exactly this (point reads on campaign and brief rows and
 *   one approvals query), so a campaign's step on the home and in its workspace
 *   can never disagree.
 * - `readCampaignProgress` adds DETAIL to the same fold for one campaign: the
 *   preflight, plan links, open review windows, the run count and which channel
 *   runs ended before approval. Detail never
 *   changes a step's state or the current step.
 *
 * A section that could not be read is `unknown`; one whose feature is off is
 * `unavailable`. Neither is ever shown as not started or as done (the ADR 0570
 * D3 read-back rule, as `readCampaignLinks` applies it).
 *
 * @see docs/adr/1154-campaign-studio-guided-flow.md
 */

import { isTerminalRunStatus } from '@openwop/openwop';
import { createLogger } from '../../observability/logger.js';
import { hostExtStorage } from '../../host/hostExtPersistence.js';
import { listOpenVetoes } from '../../host/autonomyPolicy/index.js';
import { validateBrief } from '../campaign-brief/briefService.js';
import type { CampaignBrief, CampaignChannel } from '../campaign-brief/types.js';
import { listPlansForCampaign } from '../campaign-studio/planLinks.js';
import { setupOf } from './agentTools.js';
import { listCampaignRuns } from './campaignRunTag.js';
import { runPreflight, type PreflightResult } from './preflight.js';
import { isRejectionError, withRejectedChannels } from './channelRejection.js';
import { launchEstimate, type LaunchEstimate } from './launchEstimate.js';
import type { ChannelOutcomeState, MarketingCampaign } from './types.js';

const log = createLogger('campaign-orchestration.progress');

export const CAMPAIGN_STEPS = ['brief', 'plan', 'create', 'review', 'launch', 'measure'] as const;
export type CampaignStep = (typeof CAMPAIGN_STEPS)[number];

/**
 * - `not-started`: nothing recorded for this step yet.
 * - `in-progress`: started, and the next move is the user's or a run's.
 * - `needs-you`: a person's decision is waiting.
 * - `done`: everything this step asks for is recorded.
 * - `unknown`: the records cannot say (a read failed, or the work predates the
 *   record). Never treated as done.
 */
export const STEP_STATES = ['not-started', 'in-progress', 'needs-you', 'done', 'unknown'] as const;
export type StepState = (typeof STEP_STATES)[number];

/** What the user should do next. Machine codes; the screen owns the words. */
export const NEXT_ACTIONS = [
  'write-brief', 'complete-brief', 'approve-message', 'confirm-brief',
  'set-goal', 'make-plan',
  'draft-channels', 'redo-rejected', 'redraft-out-of-date',
  'review-waiting',
  'launch', 'resume',
  'view-results',
] as const;
export type NextAction = (typeof NEXT_ACTIONS)[number];

/**
 * ADR 1246 D6 — why a step is where it is, as a machine code; the screen owns
 * the words (`t()`). Every step that is not `done` carries exactly one. It is
 * part of the PURE fold, so the home list and the campaign overview read the
 * same code for the same records and cannot disagree.
 *
 * The launch checks are detail (`readCampaignProgress`), not fold inputs, so
 * the launch reason says only whether every earlier step is done; the number of
 * failing checks comes from `detail.preflight` (ADR 1246 D6 correction).
 */
export const REASON_CODES = [
  'brief_unreadable', 'brief_missing', 'brief_message_waiting', 'brief_incomplete', 'brief_message_missing', 'brief_not_confirmed',
  'plan_goal_missing', 'plan_plan_missing',
  'create_unreadable', 'create_no_channels', 'create_not_started', 'create_waiting_review', 'create_rejected', 'create_out_of_date', 'create_drafting',
  'review_unreadable', 'review_waiting', 'review_drafts_pending',
  'launch_ready', 'launch_earlier_steps',
  'measure_live', 'measure_paused', 'measure_not_live',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export type ChannelProgressState = ChannelOutcomeState | 'not-started';

export interface StepProgress {
  step: CampaignStep;
  state: StepState;
  /** ADR 1246 D6 — why the step is not done. Absent exactly when `state` is `done`. */
  reason?: ReasonCode;
  /** Machine codes naming what the step still lacks (brief fields, setup slots, `goal`, `plan`). */
  missing?: string[];
  /** Brief: setup slots (`brand`, `persona`, `kb`) that improve the drafts but never hold the step open. */
  recommended?: string[];
  /** Create: one entry per enabled channel, in the campaign's order. */
  channels?: Array<{ channel: CampaignChannel; state: ChannelProgressState; runId?: string; at?: string;
    /** CMP-06 (ADR 1274 D3) — made from a core message the brief no longer holds. */
    outOfDate?: true }>;
  /** Review: how many decisions are waiting on a person (as far as this caller may see). */
  waiting?: number;
}

export interface CampaignProgress {
  campaignId: string;
  status: MarketingCampaign['status'];
  steps: StepProgress[];
  /** The first step that is not done. `measure` once everything before it is. */
  current: CampaignStep;
  next: NextAction;
}

/** Inputs of the pure fold. `brief` is `null` when the campaign has none (or it
 *  belongs to another client), and `'unknown'` when it could not be read.
 *  `waiting` is `'unknown'` when the approvals read failed. */
export interface ProgressInputs {
  campaign: MarketingCampaign;
  brief: CampaignBrief | null | 'unknown';
  waiting: number | 'unknown';
}

const LIVE: ReadonlySet<MarketingCampaign['status']> = new Set(['active', 'paused', 'completed']);

function briefStep(brief: ProgressInputs['brief']): { step: StepProgress; next: NextAction } {
  if (brief === 'unknown') return { step: { step: 'brief', state: 'unknown', reason: 'brief_unreadable' }, next: 'complete-brief' };
  if (!brief) return { step: { step: 'brief', state: 'not-started', reason: 'brief_missing' }, next: 'write-brief' };
  const validation = validateBrief(brief);
  const setup = setupOf(brief);
  const missing: string[] = validation.issues.map((i) => i.field);
  // Setup (brand, persona, knowledge) is advisory, as it is in the launch
  // checklist: reported apart from `missing`, and it does not hold the step open.
  const advice = setup.ready ? {} : { recommended: setup.missing.map((m) => m.slot) };
  // A generated message waiting for approval is the one decision on this step.
  if (brief.kernelReview) return { step: { step: 'brief', state: 'needs-you', reason: 'brief_message_waiting', ...(missing.length ? { missing } : {}), ...advice }, next: 'approve-message' };
  const hasMessage = Boolean(brief.kernel) && !brief.kernelStale;
  if (!validation.valid || !hasMessage) {
    const reason: ReasonCode = validation.valid ? 'brief_message_missing' : 'brief_incomplete';
    return { step: { step: 'brief', state: 'in-progress', reason, missing: hasMessage ? missing : [...missing, 'message'], ...advice }, next: 'complete-brief' };
  }
  if (brief.status !== 'confirmed') return { step: { step: 'brief', state: 'in-progress', reason: 'brief_not_confirmed', ...advice }, next: 'confirm-brief' };
  return { step: { step: 'brief', state: 'done' }, next: 'set-goal' };
}

function planStep(campaign: MarketingCampaign): { step: StepProgress; next: NextAction } {
  const missing: string[] = [];
  if (!campaign.goal) missing.push('goal');
  if (!campaign.productionPlanId) missing.push('plan');
  if (missing.length === 0) return { step: { step: 'plan', state: 'done' }, next: 'draft-channels' };
  return {
    step: { step: 'plan', state: missing.length === 2 ? 'not-started' : 'in-progress', reason: campaign.goal ? 'plan_plan_missing' : 'plan_goal_missing', missing },
    next: campaign.goal ? 'make-plan' : 'set-goal',
  };
}

/** ADR 1154 D4 — channel outcomes are recorded on every campaign finalized
 *  from this instant on. D4 reached main 2026-11-30T18:51Z (#6308) and the
 *  nightly deploy after it shipped by 2026-12-01 ~11:00Z; the cutoff sits
 *  after that, so the one ambiguous window reads `unknown`, never a false
 *  "not started". A constant, not the clock: the fold stays pure. */
export const CHANNEL_OUTCOMES_RECORDED_SINCE = '2026-12-01T12:00:00.000Z';
const finalizedBeforeOutcomesRecorded = (finalizedAt: string | undefined | null): boolean =>
  Boolean(finalizedAt) && Date.parse(finalizedAt as string) < Date.parse(CHANNEL_OUTCOMES_RECORDED_SINCE);

/**
 * True when a campaign's channel runs may exist that its row cannot show: a
 * pre-0941 row (neither stamp) or one finalized before outcomes were recorded.
 * Meaningful only while no channel has an entry. Also the bar for Generate
 * (ADR 1246 D3): a channel this read cannot see may have run already.
 */
export const channelOutcomesUnknown = (campaign: Pick<MarketingCampaign, 'finalizedAt' | 'ignitedAt'>): boolean =>
  (!campaign.finalizedAt && !campaign.ignitedAt) || finalizedBeforeOutcomesRecorded(campaign.finalizedAt);

/**
 * CMP-06 (ADR 1274 D3) — a channel's draft is out of date when it was made from a
 * core message the brief no longer holds: a different one, none, or one marked stale
 * because the brief changed. Unknown (no record of the core it was made from, or an
 * unreadable brief) is never called out of date.
 */
export function channelOutOfDate(kernelAt: string | null | undefined, brief: ProgressInputs['brief']): boolean {
  if (!kernelAt || !brief || brief === 'unknown') return false;
  return brief.kernelStale === true || !brief.kernel || brief.kernel.generatedAt !== kernelAt;
}

/**
 * CMP-06 (ADR 1274 D3 correction 2026-12-28) — an approved draft that should be drafted
 * again before launch: it was made from an earlier core message, and the brief holds a
 * current one to draft from. Only while the campaign is still a draft: a live campaign's
 * approved work is in use, and a `published` draft has already gone out.
 */
export function needsRedraft(campaign: MarketingCampaign, channel: CampaignChannel, brief: ProgressInputs['brief']): boolean {
  const o = campaign.channelState?.[channel];
  if (campaign.status !== 'draft' || o?.state !== 'approved' || !brief || brief === 'unknown') return false;
  if (brief.orgId !== campaign.orgId || !brief.kernel || brief.kernelStale === true) return false;
  return channelOutOfDate(o.kernelAt, brief);
}

function createStep(campaign: MarketingCampaign, waiting: ProgressInputs['waiting'], brief: ProgressInputs['brief']): { step: StepProgress; next: NextAction } {
  const channels = campaign.channels.map((channel) => {
    const o = campaign.channelState?.[channel];
    return o
      ? { channel, state: o.state as ChannelProgressState, runId: o.runId, at: o.at, ...(channelOutOfDate(o.kernelAt, brief) ? { outOfDate: true as const } : {}) }
      : { channel, state: 'not-started' as const };
  });
  const states = channels.map((c) => c.state);
  const settled = (s: ChannelProgressState): boolean => s === 'approved' || s === 'published';
  const redraft = campaign.channels.some((channel) => needsRedraft(campaign, channel, brief));
  let state: StepState;
  if (channels.length === 0) state = 'not-started';
  // An approved draft made from an earlier core message holds the step open, so "Next"
  // never says to launch it (ADR 1274 D3 correction 2026-12-28).
  else if (states.every(settled)) state = redraft ? 'in-progress' : 'done';
  // A draft the chain left awaiting review needs a person only while a review
  // is in fact waiting. With none waiting, its run was rejected, failed or
  // stopped, or is past its gate, so the step is in progress, never a
  // decision that cannot be found (ADR 1154 D4 correction).
  else if (states.some((s) => s === 'awaiting-review')) state = waiting === 0 ? 'in-progress' : 'needs-you';
  else if (states.every((s) => s === 'not-started')) {
    // A campaign finalized before channel outcomes were recorded (ADR 1154 D4)
    // has drafts this read cannot see. Say so; never call it not started.
    // Only one finalized BEFORE recording existed, though: finalizing is how
    // every campaign is made, so a new campaign read as unknown until its
    // first channel ran (MEASURED in production 2026-12-04, ADR 1154
    // correction under D4).
    // A pre-0941 row carries neither stamp: a legacy finalized campaign, older
    // than recording (Codex rescue, ADR 1154 D4 / P2).
    state = channelOutcomesUnknown(campaign) ? 'unknown' : 'not-started';
  } else state = 'in-progress';
  const rejected = states.some((s) => s === 'rejected');
  const reason: ReasonCode | undefined = state === 'done' ? undefined
    : state === 'unknown' ? 'create_unreadable'
    : channels.length === 0 ? 'create_no_channels'
    : state === 'needs-you' ? 'create_waiting_review'
    : rejected ? 'create_rejected'
    : state === 'not-started' ? 'create_not_started'
    : states.every(settled) ? 'create_out_of_date'
    : 'create_drafting';
  return { step: { step: 'create', state, ...(reason ? { reason } : {}), channels }, next: rejected ? 'redo-rejected' : state === 'in-progress' && states.every(settled) ? 'redraft-out-of-date' : 'draft-channels' };
}

/** Review with nothing waiting: done once Create is, in progress once any draft was decided. */
function reviewStateOf(create: StepProgress): StepState {
  if (create.state === 'done') return 'done';
  if (create.state === 'unknown') return 'unknown';
  const decided = (create.channels ?? []).some((ch) => ch.state === 'approved' || ch.state === 'published' || ch.state === 'rejected');
  return decided ? 'in-progress' : 'not-started';
}

/**
 * The pure fold. Deterministic in its inputs: no clock, no I/O.
 */
export function foldProgress(inputs: ProgressInputs): CampaignProgress {
  const { campaign, waiting } = inputs;
  // A brief of another client is no brief for this campaign.
  const brief = inputs.brief && inputs.brief !== 'unknown' && inputs.brief.orgId !== campaign.orgId ? null : inputs.brief;
  const b = briefStep(brief);
  const p = planStep(campaign);
  const c = createStep(campaign, waiting, brief);

  const live = LIVE.has(campaign.status);
  const reviewBase: StepProgress = waiting === 'unknown'
    ? { step: 'review', state: 'unknown' }
    : waiting > 0
      ? { step: 'review', state: 'needs-you', waiting }
      // Nothing waiting means the step is done only once every channel's draft was
      // decided. A live status alone is not a review: a campaign set active (by
      // hand or by a launch) with no drafts decided read "done" here, which said
      // a review happened that never did (local walk, 2026-12-05).
      : { step: 'review', state: reviewStateOf(c.step), waiting: 0 };
  const review: StepProgress = reviewBase.state === 'done' ? reviewBase : {
    ...reviewBase,
    reason: reviewBase.state === 'unknown' ? 'review_unreadable' : reviewBase.state === 'needs-you' ? 'review_waiting' : 'review_drafts_pending',
  };
  const earlierDone = [b.step, p.step, c.step, review].every((s) => s.state === 'done');
  const launch: StepProgress = live
    ? { step: 'launch', state: 'done' }
    : { step: 'launch', state: 'not-started', reason: earlierDone ? 'launch_ready' : 'launch_earlier_steps' };
  const measureState: StepState = campaign.status === 'completed' ? 'done' : campaign.status === 'active' || campaign.status === 'paused' ? 'in-progress' : 'not-started';
  const measure: StepProgress = measureState === 'done' ? { step: 'measure', state: 'done' } : {
    step: 'measure', state: measureState,
    reason: campaign.status === 'active' ? 'measure_live' : campaign.status === 'paused' ? 'measure_paused' : 'measure_not_live',
  };

  const steps = [b.step, p.step, c.step, review, launch, measure];
  const current = steps.find((s) => s.state !== 'done')?.step ?? 'measure';
  // A waiting decision outranks the path: it is the one thing only a person can clear.
  let next: NextAction;
  if (review.state === 'needs-you' && current !== 'brief') next = 'review-waiting';
  else if (current === 'brief') next = b.next;
  else if (current === 'plan') next = p.next;
  else if (current === 'create') next = c.next;
  else if (current === 'review') next = 'review-waiting';
  else if (current === 'launch') next = 'launch';
  else next = campaign.status === 'paused' ? 'resume' : 'view-results';
  return { campaignId: campaign.id, status: campaign.status, steps, current, next };
}

/** One detail section: read, unreadable, or its feature is off. */
export type Detail<T> = { status: 'ok'; value: T } | { status: 'unknown' } | { status: 'unavailable' };

export interface CampaignProgressDetail {
  /** Launch: the checklist (ADR 0961 D7, owned here since ADR 1154 D6). */
  preflight: Detail<PreflightResult>;
  /** Plan: plan canvases linked to this campaign. `unavailable` when the canvas feature is off. */
  plans: Detail<{ count: number }>;
  /** Review: open review windows (a step that proceeds unless someone objects in time). */
  reviewWindows: Detail<{ count: number }>;
  /** Every tagged run of this campaign, counted from the run index. */
  runs: Detail<{ count: number }>;
  /** Create: channels whose recorded run ended before its draft was approved.
   *  `rejected` when the reviewer rejected the draft, `stopped` for any other
   *  end (a failure, a cancel, or a run that no longer exists). */
  channelRuns: Detail<{ ended: Array<{ channel: CampaignChannel; how: 'rejected' | 'stopped' }>;
    /** Approved, out-of-date channels the retry route will draft again. Absent when none. */
    redraftable?: CampaignChannel[] }>;
  /** Launch (CMP-08): the AI steps per channel and a cost floor for them. */
  estimate: Detail<LaunchEstimate>;
}

/**
 * Channels whose newest run ended before its draft was approved. A rejection is
 * recorded when the run ends (`channelRejection.ts`); any other end is not, so an
 * unsettled note is checked against its own run, one point read per such channel.
 */
async function endedChannelRuns(campaign: MarketingCampaign): Promise<Array<{ channel: CampaignChannel; how: 'rejected' | 'stopped' }>> {
  const ended: Array<{ channel: CampaignChannel; how: 'rejected' | 'stopped' }> = [];
  for (const channel of campaign.channels) {
    const end = await channelRunEnd(campaign, channel);
    if (end) ended.push({ channel, how: end.how });
  }
  return ended;
}

/**
 * One channel's ended run, or null when its newest run is still going, was
 * approved, or never recorded anything. The ONE predicate for "this channel
 * ended before its draft was approved": the progress read lists it and the
 * retry route (AGT-03, `channelRetry.ts`) acts only on it, so a retry is
 * offered exactly where the page says a channel ended.
 */
export async function channelRunEnd(campaign: MarketingCampaign, channel: CampaignChannel): Promise<{ how: 'rejected' | 'stopped'; runId: string } | null> {
  const o = campaign.channelState?.[channel];
  if (o?.state === 'rejected') return { how: 'rejected', runId: o.runId };
  if (!o || (o.state !== 'awaiting-review' && o.state !== 'drafting')) return null;
  const run = await hostExtStorage().getRun(o.runId);
  if (!run || run.tenantId !== campaign.tenantId) return { how: 'stopped', runId: o.runId };
  if (run.status !== 'failed' && run.status !== 'cancelled') return null;
  return { how: isRejectionError(run.error) ? 'rejected' : 'stopped', runId: o.runId };
}

/**
 * An approved, out-of-date channel whose run is over, or null. The ONE predicate for
 * "draft it again": the progress read lists it and the retry route acts only on it. A
 * run still going past its approval may yet write its page or document and record on
 * the channel, so it is not replaced until it ends.
 */
export async function channelRedraft(campaign: MarketingCampaign, channel: CampaignChannel, brief: ProgressInputs['brief']): Promise<{ how: 'out-of-date'; runId: string } | null> {
  const o = campaign.channelState?.[channel];
  if (!o || !needsRedraft(campaign, channel, brief)) return null;
  const run = await hostExtStorage().getRun(o.runId);
  if (run && run.tenantId === campaign.tenantId && !isTerminalRunStatus(run.status)) return null;
  return { how: 'out-of-date', runId: o.runId };
}

async function redraftableChannels(campaign: MarketingCampaign, brief: ProgressInputs['brief']): Promise<CampaignChannel[]> {
  const out: CampaignChannel[] = [];
  for (const channel of campaign.channels) if (await channelRedraft(campaign, channel, brief)) out.push(channel);
  return out;
}

async function detail<T>(name: string, campaignId: string, enabled: boolean, read: () => Promise<T>): Promise<Detail<T>> {
  if (!enabled) return { status: 'unavailable' };
  try {
    return { status: 'ok', value: await read() };
  } catch (err) {
    log.warn('campaign_progress_read_failed', { section: name, campaignId, error: err instanceof Error ? err.message : String(err) });
    return { status: 'unknown' };
  }
}

/**
 * The full read for one campaign. The caller has checked `workspace:read` on
 * the campaign's org and supplies the brief and the waiting count it read under
 * that same authority. Every owner read here is scoped to the campaign's tenant
 * and org.
 */
export async function readCampaignProgress(
  inputs: ProgressInputs,
  isEnabled: (featureId: string) => Promise<boolean>,
): Promise<CampaignProgress & { detail: CampaignProgressDetail }> {
  const campaign = await withRejectedChannels(inputs.campaign, inputs.waiting);
  const { tenantId, orgId, id } = campaign;
  const plansOn = await isEnabled('campaign-studio');
  const [preflight, plans, reviewWindows, runs, channelRuns, estimate] = await Promise.all([
    detail('preflight', id, true, () => runPreflight(tenantId, campaign, isEnabled)),
    detail('plans', id, plansOn, async () => ({ count: (await listPlansForCampaign(tenantId, id)).filter((l) => l.orgId === orgId).length })),
    detail('reviewWindows', id, true, async () => ({ count: (await listOpenVetoes(tenantId, id)).length })),
    detail('runs', id, true, async () => ({ count: (await listCampaignRuns(tenantId, id)).length })),
    detail('channelRuns', id, true, async () => {
      const redraftable = await redraftableChannels(campaign, inputs.brief);
      return { ended: await endedChannelRuns(campaign), ...(redraftable.length > 0 ? { redraftable } : {}) };
    }),
    detail('estimate', id, true, () => launchEstimate(campaign.channels)),
  ]);
  return { ...foldProgress({ ...inputs, campaign }), detail: { preflight, plans, reviewWindows, runs, channelRuns, estimate } };
}
