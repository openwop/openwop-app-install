/**
 * ADR 1377 item 6 — which addresses are this organisation's site, and the path each one is on
 * it. Everything that is given a whole address asks here: a redirect typed in the form, a
 * line of a file, where a redirect leads, and a link a simulated visitor meets.
 *
 * A site is reached at its own domains and, without one, at the pages host all organisations
 * share (ADR 1349): `https://<pages host>/<organisation>/old` is `/old` here. The same host
 * with another organisation's name in front is another website.
 */
import type { CustomDomain } from '../../host/customDomains.js';
import { pagesHostReady, pagesHostTenantFor } from '../../host/pagesHost.js';

export interface SiteAddresses {
  /** Every domain the organisation claimed, in use or not. */
  domains: readonly CustomDomain[];
  /** The shared pages host, when it serves this organisation. */
  shared?: { host: string; orgId: string };
}

export async function sharedAddressOf(tenantId: string, orgId: string): Promise<SiteAddresses['shared']> {
  const host = pagesHostReady();
  return host && (await pagesHostTenantFor(orgId)) === tenantId ? { host, orgId } : undefined;
}

const hostOf = (url: URL): string => url.hostname.toLowerCase().replace(/\.$/, '');

/** The path of `url` on this site, or null: another website. A port is a different site. */
export function pathOnSite(url: URL, site: SiteAddresses, sameHost = (own: string, host: string): boolean => own === host): string | null {
  if (url.port !== '') return null;
  const host = hostOf(url);
  if (host === site.shared?.host) {
    const [, first = '', ...rest] = url.pathname.split('/');
    let org: string;
    try { org = decodeURIComponent(first); } catch { return null; }
    return org === site.shared.orgId ? `/${rest.join('/')}` : null;
  }
  return site.domains.some((d) => sameHost(d.hostname, host)) ? url.pathname : null;
}

/** What advertising and mail programs add to an address to count visits. It never says which page. */
const TRACKING = /^(?:utm_\w+|gclid|gclsrc|dclid|gbraid|wbraid|srsltid|fbclid|igshid|msclkid|ttclid|twclid|li_fat_id|yclid|mc_cid|mc_eid|_ga|_gl|_hsenc|_hsmi)$/i;
/** `/old?utm_source=mail` as `/old`. Whatever else follows the "?" stays: `/product.php?id=12` and
 *  `?id=13` are two pages. A place on the page (`#team`) goes too: no browser sends it. `#/team` stays,
 *  because old sites named their pages so. LOCKSTEP with the same in the frontend's `redirectClient.ts`. */
export function withoutTracking(address: string): string {
  const [, path = '', query = '', part = ''] = /^([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/s.exec(address) ?? [];
  const kept = query.split('&').filter((p) => p && !TRACKING.test(p.split('=')[0]!));
  return `${path}${kept.length ? `?${kept.join('&')}` : ''}${/^[/!]/.test(part) ? `#${part}` : ''}`;
}

/** An address as a person pastes it: a path stays as it is, and a whole address of this site
 *  becomes its path, with what follows it. `www.` makes no difference here. Null: it is on
 *  another website. `readPasted` in the frontend's `redirectClient.ts` says the same while a
 *  person types; `cms-route.test.ts` and `cmsWorkspace.test.tsx` hold both to one list. */
export function pastedPath(raw: string, site: SiteAddresses): string | null {
  const text = raw.trim();
  if (!/^https?:\/\//i.test(text)) return text;
  try {
    const url = new URL(text);
    const path = pathOnSite(url, site, (own, host) => own === host || `www.${own}` === host || own === `www.${host}`);
    return path === null ? null : `${path}${url.search}${url.hash}`;
  } catch { return null; }
}
