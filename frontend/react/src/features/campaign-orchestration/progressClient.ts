/**
 * ADR 1154 D1/D2 — the client for a campaign's place on the guided path. The
 * step is a server read (`GET …/campaigns/:id/progress`); this module only
 * fetches and types it. Nothing here derives or stores a step.
 *
 * @see docs/adr/1154-campaign-studio-guided-flow.md
 */
import { config, authedHeaders, fetchOpts } from '../../client/config.js';
import { FeatureDisabledError } from './campaignStudioClient.js';

export const CAMPAIGN_STEPS = ['brief', 'plan', 'create', 'review', 'launch', 'measure'] as const;
export type CampaignStep = (typeof CAMPAIGN_STEPS)[number];
export type StepState = 'not-started' | 'in-progress' | 'needs-you' | 'done' | 'unknown';
export type NextAction =
  | 'write-brief' | 'complete-brief' | 'approve-message' | 'confirm-brief'
  | 'set-goal' | 'make-plan' | 'draft-channels' | 'redo-rejected'
  | 'review-waiting' | 'launch' | 'resume' | 'view-results';

/** ADR 1246 D6 — why a step is not done. MIRRORS the backend's `REASON_CODES`
 *  (`campaign-orchestration/progress.ts`). The screen owns the words (`reason_*`). */
export const REASON_CODES = [
  'brief_unreadable', 'brief_missing', 'brief_message_waiting', 'brief_incomplete', 'brief_message_missing', 'brief_not_confirmed',
  'plan_goal_missing', 'plan_plan_missing',
  'create_unreadable', 'create_no_channels', 'create_not_started', 'create_waiting_review', 'create_rejected', 'create_drafting',
  'review_unreadable', 'review_waiting', 'review_drafts_pending',
  'launch_ready', 'launch_earlier_steps',
  'measure_live', 'measure_paused', 'measure_not_live',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export interface StepProgress {
  step: CampaignStep;
  state: StepState;
  /** Absent when the step is done, and from a server older than ADR 1246 P3. */
  reason?: ReasonCode;
  missing?: string[];
  channels?: Array<{ channel: string; state: string; runId?: string; at?: string }>;
  waiting?: number;
}

/** One detail section: read, unreadable, or its feature is off. */
export type Detail<T> = { status: 'ok'; value: T } | { status: 'unknown' } | { status: 'unavailable' };

export interface CampaignProgress {
  campaignId: string;
  status: string;
  steps: StepProgress[];
  current: CampaignStep;
  next: NextAction;
  detail: {
    preflight: Detail<{
      campaignId: string; ready: boolean;
      items: Array<{ id: string; status: 'ok' | 'missing' | 'warn'; blocking: boolean; missing?: string[]; source?: CampaignStep }>;
      /** ADR 1246 D5 — advisory checks (pixel, spend cap, tracking tags): never
       *  blocking, each with its step and a fix page. Absent from an older server. */
      checks?: Array<{ id: string; status: 'ok' | 'warn'; blocking: false; missing?: string[]; source: CampaignStep; fixPath?: string }>;
    }>;
    plans: Detail<{ count: number }>;
    reviewWindows: Detail<{ count: number }>;
    runs: Detail<{ count: number }>;
    /** Channels whose recorded run ended before its draft was approved (ADR 1154
     *  D4). Absent from a server that predates the read. */
    channelRuns?: Detail<{ ended: Array<{ channel: string; how: 'rejected' | 'stopped' }> }>;
    /** Campaign Studio CMP-08 — AI steps per channel and a cost floor for them.
     *  `null` is unknown, never 0. Absent from a server that predates the read. */
    estimate?: Detail<{ channels: Array<{ channel: string; aiSteps: number | null; floorUsd: number | null }>; floorUsd: number | null; model: string | null; tokensPerStep: { input: number; output: number } }>;
  };
  /** ADR 1154 P6 — what waits on a person for this campaign beyond its reviews
   *  (client requests). Rides beside the fold in the same response. */
  attention?: CampaignAttention;
}

const base = `${config.baseUrl}/host/openwop-app/campaign-orchestration`;

export const isCampaignStep = (v: string | undefined): v is CampaignStep => (CAMPAIGN_STEPS as readonly string[]).includes(v ?? '');

/** The workspace path of one step; with no step, the campaign's overview. */
export const campaignStepPath = (id: string, step?: CampaignStep): string =>
  `/campaign-studio/campaigns/${encodeURIComponent(id)}${step ? `/${step}` : ''}`;

export async function getCampaignProgress(campaignId: string): Promise<CampaignProgress> {
  const res = await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/progress`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) {
    let detail = '';
    try { detail = ((await res.json()) as { message?: string })?.message ?? ''; } catch { /* non-JSON */ }
    if (res.status === 404 && /not enabled/i.test(detail)) throw new FeatureDisabledError(detail);
    throw new Error(detail || `getCampaignProgress returned ${res.status}`);
  }
  const body = (await res.json()) as { progress: CampaignProgress; attention?: CampaignAttention };
  return body.attention ? { ...body.progress, attention: body.attention } : body.progress;
}

/** ADR 1154 P6 — a client change request that waits on the agency: the planner
 *  asked a question, or a change is ready to send for review. */
export interface ClientRequestAttention {
  orgId: string; clientName: string; requestId: string; campaignId?: string;
  reason: 'needs_facts' | 'ready_to_send';
  text: string; updatedAt: string;
}
/** One attention source: `unavailable` (its feature is off) and `failed` are
 *  said, never drawn as "nothing waiting". */
export type AttentionSection<T> =
  | { status: 'ok'; items: T[] }
  | { status: 'unavailable'; reason: 'feature_off' }
  | { status: 'failed'; error: 'read_failed' | 'timeout' };
/** ADR 1154 P6 — what sibling features say waits on a person (absent from an older server). */
export interface CampaignAttention { clientRequests?: AttentionSection<ClientRequestAttention> }

/** The request's place in Operations: its client selected, the request in view. */
export const clientRequestPath = (i: Pick<ClientRequestAttention, 'orgId' | 'requestId'>): string =>
  `/campaign-ops?org=${encodeURIComponent(i.orgId)}&request=${encodeURIComponent(i.requestId)}`;

/** AGT-03 — why the server refused a channel retry; `reason` is the server's own code. */
export class ChannelRetryError extends Error {
  constructor(message: string, readonly status: number, readonly reason?: string) { super(message); this.name = 'ChannelRetryError'; }
}
export interface ChannelRetryResult { runId: string; campaignId: string; channel: string; replaced: { runId: string; how: 'rejected' | 'stopped' } }

/** AGT-03 — start a new run for one channel whose run ended before approval
 *  (`POST …/campaigns/:id/channels/:channel/retry`). The server decides whether
 *  the channel can be retried and by whom; this only relays its answer. */
/** GEN-06 — the named ways a retried draft may differ (the server's closed list). */
export const CHANNEL_REFINE_OPS = ['simplify', 'shorten', 'more-technical', 'add-urgency', 'add-proof', 'change-angle'] as const;
export type ChannelRefineOp = (typeof CHANNEL_REFINE_OPS)[number];

/** GEN-04 — a persona of the campaign's brief a channel draft can be written for. */
export interface CampaignPersonaOption { id: string; name: string; role: string }

/** The personas the retry will accept (`GET …/campaigns/:id/personas`). An answer
 *  with no list is a failure, never "no personas". */
export async function listCampaignPersonas(campaignId: string): Promise<CampaignPersonaOption[]> {
  const res = await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/personas`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) throw new Error(`listCampaignPersonas returned ${res.status}`);
  const out = ((await res.json()) as { personas?: unknown }).personas;
  if (!Array.isArray(out)) throw new Error('listCampaignPersonas: no personas list');
  return out.filter((p): p is CampaignPersonaOption => typeof p?.id === 'string' && p.id.length > 0 && typeof p?.name === 'string')
    .map((p) => ({ id: p.id, name: p.name, role: typeof p.role === 'string' ? p.role : '' }));
}

/** A refused channel action, with the server's own reason code. */
async function channelActionError(res: Response): Promise<ChannelRetryError> {
  let message = ''; let reason: string | undefined;
  try {
    const body = (await res.json()) as { message?: string; details?: { reason?: string; requiredScope?: string } };
    message = body.message ?? '';
    reason = body.details?.reason ?? (body.details?.requiredScope ? 'forbidden_scope' : undefined);
  } catch { /* non-JSON */ }
  return new ChannelRetryError(message, res.status, reason);
}

export async function retryCampaignChannel(campaignId: string, channel: string, refineOp?: ChannelRefineOp, personaId?: string): Promise<ChannelRetryResult> {
  const res = await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/channels/${encodeURIComponent(channel)}/retry`,
    fetchOpts({ method: 'POST', headers: { ...authedHeaders(), 'content-type': 'application/json' }, body: JSON.stringify({ ...(refineOp ? { refineOp } : {}), ...(personaId ? { personaId } : {}) }) }));
  if (!res.ok) throw await channelActionError(res);
  const out = (await res.json()) as ChannelRetryResult;
  if (typeof out?.runId !== 'string' || out.runId.length === 0) throw new ChannelRetryError('', res.status, 'bad_answer');
  return out;
}

export interface ChannelStartResult { runId: string; campaignId: string; channel: string }

/** ADR 1246 D3 — Generate: start the first run of a channel that has not
 *  started (`POST …/campaigns/:id/channels/:channel/start`). The same chain,
 *  run tag and permission checks as a retry; the server decides, this relays.
 *  A refusal is a `ChannelRetryError` carrying the server's reason. */
export async function startCampaignChannel(campaignId: string, channel: string): Promise<ChannelStartResult> {
  const res = await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/channels/${encodeURIComponent(channel)}/start`,
    fetchOpts({ method: 'POST', headers: { ...authedHeaders(), 'content-type': 'application/json' }, body: '{}' }));
  if (!res.ok) throw await channelActionError(res);
  const out = (await res.json()) as ChannelStartResult;
  if (typeof out?.runId !== 'string' || out.runId.length === 0) throw new ChannelRetryError('', res.status, 'bad_answer');
  return out;
}

/** ADS-14 — a bulk-upload file for Google Ads Editor or Meta Ads Manager, built by
 *  the server from the campaign's approved ad copy (`GET …/ad-upload/:platform`). */
export type AdUploadPlatform = 'google' | 'meta';
export interface AdUploadWarning { code: string; detail?: string }
export interface AdUploadFile { platform: AdUploadPlatform; filename: string; csv: string; rows: number; warnings: AdUploadWarning[]; verified: false }
/** A refusal is a `ChannelRetryError` carrying the server's reason. */
export async function getAdUploadFile(campaignId: string, platform: AdUploadPlatform, opts: { finalUrl: string; dailyBudget?: string }): Promise<AdUploadFile> {
  const q = new URLSearchParams({ finalUrl: opts.finalUrl, ...(opts.dailyBudget ? { dailyBudget: opts.dailyBudget } : {}) });
  const res = await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/ad-upload/${platform}?${q.toString()}`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) throw await channelActionError(res);
  const f = ((await res.json()) as { file?: AdUploadFile }).file;
  if (!f || typeof f.csv !== 'string' || typeof f.filename !== 'string' || f.platform !== platform) throw new ChannelRetryError('', res.status, 'bad_answer');
  return { ...f, warnings: Array.isArray(f.warnings) ? f.warnings : [], verified: false };
}
/** Saves the file through a blob; never opened in this origin. */
export function saveAdUploadFile(f: AdUploadFile): void {
  const url = URL.createObjectURL(new Blob([f.csv], { type: 'text/csv;charset=utf-8' }));
  try {
    const a = document.createElement('a');
    a.href = url; a.download = f.filename; a.rel = 'noopener';
    document.body.appendChild(a); a.click(); a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/** GEN-05 — the checks a channel draft went through, by name (`GET …/channels/:channel/checks`). */
export const CHANNEL_CHECK_STATES = ['pass', 'warn', 'fail', 'not-checked', 'not-applicable', 'info'] as const;
export type ChannelCheckState = (typeof CHANNEL_CHECK_STATES)[number];
export interface ChannelCheckFinding { severity: 'error' | 'warning' | 'info'; text: string; items?: string[]; suggestion?: string }
export interface ChannelCheck { name: string; state: ChannelCheckState; findings: ChannelCheckFinding[]; detail?: Record<string, string | number> }
export type ChannelChecks =
  | { status: 'ok'; channel: string; runId: string; checkedAt?: string; score?: number; passes?: boolean; contentMissing: boolean; checks: ChannelCheck[] }
  | { status: 'none'; channel: string; reason: 'no-run' | 'run-missing' | 'not-generated' | 'skipped'; runId?: string };

/** Reads the checks. A check whose state this page does not know is read as
 *  `not-checked`, never as a pass; an answer with no checks list is a failure. */
export async function getChannelChecks(campaignId: string, channel: string): Promise<ChannelChecks> {
  const res = await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/channels/${encodeURIComponent(channel)}/checks`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) throw new Error(`getChannelChecks returned ${res.status}`);
  const out = ((await res.json()) as { checks?: ChannelChecks }).checks;
  if (!out || (out.status !== 'ok' && out.status !== 'none')) throw new Error('getChannelChecks: unreadable answer');
  if (out.status === 'none') return out;
  if (!Array.isArray(out.checks)) throw new Error('getChannelChecks: no checks list');
  return {
    ...out,
    checks: out.checks.map((c) => ({
      ...c,
      state: (CHANNEL_CHECK_STATES as readonly string[]).includes(c.state) ? c.state : 'not-checked',
      findings: Array.isArray(c.findings) ? c.findings : [],
    })),
  };
}

/** One campaign on the Campaign Studio home: its step, without detail. */
export interface HomeCampaign {
  id: string; orgId: string; name: string; status: string; objective?: string; updatedAt: string;
  current: CampaignStep; next: NextAction;
  steps: Array<{ step: CampaignStep; state: StepState; reason?: ReasonCode }>;
  /** Decisions waiting on a person; `null` when the server could not say. */
  waiting: number | null;
  /** ADR 1246 D7 — whether a goal is recorded (absent from an older server). */
  goalSet?: boolean;
}
/** ADR 1246 D7 — the home's list filters; the server's `?view=`. */
export const HOME_VIEWS = ['all', 'in-progress', 'live', 'archived'] as const;
export type HomeView = (typeof HOME_VIEWS)[number];
export interface CampaignHome {
  campaigns: HomeCampaign[];
  /** Briefs no campaign has been opened from yet. They sit at the Brief step. */
  briefsWithoutCampaign: Array<{ briefId: string; orgId: string; name: string; status: string; updatedAt: string }>;
  /** A section the server could not read is `unknown`, never an empty list. */
  sections: { briefs: 'ok' | 'unknown'; waiting: 'ok' | 'unknown' };
  /** ADR 1246 D7 — the view served and the count in each view, over every
   *  readable campaign (absent from an older server). */
  view?: HomeView;
  counts?: Record<HomeView, number>;
  /** ADR 1154 P6 — "Needs you" items owned by sibling features. */
  attention?: CampaignAttention;
}

/** ADR 1154 P4 — the home, as one read (`GET …/home`). */
export async function getCampaignHome(opts: { orgId?: string; view?: HomeView } = {}): Promise<CampaignHome> {
  const q = new URLSearchParams();
  if (opts.orgId) q.set('orgId', opts.orgId);
  if (opts.view && opts.view !== 'all') q.set('view', opts.view);
  const res = await fetch(`${base}/home${q.size ? `?${q.toString()}` : ''}`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) {
    let detail = '';
    try { detail = ((await res.json()) as { message?: string })?.message ?? ''; } catch { /* non-JSON */ }
    if (res.status === 404 && /not enabled/i.test(detail)) throw new FeatureDisabledError(detail);
    throw new Error(detail || `getCampaignHome returned ${res.status}`);
  }
  return ((await res.json()) as { home: CampaignHome }).home;
}
