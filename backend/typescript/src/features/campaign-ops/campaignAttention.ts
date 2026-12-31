/**
 * ADR 1154 P6 (user decision 2026-12-19) — client change requests that wait on
 * the agency, offered to the Campaign Studio home's "Needs you" and to a
 * campaign's Review step through the host attention seam (`host/campaignAttention.ts`).
 *
 * Two states wait on the agency, not on the client:
 *  - `needs_facts`: the planner asked questions only the agency can answer;
 *  - `ready_to_send`: a change set is prepared for the request's current version
 *    and nobody has sent it for review yet.
 * A change set already IN review is not repeated here: its approval row carries
 * the request's campaign (`approval.ts`), so it is in the Review step's own list
 * and its "waiting" count.
 *
 * Access is this feature's own predicate (`clientScopeChecker`, the one every
 * client route decides through) at `workspace:write`, the scope answering and
 * sending for review need: "Needs you" lists what the caller can act on.
 * A client without a `ClientAccount` is never read.
 */
import { registerCampaignAttention } from '../../host/campaignAttention.js';
import { listClients } from './clientService.js';
import { listRequests } from './requestService.js';
import { listChangeSets } from './changeSetService.js';
import { clientScopeChecker, CAMPAIGN_OPS_TOGGLE } from './routes.js';

export interface ClientRequestAttention {
  orgId: string;
  clientName: string;
  requestId: string;
  campaignId?: string;
  reason: 'needs_facts' | 'ready_to_send';
  /** The request's own words, cut to a line. */
  text: string;
  updatedAt: string;
}

declare module '../../host/campaignAttention.js' {
  interface CampaignAttentionMap { clientRequests: ClientRequestAttention }
}

/** Items per read. The newest first; the read says `truncated` when more wait, and
 *  they are in Operations. */
export const MAX_ATTENTION_ITEMS = 50;
const TEXT_MAX = 140;

/** A request's own words, cut to a line. */
export const requestLine = (text: string): string => {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > TEXT_MAX ? `${one.slice(0, TEXT_MAX - 1)}…` : one;
};

export function registerClientRequestAttention(): void {
  registerCampaignAttention('clientRequests', {
    featureId: CAMPAIGN_OPS_TOGGLE,
    read: async ({ req, tenantId, orgId, campaignId }) => {
      const mayAct = await clientScopeChecker(req);
      const clients = (await listClients(tenantId)).filter((c) => !orgId || c.orgId === orgId);
      const out: ClientRequestAttention[] = [];
      for (const client of clients) {
        if (!(await mayAct(client.orgId, 'workspace:write'))) continue;
        const [requests, changeSets] = await Promise.all([listRequests(tenantId, client.orgId), listChangeSets(tenantId, client.orgId)]);
        const readyFor = new Set(changeSets.filter((cs) => cs.status === 'proposed').map((cs) => `${cs.requestId}@${cs.requestVersion}`));
        for (const r of requests) {
          if (campaignId && r.campaignId !== campaignId) continue;
          const reason = r.status === 'needs_facts' ? 'needs_facts'
            : r.status === 'proposed' && readyFor.has(`${r.requestId}@${r.version}`) ? 'ready_to_send'
              : null;
          if (!reason) continue;
          out.push({
            orgId: client.orgId, clientName: client.displayName, requestId: r.requestId,
            ...(r.campaignId ? { campaignId: r.campaignId } : {}),
            reason, text: requestLine(r.text), updatedAt: r.updatedAt,
          });
        }
      }
      out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return { items: out.slice(0, MAX_ATTENTION_ITEMS), truncated: out.length > MAX_ATTENTION_ITEMS };
    },
  });
}
