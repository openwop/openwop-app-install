/**
 * Campaign Studio API client (ADR 0158). The MarketingCampaign container under
 * /host/openwop-app/campaign-orchestration/*. Reuses the shared client config; owns
 * the small briefs read the finalize picker needs.
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';

export type CampaignStatus = 'draft' | 'active' | 'paused' | 'completed' | 'archived';

export interface MessagingKernel {
  headline: string; supportingStatement: string; proofPoints: string[]; primaryCta: string; secondaryCta: string;
  tone: string; channelTones: Record<string, string>; sourceDocIds: string[]; generatedAt: string;
}
/** R2 CO-SP-7 — the campaign's planned spend rides every payload (carried from
 *  the brief at finalize). `currency` is ISO-4217, display-only. */
export interface CampaignBudget { totalMinor?: number; currency?: string; perChannel?: Record<string, number> }
export interface MarketingCampaign {
  id: string; tenantId: string; orgId: string; briefId: string; name: string; objective: string;
  brandId?: string; personaIds: string[]; kbCollectionId?: string; channels: string[];
  kernel?: MessagingKernel; status: CampaignStatus; version?: number; createdBy: string; createdAt: string; updatedAt: string;
  budget?: CampaignBudget; parentCampaignId?: string;
  /** ADR 0852 D1 — the linked project (single-campaign reads only). */
  projectId?: string;
  /** ADR 0941 D3 — catalog products this campaign sells (same org). */
  productRefs?: CampaignProductRef[];
  /** ADR 0941 D3 — system flags needing a person (e.g. a linked product was deleted). */
  attention?: CampaignAttention[];
  /** ADR 0941 D2b — the campaign's goal; the ADR 1154 Plan step needs one. */
  goal?: CampaignGoal;
  /** CMP-01 — planned start and end dates (`YYYY-MM-DD`). Planning only: nothing runs on them. */
  schedule?: CampaignSchedule;
  /** The ad account approved ads are created in, paused. Absent: they become a document. */
  adTarget?: CampaignAdTarget;
  /** CMP-01 — the owning member's user id, when the campaign has an owner. */
  ownerUserId?: string;
  /** What pausing or archiving did to the campaign's ads. Absent on a stopped
   *  campaign: it was stopped before its ads were paused with it. */
  adPause?: CampaignAdPause;
  /** Paused or archived before it became `draft` / `completed`: still stopped. */
  stoppedFrom?: 'paused' | 'archived';
}
/** Ads the server could not confirm paused. MIRRORS the backend's `AdPauseReason`
 *  (`campaign-orchestration/types.ts`). */
export type AdPauseReason = 'not_connected' | 'not_supported' | 'refused' | 'timed_out' | 'no_ad_account' | 'failed' | 'not_attempted' | 'activated_late';
export interface CampaignAdPause {
  at: string;
  unconfirmed: Array<{ platform: string; platformCampaignId: string; adAccountId?: string; name?: string; reason: AdPauseReason }>;
}
/** ADR 0941 D2b — the closed set of goal metrics. MIRRORS the backend's
 *  `GOAL_METRICS` (`campaign-orchestration/routes.ts`); a parity test pins it. */
export const CAMPAIGN_GOAL_METRICS = ['conversions', 'purchases', 'revenue', 'leads', 'qualified_leads', 'roas', 'cpa', 'cpl'] as const;
export type CampaignGoalMetric = (typeof CAMPAIGN_GOAL_METRICS)[number];
export interface CampaignGoal {
  outcome: { metric: CampaignGoalMetric; target: number; by?: string };
  mediaBudget?: { totalMinor: number; currency: string; dailyCapMinor?: number };
  guardrails?: Array<{ metric: string; op: '<=' | '>='; value: number }>;
  version: number;
}
/** What a goal edit sends: the server assigns the version; null clears the goal. */
export type CampaignGoalInput = Omit<CampaignGoal, 'version'> | null;
/** MIRRORS the backend's `CampaignAdTarget` (`campaign-orchestration/adTarget.ts`). */
export interface CampaignAdTarget {
  platform: 'meta' | 'google' | 'tiktok' | 'linkedin';
  adAccountId: string;
  landingUrl: string;
  dailyBudgetMinor: number;
  currency: string;
  pageId?: string;
  identityId?: string;
  euPoliticalAdvertising?: 'contains' | 'does_not_contain';
}
export interface CampaignProductRef { productId: string; role: 'primary' | 'secondary' }
export type CampaignAttention =
  | { reason: 'product_deleted'; productId: string; at: string }
  /** ADR 0571 D6 — the platform rejected or limited one of the campaign's ads. */
  | { reason: 'ad_delivery_issue'; platform: string; platformCampaignId: string; platformAdId?: string; state: 'rejected' | 'limited'; at: string };

/** ADR 0941 D1 — one section of `GET …/campaigns/:id/links`. A failed read is
 *  `failed` and a feature that is off is `unavailable`: neither is "not linked". */
export type LinkSection<T> =
  | { status: 'ok'; items: T[] }
  | { status: 'unavailable'; reason: 'feature_off' }
  | { status: 'failed'; error: 'read_failed' };
type LinkState = 'linked' | 'missing';
export interface CampaignLinks {
  products: LinkSection<{ productId: string; role: CampaignProductRef['role']; state: LinkState; name?: string }>;
  /** Supplied once ADR 0948 links funnels from the funnel side (`funnel.campaignId`);
   *  absent until then, and an absent section renders no row. */
  funnels?: LinkSection<{ funnelId: string; state: LinkState; name?: string; status?: string }>;
  project: LinkSection<{ projectId: string }>;
  /** `unavailable`: deleted, or a private project's file this reader cannot open. One answer
   *  for both, so it never says which. */
  assets: LinkSection<{ assetId: string; state: 'linked' | 'unavailable'; name?: string }>;
  runs: LinkSection<{ runId: string; workflowId: string; startedAt: string; role?: string; forkOf?: string; parentRunId?: string }>;
  emailSends: LinkSection<{ sendId: string; status: string; templateId: string; legacy?: true }>;
  adDispatches: LinkSection<{ platform: string; platformCampaignId: string; createdAt: string; legacy?: true }>;
  plans: LinkSection<{ canvasId: string; linkedAt: string }>;
  opsAssets: LinkSection<{ assetId: string; label: string; destination: string }>;
  assetTotal: number;
}
/** One row of the adapter's fork-stable ad dispatch ledger (campaign gap plan §5B B5). */
export interface AdDispatch {
  platform: string; platformCampaignId: string; platformAdSetId: string; platformAdId: string;
  campaignName?: string; dailyBudgetMinor?: number; createdAt: string;
  /** ORCH-G2 — WHICH ad account holds this campaign. The ledger already carries
   *  it (`DispatchLedgerRow`); without it an operator who needs to act on the
   *  platform has an opaque campaign id and nowhere to take it. */
  adAccountId?: string;
  /** ADR 0571 D4 — the last delivery status this app asked the platform for
   *  (Go Live, a spend cap, an operator), and when. Absent: unchanged since dispatch. */
  requested?: DeliveryRequest;
}
export interface DeliveryRequest { status: 'paused' | 'active'; by: 'launch' | 'cap' | 'pacing' | 'operator' | 'promotion'; at: string }
export interface BriefRef { id: string; name: string; status: string; kernel?: MessagingKernel; kernelStale?: boolean }
export interface OrgRef { orgId: string; name: string }

export class FeatureDisabledError extends Error {}
/** A refused call, with the server's `details` (`client/planLimit` reads them). */
export class CampaignStudioError extends Error {
  constructor(message: string, readonly details?: { reason?: string }) { super(message); }
}

const base = `${config.baseUrl}/host/openwop-app/campaign-orchestration`;
const jsonHeaders = (): Record<string, string> => authedHeaders({ 'content-type': 'application/json' });

async function asJson<T>(res: Response, ctx: string): Promise<T> {
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { message?: string; details?: { reason?: string } } | null;
    const detail = body?.message ?? '';
    if (res.status === 404 && /not enabled/i.test(detail)) throw new FeatureDisabledError(detail);
    throw new CampaignStudioError(detail || `${ctx} returned ${res.status}`, body?.details);
  }
  return (await res.json()) as T;
}

export async function listCampaigns(orgId?: string): Promise<MarketingCampaign[]> {
  const suffix = orgId ? `/campaigns?orgId=${encodeURIComponent(orgId)}` : '/campaigns';
  return (await asJson<{ campaigns: MarketingCampaign[] }>(await fetch(`${base}${suffix}`, fetchOpts({ headers: authedHeaders() })), 'listCampaigns')).campaigns;
}
/** ADR 1154 D3 — "New campaign": the brief and its draft campaign, created together. */
export async function createCampaignWithBrief(input: { orgId: string; name: string; productName?: string }): Promise<MarketingCampaign> {
  return (await asJson<{ campaign: MarketingCampaign }>(await fetch(`${base}/campaigns`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(input) })), 'createCampaign')).campaign;
}
/** ADR 1246 D8 / P7 — a follow-up campaign: the parent's brief copied as a draft
 *  (audience, messaging and approved message carry over), its campaign linked
 *  under the parent. Refusals keep their status and reason for the caller. */
export interface FollowUpResult { campaignId: string; briefId: string; parentCampaignId: string; resumed?: boolean }
export class FollowUpError extends Error {
  constructor(message: string, readonly status: number, readonly reason?: string, readonly details?: { reason?: string }) { super(message); }
}
export async function startFollowUp(campaignId: string, name?: string): Promise<FollowUpResult> {
  const res = await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/follow-up`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(name ? { name } : {}) }));
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { message?: string; details?: { reason?: string } } | null;
    throw new FollowUpError(body?.message || `startFollowUp returned ${res.status}`, res.status, body?.details?.reason, body?.details);
  }
  return (await res.json()) as FollowUpResult;
}
/** ADR 1154 D3 — the campaign for a brief that has none yet (create-or-return). */
export async function campaignForBrief(briefId: string): Promise<MarketingCampaign> {
  return (await asJson<{ campaign: MarketingCampaign }>(await fetch(`${base}/campaigns/for-brief`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ briefId }) })), 'campaignForBrief')).campaign;
}
export async function finalizeBrief(briefId: string): Promise<MarketingCampaign> {
  return (await asJson<{ campaign: MarketingCampaign }>(await fetch(`${base}/finalize`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ briefId }) })), 'finalize')).campaign;
}
/** CMP-01 — a campaign's planned dates. Either may be set alone. */
export interface CampaignSchedule { startDate?: string; endDate?: string }
export async function updateCampaign(id: string, patch: { name?: string; status?: CampaignStatus; productRefs?: CampaignProductRef[]; attention?: []; goal?: CampaignGoalInput; schedule?: CampaignSchedule | null; adTarget?: CampaignAdTarget | null; ownerUserId?: string | null }): Promise<MarketingCampaign> {
  return (await asJson<{ campaign: MarketingCampaign }>(await fetch(`${base}/campaigns/${encodeURIComponent(id)}`, fetchOpts({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify(patch) })), 'updateCampaign')).campaign;
}
/** CMP-01 — a campaign's owner by name. `member: false` is an owner who has since
 *  left the client. `options` (who can be made the owner) is present only for
 *  someone who can edit the campaign. */
export interface CampaignOwnerOption { userId: string; displayName: string }
export interface CampaignOwnerInfo {
  owner: { userId: string; displayName: string; member: boolean } | null;
  canAssign: boolean;
  options?: CampaignOwnerOption[];
}
export async function getCampaignOwner(id: string): Promise<CampaignOwnerInfo> {
  const body = await asJson<Partial<CampaignOwnerInfo>>(await fetch(`${base}/campaigns/${encodeURIComponent(id)}/owner`, fetchOpts({ headers: authedHeaders() })), 'getCampaignOwner');
  // An answer without the two fields every answer has is a failed read, not "no owner".
  if (body.owner === undefined || typeof body.canAssign !== 'boolean') throw new Error('getCampaignOwner: unreadable answer');
  return { owner: body.owner, canAssign: body.canAssign, ...(Array.isArray(body.options) ? { options: body.options } : {}) };
}
/** ADR 0852 — one campaign, with its linked `projectId` when it has one. */
export async function getCampaign(id: string): Promise<MarketingCampaign> {
  return (await asJson<{ campaign: MarketingCampaign }>(await fetch(`${base}/campaigns/${encodeURIComponent(id)}`, fetchOpts({ headers: authedHeaders() })), 'getCampaign')).campaign;
}
/** ADR 0852 D1 — create-or-return the campaign's linked project (needs write). */
export async function ensureCampaignProject(id: string): Promise<string> {
  return (await asJson<{ projectId: string }>(await fetch(`${base}/campaigns/${encodeURIComponent(id)}/project`, fetchOpts({ method: 'POST', headers: jsonHeaders() })), 'ensureCampaignProject')).projectId;
}
/** ADR 0941 D1 — every link of a campaign, read through each owner. */
export async function getCampaignLinks(id: string): Promise<CampaignLinks> {
  return (await asJson<{ links: CampaignLinks }>(await fetch(`${base}/campaigns/${encodeURIComponent(id)}/links`, fetchOpts({ headers: authedHeaders() })), 'getCampaignLinks')).links;
}
/** ADR 0356 P2 — the brief fields the overview's "Decided so far" reads. */
export interface WorkspaceBrief {
  id: string; name: string; status: string; productName?: string; personaIds?: string[];
  messaging?: { primaryValueProp?: string }; kernel?: MessagingKernel; kernelStale?: boolean;
}
/** ADR 0356 P2 / ADR 1246 D6 — the campaign workspace: campaign + brief + linked
 *  production plan in one read (`GET …/campaigns/:id/workspace`). A missing brief
 *  or plan is `null`; a plan whose feature is off is `null` too. */
export interface CampaignWorkspace { campaign: MarketingCampaign; brief: WorkspaceBrief | null; productionPlan: { name?: string } | null }
export async function getCampaignWorkspace(id: string): Promise<CampaignWorkspace> {
  return asJson<CampaignWorkspace>(await fetch(`${base}/campaigns/${encodeURIComponent(id)}/workspace`, fetchOpts({ headers: authedHeaders() })), 'getCampaignWorkspace');
}
export type UnconfirmedAd = CampaignAdPause['unconfirmed'][number];
/** The delete was refused: these ads could not be confirmed paused. The campaign is still there, stopped. */
export class CampaignAdsRunningError extends Error {
  constructor(message: string, readonly ads: UnconfirmedAd[]) { super(message); }
}
/** Pauses the campaign's ads, then deletes it. `keepRunning` names the ads the person
 *  accepted may keep running; any other unconfirmed ad refuses the delete. */
export async function deleteCampaign(id: string, keepRunning: readonly UnconfirmedAd[] = []): Promise<void> {
  const query = keepRunning.length > 0 ? `?keepRunning=${encodeURIComponent(keepRunning.map((a) => `${a.platform}:${a.platformCampaignId}`).join(','))}` : '';
  const res = await fetch(`${base}/campaigns/${encodeURIComponent(id)}${query}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (res.status === 409) {
    const body = (await res.clone().json().catch(() => null)) as { message?: string; details?: { reason?: string; ads?: UnconfirmedAd[] } } | null;
    if (body?.details?.reason === 'campaign_ads_running' && Array.isArray(body.details.ads)) throw new CampaignAdsRunningError(body.message ?? '', body.details.ads);
  }
  await asJson<{ deleted: boolean }>(res, 'deleteCampaign');
}
export async function listBriefs(orgId?: string): Promise<BriefRef[]> {
  // R2 CO-SP-2 — this used to `catch { return [] }`, so a failed/forbidden/
  // feature-disabled read rendered "No briefs found" in the finalize picker.
  // A failure must throw like every other function here; the caller renders it.
  const suffix = orgId ? `/briefs?orgId=${encodeURIComponent(orgId)}` : '/briefs';
  return (await asJson<{ briefs: BriefRef[] }>(await fetch(`${config.baseUrl}/host/openwop-app/campaign-brief${suffix}`, fetchOpts({ headers: authedHeaders() })), 'listBriefs')).briefs;
}
export async function listDispatches(campaignId: string): Promise<AdDispatch[]> {
  return (await asJson<{ dispatches: AdDispatch[] }>(await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/dispatches`, fetchOpts({ headers: authedHeaders() })), 'listDispatches')).dispatches;
}
/** ADS-08 — one recorded change to a campaign's ads. `from` is absent when no earlier record says what the value was. */
export interface AdChange {
  at: string; actor: string;
  kind: 'published' | 'budget' | 'paused' | 'activated' | 'ceiling' | 'approval-requested' | 'launch-not-undone';
  platform: string; platformCampaignId: string; campaignName?: string;
  budget?: { from?: number; to: number };
  delivery?: { from?: 'paused' | 'active'; to: 'paused' | 'active' };
  reason?: string;
  /** ADR 0952 D10: `from` was recorded before the change, not derived. */
  fromRecorded?: true;
  /** ADR 0952 D10: logged as intended, with no result recorded. */
  unconfirmed?: true;
}
export interface AdChangeHistory { changes: AdChange[]; truncated: boolean; campaignsNotRead: number }
export async function listAdChanges(campaignId: string): Promise<AdChangeHistory> {
  return asJson<AdChangeHistory>(await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/ad-changes`, fetchOpts({ headers: authedHeaders() })), 'listAdChanges');
}
export async function listOrgs(): Promise<OrgRef[]> {
  return (await asJson<{ orgs: OrgRef[] }>(await fetch(`${config.baseUrl}/host/openwop-app/orgs`, fetchOpts({ headers: authedHeaders() })), 'listOrgs')).orgs;
}

/** ADR 0960 D1 — the campaign command snapshot (runs, live nodes, open gates). */
export interface CommandSnapshot {
  campaign: { id: string; orgId: string; name: string; status: CampaignStatus; goalVersion?: number };
  runs: Array<{ runId: string; workflowId: string; role: string; status: string; startedAt: string; definitionRevision?: string; parentRunId?: string; costUsd?: number }>;
  runsTruncated: boolean;
  /** AGT-02 — AI cost of the listed runs. Absent from a backend older than this field. */
  aiCost?: { usd: number | null; pricedRuns: number; unpricedRuns: number; liveRuns: number };
  nodes: Array<{ runId: string; nodeId: string; status: 'running' | 'completed' | 'failed' | 'suspended' }>;
  nodesTruncated: boolean;
  gates: Array<{ interruptId: string; runId: string; nodeId: string; kind: string; createdAt: string; ageMs: number }>;
  gatesTruncated: boolean;
  unavailable: Record<string, string>;
  generatedAt: string;
}
export async function getCommand(campaignId: string): Promise<CommandSnapshot> {
  return (await asJson<{ command: CommandSnapshot }>(await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/command`, fetchOpts({ headers: authedHeaders() })), 'getCommand')).command;
}
/** ADR 0960 D3 — the definition a campaign run executed (pinned revision, else head). */
export async function getCommandRunDefinition(campaignId: string, runId: string): Promise<{ runId: string; workflowId: string; definition: unknown }> {
  return asJson<{ runId: string; workflowId: string; definition: unknown }>(await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/command/runs/${encodeURIComponent(runId)}/definition`, fetchOpts({ headers: authedHeaders() })), 'getCommandRunDefinition');
}

export const CAMPAIGN_STATUSES: ReadonlyArray<CampaignStatus> = ['draft', 'active', 'paused', 'completed', 'archived'];
/** The Campaign Strategist agent the chat deep-link scopes to (ADR 0058). */
export const CAMPAIGN_STRATEGIST_AGENT = 'vendor.openwop-app.campaign-orchestration.agents.campaign-strategist';
/** ADR 1246 D7 — the Create step's "Ask the Creative Director" (the one chat, scoped). */
export const CREATIVE_DIRECTOR_AGENT = 'vendor.openwop-app.campaign-studio.agents.creative-director';

/** ADR 0941 D5 — the deep-linkable campaign detail. */
export const campaignDetailPath = (id: string): string => `/campaign-studio/campaigns/${encodeURIComponent(id)}`;
/** ADR 0948 P3a — the Funnel Architect (funnels' agent pack); pinned against
 *  `features/funnels/FunnelArchitectPanel.tsx` FUNNEL_ARCHITECT_AGENT_ID by test. */
export const FUNNEL_ARCHITECT_AGENT = 'vendor.openwop-app.funnels.agents.funnel-architect';
