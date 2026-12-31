/** ADR 1315 — redirects of a site: an old address, and where its visitors are sent. */
import { authedHeaders, fetchOpts } from '../../client/config.js';
import { asJson, base, CmsApiError } from './cmsClient.js';

export type RedirectTarget = { page: string } | { path: string } | { url: string };
export type RedirectProblem = 'page_here' | 'loop' | 'outside_shared_address' | 'target_not_live' | 'target_missing';
export interface SiteRedirect {
  redirectId: string; createdAt: string;
  /** `slug`: made when a page was renamed. It follows that page. */
  kind: 'slug' | 'path';
  fromPath?: string; fromSlug?: string;
  target?: RedirectTarget; status?: 301 | 302;
  to: string; toTitle?: string; outside?: true; problem?: RedirectProblem;
}
export interface RedirectImportRow {
  line: number; from: string; /** The address it is saved for, when that differs. */ savedAs?: string; to: string;
  outcome: 'add' | 'change' | 'same' | 'refused' | 'failed';
  reason?: string; straightTo?: string; was?: string; status?: 301 | 302; /** Today's type, when the line changes it. */ wasStatus?: 301 | 302; outside?: true; problem?: RedirectProblem;
}
export interface RedirectImport { rows: RedirectImportRow[]; plan: string; applied: boolean; /** The first line, read as column names. */ skipped?: string }

/** Where the site can be reached, or the step that is missing before any redirect works. */
export type SiteStep = 'no_address' | 'not_verified' | 'no_certificate' | 'leaving' | 'lapsed';
export interface SiteRedirects { redirects: SiteRedirect[]; site: { hosts: string[]; /** Every address of this site, in use or not. */ own: string[]; /** The app itself answers at `/login` and the like here. */ withApp?: true; missing?: SiteStep } }

const url = (orgId: string, tail = ''): string => `${base(orgId)}/redirects${tail}`;
const one = (id: string): string => `/${encodeURIComponent(id)}`;
async function send<T>(method: 'GET' | 'POST' | 'PATCH', path: string, ctx: string, body?: object): Promise<T> {
  return asJson<T>(await fetch(path, fetchOpts({ method, headers: authedHeaders(body ? { 'content-type': 'application/json' } : {}), ...(body ? { body: JSON.stringify(body) } : {}) })), ctx);
}

export const listRedirects = (orgId: string): Promise<SiteRedirects> => send('GET', url(orgId), 'listRedirects');
export const addRedirect = (orgId: string, r: { fromPath: string; target: RedirectTarget; status: 301 | 302 }): Promise<SiteRedirect> => send('POST', url(orgId), 'addRedirect', r);
export const changeRedirect = (orgId: string, id: string, r: { target: RedirectTarget; status: 301 | 302 }): Promise<SiteRedirect> => send('PATCH', url(orgId, one(id)), 'changeRedirect', r);
export async function removeRedirect(orgId: string, id: string): Promise<void> {
  const res = await fetch(url(orgId, one(id)), fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok) await asJson<void>(res, 'removeRedirect');
}
/** What a file would do; with the `plan` of that answer, it is done. */
export const importRedirects = (orgId: string, csv: string, plan?: string): Promise<RedirectImport> => send('POST', url(orgId, '/import'), 'importRedirects', { csv, ...(plan ? { plan } : {}) });

export const redirectsPath = (orgId: string, from?: string): string => `/cms/redirects/${encodeURIComponent(orgId)}${from ? `?from=${encodeURIComponent(from)}` : ''}`;

export const fromOf = (r: SiteRedirect): string => r.fromPath ?? `/p/${encodeURIComponent(r.fromSlug ?? '')}`;

/** The refusals this screen has words for. Any other keeps the general message. */
const REASONS = new Set(['invalid_path', 'reserved_path', 'live_page', 'duplicate_path', 'redirect_limit', 'redirect_loop', 'not_https', 'invalid_url', 'url_credentials', 'page_not_found',
  'outside_target_gated', 'rename_redirect', 'stale', 'invalid_status', 'repeated_in_file', 'other_site_address', 'missing_cell', 'empty_file', 'too_many_rows', 'file_too_big', 'plan_changed', 'unclosed_quote', 'unreadable_letters', 'other_capitals', 'query_in_address', 'outside_shared_address']);
export const reasonKey = (reason: unknown): string => `redirectReason_${typeof reason === 'string' && REASONS.has(reason) ? reason : 'unknown'}`;
export function redirectErrorKey(e: unknown): string {
  if (e instanceof CmsApiError && e.code === 'forbidden_scope') return 'redirectReason_forbidden';
  return reasonKey(e instanceof CmsApiError ? e.details?.reason : undefined);
}

/** What a message may name: the line of the file. */
export const redirectErrorPlace = (e: unknown): { line?: number } => {
  const line = e instanceof CmsApiError ? Number(e.details?.line) : NaN;
  return Number.isFinite(line) ? { line } : {};
};

export type Pasted = { path: string; elsewhere?: undefined; ours?: undefined } | { path?: undefined; elsewhere: string;
  /** On the host that organisations share, under another one's name: what this one's addresses start with. */
  ours?: string };
/** `https://client.com/old` pasted whole, as the part a redirect is saved for. On a website that
 *  is not this site, the part alone would mean another page: then the name of that website. What
 *  follows a "?" stays: where a redirect leads, it matters.
 *  LOCKSTEP with `pastedPath` in the backend's `siteAddress.ts`, which has the last word and reads
 *  every line of a file. `own` holds names, and `pages.example/<organisation>` for a shared host. */
export function readPasted(text: string, own: readonly string[]): Pasted {
  const raw = text.trim();
  if (!/^https?:\/\//i.test(raw)) return { path: raw && !raw.startsWith('/') ? `/${raw}` : raw };
  try {
    const { host, pathname, search, hash } = new URL(raw);
    const name = host.replace(/\.$/, ''); // with its port, which makes it another site
    const shared = own.find((o) => o.startsWith(`${name}/`));
    if (shared) {
      const [, first = '', ...rest] = pathname.split('/');
      return decodeURIComponent(first) === decodeURIComponent(shared.slice(name.length + 1)) ? { path: `/${rest.join('/')}${search}${hash}` } : { elsewhere: `${name}/${first}`, ours: shared };
    }
    return own.some((o) => o === name || `www.${o}` === name || o === `www.${name}`) ? { path: `${pathname}${search}${hash}` } : { elsewhere: host };
  } catch { return { path: raw }; }
}

/** What advertising and mail programs add to an address to count visits. A place on the page
 *  (`#team`) goes too; `#/team` stays, because old sites named their pages so. LOCKSTEP with
 *  `withoutTracking` in the backend's `siteAddress.ts`. */
const TRACKING = /^(?:utm_\w+|gclid|gclsrc|dclid|gbraid|wbraid|srsltid|fbclid|igshid|msclkid|ttclid|twclid|li_fat_id|yclid|mc_cid|mc_eid|_ga|_gl|_hsenc|_hsmi)$/i;
export function withoutTracking(address: string): string {
  const [, path = '', query = '', part = ''] = /^([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/s.exec(address) ?? [];
  const kept = query.split('&').filter((p) => p && !TRACKING.test(p.split('=')[0]!));
  return `${path}${kept.length ? `?${kept.join('&')}` : ''}${/^[/!]/.test(part) ? `#${part}` : ''}`;
}
/** The same for an old address, without what only counts visits. Anything else after a "?" stays
 *  and is refused (`query_in_address`): it can say which page is meant. */
export function readOldAddress(text: string, own: readonly string[]): Pasted {
  const read = readPasted(text, own);
  return read.path !== undefined ? { path: withoutTracking(read.path) } : read;
}

/** An address as a person reads it: `/old page`, not `/old%20page`. */
export function decoded(address: string): string {
  try { return decodeURI(address); } catch { return address; }
}

/** The text of a file, whatever program saved it. Its mark decides, where it has one (Excel's
 *  "Unicode text" is UTF-16). Without one it is UTF-8 if every letter reads as that, else
 *  Windows-1252, which is how Excel saves a plain CSV in western Europe. */
export function textOfFile(bytes: ArrayBuffer): string {
  const [a, b] = new Uint8Array(bytes);
  if (a === 0xff && b === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (a === 0xfe && b === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return new TextDecoder('windows-1252').decode(bytes); }
}

/** The list as a file that can be loaded again. */
export const redirectsCsv = (rows: readonly SiteRedirect[]): string => {
  const cell = (s: string): string => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return ['from,to,type', ...rows.map((r) => [fromOf(r), r.to, String(r.status ?? 301)].map(cell).join(','))].join('\n');
};
