/**
 * Marketing Campaign entity (ADR 0158) — the campaign container the orchestration
 * finalizes from a confirmed brief (ADR 0156). Holds the brief reference + the
 * kernel snapshot + the enabled channels + status. Channel drafts are run
 * artifacts (ADR 0157) referenced by the run, NOT embedded here.
 *
 * @see docs/adr/0158-campaign-studio-orchestration.md
 */

import type { CampaignAdTarget } from './adTarget.js';
import type { CampaignRunRole } from '../../host/campaignRefs.js';
import type { BriefBudget, BriefUtm, CampaignChannel, MessagingKernel } from '../campaign-brief/types.js';

export type CampaignStatus = 'draft' | 'active' | 'paused' | 'completed' | 'archived';

/** The statuses the live policy overlay treats as stopped (`autonomyPolicy/resolve.ts`
 *  layer 5): no sending, posting or spending. `completed` is not one of them. */
export function isStoppedStatus(status: CampaignStatus): status is 'paused' | 'archived' {
  return status === 'paused' || status === 'archived';
}

/** The stop a campaign is under, or null. Only `active` ends one: a campaign paused and
 *  then marked draft or complete is still stopped (`stoppedFrom`), so that move neither
 *  releases the email it held nor forgets the ads that may still be running. */
export function stopOf(c: Pick<MarketingCampaign, 'status' | 'stoppedFrom'>): 'paused' | 'archived' | null {
  return isStoppedStatus(c.status) ? c.status : c.stoppedFrom ?? null;
}

/** Why an ad could not be confirmed paused. `not_attempted` is what a pass writes
 *  before its first call, so it remains only when the pass never finished.
 *  `activated_late`: a launch already under way turned the ad on after the stop. */
export type AdPauseReason = 'not_connected' | 'not_supported' | 'refused' | 'timed_out' | 'no_ad_account' | 'failed' | 'not_attempted' | 'activated_late';

/** The last attempt to pause a stopped campaign's ads. */
export interface CampaignAdPause {
  at: string;
  /** Ads that may still be running. Empty: every one was confirmed paused. */
  unconfirmed: Array<{ platform: string; platformCampaignId: string; adAccountId?: string; name?: string; reason: AdPauseReason }>;
}

export interface MarketingCampaign {
  id: string;
  tenantId: string;
  orgId: string;
  /** The brief this campaign was finalized from (one campaign per brief). */
  briefId: string;
  name: string;
  objective: string;
  brandId?: string;
  personaIds: string[];
  kbCollectionId?: string;
  /** The enabled channel types at finalize time. */
  channels: CampaignChannel[];
  /** ADR 0356 P1 — the production plan generated in the spine's post-merge slot. */
  productionPlanId?: string;
  /** ADR 1305 D3 — the campaign's current saved budget plan (`campaign-intel:prediction`). */
  budgetPlanId?: string;
  /** The messaging kernel snapshot (the strategic foundation). */
  kernel?: MessagingKernel;
  /** Spend plan carried from the brief at finalize (C8). */
  budget?: BriefBudget;
  /** UTM schema carried from the brief at finalize (C8 — the C5 join key). */
  utm?: BriefUtm;
  /** Optional parent for campaign hierarchy (C8) — a plain reference, no cascade. */
  parentCampaignId?: string;
  /** Media asset ids associated with this campaign (generated concepts +
   *  attached library assets); the durable campaign→asset edge (CS-DATA-5). */
  assetIds?: string[];
  status: CampaignStatus;
  /** Monotonic revision, bumped on re-finalize (campaign gap plan §5B B4).
   *  Rows written before versioning read back as 1. */
  version?: number;
  /** ADR 0941 D2 — set when `ensureDraftCampaign` created this row at ignition
   *  (before the first run). Absent on rows born at finalize (pre-0941). */
  ignitedAt?: string;
  /** ADR 0941 D2 — the first finalize. With `ignitedAt`, tells an ignition
   *  draft (not yet finalized) from a finalized campaign; a pre-0941 row has
   *  neither and was finalized when it was created. */
  finalizedAt?: string;
  /** ADR 0941 D1/D2b — the outcome target, media budget and guardrails, frozen
   *  into each run as `run.metadata.campaignGoal` at run start. */
  goal?: CampaignGoal;
  /** CMP-01 — when the campaign runs. Planning dates a person sets; nothing starts
   *  or stops on them. Absent: no dates set. */
  schedule?: CampaignSchedule;
  /** ADR 0167 (addition 2026-12-26) — the ad account approved ads are created in,
   *  paused. Absent: approved ads become a draft ad-copy document. */
  adTarget?: CampaignAdTarget;
  /** CMP-01 — the person who answers for this campaign: a member of its client
   *  (org), by user id. Absent: no owner. Not an access rule; it grants nothing. */
  ownerUserId?: string;
  /** ADR 0941 D3 — catalog products (ADR 0410) of the SAME org this campaign
   *  sells; at most one `primary`. Validated against commerce on write. */
  productRefs?: CampaignProductRef[];
  /** ADR 0941 D1 / ADR 0942 — the autonomy policy binding (absent ⇒ the client
   *  org's default). Written only by ADR 0942's binding service. */
  autonomy?: { policyId: string; version: number };
  /** ADR 0941 D3 — system-raised flags needing a person (the `needs_attention`
   *  state). Not a `status`: status is the campaign's lifecycle. */
  attention?: CampaignAttention[];
  /** ADR 1154 D4 — what the newest run of each channel last recorded. Written
   *  only by `recordChannelOutcome` (the channel chain's own nodes, through the
   *  workflow surface). A fact for the guided flow's derived step; it is never
   *  a stage, and no read writes it. Absent for a channel no run has recorded. */
  channelState?: Partial<Record<CampaignChannel, ChannelOutcome>>;
  /** What pausing (or archiving) did to this campaign's ads. Written only by
   *  `campaignPause.ts`, dropped when the campaign is made active.
   *  Absent on a stopped campaign: it was stopped before its ads were paused
   *  with it, so they may still be running. */
  adPause?: CampaignAdPause;
  /** Set while the status is `draft` or `completed` and the campaign was paused or
   *  archived before that: the stop still holds (`stopOf`). */
  stoppedFrom?: 'paused' | 'archived';
  /** ADR-1346 — paused after it was completed or archived. It still counts as ended for
   *  the plan limit until it leaves the pause. */
  pausedAfterEnd?: true;
  /** The last goal version before the goal was cleared, so a later goal never
   *  reuses a version a run may already name. */
  goalVersionFloor?: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** ADR 0941 D1 — the campaign's outcome target. Owned here; read by the
 *  program's spend caps (0952), attribution (0956), cockpit (0960) and
 *  autopilot (0961). `version` bumps on every edit, and a run names the version
 *  it was started under (the run tag's `goalVersion`). */
export interface CampaignGoal {
  outcome: {
    metric: 'conversions' | 'purchases' | 'revenue' | 'leads' | 'qualified_leads' | 'roas' | 'cpa' | 'cpl';
    target: number;
    by?: string;
  };
  mediaBudget?: { totalMinor: number; currency: string; dailyCapMinor?: number };
  guardrails?: Array<{ metric: string; op: '<=' | '>='; value: number }>;
  version: number;
}

/** CMP-01 — a campaign's planned run, as calendar dates (`YYYY-MM-DD`, no time and
 *  no zone: "starts on the 3rd" means the 3rd wherever the reader is). Either date
 *  may be set alone; when both are, the end is on or after the start. */
export interface CampaignSchedule {
  startDate?: string;
  endDate?: string;
}

/** ADR 1154 D4 — the closed set of states a channel run records. */
export const CHANNEL_OUTCOME_STATES = ['drafting', 'awaiting-review', 'approved', 'rejected', 'published'] as const;
export type ChannelOutcomeState = (typeof CHANNEL_OUTCOME_STATES)[number];

/** ADR 1154 D4 — one channel's recorded outcome: which run, what it reached, when. */
export interface ChannelOutcome {
  runId: string;
  state: ChannelOutcomeState;
  at: string;
  /** CMP-06 (ADR 1274 D3) — the core message (its `generatedAt`) the brief held when
   *  this run first recorded. Kept for the run's later records, `null` included.
   *  `null`: the run recorded it and it was unknown (a stale core, none, another
   *  client's brief, or a run already under way before this existed). Absent: the
   *  run itself has not recorded yet (a host claim) — never read as a value. */
  kernelAt?: string | null;
  /** ADR 1246 / AGT-03 — the entry was written by a host claim (a retry or a start)
   *  for a run that has not recorded yet. Its run's first record replaces it whole. */
  claimed?: true;
}

/** ADR 0941 D3 — a link to a commerce catalog product. */
export interface CampaignProductRef {
  productId: string;
  role: 'primary' | 'secondary';
}

/** ADR 0941 D3 — a flag the system raised on a campaign. */
export type CampaignAttention =
  | { reason: 'product_deleted'; productId: string; at: string }
  /** ADR 0571 D6 — the platform reported one of this campaign's ads (or the
   *  platform campaign) rejected or limited, observed by the connectors sync. */
  | { reason: 'ad_delivery_issue'; platform: string; platformCampaignId: string; platformAdId?: string; state: 'rejected' | 'limited'; at: string };

/** ADR 0941 D2b — the run tag and its roles are host types (`host/campaignRefs.ts`). */
export type { CampaignRunRole, CampaignRunTag } from '../../host/campaignRefs.js';

/** ADR 0941 D2b — one row of the per-campaign run index. */
export interface CampaignRunIndexRow {
  tenantId: string;
  campaignId: string;
  orgId: string;
  runId: string;
  workflowId: string;
  startedAt: string;
  role?: CampaignRunRole;
  /** Set when the run is a `:fork`/redrive of `forkOf`. */
  forkOf?: string;
  /** Set when the run is a sub-workflow child of `parentRunId`. */
  parentRunId?: string;
}

/** An immutable campaign revision snapshot (the CMS `PageVersion` precedent). */
export interface CampaignVersion {
  versionId: string;
  tenantId: string;
  orgId: string;
  campaignId: string;
  version: number;
  snapshot: {
    name: string;
    objective: string;
    brandId?: string;
    personaIds: string[];
    channels: CampaignChannel[];
    kernel?: MessagingKernel;
    status: CampaignStatus;
  };
  actor: string;
  at: string;
  seq: number;
}

/** One dimension of the cross-asset consistency report. */
export interface ConsistencyDimension {
  name: string;
  score: number;
  description: string;
}

/** The consistency report (drafts vs the kernel). */
export interface ConsistencyReport {
  score: number;
  dimensions: ConsistencyDimension[];
  divergences: Array<{ channel: string; severity: 'low' | 'medium' | 'high'; description: string }>;
  /** Whether the score meets the advisory threshold (default 80). */
  passesThreshold: boolean;
  checkedAt: string;
}

export type { CampaignChannel, MessagingKernel };
