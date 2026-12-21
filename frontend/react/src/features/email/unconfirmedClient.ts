/**
 * ADR 1266 P4 (Campaign Studio LIF-06) — the people of a campaign's current send whose
 * email the provider never confirmed, and Send again / Drop for a held one.
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';
import type { Campaign } from './emailClient.js';

export type UnconfirmedState = 'waiting' | 'ready_to_retry' | 'held';
export interface UnconfirmedPerson { contactId: string; state: UnconfirmedState; since: string; name?: string; email?: string }

/** A refusal with the server's reason code (`unconfirmed_not_held`, …) or error code. */
export class UnconfirmedError extends Error {
  constructor(readonly reason: string, readonly status: number) { super(`unconfirmed_${reason}`); }
}

const url = (orgId: string, campaignId: string, tail = ''): string =>
  `${config.baseUrl}/host/openwop-app/email/orgs/${encodeURIComponent(orgId)}/campaigns/${encodeURIComponent(campaignId)}/unconfirmed${tail}`;

async function call<T>(input: string, init: RequestInit): Promise<T> {
  const res = await fetch(input, fetchOpts(init));
  if (!res.ok) {
    let reason = 'other';
    try {
      const env = (await res.json()) as { details?: { reason?: unknown }; error?: unknown };
      if (typeof env.details?.reason === 'string') reason = env.details.reason;
      else if (typeof env.error === 'string') reason = env.error;
    } catch { /* non-JSON */ }
    throw new UnconfirmedError(reason, res.status);
  }
  return (await res.json()) as T;
}

export async function listUnconfirmed(orgId: string, campaignId: string): Promise<UnconfirmedPerson[]> {
  return (await call<{ people: UnconfirmedPerson[] }>(url(orgId, campaignId), { headers: authedHeaders() })).people;
}
export async function sendUnconfirmedAgain(orgId: string, campaignId: string, contactId: string): Promise<Campaign | null> {
  return (await call<{ campaign: Campaign | null }>(url(orgId, campaignId, `/${encodeURIComponent(contactId)}/send-again`), { method: 'POST', headers: authedHeaders({ 'content-type': 'application/json' }), body: '{}' })).campaign;
}
export async function dropUnconfirmed(orgId: string, campaignId: string, contactId: string): Promise<Campaign | null> {
  return (await call<{ campaign: Campaign | null }>(url(orgId, campaignId, `/${encodeURIComponent(contactId)}/drop`), { method: 'POST', headers: authedHeaders({ 'content-type': 'application/json' }), body: '{}' })).campaign;
}
