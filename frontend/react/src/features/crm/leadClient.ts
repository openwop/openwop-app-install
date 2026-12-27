/**
 * ADR 0954 D10 — one client's leads: the queue, why a lead has its grade, and how
 * it was assigned. Under /host/openwop-app/crm/clients/:orgId/leads. A client the
 * caller may not read answers 404, the same as one that does not exist.
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';
import { CrmRequestError } from './crmRequestError.js';

/** The sub-capability toggle the routes need beside `crm`. */
export const LEAD_INTEL_TOGGLE = 'crm.lead-intelligence';

export type LeadResponseState = 'overdue' | 'waiting' | 'unassigned' | 'met' | 'no-target' | 'unknown' | 'closed';
export interface Lead {
  contactId: string;
  orgId: string;
  source: string;
  status: 'new' | 'working' | 'closed';
  owner?: string;
  /** The routing round that made the current assignment. */
  assignedRoutingEpoch?: number;
  /** null = the caller may see the lead but not the contact behind it. */
  contact: { name: string; company?: string } | null;
  response: { state: LeadResponseState; dueAt?: string; firstTouchAt?: string };
  /** null = not graded yet. */
  grade: { band: string; score: number; modelId: string; modelVersion: number; computedAt?: string; truncated: boolean } | null;
}

export interface LeadGradeExplanation {
  projection: {
    band?: string; score?: number; modelId?: string; modelVersion?: number; computedAt?: string; truncated?: boolean;
    parts?: Record<string, { raw: number; weighted: number }>;
  } | null;
  /** The lead's facts changed since the grade was made. */
  stale: boolean;
  signals: Array<{ signalId: string; label: string; weight: number; cap?: number }>;
  criteria: Array<{ criterionId: string; label: string; answer: string | number | null; met: boolean | null }>;
}

export interface LeadRoutingRecord {
  chosen: string | null;
  strategy: string | null;
  policyVersion: number | null;
  decidedAt: string;
  skipped: Array<{ subject: string; reason: 'not_eligible' | 'at_capacity' | 'previous_owner' }>;
}

const base = (orgId: string): string => `${config.baseUrl}/host/openwop-app/crm/clients/${encodeURIComponent(orgId)}/leads`;

async function asJson<T>(res: Response, ctx: string): Promise<T> {
  if (!res.ok) throw new CrmRequestError(`${ctx} returned ${res.status}`, res.status);
  return (await res.json()) as T;
}

export interface LeadQueue {
  leads: Lead[];
  /** The groups with more leads than `limit`; their counts are not totals. */
  capped: Array<'overdue' | 'unassigned' | 'other'>;
  limit: number;
}

/** The client's leads in queue order: overdue first (the server's order). `lead` is
 *  returned even when its group is longer than the limit. */
export async function listLeads(orgId: string, lead?: string | null): Promise<LeadQueue> {
  const res = await fetch(`${base(orgId)}${lead ? `?lead=${encodeURIComponent(lead)}` : ''}`, fetchOpts({ headers: authedHeaders() }));
  return asJson<LeadQueue>(res, 'listLeads');
}

export async function explainLeadGrade(orgId: string, contactId: string): Promise<LeadGradeExplanation> {
  const res = await fetch(`${base(orgId)}/${encodeURIComponent(contactId)}/grade?explain=1`, fetchOpts({ headers: authedHeaders() }));
  return asJson<LeadGradeExplanation>(res, 'explainLeadGrade');
}

/** Start a new grading run. The grade changes when the run finishes. */
export async function gradeLeadAgain(orgId: string, contactId: string): Promise<{ runId: string }> {
  const res = await fetch(`${base(orgId)}/${encodeURIComponent(contactId)}/grade`, fetchOpts({
    method: 'POST', headers: authedHeaders({ 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }), body: '{}',
  }));
  return asJson<{ runId: string }>(res, 'gradeLeadAgain');
}

export async function getLeadRouting(orgId: string, contactId: string, epoch: number): Promise<LeadRoutingRecord> {
  const res = await fetch(`${base(orgId)}/${encodeURIComponent(contactId)}/routing/${epoch}`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ decision: LeadRoutingRecord }>(res, 'getLeadRouting')).decision;
}

/** One lead's address. The backend's lead notices use the same one (`leadUrl.ts`). */
export const leadPath = (orgId: string, contactId: string): string =>
  `/crm?tab=leads&client=${encodeURIComponent(orgId)}&lead=${encodeURIComponent(contactId)}`;
