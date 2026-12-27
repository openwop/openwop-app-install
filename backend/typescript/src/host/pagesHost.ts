/**
 * ADR 1349 — the pages host (Campaign Studio PAG-07, user decision 2026-12-22).
 *
 * A workspace with no custom domain gets a real page address on a host of its
 * own, `https://<OPENWOP_PAGES_HOST>/<orgId>/…`, never on the app's origin: the
 * session cookie is host-only (`middleware/cookieSession.ts` sets no Domain), so
 * customer content there can never read or ride a signed-in user's session.
 *
 * The guards the user chose:
 *   - signed-up workspaces only — an `anon:` trial org or tenant is never served;
 *   - hidden from search engines (`X-Robots-Tag: noindex`) — a workspace that
 *     connects a live custom domain is redirected there instead, so its pages are
 *     indexed under its own name and never here;
 *   - a "Report this page" link on every page. The host does not serve at all
 *     without a report address (`OPENWOP_PAGES_HOST_REPORT`), so no page can go
 *     out without one.
 *
 * Core-owned so the host guard (`middleware/customDomain.ts`) and the publishing
 * feature read ONE definition. Off unless both settings are present.
 */
import { getOrg } from './accessControlService.js';
import { ownerPublicRuntimeLapsed } from './publicLapse.js';
import type { NextFunction, Request, Response } from 'express';
import { canonicalHost, isServingDomain, listDomains } from './customDomains.js';

const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** The configured pages hostname (lower-case, no port, no scheme), or null.
 *  A host that is configured but not READY (no report address) still matches
 *  here, so the guard can refuse it instead of letting it reach the app. */
export function configuredPagesHost(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = (env['OPENWOP_PAGES_HOST'] ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
  return raw && HOSTNAME_RE.test(raw) ? raw : null;
}

/** Where "Report this page" points: an `https:` URL or a `mailto:` address.
 *  Anything else counts as unset. */
export function pagesHostReportTarget(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = (env['OPENWOP_PAGES_HOST_REPORT'] ?? '').trim();
  if (/^mailto:[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/i.test(raw)) return raw;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password ? u.toString() : null;
  } catch { return null; }
}

/** The pages host serves only when it has a hostname AND a report address. */
export function pagesHostReady(env: NodeJS.ProcessEnv = process.env): string | null {
  const host = configuredPagesHost(env);
  return host && pagesHostReportTarget(env) ? host : null;
}

/** The org's path segment. A colon is a legal path character (RFC 3986 pchar),
 *  so `ws:abc` stays readable instead of `ws%3Aabc`. */
export function orgPathSegment(orgId: string): string {
  return encodeURIComponent(orgId).replace(/%3A/gi, ':');
}

/** The org's site root on the pages host (`https://<host>/<org>`), or null when
 *  the host is off. Says nothing about whether the org is eligible. */
export function pagesHostOrigin(orgId: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const host = pagesHostReady(env);
  return host ? `https://${host}/${orgPathSegment(orgId)}` : null;
}

const isAnon = (id: string): boolean => id.startsWith('anon:');

/** The operator's takedown list: `OPENWOP_PAGES_HOST_BLOCKED`, comma-separated org
 *  or tenant ids. A listed workspace's pages stop serving on the next request,
 *  without a write as the tenant (`scripts/update-env.sh`). */
export function pagesHostBlocked(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set((env['OPENWOP_PAGES_HOST_BLOCKED'] ?? '').split(',').map((x) => x.trim()).filter(Boolean));
}

/**
 * The tenant that owns `orgId` when the pages host may serve it, else null:
 * the org exists, neither it nor its tenant is an anonymous trial, and the
 * owner's public runtime has not lapsed (ADR 0820, off unless configured).
 */
export async function pagesHostTenantFor(orgId: string): Promise<string | null> {
  if (!orgId || isAnon(orgId)) return null;
  const blocked = pagesHostBlocked();
  if (blocked.has(orgId)) return null;
  const org = await getOrg(orgId);
  if (!org || isAnon(org.tenantId) || blocked.has(org.tenantId)) return null;
  if (await ownerPublicRuntimeLapsed('publishing', org.tenantId)) return null;
  return org.tenantId;
}

/** The org's live custom domain, if any (the first by name, so the choice is
 *  stable). Cached a minute per org: every pages-host document asks. */
const domainCache = new Map<string, { at: number; host: string | null }>();
export async function liveCustomHostOf(tenantId: string, orgId: string): Promise<string | null> {
  const key = `${tenantId}\n${orgId}`;
  const hit = domainCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.host;
  const host = (await listDomains(tenantId, orgId)).filter(isServingDomain).map((d) => d.hostname.toLowerCase()).sort()[0] ?? null;
  if (domainCache.size > 5_000) domainCache.clear();
  domainCache.set(key, { at: Date.now(), host });
  return host;
}

/** Test seam: forget cached domain reads. */
export function __resetPagesHostForTests(): void { domainCache.clear(); }

const REPORT_LABEL: Record<string, string> = {
  en: 'Report this page',
  fr: 'Signaler cette page',
  es: 'Denunciar esta página',
  pt: 'Denunciar esta página',
};

function attr(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The report link for `pageUrl`, labelled in the page's language. */
export function reportLinkHref(target: string, pageUrl: string): string {
  if (target.startsWith('mailto:')) {
    const sep = target.includes('?') ? '&' : '?';
    return `${target}${sep}subject=${encodeURIComponent(`Report: ${pageUrl}`)}`;
  }
  const u = new URL(target);
  u.searchParams.set('page', pageUrl);
  return u.toString();
}

/** An internal root-relative link: one leading `/`, not `//`, not the vendor API. */
const INTERNAL_ATTR = /\b(href|data-owp-privacy)="\/(?!\/|host\/openwop-app\/)/g;

/**
 * Finish a document served on the pages host: author links written for a site
 * root (`/p/pricing`, the blog's `/blog/<slug>`, the privacy page) gain the org's
 * prefix, and the report link goes in before `</body>`. Escaped text never holds
 * a raw `href="`, so only real attributes match.
 */
export function finishPagesHostHtml(html: string, opts: { prefix: string; pageUrl: string; locale?: string; target: string }): string {
  const rewritten = html.replace(INTERNAL_ATTR, (_m, name: string) => `${name}="${opts.prefix}/`);
  const lang = (opts.locale ?? 'en').toLowerCase().split('-')[0] ?? 'en';
  const label = REPORT_LABEL[lang] ?? REPORT_LABEL['en']!;
  const footer = `<footer data-owp-pages-host><p><a href="${attr(reportLinkHref(opts.target, opts.pageUrl))}" rel="nofollow noopener">${label}</a></p></footer>`;
  const at = rewritten.lastIndexOf('</body>');
  return at < 0 ? `${rewritten}${footer}` : `${rewritten.slice(0, at)}${footer}\n${rewritten.slice(at)}`;
}

/**
 * `noindex` on EVERY answer the pages host gives, including those made by layers
 * that run before the host guard (a malformed body's 400, a preflight, a retired
 * `/v1` path). Mounted right after the first `app.use`.
 */
export function pagesHostRobotsHeader() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const pages = configuredPagesHost();
    if (pages && canonicalHost(req.headers.host ?? '') === pages) res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    next();
  };
}
