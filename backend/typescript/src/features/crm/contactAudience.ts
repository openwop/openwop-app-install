/**
 * ADR 1256 P4 (Q2, user decision 2026-12-20) — who a send or fan-out in one org
 * may reach. The ONE rule: email sends, their review estimate and journey
 * segment fan-out all call it, so they cannot disagree about a recipient.
 *
 * - A campaign in a Campaign Studio CLIENT (an org with a client account,
 *   including the house client) reaches only that client's contacts.
 * - A campaign in an org that is NOT a client (a single business's own org)
 *   reaches its own contacts plus the not-assigned ones, so a workspace that
 *   never set up clients keeps sending as before the per-client change.
 * - A not-assigned contact is never reached by a client's campaign: it was
 *   captured before contacts belonged to clients, and may be another client's.
 *
 * `leftOut` counts the not-assigned contacts the rule excluded, so the review
 * card and the email page can say so and point at the assign screen instead of
 * the audience silently shrinking.
 */
import { campaignClientOf } from '../../host/campaignClients.js';
import type { Contact } from './contactsService.js';

export interface OrgAudience {
  /** The org is a Campaign Studio client. */
  client: boolean;
  /** True when this org's sends may reach `c`. */
  reaches: (c: Pick<Contact, 'orgId'>) => boolean;
}

export async function orgAudience(tenantId: string, orgId: string): Promise<OrgAudience> {
  const client = (await campaignClientOf(tenantId, orgId)) !== null;
  return {
    client,
    reaches: client
      ? (c) => c.orgId === orgId
      : (c) => c.orgId === orgId || !c.orgId,
  };
}

/** Apply the rule to a candidate list: who is reached, and how many
 *  not-assigned contacts it excluded. */
export function applyOrgAudience<T extends Pick<Contact, 'orgId'>>(audience: OrgAudience, candidates: readonly T[]): { reached: T[]; leftOutNotAssigned: number } {
  const reached: T[] = [];
  let leftOutNotAssigned = 0;
  for (const c of candidates) {
    if (audience.reaches(c)) reached.push(c);
    else if (!c.orgId) leftOutNotAssigned += 1;
  }
  return { reached, leftOutNotAssigned };
}
