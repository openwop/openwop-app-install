/**
 * ADR 0957 P0 — client reports API client: report definitions and frozen
 * draft reports under `/host/openwop-app/campaign-ops/clients/:orgId/…`.
 * Loads with the lazy Reports section. Failures throw `CampaignOpsError`
 * (a 404 "not enabled" means the workspace has no client reports).
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';
import { asJson } from './campaignOpsClient.js';

export type ReportSectionKind = 'kpi' | 'attribution' | 'email';
export type ReportPeriodKind = 'month' | 'week' | 'custom';

export interface ReportDefinition {
  definitionId: string; orgId: string; title: string; version: number;
  campaignIds: string[] | 'all';
  sections: Array<{ kind: ReportSectionKind; key: string; params: Record<string, string> }>;
  period: { kind: ReportPeriodKind; timezone: string };
  updatedAt: string;
}

export interface ReportLineage { source: string; computedAt: string; rows?: number; notes?: string[] }
export interface ReportMetric { value: number | null; unit: 'count' | 'currency' | 'ratio' | 'duration'; currency?: string; previous: number | null; lineage: ReportLineage }
export interface ReportTable { columns: string[]; rows: Array<Record<string, string | number | null>>; lineage: ReportLineage }

export interface ClientReport {
  reportId: string; definitionId: string; definitionVersion: number; title: string;
  periodStart: string; periodEnd: string;
  snapshot: { metrics: Record<string, ReportMetric>; tables: Record<string, ReportTable> };
  snapshotHash: string;
  status: 'draft' | 'in_review' | 'published' | 'withdrawn';
  generatedAt: string;
}

const base = (orgId: string): string => `${config.baseUrl}/host/openwop-app/campaign-ops/clients/${encodeURIComponent(orgId)}`;
const get = async <T>(url: string): Promise<T> => asJson<T>(await fetch(url, fetchOpts({ headers: authedHeaders() })));
const post = async <T>(url: string, body: unknown): Promise<T> =>
  asJson<T>(await fetch(url, fetchOpts({ method: 'POST', headers: authedHeaders({ 'content-type': 'application/json' }), body: JSON.stringify(body) })));

export async function listDefinitions(orgId: string): Promise<ReportDefinition[]> {
  return (await get<{ definitions: ReportDefinition[] }>(`${base(orgId)}/report-definitions`)).definitions;
}
export async function createDefinition(orgId: string, body: { title: string; sections: Array<{ kind: ReportSectionKind }>; period: { kind: ReportPeriodKind; timezone: string } }): Promise<ReportDefinition> {
  return (await post<{ definition: ReportDefinition }>(`${base(orgId)}/report-definitions`, body)).definition;
}
/** Delete a definition with its schedule and unissued drafts. Issued reports and their links stay. */
export async function deleteDefinition(orgId: string, definitionId: string): Promise<{ draftsDeleted: number }> {
  return asJson(await fetch(`${base(orgId)}/report-definitions/${encodeURIComponent(definitionId)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() })));
}
export async function computeReport(orgId: string, definitionId: string): Promise<ClientReport> {
  return (await post<{ report: ClientReport }>(`${base(orgId)}/report-definitions/${encodeURIComponent(definitionId)}/reports`, {})).report;
}
/** ADR 0957 D2 — start the client-report workflow: compute, the client's review
 *  gate (report.publish), then publish once approved. */
export async function sendReportForReview(orgId: string, definitionId: string): Promise<{ runId: string }> {
  return post<{ runId: string }>(`${base(orgId)}/report-definitions/${encodeURIComponent(definitionId)}/runs`, {});
}
export async function listReports(orgId: string): Promise<ClientReport[]> {
  return (await get<{ reports: ClientReport[] }>(`${base(orgId)}/reports`)).reports;
}

/** ADR 0957 P2 — one client contact's link to a published report. The URL is
 *  returned once, here; `emailed: false` means no email went out and the
 *  operator has to pass the link on. */
export interface SentReportLink { collaboratorId: string; displayName: string; email: string; url: string; expiresAt?: string; emailed: boolean }

/** Send a published report to the client's active contacts (one link each).
 *  409 reasons: `portal_off`, `client_inactive`, `report_not_published`, `no_client_contact`. */
export async function sendReportLinks(orgId: string, reportId: string): Promise<SentReportLink[]> {
  return (await post<{ links: SentReportLink[] }>(`${base(orgId)}/reports/${encodeURIComponent(reportId)}/links`, {})).links;
}
/** Withdraw a published report: its client links stop working. Needs member management (403 otherwise). */
export async function withdrawReport(orgId: string, reportId: string): Promise<ClientReport> {
  return (await post<{ report: ClientReport }>(`${base(orgId)}/reports/${encodeURIComponent(reportId)}/withdraw`, {})).report;
}
