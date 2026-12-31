/**
 * ADR-1307 D6 — client change requests that wait on the agency, for the one inbox.
 *
 * The same section the Campaign Studio home shows (`GET …/campaign-orchestration/
 * attention`): the server decides which requests this person may act on. The shell
 * cannot import a feature a distribution may leave out (ADR 0630), so this small
 * client is its own; the shapes mirror `campaign-orchestration/progressClient.ts`.
 */
import { authedHeaders, config, fetchOpts } from '../client/config.js';

export interface ClientRequestItem {
  orgId: string; clientName: string; requestId: string;
  reason: 'needs_facts' | 'ready_to_send';
  text: string; updatedAt: string;
}

/** `truncated`: more wait than `items` holds; the rest are in Operations. */
export interface ClientRequests { items: ClientRequestItem[]; truncated: boolean }
const NONE: ClientRequests = { items: [], truncated: false };

/** The requests waiting on the caller. Empty when the feature is off (a 404, or
 *  `unavailable`); throws when they could not be read, so the inbox can say so. */
export async function listClientRequests(): Promise<ClientRequests> {
  const res = await fetch(`${config.baseUrl}/host/openwop-app/campaign-orchestration/attention?source=clientRequests`, fetchOpts({ headers: authedHeaders() }));
  if (res.status === 404) return NONE;
  if (!res.ok) throw new Error(`listClientRequests returned ${res.status}`);
  const body = (await res.json()) as { attention?: { clientRequests?: { status: string; items?: ClientRequestItem[]; truncated?: boolean } } };
  const source = body.attention?.clientRequests;
  if (!source || source.status === 'unavailable') return NONE;
  if (source.status !== 'ok') throw new Error('client requests could not be read');
  return { items: source.items ?? [], truncated: source.truncated === true };
}

/** The request in Operations: its client selected, the request in view. */
export const clientRequestPath = (i: Pick<ClientRequestItem, 'orgId' | 'requestId'>): string =>
  `/campaign-ops?${new URLSearchParams({ org: i.orgId, request: i.requestId }).toString()}`;
