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
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import type { Request, Response } from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { __resetAiCrawlersForTests, AI_CRAWLERS, aiCrawlerPages, countAiCrawler, flushAiCrawlerHits, noteAiCrawlerHit } from '../src/host/traffic/aiCrawlers.js';
import type { AiVisitsReport } from '../src/features/analytics/aiVisits.js';
import { recordEvent } from '../src/features/analytics/analyticsService.js';
import { addDomain, verifyDomain, invalidateHostCache, __resetCustomDomains } from '../src/host/customDomains.js';
import { __resetPagesHostForTests, pagesHostTenantFor } from '../src/host/pagesHost.js';
import { createOrg, deleteOrg, getOrg } from '../src/host/accessControlService.js';
import { setLocalePublishState, updateContentLanguageSettings } from '../src/features/cms/cmsService.js';
import { createProduct, updateProduct } from '../src/features/commerce/commerceService.js';
import { hostExtStorage, purgeTenantHostExt } from '../src/host/hostExtPersistence.js';
import { productGridResolver } from '../src/features/commerce/productGrid.js';
import { __resetServedRedirectsForTests } from '../src/features/cms/redirectService.js';
import { redirects, type Redirect } from '../src/features/cms/redirectStore.js';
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

  // ADR 1315 D3. Sabotage: drop `pagesHostRedirect`; drop the workspace prefix it sends on with.
  it('an old address with a saved redirect is sent on, whatever it looks like, and only for its own workspace', async () => {
    on();
    const s = await site({ bind: false });
    const other = await site({ bind: false });
    for (const fromPath of ['/prices.html', '/team', '/old/menu/list']) expect((await s.owner.post(cms(s.orgId, '/redirects'), { fromPath, target: { page: s.pages.about! } })).status, fromPath).toBe(201);
    const ask = (orgId: string, path: string): ReturnType<typeof rawGet> => rawGet(`/${seg(orgId)}${path}`, { host: PAGES });
    for (const path of ['/prices.html', '/team', '/old/menu/list']) {
      const r = await ask(s.orgId, `${path}?utm_source=x`);
      expect([r.status, r.headers.location], path).toEqual([301, `/${seg(s.orgId)}/p/about?utm_source=x`]);
      expect(r.headers['x-robots-tag']).toBe('noindex, nofollow');
      expect((await ask(other.orgId, path)).status, path).toBe(404);
    }
    expect((await ask(s.orgId, '/never')).status).toBe(404);
    // One visitor's page limit covers old addresses and pages together. Sabotage: charge it as 'file'.
    process.env.OPENWOP_CUSTOM_DOMAIN_IP_REQS_PER_MIN = '1';
    __resetCustomDomainRateLimitsForTests();
    try {
      const html = { host: PAGES, accept: 'text/html' };
      expect((await rawGet(`/${seg(s.orgId)}/team`, html)).status).toBe(301);
      const busy = await rawGet(`/${seg(s.orgId)}/team`, html);
      expect([busy.status, busy.headers['retry-after']]).toEqual([429, '60']);
      expect(busy.body).toContain('This site is very busy');
      expect((await rawGet(`/${seg(s.orgId)}/p/about`, html)).status, 'the same limit').toBe(429);
    } finally { delete process.env.OPENWOP_CUSTOM_DOMAIN_IP_REQS_PER_MIN; __resetCustomDomainRateLimitsForTests(); }
  });

  // ADR 1377 item 6. Sabotage: keep the workspace's name in the saved path; take the shared host whole as ours. Each reds.
  it('an address pasted from the shared host is saved without the workspace in front, by hand and from a file, and it works', async () => {
    on();
    const s = await site({ bind: false });
    const other = await site({ bind: false });
    const [mine, theirs] = [s, other].map((x) => `https://${PAGES}/${seg(x.orgId)}`) as [string, string];
    const add = (fromPath: string, target: unknown) => s.owner.post(cms(s.orgId, '/redirects'), { fromPath, target });
    const load = async (csv: string) => {
      const send = (plan?: string) => s.owner.post(cms(s.orgId, '/redirects/import'), { csv, ...(plan ? { plan } : {}) });
      const seen = (await send()).body as unknown as { plan: string; rows: Array<{ from: string; outcome: string; reason?: string }> };
      await send(seen.plan);
      return seen.rows.map((r) => [r.outcome, r.reason]);
    };
    // The same three lines, one way and the other.
    expect((await add(`${mine}/hand/old?utm_source=mail`, { path: `${mine}/p/about` })).status).toBe(201);
    expect((await add('/hand/two', { url: `${mine}/p/about` })).status).toBe(201);
    const refused = await add(`${theirs}/hand/no`, { path: '/p/about' });
    expect([refused.status, JSON.stringify(refused.body).includes('other_site_address')]).toEqual([400, true]);
    expect(await load(`${mine}/file/old?utm_source=mail,${mine}/p/about\n/file/two,${mine}/p/about\n${theirs}/file/no,/p/about`)).toEqual([['add', undefined], ['add', undefined], ['refused', 'other_site_address']]);
    for (const path of ['/hand/old', '/hand/two', '/file/old', '/file/two']) {
      const r = await rawGet(`/${seg(s.orgId)}${path}`, { host: PAGES });
      expect([r.status, r.headers.location], path).toEqual([301, `/${seg(s.orgId)}/p/about`]);
    }
    // Where it leads: another workspace's page is another website, and this one's own is no way round a loop.
    expect((await add('/p/out', { path: `${theirs}/p/about` })).status).toBe(400);
    expect((await add('/p/out', { url: `${theirs}/p/about` })).status).toBe(201);
    expect((await rawGet(`/${seg(s.orgId)}/p/out`, { host: PAGES })).headers.location).toBe(`${theirs}/p/about`);
    const loop = await add('/round', { url: `${mine}/round?x=1` });
    expect([loop.status, JSON.stringify(loop.body).includes('redirect_loop')]).toEqual([400, true]);
    const own = ((await s.owner.get(cms(s.orgId, '/redirects'))).body as unknown as { site: { own: string[] } }).site.own;
    expect(own, 'what the form compares with').toEqual([`${PAGES}/${seg(s.orgId)}`]);
  });

  // Sabotage: drop `leavesSharedHost` in the guard; drop the refusal; hold a site with its own domain to it. Each reds.
  it('on the shared host only an old page address leads to another website; on its own domain every address does', async () => {
    on();
    const s = await site({ bind: false });
    const add = (fromPath: string, target: unknown) => s.owner.post(cms(s.orgId, '/redirects'), { fromPath, target });
    const ask = async (path: string) => { const r = await rawGet(`/${seg(s.orgId)}${path}`, { host: PAGES }); return [r.status, r.headers.location]; };
    const away = 'https://partner.example/x';
    for (const target of [{ url: away }, { url: `https://${PAGES}/org-someone-else/p/about` }]) {
      const no = await add('/team', target);
      expect([no.status, JSON.stringify(no.body).includes('outside_shared_address')]).toEqual([400, true]);
    }
    expect((await add('/p/partner', { url: away })).status).toBe(201);
    expect(await ask('/p/partner')).toEqual([301, away]);
    // It leads to that page address, so it goes there with one hop more. By itself it cannot leave.
    const chained = await add('/hop', { path: '/p/partner' });
    expect([chained.status, JSON.stringify(chained.body).includes('outside_shared_address')]).toEqual([400, true]);
    const file = (await s.owner.post(cms(s.orgId, '/redirects/import'), { csv: `/deal.html,${away}\n/p/deal,${away}` })).body as unknown as { rows: Array<{ outcome: string; reason?: string }> };
    expect(file.rows.map((r) => [r.outcome, r.reason])).toEqual([['refused', 'outside_shared_address'], ['add', undefined]]);
    // One that is stored already, from before the rule or from a time with a domain, is not served, and the list says why.
    const good = await add('/kept', { path: '/p/about' });
    expect(good.status).toBe(201);
    const stored = (await redirects.get((good.body as unknown as { redirectId: string }).redirectId))!;
    await redirects.put({ ...stored, target: { url: away } } as Redirect);
    __resetServedRedirectsForTests();
    expect(await ask('/kept')).toEqual([404, undefined]);
    const problem = async () => ((await s.owner.get(cms(s.orgId, '/redirects'))).body as unknown as { redirects: Array<{ fromPath: string; problem?: string }> }).redirects.find((r) => r.fromPath === '/kept')?.problem;
    expect(await problem()).toBe('outside_shared_address');
    // A file the store takes only half of: what is saved works at once. Sabotage: forget the served rules only at the end.
    const csv = '/half-1,/p/about\n/half-2,/p/about';
    const { plan } = (await s.owner.post(cms(s.orgId, '/redirects/import'), { csv })).body as unknown as { plan: string };
    expect((await ask('/half-1'))[0]).toBe(404);
    const swap = redirects.compareAndSwap.bind(redirects);
    const broken = vi.spyOn(redirects, 'compareAndSwap').mockImplementation(async (old, row) => { if ((row as { fromPath?: string }).fromPath === '/half-2') throw new Error('store down'); return swap(old, row); });
    onTestFinished(() => broken.mockRestore());
    expect((await s.owner.post(cms(s.orgId, '/redirects/import'), { csv, plan })).status).toBeGreaterThanOrEqual(500);
    broken.mockRestore();
    expect((await ask('/half-1'))[0]).toBe(301);
    // While its own domain is being set up, a site that moves can load them: they wait for that domain, and the list says so.
    // Sabotage: refuse them there too.
    const moving = await site({ bind: false });
    const theirDomain = `moving-${n}.example.test`;
    await addDomain({ tenantId: moving.tenantId, orgId: moving.orgId, hostname: theirDomain, createdBy: 'u' });
    const load = async (body: object) => (await moving.owner.post(cms(moving.orgId, '/redirects/import'), body)).body as unknown as { plan: string; rows: Array<{ outcome: string; problem?: string }> };
    const preview = await load({ csv: `/deal.html,${away}` });
    expect(preview.rows).toMatchObject([{ outcome: 'add', problem: 'outside_shared_address' }]);
    expect((await load({ csv: `/deal.html,${away}`, plan: preview.plan })).rows[0]?.outcome).toBe('add');
    __resetServedRedirectsForTests();
    const shared = await rawGet(`/${seg(moving.orgId)}/deal.html`, { host: PAGES });
    expect([shared.status, shared.headers.location]).toEqual([404, undefined]);
    // A site with a domain of its own sends any address anywhere there.
    const bound = await site();
    expect((await bound.owner.post(cms(bound.orgId, '/redirects'), { fromPath: '/team', target: { url: away } })).status).toBe(201);
    const own = (await bound.owner.get(cms(bound.orgId, '/redirects'))).body as unknown as { redirects: Array<{ fromPath: string; problem?: string }> };
    expect(own.redirects.map((r) => [r.fromPath, r.problem]), 'it works there, so the list says nothing').toEqual([['/team', undefined]]);
    __resetServedRedirectsForTests();
    expect((await rawGet('/team', { host: bound.host })).headers.location).toBe(away);
    expect((await rawGet(`/${seg(bound.orgId)}/team`, { host: PAGES })).status, 'and still not from the shared one').toBe(404);
    // From the shared address to its own domain is no other website.
    expect((await bound.owner.post(cms(bound.orgId, '/redirects'), { fromPath: '/mine', target: { url: `https://${bound.host}/p/about?x=1` } })).status).toBe(201);
    __resetServedRedirectsForTests();
    expect((await rawGet(`/${seg(bound.orgId)}/mine`, { host: PAGES })).headers.location).toBe(`https://${bound.host}/p/about?x=1`);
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

  // Sabotage: serve the rule without `leadsBack` → red: the two addresses would send a visitor to each other for ever.
  it('two rules that come to lead to each other are not served, and the list says so', async () => {
    const s = await site();
    const moved = `pair-${n}.example.net`;
    await save(s, { fromPath: '/one.html', target: { url: `https://${moved}/two.html` } });
    await save(s, { fromPath: '/two.html', target: { url: `https://${moved}/one.html` } });
    const tenantId = (await getOrg(s.orgId))!.tenantId;
    const d = await addDomain({ tenantId, orgId: s.orgId, createdBy: 'u', hostname: moved });
    await verifyDomain(tenantId, s.orgId, moved, async () => [[d.verificationToken]]);
    invalidateHostCache();
    for (const path of ['/one.html', '/two.html']) expect((await go({ host: moved }, path)).status, path).toBe(404);
    const listed = (await s.owner.get(cms(s.orgId, '/redirects'))).body as unknown as { redirects: Array<{ problem?: string }> };
    expect(listed.redirects.map((r) => r.problem)).toEqual(['loop', 'loop']);
  });

  // ADR 1377 item 6. Sabotage: check only rules to a full address for a return trip; answer with the address asked for.
  it('rules two people saved at the same moment never send a visitor round, and capital letters do not matter', async () => {
    const s = await site();
    await updateContentLanguageSettings(s.tenantId, s.orgId, { baseLocale: 'en', supportedLocales: ['es'] }, 'u');
    await save(s, { fromPath: '/p/one', target: { page: s.pages.about! } });
    const kept = (await redirects.list()).find((r) => r.orgId === s.orgId)!;
    // Each was fine when it was checked, so both are stored.
    const put = (n0: string, fromPath: string, path: string): Promise<unknown> => redirects.put({ ...kept, redirectId: `redir:race-${s.orgId}-${n0}`, kind: 'path', fromPath, target: { path } } as Redirect);
    await put('1', '/p/two', '/p/three'); await put('2', '/p/three', '/p/two');
    await put('3', '/p/lang', '/es/p/lang'); await put('4', '/old/a', '/old/b');
    __resetServedRedirectsForTests();
    for (const path of ['/p/two', '/p/three', '/p/lang', '/es/p/lang']) expect(await go(s, path), path).toMatchObject({ status: 404, to: undefined });
    expect(await go(s, '/old/a')).toMatchObject({ status: 301, to: '/old/b' });
    expect(await go(s, '/OLD/A?x=1')).toMatchObject({ status: 301, to: '/old/b?x=1' });
    expect(await go(s, '/es/p/One')).toMatchObject({ status: 301, to: '/p/about' });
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

// ADR 1377 item 19. Sabotage: write on each request; count a missing or moved page; confirm a
// name whose address is not on its operator's list; keep the query or the address in the row.
describe('AI crawlers are counted where the page is served', () => {
  const GPT = 'Mozilla/5.0 (compatible; GPTBot/1.3; +https://openai.com/gptbot)';
  const LISTED = '132.196.86.7';
  const report = async (who: ReturnType<typeof client>, orgId: string): Promise<Res<AiVisitsReport>> => who.get<AiVisitsReport>(`/host/openwop-app/analytics/orgs/${encodeURIComponent(orgId)}/ai-visits?days=7`);

  it('by page, held until a flush, confirmed only from an address the operator publishes', async () => {
    const asked: string[] = [];
    __resetAiCrawlersForTests(async (url) => {
      asked.push(url);
      if (url.includes('openai.com')) return { prefixes: [{ ipv4Prefix: '132.196.86.0/24' }, { ipv4Prefix: '0.0.0.0/0' }, { ipv6Prefix: '2600:1f28::/36' }] };
      throw new Error('down');
    });
    try {
      const s = await site();
      const read = (path: string, ua: string, ip: string): ReturnType<typeof rawGet> => rawGet(path, { host: s.host, 'user-agent': ua, 'x-forwarded-for': ip });
      expect((await read('/p/about?token=secret', GPT, LISTED)).status).toBe(200);
      expect((await read('/p/about', GPT, LISTED)).status).toBe(200);
      expect((await read('/p/about', GPT, '203.0.113.9')).status).toBe(200);
      expect((await read('/', 'Mozilla/5.0 (compatible; ClaudeBot/1.0)', LISTED)).status).toBe(200);
      expect((await read('/', 'Mozilla/5.0 (compatible; Bytespider)', '203.0.113.9')).status).toBe(200);
      // None of these is a page an AI crawler read.
      await read('/p/nothing-here', GPT, LISTED);
      await read('/robots.txt', GPT, LISTED);
      await read('/', BOT['user-agent'], LISTED);
      await read('/', 'Mozilla/5.0 (iPhone) Safari/604.1', LISTED);

      expect((await report(s.owner, s.orgId)).body.crawlers, 'nothing is written while pages are served').toEqual([]);
      expect(asked).toEqual([]);
      await flushAiCrawlerHits();
      await flushAiCrawlerHits();
      const { body } = await report(s.owner, s.orgId);
      expect(body.crawlers).toEqual([
        { path: '/p/about', crawler: 'GPTBot', operator: 'OpenAI', purpose: 'training', hits: 3, confirmed: 2 },
        { path: '/', crawler: 'Bytespider', operator: 'ByteDance', purpose: 'training', hits: 1, confirmed: 0 },
        { path: '/', crawler: 'ClaudeBot', operator: 'Anthropic', purpose: 'training', hits: 1, confirmed: 0 },
      ]);
      expect([body.crawlerTotal, body.crawlerConfirmed, body.people.length]).toEqual([5, 2, 0]);

      // A later flush adds to the day, and a list is read once a day, not once a flush.
      await read('/p/about', GPT, LISTED);
      await flushAiCrawlerHits();
      expect((await report(s.owner, s.orgId)).body.crawlers[0]).toMatchObject({ hits: 4, confirmed: 3 });
      expect(asked).toEqual(['https://openai.com/gptbot.json', 'https://claude.com/crawling/bots.json']);

      // People are counted apart, from the beacon's own rows.
      await recordEvent({ tenantId: s.tenantId, orgId: s.orgId, raw: { type: 'pageview', path: '/p/about', referrer: 'https://chatgpt.com/' } });
      await recordEvent({ tenantId: s.tenantId, orgId: s.orgId, raw: { type: 'pageview', path: '/p/about', referrer: 'https://example.org/' } });
      for (const from of ['copilot.microsoft.com', 'copilot.cloud.microsoft', 'm365.cloud.microsoft', 'cloud.microsoft']) await recordEvent({ tenantId: s.tenantId, orgId: s.orgId, raw: { type: 'pageview', path: '/p/about', referrer: `https://${from}/` } });
      const withPeople = (await report(s.owner, s.orgId)).body;
      expect(withPeople.people).toEqual([{ path: '/p/about', source: 'Microsoft Copilot', visits: 3 }, { path: '/p/about', source: 'ChatGPT', visits: 1 }]);
      expect(withPeople.crawlerTotal).toBe(6);

      const kept = JSON.stringify(await hostExtStorage().kvList('hostext:traffic:ai-crawler-daily:'));
      expect(kept).toContain('/p/about');
      for (const never of [LISTED, '203.0.113.9', 'secret', 'Mozilla']) expect(kept).not.toContain(never);

      // Another workspace sees nothing, and has none of its own.
      const other = await site();
      expect((await report(other.owner, s.orgId)).status).toBe(404);
      expect((await report(other.owner, other.orgId)).body.crawlers).toEqual([]);
    } finally { __resetAiCrawlersForTests(); }
  });

  // Sabotage: count what the site loads as a read of the home page → red.
  it('on the pages host too, and only pages: a script or style file is no read', async () => {
    vi.stubEnv('OPENWOP_PAGES_HOST', 'pages.example.net'); vi.stubEnv('OPENWOP_PAGES_HOST_REPORT', 'mailto:abuse@example.net');
    onTestFinished(() => { vi.unstubAllEnvs(); __resetPagesHostForTests(); __resetAiCrawlersForTests(); });
    __resetPagesHostForTests();
    __resetAiCrawlersForTests(async () => { throw new Error('down'); });
    const s = await site({ bind: false });
    const read = async (path: string): Promise<number> => (await rawGet(path, { host: 'pages.example.net', 'user-agent': GPT })).status;
    const org = encodeURIComponent(s.orgId).replace(/%3A/gi, ':');
    expect(await read(`/${org}/p/about`)).toBe(200);
    expect(await read(`/host/openwop-app/public-consent/${encodeURIComponent(s.orgId)}/posture`)).toBe(200);
    await flushAiCrawlerHits();
    expect((await report(s.owner, s.orgId)).body.crawlers.map((c) => [c.path, c.hits])).toEqual([['/p/about', 1]]);
  });

  // Sabotage: count the path as it was typed → red.
  it('one page is one row, whichever way its address was written', async () => {
    onTestFinished(() => __resetAiCrawlersForTests());
    __resetAiCrawlersForTests(async () => { throw new Error('down'); });
    const s = await site();
    for (const path of ['/p/about', '/p/%61bout', '/blog/about', '/', '/p/home', `/p/${s.post}`, `/blog/${s.post}`]) {
      expect((await rawGet(path, { host: s.host, 'user-agent': GPT })).status, path).toBe(200);
    }
    await flushAiCrawlerHits();
    expect((await report(s.owner, s.orgId)).body.crawlers.map((c) => [c.path, c.hits]).sort()).toEqual([['/', 2], [`/blog/${s.post}`, 2], ['/p/about', 3]]);
  });

  // Sabotage: do not ask whether the organisation is there, before the write or after it. Each reds.
  it('hits still held when their organisation or workspace is deleted are not written back', async () => {
    onTestFinished(() => { vi.restoreAllMocks(); __resetAiCrawlersForTests(); });
    __resetAiCrawlersForTests(async () => { throw new Error('down'); });
    const made = async (n0: string) => { const tenantId = `tenant-gone-${n0}-${n}`; return { tenantId, orgId: (await createOrg({ tenantId, createdBy: 'u', name: 'Gone' })).orgId }; };
    const kept = async () => (await hostExtStorage().kvList('hostext:traffic:ai-crawler-daily:')).filter((r) => r.value.includes('tenant-gone-')).length;
    const hit = (at: { tenantId: string; orgId: string }) => noteAiCrawlerHit({ ...at, crawler: AI_CRAWLERS[0]!, path: '/', ip: '10.0.0.1' });
    const [deleted, erased, during, stays] = [await made('deleted'), await made('erased'), await made('during'), await made('stays')];
    hit(deleted);
    expect((await deleteOrg(deleted.orgId)).org).toBe(true);
    hit(erased);
    await purgeTenantHostExt(erased.tenantId);
    hit({ tenantId: 'tenant-gone-other', orgId: stays.orgId }); // another workspace's organisation
    await flushAiCrawlerHits({ load: false });
    expect(await kept(), 'gone before the flush').toBe(0);
    hit(during);
    const storage = hostExtStorage();
    const swap = storage.kvCompareAndSwap.bind(storage);
    vi.spyOn(storage, 'kvCompareAndSwap').mockImplementation(async (...args) => {
      if (String(args[0]).includes('ai-crawler-daily') && (await getOrg(during.orgId))) await deleteOrg(during.orgId);
      return swap(...args);
    });
    await flushAiCrawlerHits({ load: false });
    expect(await getOrg(during.orgId), 'deleted between the check and the write').toBeNull();
    expect(await kept()).toBe(0);
    hit(stays);
    await flushAiCrawlerHits({ load: false });
    expect(await kept(), 'control').toBe(1);
  });

  // Sabotage: one allowance for all; await the site lookup before the page; let its error out.
  it('made-up crawlers cannot push out a confirmed one, and a count never delays or breaks a page', async () => {
    onTestFinished(() => __resetAiCrawlersForTests());
    __resetAiCrawlersForTests(async (url) => (url.includes('duckduckgo.com') || url.includes('mistral.ai') ? { prefixes: [{ ipv4Prefix: '20.40.133.240/32' }] } : { prefixes: [{ ipv4Prefix: '132.196.86.0/24' }] }));
    const s = await site();
    const at = { tenantId: s.tenantId, orgId: s.orgId };
    const named = (id: string): (typeof AI_CRAWLERS)[number] => AI_CRAWLERS.find((c) => c.id === id)!;
    for (let i = 0; i < 700; i += 1) noteAiCrawlerHit({ ...at, crawler: named('gptbot'), path: `/p/fake-${i}`, ip: '203.0.113.9' });
    await flushAiCrawlerHits();
    noteAiCrawlerHit({ ...at, crawler: named('gptbot'), path: '/p/real', ip: LISTED });
    for (const id of ['duckassistbot', 'mistralai-user']) noteAiCrawlerHit({ ...at, crawler: named(id), path: '/p/real', ip: '20.40.133.240' });
    await flushAiCrawlerHits();
    const rows = await aiCrawlerPages(s.tenantId, s.orgId);
    expect(rows.filter((r) => r.path === '/p/real').map((r) => [r.name, r.confirmed]).sort()).toEqual([['DuckAssistBot', 1], ['GPTBot', 1], ['MistralAI-User', 1]]);
    expect(rows.find((r) => r.path === '*')).toMatchObject({ hits: 200, confirmed: 0 });

    // The site is looked up only after the page was sent, and a lookup that fails costs a count.
    const res = Object.assign(new EventEmitter(), { statusCode: 200, locals: {} });
    const req = { method: 'GET', headers: { 'user-agent': GPT }, socket: { remoteAddress: '203.0.113.9' } };
    const look = vi.fn(async () => { throw new Error('store down'); });
    countAiCrawler(req as unknown as Request, res as unknown as Response, look, '/p/x');
    expect(look).not.toHaveBeenCalled();
    const escaped = vi.fn();
    process.on('unhandledRejection', escaped);
    onTestFinished(() => { process.off('unhandledRejection', escaped); });
    res.emit('finish');
    await new Promise((r) => { setTimeout(r, 20); }); // Node reports a rejection nobody took after this turn
    expect(look).toHaveBeenCalledTimes(1);
    expect(escaped, 'it would stop the server').not.toHaveBeenCalled();
  });

  // Sabotage: sort by reads alone and keep the first hundred → red.
  it('the report lists confirmed readers first, with a hundred places of their own', async () => {
    onTestFinished(() => __resetAiCrawlersForTests());
    __resetAiCrawlersForTests(async () => ({ prefixes: [{ ipv4Prefix: '132.196.86.0/24' }] }));
    const s = await site();
    const gptbot = AI_CRAWLERS.find((c) => c.id === 'gptbot')!;
    const hit = (path: string, ip: string): void => noteAiCrawlerHit({ tenantId: s.tenantId, orgId: s.orgId, crawler: gptbot, path, ip });
    for (let i = 0; i < 130; i += 1) for (let n = 0; n < 3; n += 1) hit(`/p/fake-${i}`, '203.0.113.9');
    for (const path of ['/p/real-1', '/p/real-2']) hit(path, LISTED);
    await flushAiCrawlerHits();
    const { crawlers, moreCrawlers, crawlerTotal, crawlerConfirmed } = (await report(s.owner, s.orgId)).body;
    expect(crawlers.slice(0, 3).map((c) => [c.path, c.confirmed, c.hits])).toEqual([['/p/real-1', 1, 1], ['/p/real-2', 1, 1], [expect.stringContaining('/p/fake-'), 0, 3]]);
    expect([crawlers.length, moreCrawlers, crawlerTotal, crawlerConfirmed]).toEqual([102, 30, 392, 2]);
  });

  it('a workspace with analytics off collects nothing, and an unreadable list confirms nobody', async () => {
    __resetAiCrawlersForTests(async () => ({ prefixes: 'changed' }));
    const d = getToggleDefault('analytics')!;
    try {
      const s = await site();
      const read = (): ReturnType<typeof rawGet> => rawGet('/p/about', { host: s.host, 'user-agent': GPT, 'x-forwarded-for': LISTED });
      await saveConfig({ ...d, tenantOverrides: { [s.tenantId]: { status: 'off' } } }, 'test');
      await read();
      await flushAiCrawlerHits();
      await saveConfig(d, 'test');
      expect((await report(s.owner, s.orgId)).body.crawlers).toEqual([]);
      await read();
      await flushAiCrawlerHits();
      expect((await report(s.owner, s.orgId)).body.crawlers).toMatchObject([{ hits: 1, confirmed: 0 }]);
    } finally { await saveConfig(d, 'test'); __resetAiCrawlersForTests(); }
  });
});
