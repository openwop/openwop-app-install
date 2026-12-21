/**
 * ADR 1257 (Campaign Studio LIF-02) — the scheduled-send routes. Its own module so
 * the page's existing client mocks stay whole: nothing here is read until a person
 * opens the schedule panel or presses one of its buttons.
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';
import type { CampaignScheduleSummary } from './emailClient.js';

export interface ScheduleReadiness { toggle: boolean; approved: boolean; testSend: boolean; sender: boolean; postalAddress: boolean }

/** A refusal with the server's reason code (`test_send_required`, `schedule_started`, …). */
export class ScheduleError extends Error {
  constructor(readonly reason: string, readonly status: number) { super(`schedule_${reason}`); }
}

const root = (): string => `${config.baseUrl}/host/openwop-app`;
const url = (orgId: string, campaignId: string, tail = ''): string =>
  `${root()}/email/orgs/${encodeURIComponent(orgId)}/campaigns/${encodeURIComponent(campaignId)}/schedule${tail}`;

async function call<T>(input: string, init: RequestInit): Promise<T> {
  const res = await fetch(input, fetchOpts(init));
  if (!res.ok) {
    let reason = 'other';
    try {
      const env = (await res.json()) as { details?: { reason?: unknown }; error?: unknown };
      if (typeof env.details?.reason === 'string') reason = env.details.reason;
      else if (typeof env.error === 'string') reason = env.error;
    } catch { /* non-JSON */ }
    throw new ScheduleError(reason, res.status);
  }
  return (await res.json()) as T;
}

const json = (): Record<string, string> => authedHeaders({ 'content-type': 'application/json' });

export async function getScheduleReadiness(orgId: string, campaignId: string): Promise<{ schedule: CampaignScheduleSummary | null; readiness: ScheduleReadiness; clientZone?: string }> {
  return call(url(orgId, campaignId), { headers: authedHeaders() });
}
/** ADR 1257 P2 — a recipient-local schedule: the same wall-clock time on each recipient's clock. */
export interface RecipientLocalWhen { kind: 'recipient-local'; localDate: string; localTime: string }
/** `at` is a UTC ISO time (everyone at once), or a recipient-local date and time. */
export async function scheduleCampaign(orgId: string, campaignId: string, when: string | RecipientLocalWhen): Promise<CampaignScheduleSummary> {
  const body = typeof when === 'string' ? { at: when } : when;
  return (await call<{ schedule: CampaignScheduleSummary }>(url(orgId, campaignId), { method: 'POST', headers: json(), body: JSON.stringify(body) })).schedule;
}
export async function cancelSchedule(orgId: string, campaignId: string): Promise<CampaignScheduleSummary> {
  return (await call<{ schedule: CampaignScheduleSummary }>(url(orgId, campaignId), { method: 'DELETE', headers: authedHeaders() })).schedule;
}
export async function stopSchedule(orgId: string, campaignId: string): Promise<CampaignScheduleSummary> {
  return (await call<{ schedule: CampaignScheduleSummary }>(url(orgId, campaignId, '/hold'), { method: 'POST', headers: json(), body: '{}' })).schedule;
}
export async function resumeSchedule(orgId: string, campaignId: string): Promise<CampaignScheduleSummary> {
  return (await call<{ schedule: CampaignScheduleSummary }>(url(orgId, campaignId, '/resume'), { method: 'POST', headers: json(), body: '{}' })).schedule;
}
