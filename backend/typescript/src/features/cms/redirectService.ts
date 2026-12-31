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
import { getContentLanguageSettings, getPage, listPages, withheldLocales, type Page } from './cmsService.js';
import { pageSlugOfPath, sitePathOfPage, withoutLanguage } from './pagePath.js';
import { appAnswersFor } from '../../host/systemSite.js';
import { pastedPath, pathOnSite, sharedAddressOf, withoutTracking, type SiteAddresses } from './siteAddress.js';
import {
  isPathRedirect, isSlugRedirect, orgRedirects, redirects, REDIRECT_STATUSES,
  type PathRedirect, type Redirect, type RedirectStatus, type RedirectTarget, type SlugRedirect,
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
  // U+FFFD stands for a letter that was lost when a file was read: no visitor asks for it.
  if (!path.startsWith('/') || path.length > MAX_PATH || /[?#\\\uFFFD]/.test(path)) return refuse();
  if (path === '/') return path;
  const segments = path.replace(/\/$/, '').slice(1).split('/').map((s) => {
    let decoded: string;
    try { decoded = decodeURIComponent(s); } catch { return refuse(); }
    if (decoded === '' || decoded === '.' || decoded === '..' || /[/\\\u0000-\u001f\u007f]/.test(decoded)) return refuse();
    try { return encodeURIComponent(decoded); } catch { return refuse(); }
  });
  return `/${segments.join('/')}`;
}

/** An address the host itself answers at every site. */
export const isReserved = (path: string): boolean => {
  const lower = path.toLowerCase();
  return RESERVED_PATHS.has(lower) || RESERVED_PREFIXES.some((p) => lower === p || lower.startsWith(`${p}/`));
};

function assertNotReserved(path: string, site: SiteState): void {
  if (isReserved(path) || inLanguage(site, path)?.rest === '/blog') {
    throw invalid(`"${path}" is used by the site itself and cannot be redirected.`, 'fromPath', 'reserved_path');
  }
}

/** What the rules are checked against, read once per write. */
export interface SiteState extends SiteAddresses {
  pages: Page[];
  domains: CustomDomain[];
  rules: Redirect[];
  /** The site's other languages. Each has addresses of its own: `/es/p/about`. */
  languages: string[];
  /** The app itself answers at `/login` and the like here. */
  withApp?: true;
}

export async function readSite(tenantId: string, orgId: string): Promise<SiteState> {
  const [pages, domains, rules, lang, shared] = await Promise.all([listPages(tenantId, orgId), listDomains(tenantId, orgId), orgRedirects(tenantId, orgId), getContentLanguageSettings(tenantId, orgId), sharedAddressOf(tenantId, orgId)]);
  return { pages, domains, ...(shared ? { shared } : {}), rules, languages: lang.supportedLocales.filter((l) => l !== lang.baseLocale), ...(appAnswersFor(orgId) ? { withApp: true as const } : {}) };
}

/** One spelling for the capital letters of a normalised path. */
export const fold = (path: string): string => decodeURIComponent(path).toLowerCase();

/** The rule a visitor at `path` meets: the one saved for it as written, else the one for the
 *  same page without its language, else either whatever its capital letters. Serving and
 *  every loop check ask this, so what is saved is judged by what is served. */
function ruleAt(book: Pick<RuleBook, 'exact' | 'folded'>, path: string, plain = withoutLanguage(path)): PathRedirect | undefined {
  return book.exact(path) ?? book.exact(plain) ?? book.folded(fold(path)) ?? (plain === path ? undefined : book.folded(fold(plain)));
}

/** The rules of a site, ready to look up. A file of 500 lines asks for each of them many times. */
export interface RuleBook {
  paths: PathRedirect[];
  exact: (path: string) => PathRedirect | undefined;
  /** By `fold(path)`. */
  folded: (key: string) => PathRedirect | undefined;
  /** By the page address they are saved for. */
  forPage: (slug: string) => PathRedirect | undefined;
  /** Made by a rename, by the old name. */
  renamed: (slug: string) => SlugRedirect | undefined;
}
const books = new WeakMap<readonly Redirect[], RuleBook>();
const keysOf = new WeakMap<PathRedirect, { folded: string; slug: string | null }>();
function firstBy<T>(rows: readonly T[], key: (row: T) => string | null): (key: string) => T | undefined {
  const map = new Map<string, T>();
  for (const r of rows) { const k = key(r); if (k !== null && !map.has(k)) map.set(k, r); }
  return (k) => map.get(k);
}
export function bookOf(rules: readonly Redirect[]): RuleBook {
  const known = books.get(rules);
  if (known) return known;
  const paths = rules.filter(isPathRedirect);
  const keys = (r: PathRedirect): { folded: string; slug: string | null } => {
    const k = keysOf.get(r) ?? { folded: fold(r.fromPath), slug: pageSlugOfPath(r.fromPath) };
    keysOf.set(r, k);
    return k;
  };
  const book: RuleBook = {
    paths, exact: firstBy(paths, (r) => r.fromPath), folded: firstBy(paths, (r) => keys(r).folded),
    forPage: firstBy(paths, (r) => keys(r).slug), renamed: firstBy(rules.filter(isSlugRedirect), (r) => r.fromSlug),
  };
  books.set(rules, book);
  return book;
}

interface PageBook { live: (slug: string) => Page | undefined; any: (slug: string) => Page | undefined; byId: (pageId: string) => Page | undefined }
const pageBooks = new WeakMap<readonly Page[], PageBook>();
function pagesOf(site: SiteState): PageBook {
  const known = pageBooks.get(site.pages);
  if (known) return known;
  const book: PageBook = {
    live: firstBy(site.pages.filter((p) => p.status === 'published'), (p) => p.slug),
    any: firstBy(site.pages, (p) => p.slug), byId: firstBy(site.pages, (p) => p.pageId),
  };
  pageBooks.set(site.pages, book);
  return book;
}

const livePageAt = (site: SiteState, path: string): Page | undefined => {
  const slug = pageSlugOfPath(path);
  return slug === null ? undefined : pagesOf(site).live(slug);
};
/** `/es/p/about` in a site that has Spanish: its language, and the address without it. */
function inLanguage(site: SiteState, path: string): { locale: string; rest: string } | null {
  const m = /^\/([a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3})(\/.*)?$/.exec(path);
  const locale = m && site.languages.find((l) => l.toLowerCase() === m[1]);
  return m && locale ? { locale, rest: m[2] ?? '/' } : null;
}
/** The live page a visitor gets at `path`, so a rule there is never used: at its own address,
 *  or at the one it has in another language of the site (`middleware/customDomain.ts`). */
function pageAnswering(site: SiteState, path: string): Page | undefined {
  const at = inLanguage(site, path);
  const page = at ? livePageAt(site, at.rest) : undefined;
  return livePageAt(site, path) ?? (page && !withheldLocales(page).includes(at!.locale) ? page : undefined);
}
/** The live page a target leads to, also when it names a language. */
const livePageFor = (site: SiteState, path: string): Page | undefined => livePageAt(site, path) ?? livePageAt(site, withoutLanguage(path));

/** An address typed for this site, or pasted whole, in its one canonical form. The form and
 *  every line of a file come through here. A saved rule answers whatever follows a "?", so of an old
 *  address only what counts visits is left out. With anything else there, two pages would become one
 *  rule and one of them would lead to the wrong place for good: it is refused. */
export function siteAddress(raw: unknown, site: SiteAddresses, field: string): string {
  if (typeof raw !== 'string') return normalizeRedirectPath(raw, field);
  let path = pastedPath(raw, site);
  if (path === null) throw invalid('That address is on another website, not on this site.', field, 'other_site_address');
  if (field === 'fromPath') {
    path = withoutTracking(path);
    if (path.startsWith('/') && /[?#]/.test(path)) throw invalid('A redirect answers every visitor to a path, whatever follows a "?" or "#", so it cannot tell such addresses apart. Leave that part out if all of them may go to the same place.', field, 'query_in_address');
  }
  return normalizeRedirectPath(path, field);
}

function parseTarget(raw: unknown, site: SiteState): RedirectTarget {
  const t = (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const keys = Object.keys(t);
  if (keys.length !== 1) throw invalid('`target` must be exactly one of { page }, { path } or { url }.', 'target', 'invalid_target');
  if (keys[0] === 'page') {
    const page = typeof t.page === 'string' ? pagesOf(site).byId(t.page) : undefined;
    if (!page) throw invalid('That page does not exist in this workspace.', 'target.page', 'page_not_found');
    return { page: page.pageId };
  }
  if (keys[0] === 'path') return { path: siteAddress(t.path, site, 'target.path') };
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
  const known = onSitePaths.get(target);
  if (known?.domains === site.domains) return known.path;
  const url = new URL(target.url);
  const here = pathOnSite(url, site);
  let path: string | null = null;
  if (here !== null) try { path = normalizeRedirectPath(here, 'target.url'); } catch { /* no path this site has */ }
  onSitePaths.set(target, { domains: site.domains, path });
  return path;
}
const onSitePaths = new WeakMap<RedirectTarget, { domains: CustomDomain[]; path: string | null }>();

function assertNotSelf(fromPath: string, target: RedirectTarget, site: SiteState): void {
  const page = 'page' in target ? pagesOf(site).byId(target.page) : undefined;
  const path = sitePathOf(target, site);
  // `/es/p/x` or `/P/X` meets the rule for `/p/x` again, unless it has a rule of its own or a page.
  const own = { fromPath } as PathRedirect;
  const book = bookOf(site.rules);
  const withOwn: Pick<RuleBook, 'exact' | 'folded'> = {
    exact: (p) => (p === fromPath ? own : book.exact(p)),
    folded: (key) => { const r = book.folded(key); return r && r.fromPath !== fromPath ? r : key === fold(fromPath) ? own : undefined; },
  };
  const meetsIt = path !== null && !livePageFor(site, path) && ruleAt(withOwn, path) === own;
  if (path === fromPath || meetsIt || (page && pageSlugOfPath(fromPath) === page.slug)) {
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
 *  it is: an address with a query or a language, or a page that is not live yet but has a
 *  rule at its address. The walk goes on past those, so a loop through them is still refused. */
function flattenTarget(fromPath: string, target: RedirectTarget, site: SiteState): { target: RedirectTarget; end: RedirectTarget } {
  const seen = new Set<string>();
  let cur = target;
  let kept: RedirectTarget | undefined;
  const stop = (end: RedirectTarget): { target: RedirectTarget; end: RedirectTarget } => ({ target: kept ?? end, end });
  for (;;) {
    assertNotSelf(fromPath, cur, site);
    const path = sitePathOf(cur, site);
    if ('page' in cur || holdsQuery(cur, site) || (path !== null && withoutLanguage(path) !== path)) kept ??= cur;
    const pageId = 'page' in cur ? cur.page : undefined;
    const named = pageId === undefined ? undefined : pagesOf(site).byId(pageId);
    const live = named ? (named.status === 'published' ? named : undefined) : path === null ? undefined : livePageFor(site, path);
    // A live page answers before any rule. Held by id, so a later rename adds no hop;
    // "/" stays "/", whichever page is the home page.
    if (live) return stop(path === '/' ? cur : { page: live.pageId });
    if (path === null && !named) return stop(cur);
    const key = path ?? `page ${pageId}`;
    if (seen.has(key)) throw invalid('That address is part of a redirect loop.', 'target', 'redirect_loop');
    seen.add(key);
    const book = bookOf(site.rules);
    const next = named ? book.forPage(named.slug) : ruleAt(book, path!);
    if (next) { cur = next.target; continue; }
    // A renamed page's old address: go straight to the page.
    const slug = path === null ? null : pageSlugOfPath(withoutLanguage(path));
    const renamed = slug === null ? undefined : book.renamed(slug);
    const page = renamed && pagesOf(site).any(renamed.toSlug);
    if (!page) return stop(cur);
    cur = { page: page.pageId };
  }
}

/** Where a visitor who follows a link to `path` of this site ends up: a page (live, or one that is
 *  still being made), another website, nowhere (`missing`), or at something of the site that is no
 *  page (null). The site's redirects are followed as they are served, and a loop leads nowhere. */
export function visitorEndsAt(site: SiteState, path: string): { page: Page } | { leavesTo: string } | 'missing' | null {
  const seen = new Set<string>();
  const book = bookOf(site.rules);
  let at: string;
  try { at = normalizeRedirectPath(path, 'path'); } catch { return null; }
  for (;;) {
    const live = livePageFor(site, at);
    if (live) return { page: live };
    if (seen.has(at)) return 'missing';
    seen.add(at);
    const rule = ruleAt(book, at);
    const target = rule?.target;
    if (rule && leavesSharedHost(rule.fromPath, rule.target, site)) return 'missing';
    const slug = pageSlugOfPath(withoutLanguage(at));
    if (!target) {
      const renamed = slug === null ? undefined : book.renamed(slug)?.toSlug;
      const page = site.pages.find((p) => !p.draftOf && p.slug === (renamed ?? slug));
      return page ? { page } : /^\/(?:p|blog)\/./.test(withoutLanguage(at)) || nothingAt(site, at) ? 'missing' : null;
    }
    if ('page' in target) {
      const page = pagesOf(site).byId(target.page);
      return page ? { page } : 'missing';
    }
    const next = sitePathOf(target, site);
    if (next === null) return 'url' in target ? { leavesTo: new URL(target.url).host } : null;
    at = next;
  }
}

/** An address off the org's live domains moves visitors with no review, so the
 *  approval gate refuses it: as the stored target, and as where the visitor ends up. */
function assertOutsideAllowed(to: { target: RedirectTarget; end: RedirectTarget }, site: SiteState, approvalGateOn: boolean): void {
  if (!approvalGateOn) return;
  for (const t of [to.target, to.end]) {
    if (!('url' in t)) continue;
    if (pathOnSite(new URL(t.url), { ...site, domains: site.domains.filter(isServingDomain) }) !== null) continue;
    throw new OpenwopError('conflict', 'Publishing needs approval here, so a redirect cannot send visitors to another website. Point it at a page or path on your site.', 409, { gate: 'cms-approval-gate', reason: 'outside_target_gated', field: 'target' });
  }
}

/** A site that has only the address all workspaces share: there an address that is no page sends nobody to another
 *  website (`middleware/customDomain.ts` `leavesSharedHost`). A site with its own live domain is not held to it. */
function leavesSharedHost(fromPath: string, target: RedirectTarget, site: SiteState): boolean {
  if (!('url' in target) || !site.shared || site.domains.some(isServingDomain) || pageSlugOfPath(withoutLanguage(fromPath)) !== null) return false;
  return pathOnSite(new URL(target.url), { shared: site.shared, domains: [] }) === null;
}
/** Refused when it is saved, unless the site has a domain on its way: a site that moves loads its old addresses first,
 *  and the list says they wait for that domain. */
function assertStaysOnShared(fromPath: string, target: RedirectTarget, site: SiteState): void {
  if (site.domains.length > 0 || !leavesSharedHost(fromPath, target, site)) return;
  throw invalid('On the shared address only an old page address, which starts with /p/ or /blog/, can lead to another website. Connect your own domain to send any address there.', 'target', 'outside_shared_address');
}

function parseStatus(raw: unknown): RedirectStatus {
  const status = REDIRECT_STATUSES.find((s) => s === raw);
  if (!status) throw invalid('`status` must be 301 or 302.', 'status', 'invalid_status');
  return status;
}

/** One id per (tenant, org, path whatever its capital letters), so two people adding the
 *  same path at once cannot both win the insert. */
const pathRedirectId = (tenantId: string, orgId: string, fromPath: string): string =>
  `redir:path:${createHash('sha256').update(JSON.stringify([tenantId, orgId, fold(fromPath)])).digest('hex').slice(0, 40)}`;

/** Point every rule that led to `rule.fromPath` at its target, so no chain forms. */
export function rulesLeadingTo(rule: PathRedirect, site: SiteState): PathRedirect[] {
  const leading = bookOf(site.rules).paths.filter((r) => r.redirectId !== rule.redirectId && sitePathOf(r.target, site) === rule.fromPath);
  for (const r of leading) assertNotSelf(r.fromPath, rule.target, site);
  return leading;
}

/** `r` sent straight to where `rule` leads; null when it does not lead there, or must stay as entered. */
export const repointed = (r: Redirect, rule: PathRedirect, site: SiteState): PathRedirect | null =>
  (isPathRedirect(r) && sitePathOf(r.target, site) === rule.fromPath && !holdsQuery(r.target, site) && !leavesSharedHost(r.fromPath, rule.target, site) ? { ...r, target: rule.target } : null);

async function repoint(leading: PathRedirect[], rule: PathRedirect, site: SiteState): Promise<void> {
  try {
    await rewriteRowsWithCas<Redirect>(redirects, (r) => r.redirectId, leading, (r) => repointed(r, rule, site), 'cms redirect flatten');
  } catch (err) {
    // The rule itself is stored; a missed repoint costs a visitor a second hop.
    log.warn('cms_redirect_flatten_failed', { redirectId: rule.redirectId, error: err instanceof Error ? err.message : String(err) });
  }
}

/** Best-effort, like `recordCmsAction`; `payload.tenantId` is required by the
 *  tenant-scoped governance read. */
export function recordRedirectAction(action: 'create' | 'update' | 'delete', r: Redirect, actor: string): void {
  const at = new Date().toISOString();
  const what = isPathRedirect(r) ? { fromPath: r.fromPath, target: r.target, status: r.status } : { fromSlug: r.fromSlug, toSlug: r.toSlug };
  try {
    void hostExtStorage()
      .appendAudit({ timestamp: at, principalId: actor, action: `cms.redirect.${action}`, resource: r.redirectId, outcome: 'success', payload: { tenantId: r.tenantId, orgId: r.orgId, redirectId: r.redirectId, ...what, actor, at } })
      .catch((err) => log.warn('cms redirect audit append failed', { action, redirectId: r.redirectId, error: err instanceof Error ? err.message : String(err) }));
  } catch { /* storage unwired (unit tests) */ }
}

/** Why a saved redirect does not do what its owner expects:
 *  - `page_here`: a live page answers at the old address now, so the redirect is not used;
 *  - `loop`: it leads back to itself through a domain that was added later;
 *  - `outside_shared_address`: it leads to another website, which the shared address does not allow there;
 *  - `target_not_live`: it leads to a page visitors cannot see;
 *  - `target_missing`: it leads to an address this site has nothing at. */
export type RedirectProblem = 'page_here' | 'loop' | 'outside_shared_address' | 'target_not_live' | 'target_missing';
export type RedirectView = Redirect & {
  kind: 'slug' | 'path';
  /** The address visitors are sent to: a path on this site, or a full address elsewhere. */
  to: string;
  /** The page at `to`, when it is one. */
  toTitle?: string;
  /** `to` is another website. */
  outside?: true;
  problem?: RedirectProblem;
};

/** One unknown part (`/about`) is never an address of a customer site: pages are under /p/. A
 *  language of the site (`/es`) is its home page. Longer ones may be a funnel or a podcast. */
const nothingAt = (site: SiteState, path: string): boolean =>
  !site.withApp && !isReserved(path) && !path.replace(/(?<=.)\/$/, '').slice(1).includes('/') && !inLanguage(site, path);

/** What a stored redirect does today. A path this code cannot judge (a podcast, a funnel,
 *  a record's page) has no problem reported, never a guess. */
export function viewOf(r: Redirect, site: SiteState): RedirectView {
  const at = (slug: string): Page | undefined => pagesOf(site).live(slug) ?? pagesOf(site).any(slug);
  const toPage = (page: Page | undefined, path: string): Pick<RedirectView, 'to' | 'toTitle' | 'problem'> => ({
    to: page ? sitePathOfPage(page) : path,
    ...(page ? { toTitle: page.title } : {}),
    ...(page?.status === 'published' ? {} : { problem: 'target_not_live' as const }),
  });
  if (!isPathRedirect(r)) {
    const used = pagesOf(site).live(r.fromSlug) !== undefined;
    return { ...r, kind: 'slug', ...toPage(at(r.toSlug), `/p/${encodeURIComponent(r.toSlug)}`), ...(used ? { problem: 'page_here' as const } : {}) };
  }
  const here = pageAnswering(site, r.fromPath) ? { problem: 'page_here' as const } : leadsBack(r, site) ? { problem: 'loop' as const } : {};
  if ('page' in r.target) {
    const { page } = r.target;
    return { ...r, ...toPage(pagesOf(site).byId(page), r.fromPath), ...here };
  }
  if ('url' in r.target) return { ...r, to: r.target.url, ...(sitePathOf(r.target, site) === null ? { outside: true as const } : {}), ...(leavesSharedHost(r.fromPath, r.target, site) ? { problem: 'outside_shared_address' as const } : {}), ...here };
  const { path } = r.target;
  const slug = pageSlugOfPath(withoutLanguage(path));
  if (slug !== null) return { ...r, ...toPage(at(slug), path), to: path, ...here };
  return { ...r, to: path, ...(nothingAt(site, path) ? { problem: 'target_missing' as const } : {}), ...here };
}

/** The old addresses that lead somewhere today. One to a page that is not published does not. */
export const answeredByRedirect = (site: SiteState): string[] =>
  site.rules.filter(isPathRedirect).filter((r) => { const { problem } = viewOf(r, site); return !problem || problem === 'page_here'; }).map((r) => r.fromPath);

/** Whether following the stored rules from `r` comes back to it. */
function leadsBack(r: PathRedirect, site: SiteState): boolean {
  const seen = new Set<string>();
  let path = targetPath(r.target, site);
  while (path !== null && !seen.has(path)) {
    if (path === r.fromPath) return true;
    if (livePageFor(site, path)) return false;
    seen.add(path);
    const next = ruleAt(bookOf(site.rules), path);
    if (next?.redirectId === r.redirectId) return true;
    path = next ? targetPath(next.target, site) : null;
  }
  return false;
}
function targetPath(target: RedirectTarget, site: SiteState): string | null {
  if (!('page' in target)) return sitePathOf(target, site);
  const page = pagesOf(site).byId(target.page);
  return page ? sitePathOfPage(page) : null;
}

/** Both kinds, newest first, each with what it does today. */
export async function listRedirects(tenantId: string, orgId: string): Promise<RedirectView[]> {
  const site = await readSite(tenantId, orgId);
  return site.rules.map((r) => viewOf(r, site)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function getRedirect(tenantId: string, orgId: string, redirectId: string): Promise<Redirect | null> {
  const r = await redirects.get(redirectId);
  return r && r.tenantId === tenantId && r.orgId === orgId ? r : null;
}

/** The rule a person asks for, checked against the site and with its chain flattened, or a
 *  refusal. Pure, so a bulk load shows exactly what adding each row would do. */
export function planNewRule(site: SiteState, input: {
  tenantId: string; orgId: string; createdBy: string; approvalGateOn: boolean; fromPath: unknown; target: unknown; status?: unknown;
}): PathRedirect {
  const { tenantId, orgId } = input;
  const fromPath = siteAddress(input.fromPath, site, 'fromPath');
  assertNotReserved(fromPath, site);
  const status = input.status === undefined ? 301 : parseStatus(input.status);
  const live = pageAnswering(site, fromPath);
  if (live) throw invalid(`"${fromPath}" is the address of the live page "${live.title}".`, 'fromPath', 'live_page');
  const slug = pageSlugOfPath(fromPath);
  // Capital letters make no difference to a visitor, so `/Old` and `/old` are one address.
  const book = bookOf(site.rules);
  if (book.exact(fromPath) ?? book.folded(fold(fromPath)) ?? (slug === null ? undefined : book.renamed(slug))) throw taken(fromPath);
  if (site.rules.length >= MAX_REDIRECTS_PER_ORG) {
    throw invalid(`A workspace can hold ${MAX_REDIRECTS_PER_ORG} redirects. Delete one you no longer need first.`, 'fromPath', 'redirect_limit');
  }
  const to = flattenTarget(fromPath, parseTarget(input.target, site), site);
  assertOutsideAllowed(to, site, input.approvalGateOn);
  assertStaysOnShared(fromPath, to.target, site);
  return {
    redirectId: pathRedirectId(tenantId, orgId, fromPath), tenantId, orgId, kind: 'path',
    fromPath, target: to.target, status, createdBy: input.createdBy, createdAt: new Date().toISOString(),
  };
}

const taken = (fromPath: string): OpenwopError =>
  new OpenwopError('conflict', `"${fromPath}" already has a redirect. Change or delete that one.`, 409, { field: 'fromPath', reason: 'duplicate_path' });

export async function createRedirect(input: Parameters<typeof planNewRule>[1]): Promise<RedirectView> {
  const { tenantId, orgId } = input;
  const site = await readSite(tenantId, orgId);
  const rule = planNewRule(site, input);
  const leading = rulesLeadingTo(rule, site);
  if (!(await redirects.compareAndSwap(null, rule))) throw taken(rule.fromPath);
  await repoint(leading, rule, site);
  forgetServedRedirects(tenantId, orgId);
  recordRedirectAction('create', rule, input.createdBy);
  return viewOf(rule, site);
}

/** `cur` with another target or status, held to the same rules as a new one. */
export function planChangedRule(site: SiteState, cur: PathRedirect, input: { target?: unknown; status?: unknown; approvalGateOn: boolean }): PathRedirect {
  const next: PathRedirect = { ...cur };
  if (input.status !== undefined) next.status = parseStatus(input.status);
  if (input.target !== undefined) {
    const to = flattenTarget(cur.fromPath, parseTarget(input.target, site), site);
    assertOutsideAllowed(to, site, input.approvalGateOn);
    assertStaysOnShared(cur.fromPath, to.target, site);
    next.target = to.target;
  }
  return next;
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
  const site = await readSite(tenantId, orgId);
  const next = planChangedRule(site, cur, input);
  const leading = input.target === undefined ? [] : rulesLeadingTo(next, site);
  if (!(await redirects.compareAndSwap(cur, next))) {
    throw new OpenwopError('conflict', 'This redirect was changed by someone else. Reload and try again.', 409, { reason: 'stale' });
  }
  await repoint(leading, next, site);
  forgetServedRedirects(tenantId, orgId);
  recordRedirectAction('update', next, input.actor);
  return viewOf(next, site);
}

/** Delete either kind. False when there is no such redirect in this org. */
export async function deleteRedirect(tenantId: string, orgId: string, redirectId: string, actor: string): Promise<boolean> {
  const cur = await getRedirect(tenantId, orgId, redirectId);
  if (!cur || !(await redirects.delete(redirectId))) return false;
  forgetServedRedirects(tenantId, orgId);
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

/** A change is served at once by the server that took it; the others follow within the minute. */
export function forgetServedRedirects(tenantId: string, orgId: string): void { rulesByOrg.delete(JSON.stringify([tenantId, orgId])); }

/** Test-only: forget every cached rule. */
export function __resetServedRedirectsForTests(): void { rulesByOrg.clear(); }

/** Where a customer site sends a visitor who asked for `asked`. One hop, and never back to
 *  the address asked for. Two people can save two rules that name each other at the same
 *  moment, and a rule to another site can come to name this one when that domain is added
 *  here later; so a target that meets a rule again is followed to its end first. A rule to a
 *  page that is not live sends nobody anywhere. */
export const siteRedirectOf: SiteRedirectResolver = async (site, asked) => {
  let path: string;
  try { path = normalizeRedirectPath(asked, 'path'); } catch { return null; }
  const rules = await servedRules(site.tenantId, site.orgId);
  // The host guard took the language off already when the site has it; another is part of the address.
  const rule = ruleAt(bookOf(rules), path, path);
  if (!rule) return null;
  const { target, status } = rule;
  if (!('page' in target)) {
    const to = 'url' in target ? target.url : target.path;
    let onSite: string | null = null;
    if ('path' in target) onSite = target.path;
    else {
      const at = new URL(target.url);
      if (canonicalHost(at.host) === site.hostname) {
        const own = site.pathPrefix && at.pathname.startsWith(`${site.pathPrefix}/`) ? at.pathname.slice(site.pathPrefix.length) : at.pathname;
        try { onSite = normalizeRedirectPath(own, 'path'); } catch { /* no path this site has */ }
      }
    }
    if (onSite === path) return null;
    // It meets a rule again, this one or another. That is a loop only while nothing is live there.
    if (onSite !== null && ruleAt(bookOf(rules), onSite)) {
      return async () => (leadsBack(rule, await readSite(site.tenantId, site.orgId)) ? null : { status, to });
    }
    return async () => ({ status, to });
  }
  return async () => {
    const page = await getPage(site.tenantId, site.orgId, target.page);
    if (!page || page.status !== 'published') return null;
    const to = sitePathOfPage(page);
    return to === path ? null : { status, to };
  };
};
