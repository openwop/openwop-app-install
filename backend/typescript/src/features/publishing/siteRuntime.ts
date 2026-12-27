/**
 * ADR 1015 — the tenant site visitor runtime on a bound custom domain.
 *
 * A customer hostname serves prerendered HTML and no SPA (ADR 0384). This module
 * decides whether that page also loads the one first-party script that runs the
 * visitor modules (consent banner, beacons, heat, replay) against the public
 * routes on the SAME hostname, and serves that script from the image.
 *
 *   - The script is injected only on a bound custom-domain request, only when the
 *     workspace's `custom-domains.visitor-runtime` toggle is on, and only when the
 *     image carries a runtime manifest. Otherwise the page is byte-identical to
 *     what it was before this ADR (D4).
 *   - Only files the manifest names are served (D6). The manifest is written by
 *     the frontend runtime build into the image, so the page and its script ship
 *     together and cannot skew.
 *   - Every prerender response carries a CSP that admits only same-origin script
 *     (D7), so CMS content can never add script beside ours.
 *
 * Host-extension only; no wire change.
 */
import { renderDynamicText } from './dynamicText.js';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Request, Response } from 'express';
import { resolveOne } from '../../host/featureToggles/service.js';
import { createLogger } from '../../observability/logger.js';
import { visitorConsentContextOf } from '../../host/consentSeam.js';
import { orgRunsPageTest } from '../cms/pageExperimentsService.js';
import type { PageTestVisitor } from './prerenderService.js';
import { boundSiteOf, DESIGNED_PAGES_TOGGLE, SITE_RUNTIME_TOGGLE } from '../../host/boundSite.js';
import { finishPagesHostHtml, pagesHostReportTarget } from '../../host/pagesHost.js';
import { SITE_FONTS, siteBrandCssFor, siteLookCssOf, type SiteFont, type SiteLook } from '../../host/siteBrand.js';
import { hasPublishedPage } from './publishingService.js';
import { siteScriptOriginsFor, type SiteScriptOrigins } from '../../host/siteScriptOrigins.js';

const log = createLogger('site-runtime');

export { DESIGNED_PAGES_TOGGLE, SITE_RUNTIME_TOGGLE } from '../../host/boundSite.js';


/** D7 — the prerender document policy. JSON-LD blocks are data, not script. */
export const PRERENDER_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "connect-src 'self'",
  "img-src 'self' https: data:",
  "media-src 'self' https:",
  'frame-src https:',
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' https: data:",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** ADR 1289 D5 — the D7 policy with a site's registered tag origins added to
 *  `script-src` and `connect-src`. No origins ⇒ exactly `PRERENDER_CSP`. */
export function prerenderCspWith(origins: SiteScriptOrigins): string {
  if (origins.script.length === 0 && origins.connect.length === 0) return PRERENDER_CSP;
  return PRERENDER_CSP
    .replace("script-src 'self'", ["script-src 'self'", ...origins.script].join(' '))
    .replace("connect-src 'self'", ["connect-src 'self'", ...origins.connect].join(' '));
}

export function setPrerenderSecurityHeaders(res: Response): void {
  res.setHeader('Content-Security-Policy', PRERENDER_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
}

interface RuntimeManifest { entry: string; files: ReadonlySet<string>; /** ADR 1030 D2 */ style?: string; /** ADR 1363 D2: `<font>-<subset>` to file */ fonts: ReadonlyMap<string, string> }

/** Where the runtime build lands in the image (Dockerfile `site-runtime` stage). */
function runtimeDir(): string {
  return resolve(process.env.OPENWOP_SITE_RUNTIME_DIR?.trim() || join(process.cwd(), 'site-runtime'));
}

let manifestPromise: Promise<RuntimeManifest | null> | null = null;

/** Read the manifest once. Missing (ENOENT) or malformed ⇒ null: that is a fact
 *  about this image, so it is cached. Any other I/O failure THROWS, so the caller
 *  can drop the latch and retry instead of caching a transient fault. */
async function readManifest(): Promise<RuntimeManifest | null> {
  let text: string;
  try {
    text = await readFile(join(runtimeDir(), 'manifest.json'), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  try {
    const raw = JSON.parse(text) as { entry?: unknown; files?: unknown; style?: unknown; fonts?: unknown };
    const files = Array.isArray(raw.files) ? raw.files.filter((f): f is string => typeof f === 'string' && SAFE_FILE.test(f)) : [];
    if (typeof raw.entry !== 'string' || !files.includes(raw.entry)) return null;
    // ADR 1030 D2 — the stylesheet is served only if it is also a listed file.
    const style = typeof raw.style === 'string' && raw.style.endsWith('.css') && files.includes(raw.style) ? raw.style : undefined;
    const fonts = Object.entries(raw.fonts && typeof raw.fonts === 'object' ? raw.fonts : {})
      .filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].endsWith('.woff2') && files.includes(e[1]));
    return { entry: raw.entry, files: new Set(files), ...(style ? { style } : {}), fonts: new Map(fonts) };
  } catch {
    log.warn('site_runtime_manifest_malformed', {});
    return null;
  }
}

/**
 * The runtime manifest: `{ entry, files[] }`, written by the frontend runtime
 * build. Missing or malformed ⇒ null, which means "no runtime": nothing is
 * injected and every asset request is a 404.
 *
 * A module-scope latch, so it must recover from a FAILED attempt (the #3056
 * class, `test/detached-latch-tripwire.test.ts`): a read that fails for any
 * reason other than "no manifest" clears the latch and answers "no runtime" for
 * THIS request only; the next request reads again. Every caller awaits it in
 * the request, so the read always settles and needs no time bound.
 */
export function loadRuntimeManifest(): Promise<RuntimeManifest | null> {
  manifestPromise ??= readManifest().catch((err: unknown) => {
    manifestPromise = null;
    log.warn('site_runtime_manifest_unreadable', { error: err instanceof Error ? err.message : String(err) });
    return null;
  });
  return manifestPromise;
}

/** A flat, hashed asset name: no path separators, no traversal, one extension. */
const SAFE_FILE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:js|css|woff2)$/;

function hostDisabled(): boolean {
  return (process.env.OPENWOP_SITE_RUNTIME ?? '').trim().toLowerCase() === 'off';
}

function attr(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The asset path for `file` under the org-pinned public prefix, which the
 *  custom-domain guard admits only for the bound org. */
export function runtimeAssetPath(orgId: string, file: string): string {
  return `/host/openwop-app/public/${encodeURIComponent(orgId)}/_rt/${encodeURIComponent(file)}`;
}

/**
 * The `<script>` tag for this response, or null when the page must stay as it
 * was: not a bound host, the host kill switch, no runtime in the image, or the
 * workspace toggle off (an unreadable toggle counts as off).
 */
export async function siteRuntimeTagFor(res: Response, experiment?: PageTestStamp): Promise<string | null> {
  const site = boundSiteOf(res);
  if (!site || hostDisabled()) return null;
  const manifest = await loadRuntimeManifest();
  if (!manifest) return null;
  const on = await resolveOne(SITE_RUNTIME_TOGGLE, { tenantId: site.tenantId }).then((r) => Boolean(r?.enabled)).catch(() => false);
  if (!on) return null;
  const privacy = await privacyPathFor(site.orgId);
  // ADR 1349 — on the pages host the runtime strips the org's prefix from the
  // address before it names the page (heat maps) or reports a path (analytics).
  // The same for a language in the address (ADR 1370 D5): one page, one name.
  const prefix = `${site.pathPrefix ?? ''}${site.language ? `/${site.language}` : ''}`;
  const base = prefix ? ` data-owp-base="${attr(prefix)}"` : '';
  // ADR 1362 D6 — while a page test runs, the runtime keeps the visitor's key where the
  // next page request can carry it, and reports the arm this document shows. Never on
  // the pages host: every organisation shares that origin, and so its cookies.
  const ab = !site.pathPrefix && (await pageTestRuns(site.tenantId, site.orgId))
    ? ` data-owp-ab="${experiment ? attr(JSON.stringify(experiment)) : ''}"` : '';
  return `<script type="module" src="${attr(runtimeAssetPath(site.orgId, manifest.entry))}" data-owp-org="${attr(site.orgId)}"${privacy ? ` data-owp-privacy="${attr(privacy)}"` : ''}${base}${ab}></script>`;
}

/**
 * ADR 1030 D4 — the designed-pages `<link>` for this response, or null when the
 * page must stay plain: not a bound host, the host kill switch, no stylesheet in
 * the image, or the workspace's `custom-domains.designed-pages` off (an
 * unreadable toggle counts as off). Independent of the visitor runtime: a
 * stylesheet needs no script.
 */
/** Google Fonts' own split: a browser fetches the second file only for a page that needs it. */
const FONT_SUBSETS = {
  latin: 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD',
  'latin-ext': 'U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF',
} as const;
type FontSubset = keyof typeof FONT_SUBSETS;
/** ADR 1363 D2 — `@font-face` for the chosen fonts only. A font this image does not
 *  hold is left out, and the page shows the fallback named in its stack. */
async function fontFaces(manifest: RuntimeManifest, fonts: readonly SiteFont[], src: (file: string) => Promise<string>, subsets: readonly FontSubset[] = ['latin-ext', 'latin']): Promise<string> {
  let out = '';
  for (const id of fonts) {
    for (const subset of subsets) {
      const file = manifest.fonts.get(`${id}-${subset}`);
      if (file) out += `@font-face{font-family:'${SITE_FONTS[id].name}';font-style:normal;font-display:swap;font-weight:${SITE_FONTS[id].weights};src:url("${await src(file)}") format("woff2");unicode-range:${FONT_SUBSETS[subset]}}\n`;
    }
  }
  return out;
}

export interface SiteStyleTag { head: string; lightOnly: boolean }
export async function siteStyleTagFor(res: Response): Promise<SiteStyleTag | null> {
  const site = boundSiteOf(res);
  if (!site || hostDisabled()) return null;
  const manifest = await loadRuntimeManifest();
  if (!manifest?.style) return null;
  const on = await resolveOne(DESIGNED_PAGES_TOGGLE, { tenantId: site.tenantId }).then((r) => Boolean(r?.enabled)).catch(() => false);
  if (!on) return null;
  const link = `<link rel="stylesheet" href="${attr(runtimeAssetPath(site.orgId, manifest.style))}">`;
  // ADR 1030 P2 — the workspace's chosen brand, as one inline token block after
  // the sheet (so it wins). Generator-made values in the injector's grammar; ''
  // when the site chose no brand.
  const { css, lightOnly, fonts } = await siteBrandCssFor(site.tenantId, site.orgId);
  const faces = await fontFaces(manifest, fonts, async (file) => runtimeAssetPath(site.orgId, file));
  return { head: css ? `${link}\n<style>${faces}${css}</style>` : link, lightOnly };
}

/** ADR 1362 D3 — the same look for the editor's preview, written into the document:
 *  the preview is drawn inside the app, where the `_rt` door is not the site's own.
 *  Null when this organisation's visitors get unstyled pages, so the preview does too.
 *  `look` is one that is not live yet (ADR 1363 D3). `html` is the document: its fonts
 *  are written into it too, the second file only when its letters need it. */
export async function sitePreviewStyleFor(tenantId: string, orgId: string, html: string, look?: SiteLook): Promise<SiteStyleTag | null> {
  if (hostDisabled()) return null;
  const manifest = await loadRuntimeManifest();
  if (!manifest?.style) return null;
  const on = await resolveOne(DESIGNED_PAGES_TOGGLE, { tenantId }).then((r) => Boolean(r?.enabled)).catch(() => false);
  if (!on) return null;
  const css = await readFile(join(runtimeDir(), manifest.style), 'utf8').catch(() => null);
  if (css === null) return null;
  const own = look ? await siteLookCssOf(tenantId, orgId, look) : await siteBrandCssFor(tenantId, orgId);
  const inline = async (file: string): Promise<string> => `data:font/woff2;base64,${await readFile(join(runtimeDir(), file), 'base64').catch(() => '')}`;
  const faces = await fontFaces(manifest, own.fonts, inline, /[\u0100-\u02ff\u1e00-\u1eff]/.test(html) ? ['latin-ext', 'latin'] : ['latin']);
  return { head: `<style>${css}</style>\n<style>${faces}${own.css}</style>`, lightOnly: own.lightOnly };
}

/** Put the designed-pages link in `<head>` and mark `<body data-owp-site>` (every
 *  site.css rule is scoped to it). Unchanged when `style` is null. A light-only look
 *  marks `<html class="theme-light">`, which the token sheet already obeys. */
export function withStyleTag(document: string, style: SiteStyleTag | null): string {
  if (!style) return document;
  const html = style.lightOnly ? document.replace(/<html(?=[ >])/, '<html class="theme-light"') : document;
  const head = html.indexOf('</head>');
  const body = html.indexOf('<body>');
  if (head < 0 || body < 0 || body < head) return html;
  return `${html.slice(0, head)}${style.head}\n${html.slice(head, body)}<body data-owp-site>${html.slice(body + '<body>'.length)}`;
}

export interface PageTestStamp { experimentId: string; variant: string }

/** Whether the organisation runs a page test, kept a minute (a page read must not list
 *  the tests every time). A failed read is "none": the published page is shown. */
const testsCache = new Map<string, { at: number; runs: boolean }>();
async function pageTestRuns(tenantId: string, orgId: string): Promise<boolean> {
  const hit = testsCache.get(orgId);
  if (hit && Date.now() - hit.at < 60_000) return hit.runs;
  const runs = await orgRunsPageTest(tenantId, orgId).catch(() => false);
  if (testsCache.size > 5_000) testsCache.clear();
  testsCache.set(orgId, { at: Date.now(), runs });
  return runs;
}

/**
 * ADR 1362 D6 — the visitor a page request on a customer's own domain names, from the
 * `owp_vk` cookie the runtime wrote after an analytics yes: `<key>` or
 * `<key>|<consent token>`. The token is what proves the yes where the law asks first;
 * the consent check runs again on it (`publicPageBySlug`). Undefined ⇒ the published
 * page: no cookie, a malformed one, a refused token, or the pages host.
 */
export function pageTestVisitorOf(req: Request, res: Response): PageTestVisitor | undefined {
  const site = boundSiteOf(res);
  if (!site || site.pathPrefix) return undefined;
  const raw = /(?:^|;\s*)owp_vk=([^;]{1,2000})/.exec(String(req.headers.cookie ?? ''))?.[1];
  if (!raw) return undefined;
  try {
    const [key = '', token] = decodeURIComponent(raw).split('|');
    if (!/^vk-[0-9a-f-]{36}$/.test(key)) return undefined;
    return { key, consent: visitorConsentContextOf(req, site.tenantId, token || undefined) };
  } catch { return undefined; }
}

/** The workspace's own privacy page on its custom domain, when published; the
 *  banner shows no link otherwise. Cached a minute per org (a page read must not
 *  scan the org's pages every time). A failed read is "none". */
const PRIVACY_SLUG = 'privacy';
const privacyCache = new Map<string, { at: number; path: string | null }>();
async function privacyPathFor(orgId: string): Promise<string | null> {
  const hit = privacyCache.get(orgId);
  if (hit && Date.now() - hit.at < 60_000) return hit.path;
  const path = await hasPublishedPage(orgId, PRIVACY_SLUG).then((yes) => (yes ? `/p/${PRIVACY_SLUG}` : null)).catch(() => null);
  if (privacyCache.size > 5_000) privacyCache.clear();
  privacyCache.set(orgId, { at: Date.now(), path });
  return path;
}

/** Insert the tag just before `</body>` (the prerender always emits one). */
export function withRuntimeTag(html: string, tag: string | null): string {
  if (!tag) return html;
  const at = html.lastIndexOf('</body>');
  return at < 0 ? html : `${html.slice(0, at)}${tag}\n${html.slice(at)}`;
}

/** Send a prerendered document: security headers always, the runtime tag when it
 *  applies. A page carrying the tag is `no-cache` (revalidated on every load), not
 *  the prerender's hour-long public cache: the tag names a hashed file that only the
 *  CURRENT image holds, so a cached page would ask for a file a deploy removed, and
 *  turning the toggle or the host switch off must take effect at once. */
export async function sendPrerenderHtml(res: Response, html: string, experiment?: PageTestStamp): Promise<void> {
  setPrerenderSecurityHeaders(res);
  // ADR 1362 D6 — no page test runs any more: the visitor's key has no reader, so go.
  const bound = boundSiteOf(res);
  if (bound && !bound.pathPrefix && /(?:^|;\s*)owp_vk=/.test(String(res.req?.headers.cookie ?? '')) && !(await pageTestRuns(bound.tenantId, bound.orgId))) {
    res.append('Set-Cookie', 'owp_vk=; Path=/; Max-Age=0; Secure; SameSite=Lax');
  }
  const [tag, style] = await Promise.all([siteRuntimeTagFor(res, experiment), siteStyleTagFor(res)]);
  // ADR 1289 D5 — only a page that carries the runtime can load a tag, so only it
  // may admit a tag's origins. A failed read keeps the base policy.
  // ADR 1349 — never on the pages host: every workspace shares that origin, so one
  // workspace's third-party script must not run there.
  const site = tag && !boundSiteOf(res)?.pathPrefix ? boundSiteOf(res) : null;
  if (site) res.setHeader('Content-Security-Policy', prerenderCspWith(await siteScriptOriginsFor(site.tenantId, site.orgId).catch(() => ({ script: [], connect: [] }))));
  // Either names a hashed file only the CURRENT image holds (see above).
  // A page that already refuses to be shared (a live form) keeps its stricter word.
  if ((tag || style) && !/private|no-store/.test(String(res.getHeader('Cache-Control') ?? ''))) res.setHeader('Cache-Control', 'no-cache');
  // ADR 1351 (PAG-10) — tokens render their defaults; the runtime fills them.
  const doc = withRuntimeTag(withStyleTag(renderDynamicText(html), style), tag);
  res.type('html').send(pagesHostDocument(res, doc));
}

/** ADR 1349 — on the pages host: the org prefix on site-root links and the
 *  report link. Unchanged anywhere else. */
function pagesHostDocument(res: Response, html: string): string {
  const site = boundSiteOf(res);
  const target = pagesHostReportTarget();
  if (!site?.pathPrefix || !site.hostname || !target) return html;
  const req = res.req;
  const pageUrl = `https://${site.hostname}${req?.originalUrl?.split('?')[0] ?? site.pathPrefix}`;
  const locale = String(res.getHeader('Content-Language') ?? '') || undefined;
  return finishPagesHostHtml(html, { prefix: site.pathPrefix, pageUrl, target, ...(locale ? { locale } : {}) });
}

/** D6 — serve one manifest-named runtime file, or 404. */
export async function serveRuntimeAsset(req: Request, res: Response): Promise<void> {
  const file = String(req.params.file ?? '');
  const manifest = SAFE_FILE.test(file) ? await loadRuntimeManifest() : null;
  if (!manifest || !manifest.files.has(file)) {
    res.status(404).type('text/plain').send('Not found.');
    return;
  }
  let body: Buffer;
  try { body = await readFile(join(runtimeDir(), file)); } catch {
    res.status(404).type('text/plain').send('Not found.');
    return;
  }
  res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css; charset=utf-8' : file.endsWith('.woff2') ? 'font/woff2' : 'text/javascript; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.send(body);
}

/** Test seam: forget the cached manifest. */
export function __resetSiteRuntimeForTests(): void { manifestPromise = null; privacyCache.clear(); testsCache.clear(); }
