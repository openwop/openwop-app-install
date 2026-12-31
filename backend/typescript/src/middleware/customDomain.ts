/**
 * Custom-domain host guard (ADR 0295 / Funnel B, Phase 2) — requests arriving
 * on a LIVE custom hostname are pinned to that domain's org and constrained to
 * the PUBLIC surface, fail-closed:
 *
 *   - only org-bound public prefixes are reachable (published pages/funnels +
 *     the public storefront); the authed app, admin routes, and the protocol
 *     surface NEVER serve on a customer domain (cookie/session scope and OAuth
 *     origins stay on the platform origin — the PUBLIC_BASE_URL doctrine);
 *   - the `:orgId` in the path MUST equal the domain's bound org — a customer
 *     domain can never read another org's content (uniform 404);
 *   - hosts that match no live domain pass through untouched (the platform
 *     origin behaves byte-identically);
 *   - when the lookup itself FAILS, only a host that can never be a custom
 *     domain passes through; any other host gets 503 (ADR 0906 D8).
 *
 * Mounted before auth: the surface it admits is anonymous-public by design.
 */
import type { NextFunction, Request, Response } from 'express';
import { canonicalHost, isPlatformHost, resolveCustomHost } from '../host/customDomains.js';
import { ownerPublicRuntimeLapsed } from '../host/publicLapse.js';
import { sendBusyPage } from './busyPage.js';
import { sendError } from './errorEnvelope.js';
import { markBoundSite, type BoundSite } from '../host/boundSite.js';
import { sendSiteRedirect, siteRedirectRule } from '../host/siteRedirects.js';
import { countAiCrawler } from '../host/traffic/aiCrawlers.js';
import { clientIp } from '../host/clientIp.js';
import { VERSION_RESPONSE_HEADER, vendorPath } from './protocolVersion.js';
import { configuredPagesHost, liveCustomHostOf, orgPathSegment, pagesHostReady, pagesHostTenantFor } from '../host/pagesHost.js';

/** ADR 1015 D5 — visitor-runtime write lanes, counted in their own per-domain
 *  bucket so a busy recorder cannot use up the page-load budget. */
const BEACON_PREFIXES = [
  `${vendorPath('/public-consent')}/`,
  `${vendorPath('/public-analytics')}/`,
];

/** Org-bound public prefixes servable on a custom domain. `public-forms` is
 *  deliberately absent: its path carries no orgId to pin (recorded in ADR 0295).
 *  A form on a customer's page is posted to that PAGE instead (`formPostRewrite`),
 *  which is pinned to the bound org like every other document.
 *
 *  Derived through `vendorPath` (the canonical RFC 0181 root), never written as
 *  literals (ADR 0654 / ADR 0812). */
const PUBLIC_ORG_PREFIXES = [
  `${vendorPath('/public')}/`,
  `${vendorPath('/public-store')}/`,
  // ADR 1015 D5 — the visitor runtime's same-origin calls: the consent lane and
  // the analytics beacons/capture. Both carry the org as the next segment, so the
  // org-equality check below pins them like the rest. Owner reads live under
  // `/analytics/orgs/…`, which stays unreachable here.
  ...BEACON_PREFIXES,
];

/** Decode one URL path segment; null on a malformed escape (→ not a document). */
function seg(raw: string | undefined): string | null {
  try { return decodeURIComponent(raw ?? ''); } catch { return null; }
}

/**
 * A custom-domain DOCUMENT path → the org-pinned prerender route it rewrites to
 * (ADR 0384 + 0390 + 0391). All targets live under the org's public prefix, so
 * the org-equality invariant holds by construction. Returns null when the path
 * is not a document request (falls through to the org-pin check → 404).
 *
 *   /                       → home page prerender
 *   /pricing                → the `pricing` page prerender
 *   /blog                   → the blog-INDEX prerender (a semantic post list)
 *   /blog/:slug             → the page prerender (blog posts ARE CMS pages)
 *   /p/:slug                → the page prerender
 *   /pod/:show              → the podcast SHOW prerender
 *   /pod/:show/:episode     → the podcast EPISODE prerender
 *   /fn/:slug               → the funnel's entry step, drawn as its page (ADR 0948 D13)
 *   /fn/:slug/:ix           → step `ix` of the funnel (digits only)
 *   /fn/:slug/next          → the funnel's advance, answered with a 303
 *   /sitemap.xml            → the org's sitemap, with this domain's URLs (PAG-09)
 *   /robots.txt             → the org's robots file, naming this domain's sitemap
 *   /llms.txt               → the site's pages with their descriptions, for AI tools
 */
function documentRewrite(path: string, orgId: string): string | null {
  const base = `${vendorPath('/public')}/${encodeURIComponent(orgId)}`;
  const page = (slug: string): string => `${base}/prerender/${encodeURIComponent(slug)}`;

  if (path === '/') return page('home');
  if (path === '/pricing') return page('pricing');
  if (path === '/blog') return `${base}/blog/prerender`;
  // Campaign Studio PAG-09 — crawlers ask the origin root for these two, and a
  // custom domain used to answer 404. GET/HEAD only: `formPostRewrite` admits
  // page prerender targets alone.
  if (path === '/sitemap.xml') return `${base}/sitemap.xml`;
  if (path === '/robots.txt') return `${base}/robots.txt`;
  if (path === '/llms.txt') return `${base}/llms.txt`;

  let m = /^\/blog\/([^/]+)$/.exec(path);
  if (m) { const s = seg(m[1]); return s === null ? null : page(s); }

  m = /^\/p\/([^/]+)$/.exec(path);
  if (m) { const s = seg(m[1]); return s === null ? null : page(s); }

  // ADR 0948 D13 (FUN-03) — a funnel on this domain. The org is the bound one,
  // never a path segment, so another org's funnel is simply not found here.
  m = /^\/fn\/([^/]+)\/next$/.exec(path);
  if (m) { const s = seg(m[1]); return s === null ? null : `${base}/funnels/${encodeURIComponent(s)}/prerender-next`; }

  m = /^\/fn\/([^/]+)(?:\/(\d{1,4}))?$/.exec(path);
  if (m) {
    const s = seg(m[1]);
    return s === null ? null : `${base}/funnels/${encodeURIComponent(s)}/prerender${m[2] === undefined ? '' : `/${m[2]}`}`;
  }

  m = /^\/pod\/([^/]+)$/.exec(path);
  if (m) { const s = seg(m[1]); return s === null ? null : `${base}/podcasts/${encodeURIComponent(s)}/prerender`; }

  m = /^\/pod\/([^/]+)\/([^/]+)$/.exec(path);
  if (m) {
    const show = seg(m[1]); const ep = seg(m[2]);
    return show === null || ep === null ? null : `${base}/podcasts/${encodeURIComponent(show)}/prerender/${encodeURIComponent(ep)}`;
  }
  return null;
}

/**
 * ADR 1370 D5 — `/pt/p/about` is `/p/about` in Portuguese. A path the site serves
 * without a language always wins, so this runs only for one it does not. CMS pages and
 * the blog index only; the page route answers 404 for a language the site has not got.
 */
function languageRewrite(path: string, orgId: string, rewrite: (path: string, orgId: string) => string | null): { target: string; language: string } | null {
  const m = /^\/([a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3})(\/.*)?$/.exec(path);
  if (!m) return null;
  const target = pageDocument(rewrite(m[2] ?? '/', orgId), orgId);
  return target === null ? null : { target, language: m[1]! };
}

/** `target` when it is a CMS page or the blog index, else null. */
function pageDocument(target: string | null, orgId: string): string | null {
  const base = `${vendorPath('/public')}/${encodeURIComponent(orgId)}`;
  return target !== null && (target.startsWith(`${base}/prerender/`) || target === `${base}/blog/prerender`) ? target : null;
}

/** The document a request asks for, and the language its address names. */
function documentFor(method: string, path: string, orgId: string): { target: string | null; language?: string } {
  const rewrite = method === 'GET' || method === 'HEAD' ? documentRewrite : method === 'POST' ? formPostRewrite : null;
  if (!rewrite) return { target: null };
  const target = rewrite(path, orgId);
  return target !== null ? { target } : languageRewrite(path, orgId, rewrite) ?? { target: null };
}

/**
 * A form posted to the page it is on (ADR 0295 correction 2026-12-15): the same
 * rewrite as the page's GET, for CMS pages and funnel steps (ADR 0948 D13) only.
 * The blog index and the podcast pages hold no form, so a POST there stays a 404.
 */
function formPostRewrite(path: string, orgId: string): string | null {
  const target = documentRewrite(path, orgId);
  if (target === null) return null;
  const base = `${vendorPath('/public')}/${encodeURIComponent(orgId)}`;
  if (target.startsWith(`${base}/prerender/`)) return target;
  // ADR 0948 D13 — a funnel step's form posts to the step's page; the advance
  // (`…/prerender-next`) takes no post.
  return target.startsWith(`${base}/funnels/`) && /\/prerender(?:\/\d{1,4})?$/.test(target) ? target : null;
}

/** Extract the `:orgId` segment right after a matched prefix. */
function orgFromPath(rawPath: string): string | null {
  // A missed prefix fails CLOSED (the custom domain 404s), never open.
  const path = rawPath;
  for (const prefix of PUBLIC_ORG_PREFIXES) {
    if (path.startsWith(prefix)) {
      const seg = path.slice(prefix.length).split('/', 1)[0] ?? '';
      try { return decodeURIComponent(seg); } catch { return seg; }
    }
  }
  return null;
}

// ── ADR 0295 P3 — per-domain fixed-window rate limits (a tenant's viral page
// must not starve the platform origin; the global per-IP limiter still applies).
//
// CORRECTED 2026-11-01 (ADR 1015 pilot): this used to be ONE bucket per host,
// charged by EVERY request, 404s included. One scanner (93.123.109.247, ~1,240
// probes for `.env`, `.git-credentials`, … in one minute right after a cert was
// issued) spent it, and real visitors got 429 on `/` for that minute: any
// customer domain could be taken offline by a single prober. Now:
//   - a request for a path the host does not serve (the guard's own 404) is
//     charged ONLY to a cheap per-IP "miss" bucket, so a prober throttles itself;
//   - a served request is charged to a per-(host, client IP) share first, and
//     only then to the host-wide ceiling, so one IP cannot spend the host's
//     budget and a distributed flood is still capped.
// CORRECTED 2026-12-27: the runtime's own files (`/_rt/`: styles, fonts, scripts) had
// been charged to the page budget. A first visit asks for about ten of them, so some 50
// new visitors in a minute spent the host's 600 and the rest got a JSON 429. They are
// fixed, cached files and have a budget of their own now.
// The client IP is `host/clientIp.ts` (the trusted-proxy walk), never a raw
// X-Forwarded-For.
const WINDOW_MS = 60_000;
type Windows = Map<string, { windowStart: number; count: number }>;
/** Host-wide ceilings: bounded by the number of bound hosts. */
const hostWindows: Windows = new Map();
/** Per-IP shares and misses: clearing this map (a flood of distinct IPs) only
 *  resets the shares; the host ceilings above survive it. */
const ipWindows: Windows = new Map();

const envLimit = (name: string, fallback: number): number => {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
};
/** Host-wide ceiling for page and store requests (unchanged default). */
const domainLimit = (): number => envLimit('OPENWOP_CUSTOM_DOMAIN_REQS_PER_MIN', 600);
/** One client IP's share of a host's page budget. */
const domainIpLimit = (): number => envLimit('OPENWOP_CUSTOM_DOMAIN_IP_REQS_PER_MIN', 120);
/** Host-wide ceiling for the visitor-runtime lanes (ADR 1015 D5). */
const beaconLimit = (): number => envLimit('OPENWOP_CUSTOM_DOMAIN_BEACON_REQS_PER_MIN', 1200);
/** One client IP's share of a host's beacon budget. */
const beaconIpLimit = (): number => envLimit('OPENWOP_CUSTOM_DOMAIN_BEACON_IP_REQS_PER_MIN', 240);
/** Host-wide ceiling for the runtime's own files (`/_rt/`). */
const fileLimit = (): number => envLimit('OPENWOP_CUSTOM_DOMAIN_FILE_REQS_PER_MIN', 6000);
/** One client IP's share of a host's file budget (an office of new visitors is one IP). */
const fileIpLimit = (): number => envLimit('OPENWOP_CUSTOM_DOMAIN_FILE_IP_REQS_PER_MIN', 600);
/** Paths no bound host serves, per client IP across all hosts. */
const missIpLimit = (): number => envLimit('OPENWOP_CUSTOM_DOMAIN_MISS_IP_REQS_PER_MIN', 60);

function over(windows: Windows, key: string, now: number, limit: number, bound: number): boolean {
  const w = windows.get(key);
  if (!w || now - w.windowStart >= WINDOW_MS) {
    if (windows.size >= bound) windows.clear(); // bound the map
    windows.set(key, { windowStart: now, count: 1 });
    return 1 > limit;
  }
  w.count += 1;
  return w.count > limit;
}

/** Charge a served request: the IP's share first (a spent share is refused
 *  WITHOUT touching the host budget), then the host ceiling. */
function overServed(host: string, ip: string, cls: ServedClass, now: number): boolean {
  const [perIp, perHost] = cls === 'beacon' ? [beaconIpLimit(), beaconLimit()] : cls === 'file' ? [fileIpLimit(), fileLimit()] : [domainIpLimit(), domainLimit()];
  if (over(ipWindows, `${cls}|${host}|${ip}`, now, perIp, 50_000)) return true;
  return over(hostWindows, `${cls}|${host}`, now, perHost, 10_000);
}

type ServedClass = 'page' | 'file' | 'beacon';
/** Which budget a served path that is no document spends. */
const servedClass = (path: string, orgId: string): ServedClass => (isBeaconPath(path) ? 'beacon' : isRuntimeFile(path, orgId) ? 'file' : 'page');

/** `…/public/<org>/_rt/<file>`: one of the visitor runtime's own files. */
function isRuntimeFile(path: string, orgId: string): boolean {
  const rt = `${vendorPath('/public')}/${encodeURIComponent(orgId)}/_rt/`;
  return path.startsWith(rt) && !path.slice(rt.length).includes('/');
}

/** The refusal. Someone reading a page gets a page; a script or a file request gets the envelope. */
function sendBusy(req: Request, res: Response, page: boolean, language?: string): void {
  if (page && sendBusyPage(req, res, language)) return;
  res.setHeader('Retry-After', '60');
  sendError(res, 429, 'rate_limited', 'This site is receiving too many requests. Try again shortly.');
}

/** Test-only: forget every window. */
export function __resetCustomDomainRateLimitsForTests(): void { hostWindows.clear(); ipWindows.clear(); }

const isBeaconPath = (path: string): boolean => BEACON_PREFIXES.some((p) => path.startsWith(p));

/**
 * ADR 0940 F2 — white-label a response served on a bound customer hostname.
 *
 * The negotiator stamps `OpenWOP-Version` (and `Vary: OpenWOP-Version`) BEFORE
 * this guard runs. Nothing a customer host serves is a protocol response: it
 * serves published pages and the storefront only, and versioning §1.4 says a
 * non-protocol response MUST NOT carry the version. So remove both now, and
 * refuse any later attempt (the v2 hygiene wrapper, an error envelope,
 * `res.vary`) to set them again. `X-Powered-By` is disabled app-wide (F1).
 */
function whiteLabel(res: Response): void {
  const versionName = VERSION_RESPONSE_HEADER.toLowerCase();
  const withoutVersion = (value: number | string | readonly string[]): number | string | readonly string[] => {
    if (typeof value === 'number') return value;
    const tokens = (Array.isArray(value) ? value.join(',') : String(value)).split(',').map((t) => t.trim()).filter(Boolean);
    return tokens.filter((t) => t.toLowerCase() !== versionName).join(', ');
  };
  res.removeHeader(VERSION_RESPONSE_HEADER);
  // Vary is append-only in this host (test/vary-append-only.test.ts): rebuild it
  // through `res.vary()` from the tokens already declared, minus the version.
  const vary = res.getHeader('Vary');
  if (vary !== undefined) {
    const kept = String(withoutVersion(vary as string | readonly string[]));
    res.removeHeader('Vary');
    for (const token of kept.split(',').map((t) => t.trim()).filter(Boolean)) res.vary(token);
  }
  const setHeader = res.setHeader.bind(res);
  res.setHeader = ((name: string, value: number | string | readonly string[]) => {
    const lower = name.toLowerCase();
    if (lower === versionName) return res;
    if (lower === 'vary') {
      const next = withoutVersion(value);
      return next === '' ? res : setHeader(name, next);
    }
    return setHeader(name, value);
  }) as Response['setHeader'];
}

/** ADR 1349 — the document paths the pages host serves: CMS pages and the blog
 *  index. Sitemaps and robots files are left out (the host is noindex, so they
 *  would advertise nothing), and so are podcasts, whose pages build their own
 *  links without the org prefix. */
function pagesHostDocument(method: string, rest: string, orgId: string): ReturnType<typeof documentFor> {
  const found = documentFor(method, rest, orgId);
  return pageDocument(found.target, orgId) === null ? { target: null } : found;
}

/** ADR 1349 — the org of a visitor-runtime call the pages host admits, else null:
 *  `…/public/<org>/_rt/<file>` and the beacon lanes, nothing else. */
function pagesHostRuntimeOrg(path: string): string | null {
  const orgId = orgFromPath(path);
  if (orgId === null) return null;
  return isBeaconPath(path) || isRuntimeFile(path, orgId) ? orgId : null;
}

/** On the host that all workspaces share, an address that is no page sends nobody to another website: anyone could
 *  borrow the operator's name for it. This workspace's own pages and its own live domain are fine. `cms` refuses
 *  such a redirect when it is saved (`leavesSharedHost`); this is the rule for whatever is stored. */
async function leavesSharedHost(to: string, site: BoundSite): Promise<boolean> {
  if (to.startsWith('/')) return false;
  const at = new URL(to);
  if (at.port !== '') return true;
  const host = canonicalHost(at.host);
  if (host === site.hostname) return seg(at.pathname.split('/')[1]) !== site.orgId;
  const own = host ? await resolveCustomHost(host) : null;
  return own?.tenantId !== site.tenantId || own.orgId !== site.orgId;
}

/** ADR 1315 D3 — an address the pages host does not serve (`/<org>/old/menu.html`) may have a
 *  saved redirect, as on a custom domain. True when this answered. */
async function pagesHostRedirect(req: Request, res: Response, host: string, ip: string, now: number): Promise<boolean> {
  const m = /^\/([^/]+)(\/.+)$/.exec(req.path);
  const orgId = m && (req.method === 'GET' || req.method === 'HEAD') && !req.path.startsWith('/host/') ? seg(m[1]) : null;
  const tenantId = orgId ? await pagesHostTenantFor(orgId) : null;
  if (!orgId || !tenantId) return false;
  const site: BoundSite = { tenantId, orgId, hostname: host, pathPrefix: `/${orgPathSegment(orgId)}` };
  const saved = await siteRedirectRule(site, m![2]!);
  if (!saved) return false;
  if (overServed(`${host}/${orgId}`, ip, 'page', now)) {
    sendBusy(req, res, true);
    return true;
  }
  const to = await saved();
  if (!to || (await leavesSharedHost(to.to, site))) return false;
  sendSiteRedirect(req, res, site, to);
  return true;
}

/**
 * ADR 1349 — a request on the pages host (`https://<host>/<orgId>/…`). The same
 * public surface a custom domain gets, pinned to the org named by the first path
 * segment (or, for the visitor runtime's own calls, by the vendor path), and
 * nothing else: the app, sign-in and the API never answer here.
 */
async function servePagesHost(req: Request, res: Response, next: NextFunction, host: string): Promise<void> {
  whiteLabel(res);
  // Hidden from search engines on every answer, the 404s included (user decision).
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  const now = Date.now();
  const ip = clientIp(req);
  const miss = (): void => {
    if (over(ipWindows, `miss|${ip}`, now, missIpLimit(), 50_000)) {
      sendError(res, 429, 'rate_limited', 'Too many requests. Try again shortly.');
      return;
    }
    sendError(res, 404, 'not_found', 'Not found.');
  };
  // A host that is configured but has no report address serves nothing.
  if (!pagesHostReady()) { miss(); return; }

  let orgId: string | null;
  let target: string | null = null;
  let language: string | undefined;
  let rest = '/';
  if (req.path.startsWith('/host/')) {
    // The visitor runtime's own calls only: its files and the consent and analytics
    // lanes. Never a page render (it would skip the redirect below), a sitemap, a
    // podcast, the storefront, or the advertising tag (a workspace's third-party
    // script must not run on the origin every workspace shares).
    orgId = pagesHostRuntimeOrg(req.path);
  } else {
    const m = /^\/([^/]+)(\/.*)?$/.exec(req.path);
    orgId = m ? seg(m[1]) : null;
    rest = m?.[2] ?? '/';
    if (orgId) ({ target, language } = pagesHostDocument(req.method, rest, orgId));
    if (target === null) orgId = null;
  }
  const tenantId = orgId ? await pagesHostTenantFor(orgId) : null;
  if (!orgId || !tenantId) {
    if (await pagesHostRedirect(req, res, host, ip, now)) return;
    miss();
    return;
  }

  // One workspace's busy page must not spend the others' budget on a shared host.
  const cls = target === null ? servedClass(req.path, orgId) : 'page';
  if (overServed(`${host}/${orgId}`, ip, cls, now)) {
    sendBusy(req, res, target !== null, language);
    return;
  }
  if (target !== null && (req.method === 'GET' || req.method === 'HEAD')) {
    // A workspace with its own live domain is served there, under its own name.
    const own = await liveCustomHostOf(tenantId, orgId);
    if (own) {
      const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
      res.redirect(308, `https://${own}${rest}${query}`);
      return;
    }
  }
  markBoundSite(res, { tenantId, orgId, hostname: host, pathPrefix: `/${orgPathSegment(orgId)}`, ...(language ? { language } : {}), document: target !== null, ...(cls !== 'page' ? { siteCall: cls } : {}) });
  if (target !== null) countAiCrawler(req, res, { tenantId, orgId }, rest); // ADR 1377 item 19: a page, never a script or style file
  if (target !== null) req.url = target;
  next();
}

export function customDomainMiddleware() {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const host = canonicalHost(req.headers.host ?? '');
    if (!host) { next(); return; }
    // ADR 1349 — the pages host is never a customer domain and never the app.
    if (host === configuredPagesHost()) {
      try { await servePagesHost(req, res, next, host); } catch (err) { next(err); }
      return;
    }
    let bound: Awaited<ReturnType<typeof resolveCustomHost>>;
    try {
      bound = await resolveCustomHost(host);
    } catch {
      // ADR 0906 D8 — FAIL CLOSED. This used to pass every host through, so
      // during a store fault a customer hostname reached the full app surface
      // (sign-in, the authed API, the protocol). Only a host that can never be
      // a custom domain (the platform's own origins, `*.run.app`, localhost,
      // IP literals) keeps serving; anything else is told to retry.
      if (isPlatformHost(host)) { next(); return; }
      res.setHeader('Retry-After', '30');
      sendError(res, 503, 'service_unavailable', 'This site is temporarily unavailable. Try again shortly.');
      return;
    }
    try {
      if (!bound) { next(); return; } // not a custom domain — untouched
      whiteLabel(res);
      // ADR 1015 — record the bound site for the prerender (runtime injection).
      const { target, language } = documentFor(req.method, req.path, bound.orgId);
      const site: BoundSite = { tenantId: bound.tenantId, orgId: bound.orgId, hostname: host, ...(language ? { language } : {}), document: target !== null };
      markBoundSite(res, site);
      if (target !== null) countAiCrawler(req, res, site, req.path); // ADR 1377 item 19: a page, never a script or style file
      // Classify BEFORE charging: a path this host does not serve is the guard's
      // own 404 and is charged only to the client's miss bucket.
      const now = Date.now();
      const ip = clientIp(req);
      const isDocument = target !== null;
      const pathOrg = isDocument ? null : orgFromPath(req.path);
      // ADR 1315 D3 — an address this host does not serve may have a saved redirect
      // (`/old/menu.html`). Then it is a served address, charged and refused as one.
      const saved = !isDocument && (req.method === 'GET' || req.method === 'HEAD') && !req.path.startsWith('/host/')
        ? await siteRedirectRule(site, req.path) : null;
      if (!saved && !isDocument && (pathOrg === null || pathOrg !== bound.orgId)) {
        if (over(ipWindows, `miss|${ip}`, now, missIpLimit(), 50_000)) {
          sendError(res, 429, 'rate_limited', 'Too many requests. Try again shortly.');
          return;
        }
        sendError(res, 404, 'not_found', 'Not found.');
        return;
      }
      const cls = isDocument ? 'page' : servedClass(req.path, bound.orgId);
      if (overServed(host, ip, cls, now)) {
        sendBusy(req, res, isDocument || saved !== null, language);
        return;
      }
      if (cls !== 'page') markBoundSite(res, { ...site, siteCall: cls });
      // ADR 0820 §7 (G9) — hosting a customer domain IS the custom-domains product, so the
      // OWNER's lapse past the public grace window stops serving on the bound host with the
      // same uniform 404 a wrong-org path gets. Off unless OPENWOP_BILLING_PUBLIC_LAPSE_GRACE_DAYS
      // is set (then a synchronous env read only); when set, the verdict is cached per
      // (feature, tenant) for a minute, i.e. per bound host. A billing fault SERVES. The
      // `custom-domains` TOGGLE is deliberately not read here: serving never consulted it, and
      // adding it is a separate behaviour change.
      if (await ownerPublicRuntimeLapsed('custom-domains', bound.tenantId)) {
        sendError(res, 404, 'not_found', 'Not found.');
        return;
      }
      if (saved) {
        const to = await saved();
        if (to) sendSiteRedirect(req, res, site, to); else sendError(res, 404, 'not_found', 'Not found.');
        return;
      }
      // ADR 0384/0390/0391 — DOCUMENT paths on a bound host (`/`, `/p/:slug`,
      // `/pricing`, `/blog[/:slug]`, `/pod/:show[/:episode]`)
      // rewrite to the org's prerender routes: there is no SPA shell on a
      // customer hostname, so ALL clients (bots and humans) get the semantic
      // prerendered page — strictly better than the pre-0384 uniform 404. Every
      // rewrite target is inside the org-pinned public prefix, so the org
      // equality invariant below holds by construction. A POST to a page path is
      // that page's form.
      if (target !== null) {
        req.url = target;
        next();
        return;
      }
      const orgId = orgFromPath(req.path);
      if (orgId === null || orgId !== bound.orgId) {
        // fail-closed: wrong org, or any non-public path — uniform 404
        sendError(res, 404, 'not_found', 'Not found.');
        return;
      }
      next();
    } catch (err) {
      // The host IS a bound custom domain; a fault past the lookup (the lapse
      // read) must not open the app surface on it either.
      next(err);
    }
  };
}
