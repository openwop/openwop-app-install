/**
 * The plan↔campaign link client (ADR 0941 P2; the ADR 0570 follow-up UI, recorded
 * under ADR 1246 P3). ONE writer on the server,
 * `PUT/DELETE …/campaign-studio/orgs/:orgId/canvases/:canvasId/campaign`, which
 * refuses a dangling or other-client campaign (uniform 404) and a caller without
 * write on the plan (403). The Plan step's picker reads `GET …/campaign-studio/orgs/:orgId/plans`
 * through its own twin client.
 *
 * A failed read THROWS. It is never folded into "not linked" (ADR 0570 D3, adopted
 * by `campaignLinks.ts`): the caller shows a failure, not an empty link.
 *
 * The campaign reads below call campaign-orchestration's routes over HTTP rather
 * than importing its client: each feature package stays excludable from a build
 * (ADR 1106 D4 import closure). Its twin on the campaign side is
 * `campaign-orchestration/planLinksClient.ts`.
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';

const base = `${config.baseUrl}/host/openwop-app/campaign-studio/orgs`;
const campaignsBase = `${config.baseUrl}/host/openwop-app/campaign-orchestration/campaigns`;
const linkUrl = (orgId: string, canvasId: string): string => `${base}/${encodeURIComponent(orgId)}/canvases/${encodeURIComponent(canvasId)}/campaign`;

async function asJson<T>(res: Response, ctx: string): Promise<T> {
  if (!res.ok) {
    let detail = '';
    try { detail = ((await res.json()) as { message?: string })?.message ?? ''; } catch { /* non-JSON */ }
    throw new PlanLinkError(detail || `${ctx} returned ${res.status}`, res.status);
  }
  return (await res.json()) as T;
}

/** A refused or failed call, with its HTTP status (403 = no write on the plan). */
export class PlanLinkError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/** The campaign this plan is part of, or null when it is in none. Throws on a failed read. */
export async function getPlanCampaign(orgId: string, canvasId: string): Promise<string | null> {
  return (await asJson<{ campaignId: string | null }>(await fetch(linkUrl(orgId, canvasId), fetchOpts({ headers: authedHeaders() })), 'getPlanCampaign')).campaignId;
}

/** Link (or move) the plan to a campaign of the same org. */
export async function linkPlan(orgId: string, canvasId: string, campaignId: string): Promise<string> {
  const res = await fetch(linkUrl(orgId, canvasId), fetchOpts({ method: 'PUT', headers: authedHeaders({ 'content-type': 'application/json' }), body: JSON.stringify({ campaignId }) }));
  return (await asJson<{ campaignId: string }>(res, 'linkPlan')).campaignId;
}

/** Take the plan out of its campaign. */
export async function unlinkPlan(orgId: string, canvasId: string): Promise<void> {
  await asJson<{ cleared: boolean }>(await fetch(linkUrl(orgId, canvasId), fetchOpts({ method: 'DELETE', headers: authedHeaders() })), 'unlinkPlan');
}

/** The few campaign fields the plan editor shows. */
export interface CampaignRef { id: string; name: string; status: string }

/** The in-app page of a campaign (campaign-orchestration's detail route). */
export const campaignPagePath = (id: string): string => `/campaign-studio/campaigns/${encodeURIComponent(id)}`;

/** The campaigns of one org (to pick from). */
export async function listOrgCampaigns(orgId: string): Promise<CampaignRef[]> {
  const r = await asJson<{ campaigns: CampaignRef[] }>(await fetch(`${campaignsBase}?orgId=${encodeURIComponent(orgId)}`, fetchOpts({ headers: authedHeaders() })), 'listOrgCampaigns');
  return r.campaigns.map((c) => ({ id: c.id, name: c.name, status: c.status }));
}

/** One campaign, for its name. */
export async function getCampaignRef(id: string): Promise<CampaignRef> {
  const c = (await asJson<{ campaign: CampaignRef }>(await fetch(`${campaignsBase}/${encodeURIComponent(id)}`, fetchOpts({ headers: authedHeaders() })), 'getCampaignRef')).campaign;
  return { id: c.id, name: c.name, status: c.status };
}
