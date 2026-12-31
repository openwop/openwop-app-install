/**
 * ADR 1377 item 6 — where visitors can reach an org's site, or which step is still missing.
 * A redirect works only at an address that serves the site (`middleware/customDomain.ts`), so
 * the Redirects screen asks this before it says that one works.
 */
import { isServingDomain, listDomains, type CustomDomain } from '../../host/customDomains.js';
import { appAnswersFor } from '../../host/systemSite.js';
import { orgPathSegment } from '../../host/pagesHost.js';
import { ownerPublicRuntimeLapsed } from '../../host/publicLapse.js';
import { sharedAddressOf } from './siteAddress.js';

/** `no_address`: none was added. `not_verified`: one was added, and its owner did not prove it
 *  is theirs yet. `no_certificate`: it is proven, and browsers cannot open it safely yet.
 *  `leaving`: it is being taken away. `lapsed`: the plan no longer covers it. */
export type SiteStep = 'no_address' | 'not_verified' | 'no_certificate' | 'leaving' | 'lapsed';
export interface SiteServing {
  /** The addresses that serve the site now. */
  hosts: string[];
  /** Every address that is this site's, in use or not: a pasted one of these is ours. On the
   *  host that organisations share it is this one's part of it: `pages.example/<organisation>`. */
  own: string[];
  /** The app itself answers at `/login` and the like here. */
  withApp?: true;
  /** Only when nothing does: what to do next. */
  missing?: SiteStep;
}

const secure = (d: CustomDomain): boolean => !d.edge || d.edge.tls === 'active'; // no `edge`: the operator set it up by hand

export async function siteServing(tenantId: string, orgId: string): Promise<SiteServing> {
  const [domains, shared] = await Promise.all([listDomains(tenantId, orgId), sharedAddressOf(tenantId, orgId)]);
  const bound = domains.filter((d) => isServingDomain(d) && secure(d)).map((d) => d.hostname).sort();
  const lapsed = bound.length > 0 && (await ownerPublicRuntimeLapsed('custom-domains', tenantId));
  const hosts = [...(lapsed ? [] : bound), ...(shared ? [shared.host] : [])];
  const own = [...new Set([...domains.map((d) => d.hostname), ...(shared ? [`${shared.host}/${orgPathSegment(orgId)}`] : [])])].sort();
  const app = appAnswersFor(orgId) ? { withApp: true as const } : {};
  if (hosts.length > 0) return { hosts, own, ...app };
  const missing: SiteStep = lapsed ? 'lapsed'
    : domains.some(isServingDomain) ? 'no_certificate'
      : domains.some((d) => d.status !== 'live') ? 'not_verified'
        : domains.length > 0 ? 'leaving' : 'no_address';
  return { hosts, own, ...app, missing };
}
