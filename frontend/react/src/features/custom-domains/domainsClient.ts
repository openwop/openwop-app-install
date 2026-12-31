/**
 * Custom-domains feature client (ADR 0295 / FNL-UX-3). Wraps
 * /host/openwop-app/custom-domains/*. 404s when the toggle is off.
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';
import { apiErrorFrom } from '../../client/errorEnvelope.js';

const base = `${config.baseUrl}/host/openwop-app/custom-domains`;
const jsonHeaders = (): Record<string, string> => authedHeaders({ 'content-type': 'application/json' });

async function parse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let detail = '';
    try { detail = ((await res.json()) as { message?: string })?.message ?? ''; } catch { /* ignore */ }
    throw new Error(detail || `Request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

/** ADR 0906 D3 — HTTPS at the edge, a separate axis from ownership. */
export type EdgeTlsState = 'not_requested' | 'awaiting_dns' | 'provisioning' | 'active' | 'failed' | 'releasing';

export interface DnsRecord {
  type: 'CNAME' | 'A' | 'TXT';
  name: string;
  value: string;
  purpose: 'ownership' | 'routing' | 'certificate';
}

export interface CustomDomainEdge {
  provider: 'manual' | 'gcp-certificate-manager';
  tls: EdgeTlsState;
  dnsAuthRecord?: DnsRecord;
  issue?: { reason: string; detail: string };
  checkedAt: string;
  tlsSince?: string;
  releaseIntent?: 'delete' | 'expire' | 'reissue';
  releaseAttempts?: number;
}

export interface CustomDomain {
  hostname: string; orgId: string;
  status: 'pending' | 'live' | 'failed';
  verificationToken: string;
  createdAt: string; verifiedAt?: string; lastCheckedAt?: string; lastError?: string;
  /** Absent under the `manual` provider. */
  edge?: CustomDomainEdge;
}

/** What the server says about the edge (ADR 0906 D10). */
export type EdgeSummary =
  | { provider: 'manual'; ready: true }
  | { provider: string; ready: true; lbIp?: string; edgeHostname?: string }
  | { provider: string; ready: false; reason: string };

/** Records a domain needs, plus the alternative routing record when the apex guess may be wrong. */
export interface DomainDnsRecords { records: DnsRecord[]; alternative?: DnsRecord }

/**
 * The DNS records to show for one domain (ADR 0906 D2). The ONE place they are
 * derived:
 *   - ownership: TXT `_openwop-verify.<host>` (always);
 *   - certificate: the CNAME the server returned (only once it exists);
 *   - routing: a CNAME to the edge hostname for a subdomain, an A record to the
 *     LB IP for a root domain — never a CNAME at the apex.
 * Whether a name is a root domain cannot be known from its label count
 * (`example.co.uk`), so when both targets exist the other form is returned as
 * the alternative instead of asserting one answer.
 */
export function dnsRecordsFor(domain: Pick<CustomDomain, 'hostname' | 'verificationToken' | 'edge'>, edge: EdgeSummary | null): DomainDnsRecords {
  const records: DnsRecord[] = [
    { type: 'TXT', name: `_openwop-verify.${domain.hostname}`, value: domain.verificationToken, purpose: 'ownership' },
  ];
  if (domain.edge?.dnsAuthRecord) records.push(domain.edge.dnsAuthRecord);
  const lbIp = edge && edge.ready && 'lbIp' in edge ? edge.lbIp : undefined;
  const edgeHostname = edge && edge.ready && 'edgeHostname' in edge ? edge.edgeHostname : undefined;
  const looksApex = domain.hostname.split('.').length === 2;
  const cname: DnsRecord | undefined = edgeHostname ? { type: 'CNAME', name: domain.hostname, value: edgeHostname, purpose: 'routing' } : undefined;
  const a: DnsRecord | undefined = lbIp ? { type: 'A', name: domain.hostname, value: lbIp, purpose: 'routing' } : undefined;
  const primary = looksApex ? (a ?? undefined) : (cname ?? a);
  const alternative = looksApex ? undefined : (primary === cname ? a : undefined);
  if (primary) records.push(primary);
  return alternative ? { records, alternative } : { records };
}
export interface Org { orgId: string; name: string }

async function readOrgs(query: string): Promise<Org[]> {
  const res = await fetch(`${config.baseUrl}/host/openwop-app/orgs${query}`, { headers: authedHeaders(), ...fetchOpts });
  return (await parse<{ orgs?: Org[] }>(res)).orgs ?? [];
}

export async function listOrgs(): Promise<Org[]> { return readOrgs(''); }
/** Only the organizations whose website this person may look at. */
export async function listReadableOrgs(): Promise<Org[]> { return readOrgs('?holding=workspace:read'); }

const orgBase = (orgId: string): string => `${base}/orgs/${encodeURIComponent(orgId)}/domains`;

export async function listDomainPage(orgId: string): Promise<{ domains: CustomDomain[]; edge: EdgeSummary | null }> {
  const res = await fetch(orgBase(orgId), { headers: authedHeaders(), ...fetchOpts });
  const body = await parse<{ domains: CustomDomain[]; edge?: EdgeSummary }>(res);
  return { domains: body.domains, edge: body.edge ?? null };
}

export async function listDomains(orgId: string): Promise<CustomDomain[]> {
  return (await listDomainPage(orgId)).domains;
}

export async function addDomain(orgId: string, hostname: string): Promise<CustomDomain> {
  const res = await fetch(orgBase(orgId), { method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ hostname }), ...fetchOpts });
  return (await parse<{ domain: CustomDomain }>(res)).domain;
}

export async function verifyDomain(orgId: string, hostname: string): Promise<CustomDomain> {
  const res = await fetch(`${orgBase(orgId)}/${encodeURIComponent(hostname)}/verify`, { method: 'POST', headers: authedHeaders(), ...fetchOpts });
  return (await parse<{ domain: CustomDomain }>(res)).domain;
}

/** `releasing` (202) means the certificate is still being removed; the row goes when it finishes. */
export async function removeDomain(orgId: string, hostname: string): Promise<'deleted' | 'releasing'> {
  const res = await fetch(`${orgBase(orgId)}/${encodeURIComponent(hostname)}`, { method: 'DELETE', headers: authedHeaders(), ...fetchOpts });
  return (await parse<{ outcome?: 'deleted' | 'releasing' }>(res)).outcome ?? 'deleted';
}

/** Org-admin escape after repeated failed certificate removals (ADR 0906 D4). */
export async function forceRemoveDomain(orgId: string, hostname: string): Promise<void> {
  const res = await fetch(`${orgBase(orgId)}/${encodeURIComponent(hostname)}?force=1`, { method: 'DELETE', headers: authedHeaders(), ...fetchOpts });
  await parse<{ ok: boolean }>(res);
}

/** ADR 1363 — the site's look. The colours belong to the brand, the layout to the site. */
/** The fonts of `SITE_FONTS` on the server. Names, so the same in every language. */
export const SITE_FONT_NAMES = {
  inter: 'Inter', 'source-sans-3': 'Source Sans 3', 'work-sans': 'Work Sans', manrope: 'Manrope',
  'source-serif-4': 'Source Serif 4', lora: 'Lora', 'playfair-display': 'Playfair Display', fraunces: 'Fraunces',
} as const;
const FONTS = ['standard', ...Object.keys(SITE_FONT_NAMES)] as readonly string[];
export const SITE_STYLE_CHOICES = {
  headingFont: FONTS,
  bodyFont: FONTS,
  typeScale: ['compact', 'standard', 'large'],
  spacing: ['tight', 'standard', 'airy'],
  width: ['narrow', 'standard', 'wide'],
  button: ['square', 'rounded', 'pill'],
  sectionRule: ['line', 'none'],
  scheme: ['device', 'light'],
} as const;
export type SiteStyleKey = keyof typeof SITE_STYLE_CHOICES;
export type SiteStyle = { [K in SiteStyleKey]?: string };
export interface SiteTheme { accentSeed?: string; neutralSeed?: string; contrastLevel?: string; radius?: string; motion?: string }
export interface SiteLook { brandId: string | null; theme?: SiteTheme; style: SiteStyle }
export interface SiteLookView {
  version: number;
  live: { brandId: string | null; style: SiteStyle };
  /** `savedAt` names this very draft: a publish sends it back. */
  draft: (SiteLook & { baseVersion: number; savedAt: string }) | null;
  canUndo: boolean;
  /** ADR 1366 — the open release that puts the draft live. It cannot go live alone. */
  release?: { releaseId: string; name: string };
  brands: Array<{ id: string; name: string; theme: SiteTheme; otherSites: number }>;
  /** ADR 1365 D5 — false where only designers may change the look. Sent by the read alone. */
  mayDesign?: boolean;
}

/** Somebody published another look since this one was started (409 `live_moved`). */
export class SiteLookMovedError extends Error {}
/** Other choices were saved since the waiting ones were read (409 `draft_moved`). */
export class SiteLookDraftMovedError extends Error {}
/** ADR 1366 — an open release puts the look live (409 `in_release`). */
export class SiteLookInReleaseError extends Error {}

async function look(orgId: string, path: string, init: RequestInit): Promise<SiteLookView> {
  const res = await fetch(`${base}/orgs/${encodeURIComponent(orgId)}/site-look${path}`, { ...init, headers: jsonHeaders(), ...fetchOpts });
  if (res.status === 409) {
    const refused = await apiErrorFrom(res, '');
    // Only this one means that another look is live. Any other refusal keeps the draft.
    if (refused.reason === 'live_moved') throw new SiteLookMovedError(refused.message);
    if (refused.reason === 'draft_moved') throw new SiteLookDraftMovedError(refused.message);
    if (refused.reason === 'in_release') throw new SiteLookInReleaseError(refused.message);
    throw refused;
  }
  return parse<SiteLookView>(res);
}
export const getSiteLook = (orgId: string): Promise<SiteLookView> => look(orgId, '', { method: 'GET' });
export const saveSiteLookDraft = (orgId: string, draft: SiteLook, baseVersion: number): Promise<SiteLookView> => look(orgId, '/draft', { method: 'PUT', body: JSON.stringify({ ...draft, baseVersion }) });
/** Names the waiting draft that was on screen. */
export const discardSiteLookDraft = (orgId: string, draftSavedAt?: string): Promise<SiteLookView> => look(orgId, '/draft', { method: 'DELETE', body: JSON.stringify({ draftSavedAt }) });
export const publishSiteLook = (orgId: string, baseVersion: number, draftSavedAt?: string): Promise<SiteLookView> => look(orgId, '/publish', { method: 'POST', body: JSON.stringify({ baseVersion, draftSavedAt }) });
export const undoSiteLook = (orgId: string, baseVersion: number): Promise<SiteLookView> => look(orgId, '/undo', { method: 'POST', body: JSON.stringify({ baseVersion }) });

/** "Check again" — re-issues a failed certificate, else refreshes. 429 within a minute. */
export async function retryDomain(orgId: string, hostname: string): Promise<CustomDomain> {
  const res = await fetch(`${orgBase(orgId)}/${encodeURIComponent(hostname)}/retry`, { method: 'POST', headers: authedHeaders(), ...fetchOpts });
  return (await parse<{ domain: CustomDomain }>(res)).domain;
}
