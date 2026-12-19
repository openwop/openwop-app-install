/**
 * The campaign side of the plan↔campaign link (the ADR 0570 follow-up, recorded
 * under ADR 1246 P3): the Plan step's "Link a plan", its Unlink, and the org's plan
 * list. They call Campaign Studio's routes over HTTP, never its client module, so
 * each feature package stays excludable from a build (ADR 1106 D4 import closure).
 * Its twin is `campaign-studio/planLinkClient.ts`.
 *
 * ONE writer on the server, `PUT/DELETE …/campaign-studio/orgs/:orgId/canvases/:canvasId/campaign`
 * (ADR 0941 P2): another client's plan or campaign is a uniform 404, a caller
 * without write on the plan gets 403. A failed read THROWS; it is never "no plans".
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';

const base = `${config.baseUrl}/host/openwop-app/campaign-studio/orgs`;
const linkUrl = (orgId: string, canvasId: string): string => `${base}/${encodeURIComponent(orgId)}/canvases/${encodeURIComponent(canvasId)}/campaign`;

/** One plan the campaign's org may link, with the campaign it is in (this org's), if any. */
export interface PlanRow { canvasId: string; name?: string; updatedAt: string; campaignId: string | null }

/** A refused or failed call, with its HTTP status (403 = no write on the plan). */
export class PlanLinkError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function asJson<T>(res: Response, ctx: string): Promise<T> {
  if (!res.ok) {
    let detail = '';
    try { detail = ((await res.json()) as { message?: string })?.message ?? ''; } catch { /* non-JSON */ }
    throw new PlanLinkError(detail || `${ctx} returned ${res.status}`, res.status);
  }
  return (await res.json()) as T;
}

/** The org's plans (the newest 200; `q` searches all of them first). */
export async function listPlans(orgId: string, opts: { q?: string } = {}, signal?: AbortSignal): Promise<{ plans: PlanRow[]; total: number }> {
  const qs = opts.q ? `?q=${encodeURIComponent(opts.q)}` : '';
  return asJson(await fetch(`${base}/${encodeURIComponent(orgId)}/plans${qs}`, fetchOpts({ headers: authedHeaders(), ...(signal ? { signal } : {}) })), 'listPlans');
}

/** Link (or move) a plan of the campaign's org to the campaign. */
export async function linkPlan(orgId: string, canvasId: string, campaignId: string): Promise<string> {
  const res = await fetch(linkUrl(orgId, canvasId), fetchOpts({ method: 'PUT', headers: authedHeaders({ 'content-type': 'application/json' }), body: JSON.stringify({ campaignId }) }));
  return (await asJson<{ campaignId: string }>(res, 'linkPlan')).campaignId;
}

/** Take a plan out of its campaign. */
export async function unlinkPlan(orgId: string, canvasId: string): Promise<void> {
  await asJson<{ cleared: boolean }>(await fetch(linkUrl(orgId, canvasId), fetchOpts({ method: 'DELETE', headers: authedHeaders() })), 'unlinkPlan');
}
