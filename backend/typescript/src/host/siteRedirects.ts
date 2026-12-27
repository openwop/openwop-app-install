/**
 * ADR 1315 D3 — where an address of a customer site sends its visitors. `cms` owns the
 * stored rules and registers the lookup; the host guard and the page route ask it, so
 * neither imports the feature. Asked only when the site has nothing at the address.
 */
import type { Request, Response } from 'express';
import type { BoundSite } from './boundSite.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.siteRedirects');

export interface SiteRedirect {
  status: 301 | 302;
  /** A path on the same site (`/p/new`), or a full https address. */
  to: string;
}
/** Finds the rule for an address, which costs no page read. The function it answers with
 *  reads where the rule leads; null when that is nowhere a visitor can go. */
export type SiteRedirectResolver = (site: BoundSite, path: string) => Promise<(() => Promise<SiteRedirect | null>) | null>;

let resolver: SiteRedirectResolver | null = null;
export function registerSiteRedirectResolver(r: SiteRedirectResolver): void { resolver = r; }

async function orNothing<T>(site: BoundSite, read: () => Promise<T | null>): Promise<T | null> {
  try { return await read(); } catch (err) {
    log.warn('site_redirect_lookup_failed', { orgId: site.orgId, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** The rule saved for `path`, a path as visitors type it with no workspace prefix. Null when
 *  there is none, or when it could not be read: the visitor then gets the 404. The host guard
 *  charges the request between this and calling the answer, which may read a page. */
export async function siteRedirectRule(site: BoundSite, path: string): Promise<(() => Promise<SiteRedirect | null>) | null> {
  const at = resolver;
  const target = at ? await orNothing(site, () => at(site, path)) : null;
  return target ? () => orNothing(site, target) : null;
}

export async function siteRedirectFor(site: BoundSite, path: string): Promise<SiteRedirect | null> {
  return (await siteRedirectRule(site, path))?.() ?? null;
}

/** Send the visitor on, with the query they came with, so campaign tags survive. A
 *  target that has a query of its own keeps it, and adds only what it does not name.
 *  Five minutes in caches, so a mistaken 301 can be corrected. */
export function sendSiteRedirect(req: Request, res: Response, site: BoundSite, r: SiteRedirect): void {
  const at = r.to.startsWith('/') ? new URL(`${site.pathPrefix ?? ''}${r.to}`, 'https://site.invalid') : new URL(r.to);
  const mark = req.originalUrl.indexOf('?');
  if (mark !== -1) {
    const own = new Set(at.searchParams.keys());
    const extra = new URLSearchParams([...new URLSearchParams(req.originalUrl.slice(mark))].filter(([k]) => !own.has(k))).toString();
    if (extra) at.search = at.search ? `${at.search}&${extra}` : `?${extra}`;
  }
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.redirect(r.status, at.origin === 'https://site.invalid' ? `${at.pathname}${at.search}${at.hash}` : at.href);
}

/** The address asked for, as the visitor typed it, without the pages host's workspace part. */
export function typedPath(req: Request, site: BoundSite): string {
  return without(req.originalUrl.split('?')[0]!, site.pathPrefix);
}
/** The same without the language's part: a saved rule covers an old address in every
 *  language, and leads to the page's own address, which every page has. */
export function askedPath(req: Request, site: BoundSite): string {
  return without(typedPath(req, site), site.language && `/${site.language}`);
}
const without = (path: string, prefix: string | undefined): string =>
  (prefix && (path === prefix || path.startsWith(`${prefix}/`)) ? path.slice(prefix.length) || '/' : path);
