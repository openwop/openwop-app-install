/**
 * ADR 0961 — client for /host/openwop-app/campaign-autopilot/*. Reuses the shared
 * client config; owns only the autopilot's two calls.
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';

export type PreflightItemId = 'brief' | 'brief-complete' | 'brief-setup' | 'ad-account' | 'channel-features' | 'goal';
export interface PreflightItem { id: PreflightItemId; status: 'ok' | 'missing' | 'warn'; blocking: boolean; missing?: string[] }
export interface Preflight { campaignId: string; ready: boolean; items: PreflightItem[] }
export interface LaunchAiInput { credentialRef: string; provider?: string; model?: string }
export interface LaunchResult { runId: string; campaignId: string; reused: boolean }

/** A failed call, carrying the HTTP status so the UI can say why. */
export class AutopilotError extends Error {
  constructor(readonly status: number, message: string, readonly reason?: string) { super(message); }
}

const base = `${config.baseUrl}/host/openwop-app/campaign-autopilot/campaigns`;

async function asJson<T>(res: Response, ctx: string): Promise<T> {
  if (!res.ok) {
    let detail = '';
    let reason: string | undefined;
    try {
      const body = await res.json() as { message?: string; details?: { reason?: string }; error?: { message?: string; details?: { reason?: string } } | string };
      const nested = body.error && typeof body.error === 'object' ? body.error : undefined;
      detail = body.message ?? nested?.message ?? '';
      reason = body.details?.reason ?? nested?.details?.reason;
    } catch { /* non-JSON */ }
    throw new AutopilotError(res.status, detail || `${ctx} returned ${res.status}`, reason);
  }
  return (await res.json()) as T;
}

/** The checklist, plus whether the caller may launch (advisory; launch re-checks). */
export async function getPreflight(campaignId: string): Promise<{ preflight: Preflight; canLaunch: boolean }> {
  const out = await asJson<{ preflight: Preflight; canLaunch?: boolean }>(await fetch(`${base}/${encodeURIComponent(campaignId)}/preflight`, fetchOpts({ headers: authedHeaders() })), 'preflight');
  return { preflight: out.preflight, canLaunch: out.canLaunch === true };
}

export async function launchAutopilot(campaignId: string, ai?: LaunchAiInput): Promise<LaunchResult> {
  return asJson<LaunchResult>(await fetch(`${base}/${encodeURIComponent(campaignId)}/launch`, fetchOpts({ method: 'POST', headers: authedHeaders(ai ? { 'content-type': 'application/json' } : undefined), ...(ai ? { body: JSON.stringify({ ai }) } : {}) })), 'launch');
}

// ── ADR 1154 D8 — the launch run (go live) ──────────────────────────────────

export type LaunchChannel = 'landing_page' | 'ad_variants' | 'email_sequence' | 'creative_briefs' | 'social_posts' | 'sms';
export type ChannelOutcomeState = 'drafting' | 'awaiting-review' | 'approved' | 'rejected' | 'published';
export type LaunchBlocker =
  | { reason: 'campaign-closed'; status: string }
  | { reason: 'channel-not-approved'; channel: LaunchChannel; state: ChannelOutcomeState }
  /** ADR 1154 D2 — a blocking preflight item that is not ok (an incomplete brief, …). */
  | { reason: 'preflight'; item: string; missing?: string[] };
export interface LaunchPlan {
  ready: boolean;
  blockers: LaunchBlocker[];
  ads: Array<{ platform: string; adAccountId: string; platformCampaignId: string }>;
  adsWithoutAccount: number;
  handoffs: Array<{ channel: LaunchChannel; state: ChannelOutcomeState | 'unknown' }>;
}
export interface GoLiveResult { runId: string; campaignId: string; reused: boolean }

/** ADR 1246 D5 — a launch set for later. The checks run when it comes due. */
export interface ScheduledLaunch {
  launchAt: string;
  scheduledBy: string;
  /** `pending`: not due yet. `started`: the launch run started. `skipped`: due, and not started. */
  state: 'pending' | 'started' | 'skipped';
  runId?: string;
  skipReason?: string;
}

/** The launch plan, plus whether the caller may launch (advisory; go-live re-checks), and any launch set for later. */
export async function getLaunchPlan(campaignId: string): Promise<{ plan: LaunchPlan; canLaunch: boolean; scheduled: ScheduledLaunch | null }> {
  const out = await asJson<{ plan: LaunchPlan; canLaunch?: boolean; scheduled?: ScheduledLaunch | null }>(await fetch(`${base}/${encodeURIComponent(campaignId)}/launch-plan`, fetchOpts({ headers: authedHeaders() })), 'launch plan');
  return { plan: out.plan, canLaunch: out.canLaunch === true, scheduled: out.scheduled ?? null };
}

/** Set or move the launch time (an ISO instant). */
export async function scheduleLaunch(campaignId: string, launchAt: string): Promise<ScheduledLaunch> {
  const out = await asJson<{ scheduled: ScheduledLaunch }>(await fetch(`${base}/${encodeURIComponent(campaignId)}/launch-schedule`, fetchOpts({ method: 'PUT', headers: authedHeaders({ 'content-type': 'application/json' }), body: JSON.stringify({ launchAt }) })), 'schedule launch');
  return out.scheduled;
}

/** Clear the launch time. */
export async function cancelScheduledLaunch(campaignId: string): Promise<boolean> {
  const out = await asJson<{ cancelled: boolean }>(await fetch(`${base}/${encodeURIComponent(campaignId)}/launch-schedule`, fetchOpts({ method: 'DELETE', headers: authedHeaders() })), 'cancel scheduled launch');
  return out.cancelled === true;
}

export async function goLive(campaignId: string): Promise<GoLiveResult> {
  return asJson<GoLiveResult>(await fetch(`${base}/${encodeURIComponent(campaignId)}/go-live`, fetchOpts({ method: 'POST', headers: authedHeaders() })), 'go live');
}
