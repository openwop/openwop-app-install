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
  | 'set-goal' | 'make-plan' | 'draft-channels' | 'redo-rejected' | 'redraft-out-of-date'
  | 'review-waiting' | 'launch' | 'resume' | 'view-results';

/** ADR 1246 D6 — why a step is not done. MIRRORS the backend's `REASON_CODES`
 *  (`campaign-orchestration/progress.ts`). The screen owns the words (`reason_*`). */
export const REASON_CODES = [
  'brief_unreadable', 'brief_missing', 'brief_message_waiting', 'brief_incomplete', 'brief_message_missing', 'brief_not_confirmed',
  'plan_goal_missing', 'plan_plan_missing',
  'create_unreadable', 'create_no_channels', 'create_not_started', 'create_waiting_review', 'create_rejected', 'create_out_of_date', 'create_drafting',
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
  /** Brief: optional setup that improves the drafts. Absent from an older server, which lists it in `missing`. */
  recommended?: string[];
  channels?: Array<{ channel: string; state: string; runId?: string; at?: string;
    /** CMP-06 (ADR 1274 D3) — made from a messaging kernel the brief no longer holds. */
    outOfDate?: true }>;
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
    channelRuns?: Detail<{ ended: Array<{ channel: string; how: 'rejected' | 'stopped' }>;
      /** Approved, out-of-date channels the server will draft again. */
      redraftable?: string[] }>;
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
export interface ChannelRetryResult { runId: string; campaignId: string; channel: string; replaced: { runId: string; how: 'rejected' | 'stopped' | 'out-of-date' } }

/** AGT-03 — start a new run for one channel whose run ended before approval
 *  (`POST …/campaigns/:id/channels/:channel/retry`). The server decides whether
 *  the channel can be retried and by whom; this only relays its answer. */
/** GEN-06 — the named ways a retried draft may differ (the server's closed list). */
export const CHANNEL_REFINE_OPS = ['simplify', 'shorten', 'more-technical', 'add-urgency', 'add-proof', 'change-angle'] as const;
export type ChannelRefineOp = (typeof CHANNEL_REFINE_OPS)[number];

/** GEN-04 — a persona of the campaign's brief a channel draft can be written for,
 *  with its pain points (ADR 1347 D4: a pain is one of these, copied exactly). */
export interface CampaignPersonaOption { id: string; name: string; role: string; pains: string[] }
/** ADR 1347 D4 — what a channel draft can be labelled with. The server's closed lists. */
export interface CampaignLabelOptions { personas: CampaignPersonaOption[]; stages: string[]; tones: string[] }
export interface ChannelLabels { personaId?: string; buyerStage?: string; pain?: string; tone?: string }

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : []);

/** What the start and retry will accept (`GET …/campaigns/:id/personas`). An answer
 *  with no persona list is a failure, never "no personas". */
export async function listCampaignLabelOptions(campaignId: string): Promise<CampaignLabelOptions> {
  const res = await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/personas`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) throw new Error(`listCampaignLabelOptions returned ${res.status}`);
  const body = (await res.json()) as { personas?: unknown; stages?: unknown; tones?: unknown };
  if (!Array.isArray(body.personas)) throw new Error('listCampaignLabelOptions: no personas list');
  const personas = (body.personas as Array<{ id?: unknown; name?: unknown; role?: unknown; pains?: unknown }>)
    .filter((p): p is { id: string; name: string; role?: unknown; pains?: unknown } => typeof p?.id === 'string' && p.id.length > 0 && typeof p?.name === 'string')
    .map((p) => ({ id: p.id, name: p.name, role: typeof p.role === 'string' ? p.role : '', pains: strings(p.pains) }));
  return { personas, stages: strings(body.stages), tones: strings(body.tones) };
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

/** What a retry asks for: a refine operation, or (ADR 1347 D10) more like ONE item of the
 *  ended draft, named by its path; and optionally labels (ADR 1347 D4). */
export interface ChannelRetryAsk { refineOp?: ChannelRefineOp; moreLikeThis?: string; labels?: ChannelLabels }

const labelBody = (labels: ChannelLabels | undefined): ChannelLabels =>
  Object.fromEntries(Object.entries(labels ?? {}).filter(([, v]) => typeof v === 'string' && v.length > 0));

export async function retryCampaignChannel(campaignId: string, channel: string, ask: ChannelRetryAsk = {}): Promise<ChannelRetryResult> {
  const body = {
    ...(ask.moreLikeThis ? { refineOp: 'more-like-this', itemPath: ask.moreLikeThis } : ask.refineOp ? { refineOp: ask.refineOp } : {}),
    ...labelBody(ask.labels),
  };
  const res = await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/channels/${encodeURIComponent(channel)}/retry`,
    fetchOpts({ method: 'POST', headers: { ...authedHeaders(), 'content-type': 'application/json' }, body: JSON.stringify(body) }));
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
export async function startCampaignChannel(campaignId: string, channel: string, labels?: ChannelLabels): Promise<ChannelStartResult> {
  const res = await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/channels/${encodeURIComponent(channel)}/start`,
    fetchOpts({ method: 'POST', headers: { ...authedHeaders(), 'content-type': 'application/json' }, body: JSON.stringify(labelBody(labels)) }));
  if (!res.ok) throw await channelActionError(res);
  const out = (await res.json()) as ChannelStartResult;
  if (typeof out?.runId !== 'string' || out.runId.length === 0) throw new ChannelRetryError('', res.status, 'bad_answer');
  return out;
}

/** ADR 1347 D9 — a search article: the research-brief run and, once it finished,
 *  the draft run (held at a person's publish gate). Server-read, never derived here. */
export interface SearchArticleRow { briefRunId: string; startedAt: string; briefStatus: string; draftRunId?: string; draftStatus?: string }
export interface SearchArticleList { articles: SearchArticleRow[]; max: number }

export async function listSearchArticles(campaignId: string): Promise<SearchArticleList> {
  const res = await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/search-articles`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) throw await channelActionError(res);
  const out = (await res.json()) as SearchArticleList;
  if (!Array.isArray(out?.articles)) throw new ChannelRetryError('', res.status, 'bad_answer');
  return out;
}

/** "Write a search article": research the topic (the brief's, unless one is given). */
export async function startSearchArticle(campaignId: string, topic?: string): Promise<{ briefRunId: string; topic: string }> {
  const res = await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/search-articles`,
    fetchOpts({ method: 'POST', headers: { ...authedHeaders(), 'content-type': 'application/json' }, body: JSON.stringify(topic && topic.trim() ? { topic: topic.trim() } : {}) }));
  if (!res.ok) throw await channelActionError(res);
  const out = (await res.json()) as { briefRunId: string; topic: string };
  if (typeof out?.briefRunId !== 'string' || !out.briefRunId) throw new ChannelRetryError('', res.status, 'bad_answer');
  return out;
}

/** Start the draft of a finished research brief (idempotent on the brief). */
export async function startSearchDraft(campaignId: string, briefRunId: string): Promise<{ draftRunId: string }> {
  const res = await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/search-articles/${encodeURIComponent(briefRunId)}/draft`,
    fetchOpts({ method: 'POST', headers: { ...authedHeaders(), 'content-type': 'application/json' }, body: '{}' }));
  if (!res.ok) throw await channelActionError(res);
  const out = (await res.json()) as { draftRunId: string };
  if (typeof out?.draftRunId !== 'string' || !out.draftRunId) throw new ChannelRetryError('', res.status, 'bad_answer');
  return out;
}

/** ADS-14 — a bulk-upload file for Google Ads Editor or Meta Ads Manager, built by
 *  the server from the campaign's approved ad copy (`GET …/ad-upload/:platform`). */
export type AdUploadPlatform = 'google' | 'meta' | 'tiktok' | 'linkedin';
/** ADR 1310 D8: `import` is a file for the platform's bulk import; `copy-sheet` is a list to paste into the platform's own template (TikTok, LinkedIn). */
export type AdUploadKind = 'import' | 'copy-sheet';
export interface AdUploadWarning { code: string; detail?: string }
/** An image the sheet names; `filename` is its name in the sheet and in the zip. */
export interface AdUploadImage { assetId: string; filename: string; contentType: string; sizeBytes: number }
export interface AdUploadFile {
  platform: AdUploadPlatform; kind: AdUploadKind; filename: string; csv: string; rows: number; groups: number;
  images: AdUploadImage[]; warnings: AdUploadWarning[];
  /** True once someone in this workspace reported this platform's file as imported. */
  verified: boolean; verifiedAt?: string;
}
export interface AdUploadOptions { finalUrl: string; dailyBudget?: string; images?: string[] }
const uploadQuery = (opts: AdUploadOptions): string => new URLSearchParams({
  finalUrl: opts.finalUrl, ...(opts.dailyBudget ? { dailyBudget: opts.dailyBudget } : {}), ...(opts.images && opts.images.length ? { images: opts.images.join(',') } : {}),
}).toString();
const uploadBase = (campaignId: string, platform: AdUploadPlatform): string => `${base}/campaigns/${encodeURIComponent(campaignId)}/ad-upload/${platform}`;

export async function getAdUploadFile(campaignId: string, platform: AdUploadPlatform, opts: AdUploadOptions): Promise<AdUploadFile> {
  const res = await fetch(`${uploadBase(campaignId, platform)}?${uploadQuery(opts)}`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) throw await channelActionError(res);
  const f = ((await res.json()) as { file?: AdUploadFile }).file;
  if (!f || typeof f.csv !== 'string' || typeof f.filename !== 'string' || f.platform !== platform) throw new ChannelRetryError('', res.status, 'bad_answer');
  return {
    ...f,
    kind: f.kind === 'copy-sheet' ? 'copy-sheet' : 'import',
    groups: typeof f.groups === 'number' ? f.groups : 1,
    images: Array.isArray(f.images) ? f.images.filter((i) => i && typeof i.filename === 'string' && typeof i.assetId === 'string') : [],
    warnings: Array.isArray(f.warnings) ? f.warnings : [],
    verified: f.verified === true,
    ...(f.verified === true && typeof f.verifiedAt === 'string' ? { verifiedAt: f.verifiedAt } : {}),
  };
}
/** Saves through a blob; never opened in this origin. */
function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url; a.download = filename; a.rel = 'noopener';
    document.body.appendChild(a); a.click(); a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
export function saveAdUploadFile(f: AdUploadFile): void {
  saveBlob(new Blob([f.csv], { type: 'text/csv;charset=utf-8' }), f.filename);
}
/** ADR 1310 D8 — the same file with the images it names, as one zip, saved. */
export async function saveAdUploadZip(campaignId: string, platform: AdUploadPlatform, opts: AdUploadOptions, filename: string): Promise<void> {
  const res = await fetch(`${uploadBase(campaignId, platform)}/zip?${uploadQuery(opts)}`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) throw await channelActionError(res);
  saveBlob(await res.blob(), filename.replace(/\.csv$/, '') + '.zip');
}
/** ADR 1310 D8 — the images a person may pick, or that the approved variant set decides them. */
export interface AdUploadImageChoice { assetId: string; name: string; contentType: string; sizeBytes: number }
export async function getAdUploadImages(campaignId: string): Promise<{ source: 'variant-set' | 'campaign'; images: AdUploadImageChoice[] }> {
  const res = await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/ad-upload-images`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) throw await channelActionError(res);
  const body = (await res.json()) as { source?: unknown; images?: unknown };
  const images = Array.isArray(body.images) ? (body.images as AdUploadImageChoice[]).filter((i) => i && typeof i.assetId === 'string' && typeof i.name === 'string') : [];
  return { source: body.source === 'variant-set' ? 'variant-set' : 'campaign', images };
}
/** ADR 1310 D8 — report that this platform's import file imported cleanly. */
export async function reportAdUploadImport(campaignId: string, platform: AdUploadPlatform): Promise<{ verifiedAt?: string }> {
  const res = await fetch(`${uploadBase(campaignId, platform)}/import-report`, fetchOpts({ method: 'POST', headers: { ...authedHeaders(), 'content-type': 'application/json' }, body: '{}' }));
  if (!res.ok) throw await channelActionError(res);
  const body = (await res.json()) as { verifiedAt?: unknown };
  return typeof body.verifiedAt === 'string' ? { verifiedAt: body.verifiedAt } : {};
}

/** GEN-05 — the checks a channel draft went through, by name (`GET …/channels/:channel/checks`). */
export const CHANNEL_CHECK_STATES = ['pass', 'warn', 'fail', 'not-checked', 'not-applicable', 'info'] as const;
export type ChannelCheckState = (typeof CHANNEL_CHECK_STATES)[number];
export interface ChannelCheckFinding { severity: 'error' | 'warning' | 'info'; text: string; items?: string[]; suggestion?: string }
/** KNO-06 (ADR 1286) — one factual claim of the draft, by source number. */
export interface ClaimEvidence { claim: string; verdict: 'supported' | 'miscited' | 'unsupported' | 'uncited'; cited: number[]; matched: number[] }
/** A source a claim names: a reference the viewer may open, or `unavailable` with its number alone. */
export type ClaimSource =
  | { n: number; collectionId: string; documentId: string; chunkIndex: number; fingerprint: string; headingPath?: string[]; pageNumber?: number; title?: string }
  | { n: number; unavailable: true };
export interface ChannelCheck { name: string; state: ChannelCheckState; findings: ChannelCheckFinding[]; detail?: Record<string, string | number>; evidence?: ClaimEvidence[]; sources?: ClaimSource[] }
/** ADR-1347 — why a reviewer rejects an item. The server holds the same closed list. */
export const REJECT_REASONS = ['off_brand', 'unsupported_claim', 'sounds_generic', 'wrong_audience', 'too_similar', 'legal_risk', 'other'] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];
/** One ad, email, post, page section or creative brief of a draft. `leftOut` says why
 *  approving the draft will not publish it. */
export interface DraftItem { path: string; text: string; leftOut?: { reasonCode: string; note?: string; line?: string } }
export type ChannelChecks =
  | { status: 'ok'; channel: string; runId: string; checkedAt?: string; score?: number; passes?: boolean; contentMissing: boolean; checks: ChannelCheck[]; items?: DraftItem[]; /** ADR 1347 D4 — what the draft was written for. */ labels?: ChannelLabels }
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

export type DraftVerdict = { text: string; format: string } & ({ verdict: 'reject'; reasonCode: RejectReason; note?: string; /** ADR 1347 D4 — the draft's labels, kept on the bank line. */ labels?: ChannelLabels } | { verdict: 'reconsider' });
/** ADR-1347 D2 — records a person's verdicts and answers how many were NOT recorded. An
 *  answer without one result per item is a failure, never read as all recorded. */
export async function recordDraftVerdicts(orgId: string, items: readonly DraftVerdict[]): Promise<number> {
  const res = await fetch(`${config.baseUrl}/host/openwop-app/campaign-brief/orgs/${encodeURIComponent(orgId)}/hooks/verdicts`, fetchOpts({ method: 'POST', headers: authedHeaders({ 'content-type': 'application/json' }), body: JSON.stringify({ items }) }));
  if (!res.ok) throw new Error(`recordDraftVerdicts returned ${res.status}`);
  const results = ((await res.json()) as { results?: Array<{ ok?: boolean }> }).results;
  if (!Array.isArray(results) || results.length !== items.length) throw new Error('recordDraftVerdicts: unreadable answer');
  return results.filter((r) => r?.ok !== true).length;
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
