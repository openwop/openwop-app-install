/**
 * Campaign Studio PAG-09 (part) — a custom domain answers `/sitemap.xml` and
 * `/robots.txt`. Both used to be the guard's uniform 404 there, so a tenant's site had
 * no sitemap a crawler could find.
 *
 *   1. `/sitemap.xml` lists every published, indexable page at the address the domain
 *      serves it (`/`, `/pricing`, `/p/:slug`, `/blog/:slug`), and never an app URL;
 *   2. a `noindex` page is left out;
 *   3. `/robots.txt` allows crawling and names THIS domain's sitemap;
 *   4. the same org read on the platform origin keeps the app URLs;
 *   5. another domain's sitemap never lists this org's pages; a POST is still a 404.
 *
 * Sabotage (run one at a time, restored by copy): removing the two rewrites from
 * `documentRewrite` reds 1, 2, 3 and 5; not passing the bound origin from the sitemap
 * route reds 1; from the robots route reds 3; building `<loc>` with `publicPageUrl`
 * even on a domain reds 1.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { addDomain, verifyDomain, invalidateHostCache, __resetCustomDomains } from '../src/host/customDomains.js';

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
  return { post: <T>(p: string, b?: unknown) => call<T>('POST', p, b), put: <T>(p: string, b?: unknown) => call<T>('PUT', p, b) };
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

async function site(): Promise<{ orgId: string; host: string; post: string; pages: Record<string, string>; owner: ReturnType<typeof client> }> {
  const owner = client();
  const login = await owner.post<LoginBody>('/host/openwop-app/test/login', { email: `smap-${n++}@acme.test` });
  expect(login.status).toBe(201);
  const tenantId = login.body.user.tenantId;
  const orgId = (await owner.post<OrgBody>('/host/openwop-app/orgs', { name: 'Smap Co' })).body.orgId;
  const pages: Record<string, string> = {};
  for (const title of ['Home', 'About', 'Pricing']) {
    const p = await owner.post<PageBody>(cms(orgId, '/pages'), { title, sections: [{ type: 'hero', data: { heading: title } }] });
    expect((await owner.post(cms(orgId, `/pages/${p.body.pageId}/publish`))).status).toBe(200);
    pages[p.body.slug] = p.body.pageId;
  }
  const post = await owner.post<PageBody>(cms(orgId, '/pages'), { title: 'Launch Notes', kind: 'post', sections: [{ type: 'hero', data: { heading: 'Launch Notes' } }] });
  expect((await owner.post(cms(orgId, `/pages/${post.body.pageId}/publish`))).status).toBe(200);
  await __resetCustomDomains();
  const host = `smap-${n}.example.com`;
  // Bound to the org owner's own tenant, as the add-domain route does.
  const d = await addDomain({ tenantId, orgId, createdBy: 'u', hostname: host });
  await verifyDomain(tenantId, orgId, host, async () => [[d.verificationToken]]);
  invalidateHostCache();
  return { orgId, host, post: post.body.slug, pages, owner };
}

const locs = (xml: string): string[] => [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!).sort();

describe('PAG-09 — a custom domain serves its own sitemap and robots file', () => {
  it('1. /sitemap.xml lists the pages at the addresses the domain serves', async () => {
    const s = await site();
    const origin = `https://${s.host}`;
    const r = await rawGet('/sitemap.xml', { host: s.host });
    expect(r.status).toBe(200);
    expect(String(r.headers['content-type'])).toContain('application/xml');
    expect(locs(r.body)).toEqual([`${origin}/`, `${origin}/blog/${s.post}`, `${origin}/p/about`, `${origin}/pricing`].sort());
    expect(r.body).not.toContain('/host/openwop-app/');
    expect(r.body).not.toContain('127.0.0.1');
    // White-labelled like every response on a customer host.
    expect(r.headers['openwop-version']).toBeUndefined();
  });

  it('2. a noindex page is left out', async () => {
    const s = await site();
    const put = await s.owner.put(`/host/openwop-app/publishing/orgs/${encodeURIComponent(s.orgId)}/pages/${s.pages.about}/seo`, { noindex: true });
    expect(put.status).toBe(200);
    const r = await rawGet('/sitemap.xml', { host: s.host });
    expect(r.status).toBe(200);
    expect(locs(r.body)).not.toContain(`https://${s.host}/p/about`);
    expect(locs(r.body)).toContain(`https://${s.host}/pricing`);
  });

  it("3. /robots.txt allows crawling and names this domain's sitemap", async () => {
    const s = await site();
    const r = await rawGet('/robots.txt', { host: s.host });
    expect(r.status).toBe(200);
    expect(String(r.headers['content-type'])).toContain('text/plain');
    expect(r.body).toBe(`User-agent: *\nAllow: /\nSitemap: https://${s.host}/sitemap.xml\n# llms.txt: https://${s.host}/llms.txt\n`);
  });

  it('6. /llms.txt names the public pages with what each is about, and no other', async () => {
    const s = await site();
    const seo = (page: string, body: unknown): Promise<Res<unknown>> => s.owner.put(`/host/openwop-app/publishing/orgs/${encodeURIComponent(s.orgId)}/pages/${s.pages[page]}/seo`, body);
    expect((await seo('about', { metaDescription: 'Who we\nare' })).status).toBe(200);
    expect((await seo('pricing', { noindex: true })).status).toBe(200);
    const r = await rawGet('/llms.txt', { host: s.host });
    expect(r.status).toBe(200);
    expect(String(r.headers['content-type'])).toContain('text/plain');
    expect(r.body).toBe(`# Smap Co\n\n> Home\n\n## Pages\n- [About](https://${s.host}/p/about): Who we are\n- [Home](https://${s.host}/): Home\n\n## Blog\n- [Launch Notes](https://${s.host}/blog/${s.post}): Launch Notes\n`);
    // Off the customer's address there is none.
    expect((await rawGet(`/host/openwop-app/public/${encodeURIComponent(s.orgId)}/llms.txt`)).status).toBe(404);
  });

  it('4. the platform origin keeps the app URLs for the same org', async () => {
    const s = await site();
    const base = `/host/openwop-app/public/${encodeURIComponent(s.orgId)}`;
    const map = await rawGet(`${base}/sitemap.xml`);
    expect(map.status).toBe(200);
    expect(locs(map.body).every((u) => u.includes(`${base}/pages/`)), map.body).toBe(true);
    expect(map.body).not.toContain(s.host);
    const robots = await rawGet(`${base}/robots.txt`);
    expect(robots.body).toContain(`${base}/sitemap.xml`);
    expect(robots.body).not.toContain(s.host);
  });

  it("5. a domain lists only its own org's pages, and a POST is still a 404", async () => {
    const a = await site();
    // `site()` resets the domain table, so bind a second org's domain beside it.
    const other = client();
    const login = await other.post<LoginBody>('/host/openwop-app/test/login', { email: `smap-other-${n++}@acme.test` });
    const orgB = (await other.post<OrgBody>('/host/openwop-app/orgs', { name: 'Other Co' })).body.orgId;
    const p = await other.post<PageBody>(cms(orgB, '/pages'), { title: 'Secret Launch', sections: [{ type: 'hero', data: { heading: 'x' } }] });
    expect((await other.post(cms(orgB, `/pages/${p.body.pageId}/publish`))).status).toBe(200);
    const hostB = `smap-b-${n}.example.com`;
    const d = await addDomain({ tenantId: login.body.user.tenantId, orgId: orgB, createdBy: 'u', hostname: hostB });
    await verifyDomain(login.body.user.tenantId, orgB, hostB, async () => [[d.verificationToken]]);
    invalidateHostCache();
    const mapA = await rawGet('/sitemap.xml', { host: a.host });
    const mapB = await rawGet('/sitemap.xml', { host: hostB });
    expect(mapA.status).toBe(200);
    expect(mapA.body).not.toContain('secret-launch');
    expect(locs(mapB.body)).toEqual([`https://${hostB}/p/secret-launch`]);
    // A POST to either path is not a page form, so it stays the guard's 404.
    const raw = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: PORT, method: 'POST', path: '/robots.txt', headers: { host: a.host } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
      req.on('error', reject); req.end();
    });
    expect(raw).toBe(404);
  });
});
