/**
 * Path redirects of an org (ADR-1315 D1, D2): the rules a redirect must pass
 * before it is stored, and where a stored one sends a visitor (`siteRedirectOf`).
 *
 * What a stored rule guarantees, so serving can follow ONE hop:
 *  - `fromPath` is canonical and is not an address the site itself serves;
 *  - `target` is never another rule's `fromPath` (a chain is flattened on write)
 *    and never leads back to `fromPath` (a loop is refused). A live page is held by
 *    id, and `followPageRename` keeps both true when a page's address changes. Two
 *    targets are kept as entered and can still meet a second rule, never a loop: an
 *    address with a query, and a page that is not live while its address has a rule;
 *  - an address outside the org's own live domains is https, holds no
 *    credentials, and was not added while publishing needs approval.
 */
import { createHash } from 'node:crypto';
import { OpenwopError } from '../../types.js';
import { hostExtStorage } from '../../host/hostExtPersistence.js';
import { canonicalHost, isServingDomain, listDomains, type CustomDomain } from '../../host/customDomains.js';
import { rewriteRowsWithCas } from '../../host/subjectActorReattribution.js';
import { createLogger } from '../../observability/logger.js';
import type { SiteRedirectResolver } from '../../host/siteRedirects.js';
import { getPage, listPages, type Page } from './cmsService.js';
import { pageSlugOfPath, sitePathOfPage } from './pagePath.js';
import {
  isPathRedirect, isSlugRedirect, orgRedirects, ownDomain, redirects, REDIRECT_STATUSES,
  type PathRedirect, type Redirect, type RedirectStatus, type RedirectTarget,
} from './redirectStore.js';

const log = createLogger('feature.cms.redirects');

export const MAX_REDIRECTS_PER_ORG = 500;
const MAX_PATH = 512;
const MAX_URL = 2048;

/** Documents every customer host answers itself (`middleware/customDomain.ts` `documentRewrite`). */
const RESERVED_PATHS = new Set(['/', '/blog', '/robots.txt', '/sitemap.xml', '/llms.txt']);
/** Prefixes that belong to the host: its API, the protocol, certificates, files and podcasts. */
const RESERVED_PREFIXES = ['/host', '/v1', '/.well-known', '/assets', '/pod'];

function invalid(message: string, field: string, reason: string): OpenwopError {
  return new OpenwopError('validation_error', message, 400, { field, reason });
}

/**
 * The one canonical form of a site path: `/old%20page/` and `/old page` differ
 * only in spelling, so both become `/old%20page`. `siteRedirectOf` puts the
 * address a visitor asks for through this too. Throws on anything that is not a plain path;
 * `//host` and `/\host` are refused because a browser reads them as another site.
 */
export function normalizeRedirectPath(raw: unknown, field: string): string {
  const refuse = (): never => {
    throw invalid('Enter a path on your site that starts with "/", such as /old-page. Leave out "?" and "#".', field, 'invalid_path');
  };
  if (typeof raw !== 'string') return refuse();
  const path = raw.trim();
  if (!path.startsWith('/') || path.length > MAX_PATH || /[?#\\]/.test(path)) return refuse();
  if (path === '/') return path;
  const segments = path.replace(/\/$/, '').slice(1).split('/').map((s) => {
    let decoded: string;
    try { decoded = decodeURIComponent(s); } catch { return refuse(); }
    if (decoded === '' || decoded === '.' || decoded === '..' || /[/\\\u0000-\u001f\u007f]/.test(decoded)) return refuse();
    try { return encodeURIComponent(decoded); } catch { return refuse(); }
  });
  return `/${segments.join('/')}`;
}

function assertNotReserved(path: string): void {
  const lower = path.toLowerCase();
  if (RESERVED_PATHS.has(lower) || RESERVED_PREFIXES.some((p) => lower === p || lower.startsWith(`${p}/`))) {
    throw invalid(`"${path}" is used by the site itself and cannot be redirected.`, 'fromPath', 'reserved_path');
  }
}

/** What the rules are checked against, read once per write. */
interface SiteState {
  pages: Page[];
  domains: CustomDomain[];
  rules: Redirect[];
}

async function readSite(tenantId: string, orgId: string): Promise<SiteState> {
  const [pages, domains, rules] = await Promise.all([listPages(tenantId, orgId), listDomains(tenantId, orgId), orgRedirects(tenantId, orgId)]);
  return { pages, domains, rules };
}

const livePageAt = (site: SiteState, path: string): Page | undefined => {
  const slug = pageSlugOfPath(path);
  return slug === null ? undefined : site.pages.find((p) => p.slug === slug && p.status === 'published');
};

function parseTarget(raw: unknown, site: SiteState): RedirectTarget {
  const t = (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const keys = Object.keys(t);
  if (keys.length !== 1) throw invalid('`target` must be exactly one of { page }, { path } or { url }.', 'target', 'invalid_target');
  if (keys[0] === 'page') {
    const page = site.pages.find((p) => p.pageId === t.page);
    if (!page) throw invalid('That page does not exist in this workspace.', 'target.page', 'page_not_found');
    return { page: page.pageId };
  }
  if (keys[0] === 'path') return { path: normalizeRedirectPath(t.path, 'target.path') };
  if (keys[0] === 'url') {
    let url: URL;
    try { url = new URL(typeof t.url === 'string' ? t.url.trim() : ''); } catch { throw invalid('Enter a full address that starts with https://.', 'target.url', 'invalid_url'); }
    if (url.protocol !== 'https:') throw invalid('The address must start with https://.', 'target.url', 'not_https');
    if (url.username || url.password) throw invalid('The address must not contain a user name or password.', 'target.url', 'url_credentials');
    if (url.href.length > MAX_URL) throw invalid('That address is too long.', 'target.url', 'invalid_url');
    return { url: url.href };
  }
  throw invalid('`target` must be exactly one of { page }, { path } or { url }.', 'target', 'invalid_target');
}

/** The path on this site a target points at; null for a page id or another site.
 *  Any domain the org claimed counts, live or not: one that goes live later must
 *  not turn a stored rule into a loop. */
function sitePathOf(target: RedirectTarget, site: SiteState): string | null {
  if ('path' in target) return target.path;
  if ('page' in target) return null;
  const url = new URL(target.url);
  if (!ownDomain(url, site.domains)) return null;
  try { return normalizeRedirectPath(url.pathname, 'target.url'); } catch { return null; }
}

function assertNotSelf(fromPath: string, target: RedirectTarget, site: SiteState): void {
  const page = 'page' in target ? site.pages.find((p) => p.pageId === target.page) : undefined;
  if (sitePathOf(target, site) === fromPath || (page && pageSlugOfPath(fromPath) === page.slug)) {
    throw invalid(`This redirect would send visitors back to "${fromPath}".`, 'target', 'redirect_loop');
  }
}

/** A url on the org's own site with a query or fragment. No other target can hold
 *  those, so such a target is stored as it was entered. */
function holdsQuery(target: RedirectTarget, site: SiteState): boolean {
  if (!('url' in target) || sitePathOf(target, site) === null) return false;
  const url = new URL(target.url);
  return url.search !== '' || url.hash !== '';
}

/** Follow `target` through the org's other rules. `target` is what to store; `end` is
 *  where a visitor stops today, which differs only when the stored target must stay as
 *  it is: an address with a query, or a page that is not live yet but has a rule at its
 *  address. The walk goes on past those, so a loop through them is still refused. */
function flattenTarget(fromPath: string, target: RedirectTarget, site: SiteState): { target: RedirectTarget; end: RedirectTarget } {
  const seen = new Set<string>();
  let cur = target;
  let kept: RedirectTarget | undefined;
  const stop = (end: RedirectTarget): { target: RedirectTarget; end: RedirectTarget } => ({ target: kept ?? end, end });
  for (;;) {
    assertNotSelf(fromPath, cur, site);
    if ('page' in cur || holdsQuery(cur, site)) kept ??= cur;
    const path = sitePathOf(cur, site);
    const pageId = 'page' in cur ? cur.page : undefined;
    const named = pageId === undefined ? undefined : site.pages.find((p) => p.pageId === pageId);
    const live = named ? (named.status === 'published' ? named : undefined) : path === null ? undefined : livePageAt(site, path);
    // A live page answers before any rule. Held by id, so a later rename adds no hop;
    // "/" stays "/", whichever page is the home page.
    if (live) return stop(path === '/' ? cur : { page: live.pageId });
    if (path === null && !named) return stop(cur);
    const key = path ?? `page ${pageId}`;
    if (seen.has(key)) throw invalid('That address is part of a redirect loop.', 'target', 'redirect_loop');
    seen.add(key);
    const next = site.rules.filter(isPathRedirect).find((r) => (named ? pageSlugOfPath(r.fromPath) === named.slug : r.fromPath === path));
    if (next) { cur = next.target; continue; }
    // A renamed page's old address: go straight to the page.
    const slug = path === null ? null : pageSlugOfPath(path);
    const renamed = slug === null ? undefined : site.rules.filter(isSlugRedirect).find((r) => r.fromSlug === slug);
    const page = renamed && site.pages.find((p) => p.slug === renamed.toSlug);
    if (!page) return stop(cur);
    cur = { page: page.pageId };
  }
}

/** An address off the org's live domains moves visitors with no review, so the
 *  approval gate refuses it: as the stored target, and as where the visitor ends up. */
function assertOutsideAllowed(to: { target: RedirectTarget; end: RedirectTarget }, site: SiteState, approvalGateOn: boolean): void {
  if (!approvalGateOn) return;
  for (const t of [to.target, to.end]) {
    if (!('url' in t)) continue;
    const own = ownDomain(new URL(t.url), site.domains);
    if (own && isServingDomain(own)) continue;
    throw new OpenwopError('conflict', 'Publishing needs approval here, so a redirect cannot send visitors to another website. Point it at a page or path on your site.', 409, { gate: 'cms-approval-gate', reason: 'outside_target_gated', field: 'target' });
  }
}

function parseStatus(raw: unknown): RedirectStatus {
  const status = REDIRECT_STATUSES.find((s) => s === raw);
  if (!status) throw invalid('`status` must be 301 or 302.', 'status', 'invalid_status');
  return status;
}

/** One id per (tenant, org, path), so two people adding the same path at once
 *  cannot both win the insert. */
const pathRedirectId = (tenantId: string, orgId: string, fromPath: string): string =>
  `redir:path:${createHash('sha256').update(JSON.stringify([tenantId, orgId, fromPath])).digest('hex').slice(0, 40)}`;

/** Point every rule that led to `rule.fromPath` at its target, so no chain forms. */
function rulesLeadingTo(rule: PathRedirect, site: SiteState): PathRedirect[] {
  const leading = site.rules.filter(isPathRedirect).filter((r) => r.redirectId !== rule.redirectId && sitePathOf(r.target, site) === rule.fromPath);
  for (const r of leading) assertNotSelf(r.fromPath, rule.target, site);
  return leading;
}

async function repoint(leading: PathRedirect[], rule: PathRedirect, site: SiteState): Promise<void> {
  try {
    await rewriteRowsWithCas<Redirect>(redirects, (r) => r.redirectId, leading,
      (r) => (isPathRedirect(r) && sitePathOf(r.target, site) === rule.fromPath && !holdsQuery(r.target, site) ? { ...r, target: rule.target } : null), 'cms redirect flatten');
  } catch (err) {
    // The rule itself is stored; a missed repoint costs a visitor a second hop.
    log.warn('cms_redirect_flatten_failed', { redirectId: rule.redirectId, error: err instanceof Error ? err.message : String(err) });
  }
}

/** Best-effort, like `recordCmsAction`; `payload.tenantId` is required by the
 *  tenant-scoped governance read. */
function recordRedirectAction(action: 'create' | 'update' | 'delete', r: Redirect, actor: string): void {
  const at = new Date().toISOString();
  const what = isPathRedirect(r) ? { fromPath: r.fromPath, target: r.target, status: r.status } : { fromSlug: r.fromSlug, toSlug: r.toSlug };
  try {
    void hostExtStorage()
      .appendAudit({ timestamp: at, principalId: actor, action: `cms.redirect.${action}`, resource: r.redirectId, outcome: 'success', payload: { tenantId: r.tenantId, orgId: r.orgId, redirectId: r.redirectId, ...what, actor, at } })
      .catch((err) => log.warn('cms redirect audit append failed', { action, redirectId: r.redirectId, error: err instanceof Error ? err.message : String(err) }));
  } catch { /* storage unwired (unit tests) */ }
}

export type RedirectView = Redirect & { kind: 'slug' | 'path' };
const view = (r: Redirect): RedirectView => (isPathRedirect(r) ? r : { ...r, kind: 'slug' });

/** Both kinds, newest first. */
export async function listRedirects(tenantId: string, orgId: string): Promise<RedirectView[]> {
  return (await orgRedirects(tenantId, orgId)).map(view).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function getRedirect(tenantId: string, orgId: string, redirectId: string): Promise<Redirect | null> {
  const r = await redirects.get(redirectId);
  return r && r.tenantId === tenantId && r.orgId === orgId ? r : null;
}

export async function createRedirect(input: {
  tenantId: string; orgId: string; createdBy: string; approvalGateOn: boolean;
  fromPath: unknown; target: unknown; status?: unknown;
}): Promise<RedirectView> {
  const { tenantId, orgId } = input;
  const fromPath = normalizeRedirectPath(input.fromPath, 'fromPath');
  assertNotReserved(fromPath);
  const status = input.status === undefined ? 301 : parseStatus(input.status);
  const site = await readSite(tenantId, orgId);
  const live = livePageAt(site, fromPath);
  if (live) throw invalid(`"${fromPath}" is the address of the live page "${live.title}".`, 'fromPath', 'live_page');
  const slug = pageSlugOfPath(fromPath);
  const taken = (): OpenwopError => new OpenwopError('conflict', `"${fromPath}" already has a redirect. Change or delete that one.`, 409, { field: 'fromPath', reason: 'duplicate_path' });
  if (site.rules.some((r) => (isPathRedirect(r) ? r.fromPath === fromPath : r.fromSlug === slug))) throw taken();
  if (site.rules.length >= MAX_REDIRECTS_PER_ORG) {
    throw invalid(`A workspace can hold ${MAX_REDIRECTS_PER_ORG} redirects. Delete one you no longer need first.`, 'fromPath', 'redirect_limit');
  }
  const to = flattenTarget(fromPath, parseTarget(input.target, site), site);
  assertOutsideAllowed(to, site, input.approvalGateOn);
  const rule: PathRedirect = {
    redirectId: pathRedirectId(tenantId, orgId, fromPath), tenantId, orgId, kind: 'path',
    fromPath, target: to.target, status, createdBy: input.createdBy, createdAt: new Date().toISOString(),
  };
  const leading = rulesLeadingTo(rule, site);
  if (!(await redirects.compareAndSwap(null, rule))) throw taken();
  await repoint(leading, rule, site);
  recordRedirectAction('create', rule, input.createdBy);
  return view(rule);
}

/** Change where a path redirect goes, or its status. Its `fromPath` is its
 *  identity: to move it, delete it and add another. Null when there is no such rule. */
export async function updateRedirect(input: {
  tenantId: string; orgId: string; redirectId: string; actor: string; approvalGateOn: boolean;
  target?: unknown; status?: unknown;
}): Promise<RedirectView | null> {
  const { tenantId, orgId } = input;
  const cur = await getRedirect(tenantId, orgId, input.redirectId);
  if (!cur) return null;
  if (!isPathRedirect(cur)) {
    throw new OpenwopError('conflict', 'This redirect was made when a page was renamed and follows that page. Delete it to change where the old address goes.', 409, { reason: 'rename_redirect' });
  }
  const next: PathRedirect = { ...cur };
  if (input.status !== undefined) next.status = parseStatus(input.status);
  const site = await readSite(tenantId, orgId);
  let leading: PathRedirect[] = [];
  if (input.target !== undefined) {
    const to = flattenTarget(cur.fromPath, parseTarget(input.target, site), site);
    assertOutsideAllowed(to, site, input.approvalGateOn);
    next.target = to.target;
    leading = rulesLeadingTo(next, site);
  }
  if (!(await redirects.compareAndSwap(cur, next))) {
    throw new OpenwopError('conflict', 'This redirect was changed by someone else. Reload and try again.', 409, { reason: 'stale' });
  }
  await repoint(leading, next, site);
  recordRedirectAction('update', next, input.actor);
  return view(next);
}

/** Delete either kind. False when there is no such redirect in this org. */
export async function deleteRedirect(tenantId: string, orgId: string, redirectId: string, actor: string): Promise<boolean> {
  const cur = await getRedirect(tenantId, orgId, redirectId);
  if (!cur || !(await redirects.delete(redirectId))) return false;
  recordRedirectAction('delete', cur, actor);
  return true;
}

// ── Serving (ADR-1315 D3) ──────────────────────────────────────────────────

/** An org's path rules, read at most once a minute: any address nobody serves asks. A
 *  failed read is kept for a few seconds, so a store in trouble is not asked by every one. */
const RULES_TTL_MS = 60_000;
const FAILED_TTL_MS = 5_000;
const MAX_CACHED_ORGS = 1_000;
const rulesByOrg = new Map<string, { until: number; rules: Promise<PathRedirect[]> }>();

function servedRules(tenantId: string, orgId: string): Promise<PathRedirect[]> {
  const key = JSON.stringify([tenantId, orgId]);
  const hit = rulesByOrg.get(key);
  if (hit && Date.now() < hit.until) return hit.rules;
  if (rulesByOrg.size >= MAX_CACHED_ORGS) rulesByOrg.clear();
  const entry = { until: Date.now() + RULES_TTL_MS, rules: orgRedirects(tenantId, orgId).then((all) => all.filter(isPathRedirect)) };
  rulesByOrg.set(key, entry);
  entry.rules.catch(() => { entry.until = Date.now() + FAILED_TTL_MS; });
  return entry.rules;
}

/** Test-only: forget every cached rule. */
export function __resetServedRedirectsForTests(): void { rulesByOrg.clear(); }

/** Where a customer site sends a visitor who asked for `asked`. One hop, and never back to
 *  the address asked for: a rule to another site can come to name this one, when that domain
 *  is added here later. A rule to a page that is not live sends nobody anywhere. */
export const siteRedirectOf: SiteRedirectResolver = async (site, asked) => {
  let path: string;
  try { path = normalizeRedirectPath(asked, 'path'); } catch { return null; }
  const rule = (await servedRules(site.tenantId, site.orgId)).find((r) => r.fromPath === path);
  if (!rule) return null;
  const { target, status } = rule;
  if ('url' in target) {
    const at = new URL(target.url);
    if (canonicalHost(at.host) === site.hostname) {
      const own = site.pathPrefix && at.pathname.startsWith(`${site.pathPrefix}/`) ? at.pathname.slice(site.pathPrefix.length) : at.pathname;
      try { if (normalizeRedirectPath(own, 'path') === path) return null; } catch { /* no path this site has */ }
    }
    return async () => ({ status, to: target.url });
  }
  if ('path' in target) return target.path === path ? null : async () => ({ status, to: target.path });
  return async () => {
    const page = await getPage(site.tenantId, site.orgId, target.page);
    if (!page || page.status !== 'published') return null;
    const to = sitePathOfPage(page);
    return to === path ? null : { status, to };
  };
};
