/**
 * ADR 0391 (custom-domain public site) / ADR 0384 (prerender canonical + JSON-LD),
 * fix b28d02e77 — a custom-domain page names its OWN address, not the app's.
 *
 * Served on a bound custom domain, the page prerender, the blog index and the
 * podcast pages put the domain into the canonical link, `og:url`, hreflang and the
 * JSON-LD site URLs, at the paths that domain serves (`/`, `/pricing`, `/p/:slug`,
 * `/blog`, `/blog/:slug`). This file asserts canonical, `og:url` and the JSON-LD site
 * URL; hreflang (emitted only for a multi-locale page) is NOT asserted here. Before this, every custom-domain page told search
 * engines its canonical address was the internal
 * `https://app…/host/openwop-app/public/<org>/pages/<slug>`, so a tenant's site was
 * filed as a duplicate of an app URL (seen live on openwop.davidtufts.me).
 *
 *   1. home, a plain page, `/pricing` and a post carry the domain's URL;
 *   2. the blog index's canonical is the domain's `/blog`;
 *   3. a canonical the author set is kept;
 *   4. the same page on the platform origin keeps the app URL, and the two never
 *      share a cached document, in either render order.
 *
 * Podcast pages are covered in adr0390-podcast-prerender.test.ts.
 *
 * ADR 1349 (PAG-07): the pages host, the same pages under `/<orgId>` on a host
 * of their own — address, noindex, report link, prefixed site links, 404 for
 * everything else, the redirect to a live custom domain, and the address the
 * app shows.
 *
 * Sabotage, measured by probe (w87): not passing the bound origin from the page
 * route reds 1 and 4; dropping it from the blog route reds 2; replacing an author's
 * canonical reds 3; leaving the origin out of the prerender cache key reds 4 (both
 * orders); JSON-LD built on the platform base, or `/pricing` or a post mapped to
 * `/p/<slug>`, reds 1; the middleware not recording the verified hostname reds 1, 2
 * and 4.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { addDomain, verifyDomain, invalidateHostCache, __resetCustomDomains } from '../src/host/customDomains.js';
import { __resetPagesHostForTests, pagesHostTenantFor } from '../src/host/pagesHost.js';
import { createOrg, getOrg } from '../src/host/accessControlService.js';
import { setLocalePublishState, updateContentLanguageSettings } from '../src/features/cms/cmsService.js';
import { createProduct, updateProduct } from '../src/features/commerce/commerceService.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { productGridResolver } from '../src/features/commerce/productGrid.js';
import { __resetServedRedirectsForTests } from '../src/features/cms/redirectService.js';
import { __resetCustomDomainRateLimitsForTests } from '../src/middleware/customDomain.js';

let BASE: string; let PORT = 0; let server: http.Server; let n = 0;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { PORT = (server.address() as AddressInfo).port; BASE = `http://127.0.0.1:${PORT}`; res(); }); });
  for (const id of ['users', 'custom-domains']) {
    const d = getToggleDefault(id);
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });
afterEach(() => { delete process.env.OPENWOP_SEO_PRERENDER_DISABLED; });

interface Res<T> { status: number; body: T }
interface OrgBody { orgId: string }
interface LoginBody { user: { tenantId: string } }
interface PageBody { pageId: string; slug: string }
function client() {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
  };
  return { get: <T>(p: string) => call<T>('GET', p), post: <T>(p: string, b?: unknown) => call<T>('POST', p, b), put: <T>(p: string, b?: unknown) => call<T>('PUT', p, b), patch: <T>(p: string, b?: unknown) => call<T>('PATCH', p, b) };
}

function rawGet(path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method: 'GET', path, headers }, (res) => {
      let raw = '';
      res.on('data', (c) => (raw += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: raw, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}


const cms = (orgId: string, sfx = ''): string => `/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}${sfx}`;
const canonicalOf = (html: string): string => /<link rel="canonical" href="([^"]+)">/.exec(html)?.[1] ?? '';
const ogUrlOf = (html: string): string => /<meta property="og:url" content="([^"]+)">/.exec(html)?.[1] ?? '';

async function site(opts: { bind?: boolean } = {}): Promise<{ tenantId: string; orgId: string; host: string; post: string; pages: Record<string, string>; owner: ReturnType<typeof client> }> {
  const owner = client();
  const login = await owner.post<LoginBody>('/host/openwop-app/test/login', { email: `canon-${n++}@acme.test` });
  expect(login.status).toBe(201);
  const tenantId = login.body.user.tenantId;
  const orgId = (await owner.post<OrgBody>('/host/openwop-app/orgs', { name: 'Canon Co' })).body.orgId;
  const pages: Record<string, string> = {};
  for (const title of ['Home', 'About', 'Pricing']) {
    const p = await owner.post<PageBody>(cms(orgId, '/pages'), { title, sections: [{ type: 'hero', data: { heading: title } }] });
    expect((await owner.post(cms(orgId, `/pages/${p.body.pageId}/publish`))).status).toBe(200);
    pages[p.body.slug] = p.body.pageId;
  }
  const post = await owner.post<PageBody>(cms(orgId, '/pages'), { title: 'Launch Notes', kind: 'post', sections: [{ type: 'hero', data: { heading: 'Launch Notes' } }] });
  expect((await owner.post(cms(orgId, `/pages/${post.body.pageId}/publish`))).status).toBe(200);
  await __resetCustomDomains();
  const host = `canon-${n}.example.com`;
  if (opts.bind === false) return { tenantId, orgId, host, post: post.body.slug, pages, owner };
  // Bound to the org owner's own tenant, as the add-domain route does.
  const d = await addDomain({ tenantId, orgId, createdBy: 'u', hostname: host });
  await verifyDomain(tenantId, orgId, host, async () => [[d.verificationToken]]);
  invalidateHostCache();
  return { tenantId, orgId, host, post: post.body.slug, pages, owner };
}

const BOT = { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' };

describe('a custom-domain page names its own address', () => {
  it('home, a plain page, /pricing and a post carry the domain URL in canonical, og:url and JSON-LD', async () => {
    const s = await site();
    const origin = `https://${s.host}`;
    const cases: Array<[string, string]> = [['/', `${origin}/`], ['/p/about', `${origin}/p/about`], ['/pricing', `${origin}/pricing`], [`/blog/${s.post}`, `${origin}/blog/${s.post}`]];
    for (const [path, want] of cases) {
      const r = await rawGet(path, { host: s.host, ...BOT });
      expect(r.status, path).toBe(200);
      expect(canonicalOf(r.body), path).toBe(want);
      expect(ogUrlOf(r.body), path).toBe(want);
      expect(r.body, path).toContain(`"url":"${origin}"`);
      expect(r.body, path).not.toContain('/host/openwop-app/public/');
    }
  });

  it("the blog index's canonical is the domain's /blog", async () => {
    const s = await site();
    const r = await rawGet('/blog', { host: s.host, ...BOT });
    expect(r.status).toBe(200);
    expect(canonicalOf(r.body)).toBe(`https://${s.host}/blog`);
    expect(ogUrlOf(r.body)).toBe(`https://${s.host}/blog`);
  });

  it('keeps a canonical the author set', async () => {
    const s = await site();
    const put = await s.owner.put(`/host/openwop-app/publishing/orgs/${encodeURIComponent(s.orgId)}/pages/${s.pages.about}/seo`, { canonicalUrl: 'https://elsewhere.example.org/about' });
    expect(put.status).toBe(200);
    const r = await rawGet('/p/about', { host: s.host, ...BOT });
    expect(canonicalOf(r.body)).toBe('https://elsewhere.example.org/about');
  });

  it('the platform origin keeps the app URL, and the two never share a cached document', async () => {
    // The prerender HTML cache is used only when the base URL is configured.
    const prev = process.env.OPENWOP_PUBLIC_BASE_URL;
    process.env.OPENWOP_PUBLIC_BASE_URL = 'https://app.example.test';
    try {
      const s = await site();
      const direct = `/host/openwop-app/public/${encodeURIComponent(s.orgId)}/prerender/about`;
      // Platform first (about), then domain first (pricing, rendered by nothing
      // before): whichever renders first must not be served to the other.
      const a1 = await rawGet(direct, BOT);
      const b1 = await rawGet('/p/about', { host: s.host, ...BOT });
      const a2 = await rawGet(direct, BOT);
      expect(a1.status).toBe(200);
      expect(canonicalOf(a1.body)).toBe(`https://app.example.test/host/openwop-app/public/${encodeURIComponent(s.orgId)}/pages/about`);
      expect(canonicalOf(a2.body)).toBe(canonicalOf(a1.body));
      expect(canonicalOf(b1.body)).toBe(`https://${s.host}/p/about`);
      const c1 = await rawGet('/pricing', { host: s.host, ...BOT });
      const d1 = await rawGet(`/host/openwop-app/public/${encodeURIComponent(s.orgId)}/prerender/pricing`, BOT);
      expect(c1.status).toBe(200);
      expect(d1.status).toBe(200);
      expect(canonicalOf(c1.body)).toBe(`https://${s.host}/pricing`);
      expect(canonicalOf(d1.body)).toBe(`https://app.example.test/host/openwop-app/public/${encodeURIComponent(s.orgId)}/pages/pricing`);
    } finally {
      if (prev === undefined) delete process.env.OPENWOP_PUBLIC_BASE_URL; else process.env.OPENWOP_PUBLIC_BASE_URL = prev;
    }
  });
});

// ADR 1349 (Campaign Studio PAG-07) — the pages host: a workspace with no domain
// gets `https://<pages host>/<orgId>/…`, served like a custom domain under that
// prefix, hidden from search engines, with a report link, never the app.
describe('the pages host', () => {
  const PAGES = 'pages.example.test';
  const REPORT = 'https://report.example.test/abuse';
  afterEach(() => { delete process.env.OPENWOP_PAGES_HOST; delete process.env.OPENWOP_PAGES_HOST_REPORT; delete process.env.OPENWOP_PAGES_HOST_BLOCKED; __resetPagesHostForTests(); });
  const on = (): void => { process.env.OPENWOP_PAGES_HOST = PAGES; process.env.OPENWOP_PAGES_HOST_REPORT = REPORT; };
  const seg = (orgId: string): string => encodeURIComponent(orgId).replace(/%3A/gi, ':');

  it('serves the page under the org prefix: its own address, noindex, the report link, prefixed site links', async () => {
    on();
    const s = await site({ bind: false });
    const root = `https://${PAGES}/${seg(s.orgId)}`;
    const r = await rawGet(`/${seg(s.orgId)}/p/about`, { host: PAGES, ...BOT });
    expect(r.status).toBe(200);
    expect(r.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(r.headers['set-cookie']).toBeUndefined();
    expect(canonicalOf(r.body)).toBe(`${root}/p/about`);
    expect(ogUrlOf(r.body)).toBe(`${root}/p/about`);
    expect(r.body).toContain(`"url":"${root}"`);
    const report = /<footer data-owp-pages-host><p><a href="([^"]+)"/.exec(r.body)?.[1] ?? '';
    expect(new URL(report.replace(/&amp;/g, '&')).searchParams.get('page')).toBe(`${root}/p/about`);
    expect(report.startsWith(REPORT)).toBe(true);
    // The blog index links its posts at the site root; here they carry the prefix.
    const blog = await rawGet(`/${seg(s.orgId)}/blog`, { host: PAGES, ...BOT });
    expect(blog.status).toBe(200);
    expect(blog.body).toContain(`href="/${seg(s.orgId)}/blog/${s.post}"`);
    expect(blog.body).not.toContain(`href="/blog/${s.post}"`);
    expect(canonicalOf(blog.body)).toBe(`${root}/blog`);
    // The home page is the bare prefix.
    expect((await rawGet(`/${seg(s.orgId)}/`, { host: PAGES, ...BOT })).status).toBe(200);
  });

  it('answers nothing but published pages: the app, other paths and a host with no report address are 404', async () => {
    on();
    const s = await site({ bind: false });
    for (const path of ['/', '/host/openwop-app/orgs', '/host/openwop-app/test/login', `/${seg(s.orgId)}/sitemap.xml`, `/${seg(s.orgId)}/robots.txt`, `/${seg(s.orgId)}/p/nope`, '/no-such-org/p/about', `/${seg(`anon:${s.orgId}`)}/p/about`]) {
      const r = await rawGet(path, { host: PAGES, ...BOT });
      expect(r.status, path).toBe(404);
      expect(r.headers['x-robots-tag'], path).toBe('noindex, nofollow');
    }
    delete process.env.OPENWOP_PAGES_HOST_REPORT;
    const r = await rawGet(`/${seg(s.orgId)}/p/about`, { host: PAGES, ...BOT });
    expect(r.status).toBe(404);
    // The runtime lane admits the runtime's own calls only (its files, consent,
    // analytics), never a page render, a sitemap, a podcast or the ad tag.
    process.env.OPENWOP_PAGES_HOST_REPORT = REPORT;
    const pub = `/host/openwop-app/public/${encodeURIComponent(s.orgId)}`;
    for (const path of [`${pub}/prerender/about`, `${pub}/blog/prerender`, `${pub}/sitemap.xml`, `${pub}/robots.txt`, `${pub}/pages/about`, `${pub}/pixels`, `${pub}/podcasts/x/prerender`]) {
      expect((await rawGet(path, { host: PAGES, ...BOT })).status, path).toBe(404);
    }
    const posture = await rawGet(`/host/openwop-app/public-consent/${encodeURIComponent(s.orgId)}/posture`, { host: PAGES });
    expect(posture.status).toBe(200);
    // The operator's takedown list, by org or by tenant.
    process.env.OPENWOP_PAGES_HOST_BLOCKED = `x, ${s.orgId}`;
    expect((await rawGet(`/${seg(s.orgId)}/p/about`, { host: PAGES, ...BOT })).status).toBe(404);
    delete process.env.OPENWOP_PAGES_HOST_BLOCKED;
    expect((await rawGet(`/${seg(s.orgId)}/p/about`, { host: PAGES, ...BOT })).status).toBe(200);
    // noindex even on an answer a layer before the guard makes (a malformed body).
    const bad = await new Promise<{ status: number; robots: unknown }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: PORT, method: 'POST', path: `/${seg(s.orgId)}/p/about`, headers: { host: PAGES, 'content-type': 'application/json' } }, (res) => {
        res.resume(); res.on('end', () => resolve({ status: res.statusCode ?? 0, robots: res.headers['x-robots-tag'] }));
      });
      req.on('error', reject); req.end('{not json');
    });
    expect(bad.status).toBe(400);
    expect(bad.robots).toBe('noindex, nofollow');
    // An anonymous trial's workspace is never served; a signed-up one is.
    const trial = await createOrg({ tenantId: `anon:trial-${n}`, createdBy: 'anon', name: 'Trial' });
    const real = await createOrg({ tenantId: `tenant-real-${n}`, createdBy: 'u', name: 'Real' });
    expect(await pagesHostTenantFor(trial.orgId)).toBeNull();
    expect(await pagesHostTenantFor(real.orgId)).toBe(`tenant-real-${n}`);
  });

  it('sends a workspace with a live custom domain there, and the app names whichever address is live', async () => {
    on();
    const plain = await site({ bind: false });
    const seo = (x: { orgId: string; pages: Record<string, string>; owner: ReturnType<typeof client> }) =>
      x.owner.get<{ address: string | null }>(`/host/openwop-app/publishing/orgs/${encodeURIComponent(x.orgId)}/pages/${x.pages.about}/seo`);
    expect((await seo(plain)).body.address).toBe(`https://${PAGES}/${seg(plain.orgId)}/p/about`);
    const bound = await site();
    const r = await rawGet(`/${seg(bound.orgId)}/p/about?utm_source=x`, { host: PAGES, ...BOT });
    expect(r.status).toBe(308);
    expect(r.headers.location).toBe(`https://${bound.host}/p/about?utm_source=x`);
    expect((await seo(bound)).body.address).toBe(`https://${bound.host}/p/about`);
    // Off: no address at all (the JSON read is not a page).
    delete process.env.OPENWOP_PAGES_HOST;
    expect((await seo(plain)).body.address).toBeNull();
  });

  it('no workspace can bind the pages host as its own domain', async () => {
    on();
    const s = await site({ bind: false });
    for (const hostname of [PAGES, `x.${PAGES}`]) {
      await expect(addDomain({ tenantId: 'tenant-any', orgId: s.orgId, createdBy: 'u', hostname })).rejects.toThrow(/pages host/);
    }
  });
});

describe('ADR 1362 D1 — the site menu and footer on a customer address', () => {
  const place = async (s: Awaited<ReturnType<typeof site>>, slug: string, siteNav: unknown): Promise<void> => {
    expect((await s.owner.patch(cms(s.orgId, `/pages/${s.pages[slug]}`), { siteNav })).status).toBe(200);
  };
  const menuOf = (html: string): string => /<header data-owp-frame="header">[\s\S]*?<\/header>/.exec(html)?.[0] ?? '';

  it('a site that placed no page has no frame; a placed page is listed at the next request, an unplaced one never', async () => {
    const s = await site();
    expect(menuOf((await rawGet('/', { host: s.host })).body)).toBe('');
    await place(s, 'about', { group: 'company', label: 'About <us>', cta: 'Call us', links: [{ label: 'Blog', href: '/blog', group: 'resources' }, { label: 'App only', href: '/discover', group: 'resources' }] });
    const r = await rawGet('/p/about', { host: s.host });
    const menu = menuOf(r.body);
    expect(menu).toContain('<a href="/" data-owp-brand>Canon Co</a>');
    expect(menu).toContain('<a href="/p/about" aria-current="page">About &lt;us&gt;</a>');
    expect(menu).toContain('<a href="/blog">Blog</a>');
    expect(menu).toContain('data-owp-cta>Call us</a>');
    expect(menu).not.toContain('/discover'); // an app route: 404 on this address
    expect(menu).not.toContain('/pricing'); // published, but nobody placed it
    expect(menu).not.toContain('<script');
    expect(r.body).toMatch(/<a href="#owp-main" data-owp-skip>[^<]+<\/a>/);
    expect(r.body.match(/<main id="owp-main"/g)).toHaveLength(1);
    expect(r.body).toMatch(/<footer data-owp-frame="footer">[\s\S]*href="\/p\/about"/);
    expect(menuOf((await rawGet('/blog', { host: s.host })).body)).toContain('<a href="/blog" aria-current="page">Blog</a>');
  });

  it('a page can hide the frame, and the platform address never has one', async () => {
    const s = await site();
    await place(s, 'about', { group: 'company' });
    await place(s, 'pricing', { frame: 'none' });
    expect(menuOf((await rawGet('/pricing', { host: s.host })).body)).toBe('');
    expect(menuOf((await rawGet('/', { host: s.host })).body)).toContain('/p/about');
    const platform = await rawGet(`/host/openwop-app/public/${encodeURIComponent(s.orgId)}/prerender/about`, { host: 'app.example.test', ...BOT });
    expect(platform.status).toBe(200);
    expect(platform.body).not.toContain('data-owp-frame');
    expect((await s.owner.patch(cms(s.orgId, `/pages/${s.pages.about}`), { siteNav: { frame: 'dark' } })).status).toBe(400);
  });

  it('on the pages host every menu link carries the workspace prefix', async () => {
    process.env.OPENWOP_PAGES_HOST = 'pages.example.net';
    process.env.OPENWOP_PAGES_HOST_REPORT = 'mailto:abuse@example.net';
    __resetPagesHostForTests();
    try {
      const s = await site({ bind: false });
      await place(s, 'about', { group: 'company' });
      const prefix = `/${encodeURIComponent(s.orgId)}`;
      const r = await rawGet(`${prefix}/p/about`, { host: 'pages.example.net', ...BOT });
      expect(r.status).toBe(200);
      const hrefs = [...menuOf(r.body).matchAll(/href="([^"]+)"/g)].map((m) => m[1]!);
      expect(hrefs.length).toBeGreaterThan(1);
      for (const h of hrefs) expect(h.startsWith(`${prefix}/`), h).toBe(true);
    } finally {
      delete process.env.OPENWOP_PAGES_HOST;
      delete process.env.OPENWOP_PAGES_HOST_REPORT;
      __resetPagesHostForTests();
    }
  });
});

describe('ADR 1370 D5 — one address for each language', () => {
  const altsOf = (html: string): Record<string, string> => Object.fromEntries([...html.matchAll(/hreflang="([^"]+)" href="([^"]+)"/g)].map((m) => [m[1]!, m[2]!]));
  /** A site in English, Portuguese and French, whose French "About" is held back. */
  const languages = async (opts: { bind?: boolean } = {}): Promise<Awaited<ReturnType<typeof site>> & { at: (path: string, accept?: string) => ReturnType<typeof rawGet> }> => {
    const s = await site(opts);
    await updateContentLanguageSettings(s.tenantId, s.orgId, { baseLocale: 'en', supportedLocales: ['pt-BR', 'fr'] }, 'u');
    const about = await s.owner.post<PageBody>(cms(s.orgId, '/pages'), {
      title: 'Team', siteNav: { group: 'company', label: 'Team' },
      sections: [{ type: 'richText', data: { text: 'Our team. [Home](/) [About](/p/about)' }, localizations: { 'pt-BR': { text: 'Nossa equipe. [Início](/) [Sobre](/p/about) [Fora](/p/nowhere)' } } }],
    });
    expect((await s.owner.post(cms(s.orgId, `/pages/${about.body.pageId}/publish`))).status).toBe(200);
    s.pages.team = about.body.pageId;
    await setLocalePublishState(s.tenantId, s.orgId, s.pages.about!, 'fr', 'draft', 'u');
    return { ...s, at: (path, accept) => rawGet(path, { host: s.host, ...(accept ? { 'accept-language': accept } : {}) }) };
  };

  it('an old address keeps the reader\'s language where the page has it', async () => {
    const s = await languages();
    expect((await s.owner.patch(cms(s.orgId, `/pages/${s.pages.team!}`), { slug: 'people' })).status).toBe(200);
    expect((await s.owner.post(cms(s.orgId, '/redirects'), { fromPath: '/p/staff', target: { page: s.pages.about! } })).status).toBe(201);
    __resetServedRedirectsForTests();
    const go = async (path: string): Promise<unknown> => { const r = await s.at(path); return [r.status, r.headers.location]; };
    expect(await go('/fr/p/team?x=1')).toEqual([301, '/fr/p/people?x=1']);
    expect(await go('/p/team')).toEqual([301, '/p/people']);
    expect(await go('/fr/p/staff'), 'the page has no French: its own address, never a 404').toEqual([301, '/p/about']);
  });

  it('the address decides the language; each has its own canonical and names the others', async () => {
    const s = await languages();
    const o = `https://${s.host}`;
    const pt = await s.at('/pt-br/p/team', 'en');
    expect(pt.status).toBe(200);
    expect(pt.body).toContain('Nossa equipe');
    expect(pt.headers['content-language']).toBe('pt-BR');
    expect(String(pt.headers.vary)).not.toMatch(/accept-language/i);
    expect(canonicalOf(pt.body)).toBe(`${o}/pt-br/p/team`);
    expect(ogUrlOf(pt.body)).toBe(`${o}/pt-br/p/team`);
    const all = { en: `${o}/p/team`, 'pt-BR': `${o}/pt-br/p/team`, fr: `${o}/fr/p/team`, 'x-default': `${o}/p/team` };
    expect(altsOf(pt.body)).toEqual(all);
    const en = await s.at('/p/team', 'en');
    expect([canonicalOf(en.body), altsOf(en.body)]).toEqual([`${o}/p/team`, all]);
    // The browser's setting still picks where the address does not, and that page says which one it is.
    const picked = await s.at('/p/team', 'pt-BR');
    expect([picked.status, canonicalOf(picked.body)]).toEqual([200, `${o}/pt-br/p/team`]);
    expect(canonicalOf((await s.at('/pt-br')).body)).toBe(`${o}/pt-br`);
    const blog = await s.at('/pt-br/blog');
    expect([canonicalOf(blog.body), altsOf(blog.body)['fr'], blog.headers['content-language']]).toEqual([`${o}/pt-br/blog`, `${o}/fr/blog`, 'pt-BR']);
    expect(blog.body).toContain(`href="/pt-br/blog/${s.post}"`);
  });

  it('links keep the visitor in the language, except to a page that holds it back', async () => {
    const s = await languages();
    const pt = (await s.at('/pt-br/p/team')).body;
    for (const href of ['/pt-br', '/pt-br/p/about', '/p/nowhere']) expect(pt, href).toContain(`href="${href}"`);
    expect(pt).toContain('<a href="/pt-br" data-owp-brand>');
    expect(pt).toContain('<a href="/pt-br/p/team" aria-current="page">Team</a>');
    const fr = (await s.at('/fr/p/team')).body;
    expect(fr).toContain('href="/p/about"');
    expect(fr).not.toContain('/fr/p/about');
  });

  it('a language held back, the base language, and one the site has not got are no address', async () => {
    const s = await languages();
    expect((await s.at('/p/about', 'fr')).status).toBe(200);
    for (const path of ['/fr/p/about', '/en/p/team', '/de/p/team', '/de', '/de/blog', '/PT-BR/p/team', '/pt-br/pod/show', '/pt-br/fr/p/team']) {
      const r = await s.at(path);
      expect([path, r.status]).toEqual([path, 404]);
      expect(r.body).not.toContain('Nossa');
    }
  });

  it('the sitemap lists each language a page is served in', async () => {
    const s = await languages();
    const xml = (await s.at('/sitemap.xml')).body;
    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!.replace(`https://${s.host}`, '')).filter((l) => /about|team/.test(l));
    expect(locs.sort()).toEqual(['/fr/p/team', '/p/about', '/p/team', '/pt-br/p/about', '/pt-br/p/team']);
  });

  it('works under the workspace prefix on the pages host', async () => {
    process.env.OPENWOP_PAGES_HOST = 'pages.example.net';
    process.env.OPENWOP_PAGES_HOST_REPORT = 'mailto:abuse@example.net';
    __resetPagesHostForTests();
    try {
      const s = await languages({ bind: false });
      const prefix = `/${encodeURIComponent(s.orgId)}`;
      const r = await rawGet(`${prefix}/pt-br/p/team`, { host: 'pages.example.net', ...BOT });
      expect(r.status).toBe(200);
      expect(canonicalOf(r.body)).toBe(`https://pages.example.net${prefix}/pt-br/p/team`);
      expect(r.body).toContain(`href="${prefix}/pt-br/p/about"`);
    } finally {
      delete process.env.OPENWOP_PAGES_HOST;
      delete process.env.OPENWOP_PAGES_HOST_REPORT;
      __resetPagesHostForTests();
    }
  });
});

describe('ADR 1362 D3 — the editor asks for the visitor\'s document', () => {
  const renderUrl = (orgId: string, pageId: string): string => `/host/openwop-app/publishing/orgs/${encodeURIComponent(orgId)}/pages/${pageId}/render`;
  interface Rendered { available: boolean; html?: string }

  it('unsaved content is drawn exactly as the published page is, and nothing is stored', async () => {
    const s = await site();
    expect((await s.owner.patch(cms(s.orgId, `/pages/${s.pages.about}`), { siteNav: { group: 'company' } })).status).toBe(200);
    const served = (await rawGet('/p/about', { host: s.host })).body;
    const same = await s.owner.post<Rendered>(renderUrl(s.orgId, s.pages.about!), { title: 'About', sections: [{ type: 'hero', data: { heading: 'About' } }] });
    expect(same.status).toBe(200);
    // Section ids are minted per write; the visitor's document also carries the runtime's layout version.
    const plain = (h: string): string => (/<body[\s\S]*<\/body>/.exec(h)?.[0] ?? '').replace(/ data-owx-section="[^"]*"/g, '').replace(/ data-owp-site(?=[ >])/, '');
    expect(plain(same.body.html ?? '')).toBe(plain(served));
    const edited = await s.owner.post<Rendered>(renderUrl(s.orgId, s.pages.about!), { title: 'About', sections: [{ type: 'hero', data: { heading: 'Not saved <b>' } }] });
    expect(edited.body.html).toContain('Not saved &lt;b&gt;');
    expect((await rawGet('/p/about', { host: s.host })).body).not.toContain('Not saved');
  });

  it('refuses another workspace, and says so when the organisation has no address', async () => {
    const a = await site();
    const b = await site();
    const foreign = await b.owner.post<Rendered>(renderUrl(a.orgId, a.pages.about!), { sections: [] });
    expect([403, 404]).toContain(foreign.status);
    expect((await b.owner.post<Rendered>(renderUrl(b.orgId, a.pages.about!), { sections: [] })).status).toBe(404);
    expect((await b.owner.post(renderUrl(b.orgId, b.pages.about!), { sections: 'x' })).status).toBe(400);
    const none = await site({ bind: false });
    expect((await none.owner.post<Rendered>(renderUrl(none.orgId, none.pages.about!), { sections: [] })).body).toEqual({ available: false });
  });
});

// ADR 1370 D2. Sabotage: no srcset; every image lazy; read facts without the tenant check;
// `setAssetSizes` not bumping the site's content (the page keeps its old markup).
describe('ADR 1370 D2 — images on a page', () => {
  const png = (w: number, h: number, bytes: number): string => {
    const b = Buffer.alloc(bytes);
    Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(b);
    b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
    return b.toString('base64');
  };
  it('name their size and smaller copies; the first loads at once, the rest when near', async () => {
    // Only a configured address lets a drawn page be kept, so only then can one be out of date.
    vi.stubEnv('OPENWOP_PUBLIC_BASE_URL', BASE);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const s = await site();
    const media = (path: string): string => `/host/openwop-app/media/orgs/${encodeURIComponent(s.orgId)}${path}`;
    const upload = async (bytes: number): Promise<{ assetId: string; serveToken: string }> => {
      const r = await s.owner.post<{ assetId: string; serveToken: string }>(media('/assets'), { name: `wide-${bytes}.png`, contentType: 'image/png', contentBase64: png(2000, 1000, bytes) });
      expect(r.status).toBe(201);
      return r.body;
    };
    const [one, two] = [await upload(900), await upload(901)];
    const page = await s.owner.post<PageBody>(cms(s.orgId, '/pages'), {
      title: 'Photos', sections: [{ type: 'image', data: { token: one.serveToken, alt: 'One' } }, { type: 'image', data: { token: two.serveToken, alt: 'Two' } }],
    });
    expect((await s.owner.post(cms(s.orgId, `/pages/${page.body.pageId}/publish`))).status).toBe(200);
    const imgs = async (): Promise<string[]> => [...(await rawGet('/p/photos', { host: s.host, ...BOT })).body.matchAll(/<img[^>]*alt="(?:One|Two)"[^>]*>/g)].map((m) => m[0]);
    const before = await imgs();
    expect(before).toHaveLength(2);
    expect(before[0]).toContain('width="2000" height="1000"');
    expect(before[0]).not.toContain('srcset');

    const put = await s.owner.put<{ sizes?: Array<{ width: number }> }>(media(`/assets/${one.assetId}/sizes`), { sizes: [{ contentType: 'image/png', contentBase64: png(480, 240, 100) }, { contentType: 'image/png', contentBase64: png(960, 700, 200) }] });
    expect([put.status, put.body.sizes?.map((x) => x.width)]).toEqual([200, [480]]);
    const [first, second] = await imgs();
    const src = / src="([^"]+)"/.exec(first!)![1]!;
    expect(first).toContain(`srcset="${src}?w=480 480w, ${src} 2000w" sizes="100vw" fetchpriority="high"`);
    expect(first).not.toContain('loading=');
    expect(second).toContain('loading="lazy"');
    expect(second).not.toContain('fetchpriority');
    // A phone downloads the small file, and only while the page shows it.
    const small = await fetch(`${BASE}/host/openwop-app/assets/${one.serveToken}?w=480`);
    expect((await small.arrayBuffer()).byteLength).toBe(100);
    for (const sizes of [[], 'x', [{}], Array(4).fill({ contentType: 'image/png', contentBase64: png(480, 240, 100) })]) {
      expect((await s.owner.put(media(`/assets/${one.assetId}/sizes`), { sizes })).status).toBe(400);
    }
    const other = await site({ bind: false });
    const theirs = `/host/openwop-app/media/orgs/${encodeURIComponent(s.orgId)}/assets/${one.assetId}/sizes`;
    expect((await other.owner.put(theirs, { sizes: [{ contentType: 'image/png', contentBase64: png(480, 240, 100) }] })).status).toBeGreaterThanOrEqual(403);
    expect((await other.owner.put(`/host/openwop-app/media/orgs/${encodeURIComponent(other.orgId)}/assets/${one.assetId}/sizes`, { sizes: [{ contentType: 'image/png', contentBase64: png(480, 240, 100) }] })).status).toBe(404);
  });
});

describe('ADR 1315 D3 — a customer site sends old addresses on', () => {
  const go = async (s: { host: string }, path: string): Promise<{ status: number; to: string | undefined; cache: string | undefined }> => {
    const r = await rawGet(path, { host: s.host });
    return { status: r.status, to: r.headers.location, cache: r.headers['cache-control'] };
  };
  const save = async (s: { orgId: string; owner: ReturnType<typeof client> }, body: Record<string, unknown>): Promise<void> => {
    const r = await s.owner.post(cms(s.orgId, '/redirects'), body);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    __resetServedRedirectsForTests();
  };

  it('a renamed page answers 301 at its old address, keeping the visitor\'s query', async () => {
    const s = await site();
    expect((await s.owner.patch(cms(s.orgId, `/pages/${s.pages.about!}`), { slug: 'about-us' })).status).toBe(200);
    expect(await go(s, '/p/about?utm_source=mail')).toEqual({ status: 301, to: '/p/about-us?utm_source=mail', cache: 'public, max-age=300' });
    expect((await go(s, '/p/about-us')).status).toBe(200);
  });

  it('a saved redirect is served where the site has nothing, and a live page always wins', async () => {
    const s = await site();
    await save(s, { fromPath: '/old/menu.html', target: { page: s.pages.about! } });
    await save(s, { fromPath: '/p/gone', target: { url: 'https://partner.example/terms?x=1' }, status: 302 });
    expect(await go(s, '/old/menu.html?x=2')).toMatchObject({ status: 301, to: '/p/about?x=2' });
    expect(await go(s, '/old/menu.html/')).toMatchObject({ status: 301, to: '/p/about' }); // one address, two spellings
    // The target's own `x` stays; what else the visitor came with is added.
    expect(await go(s, '/p/gone?x=9&utm=a')).toMatchObject({ status: 302, to: 'https://partner.example/terms?x=1&utm=a' });
    expect((await go(s, '/old/other.html')).status).toBe(404);
    // Taken off the site, the target sends nobody to a 404 of its own.
    expect((await s.owner.post(cms(s.orgId, `/pages/${s.pages.about!}/unpublish`))).status).toBe(200);
    expect((await go(s, '/old/menu.html')).status).toBe(404);
  });

  // ADR 1370 D5 reads a short first part as a language. Sabotage: answer 404 before asking the rules.
  it('an old address that looks like a language is still sent on', async () => {
    const s = await site();
    for (const fromPath of ['/old', '/faq', '/our-team', '/old/blog', '/old/p/team']) {
      await save(s, { fromPath, target: { page: s.pages.about! } });
      expect(await go(s, `${fromPath}?x=1`), fromPath).toMatchObject({ status: 301, to: '/p/about?x=1' });
    }
    expect((await go(s, '/faq/')).to).toBe('/p/about');
    expect((await go(s, '/new')).status).toBe(404);
    await save(s, { fromPath: '/p/menu', target: { page: s.pages.about! } });
    expect((await go(s, '/new/p/menu')).status, 'no language, so no other address').toBe(404);
  });

  it('a rule that comes to name its own address is not served: the site moved to that domain', async () => {
    const s = await site();
    const moved = `moved-${n}.example.net`;
    await save(s, { fromPath: '/menu.html', target: { url: `https://${moved}/menu.html` } });
    expect(await go(s, '/menu.html')).toMatchObject({ status: 301, to: `https://${moved}/menu.html` });
    const tenantId = (await getOrg(s.orgId))!.tenantId;
    const d = await addDomain({ tenantId, orgId: s.orgId, createdBy: 'u', hostname: moved });
    await verifyDomain(tenantId, s.orgId, moved, async () => [[d.verificationToken]]);
    invalidateHostCache();
    expect((await go({ host: moved }, '/menu.html')).status).toBe(404);
  });

  it('once a visitor has spent the limit, an old address is refused before any page is read', async () => {
    const s = await site();
    await save(s, { fromPath: '/old/menu.html', target: { page: s.pages.about! } });
    process.env.OPENWOP_CUSTOM_DOMAIN_IP_REQS_PER_MIN = '1';
    __resetCustomDomainRateLimitsForTests();
    const store = vi.spyOn(hostExtStorage(), 'kvGet');
    const reads = (): number => store.mock.calls.filter(([key]) => key.includes(s.pages.about!)).length;
    try {
      expect((await go(s, '/old/menu.html')).status).toBe(301);
      const served = reads();
      expect(served, 'the page is read to serve it').toBeGreaterThan(0);
      expect((await go(s, '/old/menu.html')).status).toBe(429);
      expect(reads()).toBe(served);
    } finally { store.mockRestore(); delete process.env.OPENWOP_CUSTOM_DOMAIN_IP_REQS_PER_MIN; __resetCustomDomainRateLimitsForTests(); }
  });

  it('one organisation\'s redirects never answer on another\'s site, and a miss is still charged as one', async () => {
    const a = await site();
    await save(a, { fromPath: '/old/a.html', target: { page: a.pages.about! } });
    const b = await site(); // binding B replaces A's domain; the rule of A stays stored
    expect((await go(b, '/old/a.html')).status).toBe(404);
    await save(b, { fromPath: '/old/b.html', target: { page: b.pages.about! } });
    process.env.OPENWOP_CUSTOM_DOMAIN_MISS_IP_REQS_PER_MIN = '2';
    __resetCustomDomainRateLimitsForTests();
    try {
      for (let i = 0; i < 4; i++) expect((await go(b, '/old/b.html')).status).toBe(301); // served, never a miss
      expect([(await go(b, '/x1.html')).status, (await go(b, '/x2.html')).status, (await go(b, '/x3.html')).status]).toEqual([404, 404, 429]);
    } finally { delete process.env.OPENWOP_CUSTOM_DOMAIN_MISS_IP_REQS_PER_MIN; __resetCustomDomainRateLimitsForTests(); }
  });
});

describe('a product grid on a customer site', () => {
  it('shows the listed products with prices and links to no app page', async () => {
    const d = getToggleDefault('commerce');
    await saveConfig({ ...d!, status: 'on' }, 'test');
    const s = await site();
    const tenantId = (await getOrg(s.orgId))!.tenantId;
    const add = (name: string): ReturnType<typeof createProduct> => createProduct({ tenantId, orgId: s.orgId, createdBy: 'u', type: 'physical', name, price: 12.5, currency: 'USD', cost: 3.21 });
    const mug = await add('Blue Mug'); const gone = await add('Withdrawn Cup'); const quoted = await add('Quote Only Vase');
    await updateProduct(tenantId, s.orgId, gone.productId, { active: false });
    await updateProduct(tenantId, s.orgId, quoted.productId, { unlisted: true });
    const productIds = [gone.productId, quoted.productId, mug.productId];
    const grid = [{ type: 'productGrid', data: { heading: 'Shop', storeOrgId: s.orgId, productIds } }];
    expect((await s.owner.patch(cms(s.orgId, `/pages/${s.pages.about!}`), { sections: grid })).status).toBe(200);
    const page = (await rawGet('/p/about', { host: s.host })).body;
    expect(page).toContain('Blue Mug');
    expect(page).toContain('$12.50');
    expect(page).not.toContain('Withdrawn Cup');
    expect(page).not.toContain('Quote Only Vase');
    expect(page).not.toContain('3.21');
    expect(page).not.toContain('/store/');
    // Another workspace's page cannot show this store, nor can one whose workspace is unknown.
    const data = { storeOrgId: s.orgId, productIds };
    expect((await productGridResolver(data, { pageTenantId: tenantId }))?.items.map((i) => i.title)).toEqual(['Blue Mug']);
    expect(await productGridResolver(data, { pageTenantId: 'org:someone-else' })).toBeNull();
    expect(await productGridResolver(data, {})).toBeNull();
    await saveConfig({ ...d!, status: 'off' }, 'test');
    expect(await productGridResolver(data, { pageTenantId: tenantId }), 'the store is off').toBeNull();
  });
});
