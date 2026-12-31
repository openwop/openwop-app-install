/**
 * Publishing & SEO (ADR 0012) — ROUTE-level harness. Boots the real app and
 * drives both surfaces: the AUTHED per-page SEO CRUD (RBAC-gated) and the
 * PUBLIC, unauthenticated published-site surface (page-by-slug, sitemap, robots,
 * feed) — including the toggle gate that takes the site offline and the
 * published-only / noindex rules.
 *
 * The SEO write is a DOUBLE GUARD on a published page: the `workspace:write`
 * scope gate AND the ADR 0836 D6 live-tier gate (admin). A viewer is refused by
 * the first; with the first removed the second still refuses, so round 1's
 * scope probe was vacuous (8fw1g3-pubr-rbac). The RBAC case now pins WHICH gate
 * answered (no `live_tier` reason) and adds a DRAFT page, where the scope gate
 * is the only one (8fw1g3-pubr-rbac-r2).
 *
 * Also sabotage-witnessed: the canonical-URL refusal (pubr-canonical-r2, now
 * asserting the field), noindex kept out of the sitemap (pubr-noindex-sitemap-r2,
 * with an indexable positive control) and the nav (pubr-noindex-nav),
 * X-Forwarded-Host sanitising (pubr-xfh) and the description fallback
 * (pubr-desc). Responses are typed at each call site.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { readFileSync } from 'node:fs';
import { pageCheckResults, type CheckedPage, type PageCheckInputs } from '../src/features/publishing/pageChecks.js';
import { createSharedSection, getPage, migratePagesToKernel, PAGE_SECTIONS_MAX_BYTES, recordPageChecks, transitionPage, updatePage } from '../src/features/cms/cmsService.js';
import { buildCmsSurface } from '../src/features/cms/surface.js';
import { createForm, setFormStatus } from '../src/features/forms/formsService.js';
import type { FormPublishState } from '../src/host/publicFormPort.js';
import type { PageCheckResult, PageChecks } from '../src/host/pageCheckPort.js';
import { getOrg } from '../src/host/accessControlService.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { getSeo, pageSeoEtag, putSeo } from '../src/features/publishing/publishingService.js';

let BASE: string;
let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true'; // mint authenticated users (ADR 0026)
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'cms', 'publishing']) {
    const d = getToggleDefault(id);
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Res<T> { status: number; body: T; text: string; contentType: string }
interface Client {
  get: <T>(p: string) => Promise<Res<T>>;
  post: <T>(p: string, b?: unknown) => Promise<Res<T>>;
  put: <T>(p: string, b?: unknown, h?: Record<string, string>) => Promise<Res<T>>;
  patch: <T>(p: string, b?: unknown) => Promise<Res<T>>;
  snapshot: () => string;
}
interface SeoBody { seo: { etag?: string; metaTitle?: string; ogImageToken?: string; noindex?: boolean } | null }
interface ErrBody { error: string; message: string; details?: Record<string, unknown> }
interface PublicPageBody { title: string; seo: { title: string; description: string; canonicalUrl: string } }
function client(initialCookie = ''): Client {
  let cookie = initialCookie;
  const call = async <T>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...extra }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const sc = getSetCookies(res.headers);
    for (const ck of sc as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
    const contentType = res.headers.get('content-type') ?? '';
    const text = res.status === 204 ? '' : await res.text();
    let parsed: unknown;
    try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
    return { status: res.status, body: parsed as T, text, contentType };
  };
  return {
    get: <T>(p: string) => call<T>('GET', p),
    post: <T>(p: string, b?: unknown) => call<T>('POST', p, b),
    put: <T>(p: string, b?: unknown, h?: Record<string, string>) => call<T>('PUT', p, b, h),
    patch: <T>(p: string, b?: unknown) => call<T>('PATCH', p, b),
    snapshot: () => cookie,
  };
}

let n = 0;
const uniqEmail = (who: string): string => `${who}-${Date.now()}-${n++}@acme.test`;
// ADR 0026: real sign-in is Firebase OIDC; tests mint an authenticated user via
// the env-gated auth test seam. Pass a shared `tenantId` to make co-tenant users.
async function signup(c: Client, opts: { tenantId?: string } = {}): Promise<{ userId: string }> {
  const r = await c.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: uniqEmail('pub'), ...(opts.tenantId ? { tenantId: opts.tenantId } : {}) });
  expect(r.status, r.text).toBe(201);
  return r.body.user;
}
async function ownerWithMember(role: string): Promise<{ owner: Client; member: Client; orgId: string }> {
  // Co-tenant owner + member: mint each into one shared explicit tenantId.
  const tenantId = `org:test-${Date.now()}-${n++}`;
  const owner = client();
  await signup(owner, { tenantId });
  const member = client();
  const memberUser = await signup(member, { tenantId });
  const org = await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status, org.text).toBe(201);
  const orgId = org.body.orgId;
  const add = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'M', subject: memberUser.userId, roles: [role] });
  expect(add.status, add.text).toBe(201);
  return { owner, member, orgId };
}

/** Create a page and publish it (owner has host:members:manage → direct publish). */
async function publishedPage(owner: Client, orgId: string, title: string): Promise<{ pageId: string; slug: string }> {
  const cms = (s = ''): string => `/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}${s}`;
  const created = await owner.post<{ pageId: string; slug: string }>(cms('/pages'), { title, sections: [{ type: 'hero', data: { heading: 'Hello', subheading: 'A subheading used as the description fallback.' } }] });
  expect(created.status, created.text).toBe(201);
  const { pageId, slug } = created.body;
  const pub = await owner.post(cms(`/pages/${pageId}/publish`));
  expect(pub.status, pub.text).toBe(200);
  return { pageId, slug };
}

const seoUrl = (orgId: string, pageId: string): string => `/host/openwop-app/publishing/orgs/${encodeURIComponent(orgId)}/pages/${encodeURIComponent(pageId)}/seo`;
const pub = (orgId: string, s: string): string => `/host/openwop-app/public/${encodeURIComponent(orgId)}${s}`;

describe('publishing — authed SEO CRUD (RBAC)', () => {
  it('owner sets + reads SEO; viewer reads but cannot write (403)', async () => {
    const { owner, member, orgId } = await ownerWithMember('viewer');
    const { pageId } = await publishedPage(owner, orgId, 'About Us');

    const put = await owner.put<SeoBody>(seoUrl(orgId, pageId), { metaTitle: 'About Acme', metaDescription: 'Who we are', noindex: false });
    expect(put.status, put.text).toBe(200);
    expect(put.body.seo?.metaTitle).toBe('About Acme');

    expect((await member.get<SeoBody>(seoUrl(orgId, pageId))).body.seo?.metaTitle).toBe('About Acme');
    // Published page: the SCOPE gate answers (no live-tier reason), and nothing landed.
    const denied = await member.put<ErrBody>(seoUrl(orgId, pageId), { metaTitle: 'nope' });
    expect(denied.status, denied.text).toBe(403);
    expect(denied.body.error).toBe('forbidden_scope');
    expect(denied.body.details?.reason).toBeUndefined();
    expect((await owner.get<SeoBody>(seoUrl(orgId, pageId))).body.seo?.metaTitle).toBe('About Acme');

    // DRAFT page: the live-tier gate does not apply, so the scope gate is the
    // ONLY thing between a viewer and the write.
    const draft = await owner.post<{ pageId: string }>(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages`, { title: 'Draft About' });
    expect(draft.status, draft.text).toBe(201);
    const draftDenied = await member.put<ErrBody>(seoUrl(orgId, draft.body.pageId), { metaTitle: 'nope' });
    expect(draftDenied.status, draftDenied.text).toBe(403);
    expect(draftDenied.body.error).toBe('forbidden_scope');
    expect((await owner.get<SeoBody>(seoUrl(orgId, draft.body.pageId))).body.seo?.metaTitle).toBeUndefined();
  });

  it('refuses a save built on an older SEO record, and a first save over an existing one', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const { pageId } = await publishedPage(owner, orgId, 'Versioned');
    const url = seoUrl(orgId, pageId);
    const title = async (): Promise<string | undefined> => (await owner.get<SeoBody>(url)).body.seo?.metaTitle;

    const first = await owner.put<SeoBody>(url, { metaTitle: 'One', noindex: true }, { 'If-None-Match': '*' });
    expect(first.status, first.text).toBe(200);
    const v1 = first.body.seo?.etag;
    expect(v1).toBeTruthy();
    expect((await owner.get<SeoBody>(url)).body.seo?.etag).toBe(v1);

    const again = await owner.put<ErrBody>(url, { metaTitle: 'Blind first save' }, { 'If-None-Match': '*' });
    expect([again.status, again.body.error, again.body.details?.reason]).toEqual([409, 'conflict', 'stale_write']);
    expect(await title()).toBe('One');

    expect((await owner.put(url, { metaTitle: 'Two' }, { 'If-Match': `"${v1}"` })).status).toBe(200);
    const stale = await owner.put<ErrBody>(url, { metaTitle: 'From the old copy' }, { 'If-Match': `"${v1}"` });
    expect([stale.status, stale.body.details?.reason]).toEqual([409, 'stale_write']);
    expect(await title()).toBe('Two');

    // A caller that names no version saves as before.
    expect((await owner.put(url, { metaTitle: 'Three' })).status).toBe(200);
    expect(await title()).toBe('Three');
  });

  it('refuses a save when another one lands between its read and its write', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const { pageId } = await publishedPage(owner, orgId, 'Raced');
    const tenantId = (await getOrg(orgId))!.tenantId;
    const read = await putSeo(tenantId, orgId, pageId, 'u:a', { metaTitle: 'Read by both' });
    const raced = putSeo(tenantId, orgId, pageId, 'u:a', { metaTitle: 'Loser' }, {
      ifMatch: pageSeoEtag(read),
      authorize: async () => { await putSeo(tenantId, orgId, pageId, 'u:b', { metaTitle: 'Winner' }); },
    });
    await expect(raced).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'stale_write' } });
    expect((await getSeo(tenantId, orgId, pageId))?.metaTitle).toBe('Winner');
  });

  it('rejects a dangerous canonical URL and a page not in the org', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const { pageId } = await publishedPage(owner, orgId, 'Pricing');
    const bad = await owner.put<ErrBody>(seoUrl(orgId, pageId), { canonicalUrl: 'javascript:alert(1)' });
    expect(bad.status, bad.text).toBe(400);
    expect(bad.body.error).toBe('validation_error');
    expect(bad.body.details?.field).toBe('canonicalUrl');
    // A REAL page in a SECOND org of the same tenant is not reachable through org 1.
    const org2 = await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Other Co' });
    expect(org2.status, org2.text).toBe(201);
    const foreign = await publishedPage(owner, org2.body.orgId, 'Foreign Page');
    expect((await owner.get<SeoBody>(seoUrl(org2.body.orgId, foreign.pageId))).status).toBe(200); // positive control
    const cross = await owner.get<ErrBody>(seoUrl(orgId, foreign.pageId));
    expect(cross.status, cross.text).toBe(404);
    expect(cross.body.message).toBe('Page not found.');
  });

  it('treats a whitespace-only ogImageToken as cleared (not a 400)', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const { pageId } = await publishedPage(owner, orgId, 'Whitespace');
    const put = await owner.put<SeoBody>(seoUrl(orgId, pageId), { ogImageToken: '   ', metaTitle: 'X' });
    expect(put.status, put.text).toBe(200);
    expect(put.body.seo?.metaTitle).toBe('X'); // the write landed
    expect(put.body.seo?.ogImageToken).toBeUndefined();
  });
});

describe('publishing — public surface (unauthenticated)', () => {
  it('serves a published page by slug to an anonymous visitor, with merged SEO', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const { pageId, slug } = await publishedPage(owner, orgId, 'Welcome Home');
    await owner.put(seoUrl(orgId, pageId), { metaTitle: 'Welcome', metaDescription: 'The home page.' });

    const anon = client(); // NO cookie — public surface skips auth
    const r = await anon.get<PublicPageBody>(pub(orgId, `/pages/${slug}`));
    expect(r.status, r.text).toBe(200);
    expect(r.body.title).toBe('Welcome Home');
    expect(r.body.seo.title).toBe('Welcome');
    expect(r.body.seo.description).toBe('The home page.');
    expect(r.body.seo.canonicalUrl).toContain(`/public/${orgId}/pages/${slug}`);
  });

  it('falls back to page content for description when SEO is unset', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const { slug } = await publishedPage(owner, orgId, 'No Seo Page');
    const anon = client();
    const r = await anon.get<PublicPageBody>(pub(orgId, `/pages/${slug}`));
    expect(r.status).toBe(200);
    expect(r.body.seo.description).toBe('A subheading used as the description fallback.');
  });

  it('404s a draft (published-only) and an unknown slug', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const cms = (s = ''): string => `/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}${s}`;
    const draft = await owner.post<{ slug: string }>(cms('/pages'), { title: 'Secret Draft' });
    expect(draft.status, draft.text).toBe(201);
    expect(draft.body.slug).toBe('secret-draft'); // the draft really exists under this slug
    const anon = client();
    expect((await anon.get(pub(orgId, `/pages/${draft.body.slug}`))).status).toBe(404);
    expect((await anon.get(pub(orgId, '/pages/does-not-exist'))).status).toBe(404);
  });

  it('emits sitemap.xml, robots.txt, and feed.rss', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const { slug } = await publishedPage(owner, orgId, 'Blog Post One');
    const anon = client();

    const sitemap = await anon.get(pub(orgId, '/sitemap.xml'));
    expect(sitemap.status).toBe(200);
    expect(sitemap.contentType).toContain('xml');
    expect(sitemap.text).toContain(`/public/${orgId}/pages/${slug}`);
    expect(sitemap.text).toContain('<urlset');

    const robots = await anon.get(pub(orgId, '/robots.txt'));
    expect(robots.status).toBe(200);
    expect(robots.contentType).toContain('text/plain');
    expect(robots.text).toContain('Sitemap:');
    expect(robots.text).toContain(`/public/${orgId}/sitemap.xml`);

    const feed = await anon.get(pub(orgId, '/feed.rss'));
    expect(feed.status).toBe(200);
    expect(feed.contentType).toContain('rss');
    expect(feed.text).toContain('<rss');
    expect(feed.text).toContain('Blog Post One');
  });

  it('a visible change is served at the next request, not an hour later (ADR 1370)', async () => {
    // The page cache is on only when the public address is configured.
    process.env.OPENWOP_PUBLIC_BASE_URL = BASE;
    try {
      const { owner, orgId } = await ownerWithMember('viewer');
      const anon = client();
      const { pageId, slug } = await publishedPage(owner, orgId, 'Fresh');
      const page = `/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages/${pageId}`;
      const html = async (): Promise<string> => (await anon.get(pub(orgId, `/prerender/${slug}`))).text;
      const titles = async (): Promise<string[]> => (await anon.get<{ pages: Array<{ title: string }> }>(pub(orgId, '/pages'))).body.pages.map((p) => p.title);
      expect(await html()).toContain('Hello');
      expect(await titles()).toEqual(['Fresh']);
      // A live edit, which is a page write.
      expect((await owner.patch(page, { title: 'Fresher', sections: [{ type: 'hero', data: { heading: 'Edited live' } }] })).status).toBe(200);
      expect(await html()).toContain('Edited live');
      expect(await titles()).toEqual(['Fresher']);
      // Search settings, which are not.
      expect((await owner.put(seoUrl(orgId, pageId), { metaTitle: 'A new search title' })).status).toBe(200);
      expect(await html()).toContain('A new search title');
      // The organisation's name, which is not in the CMS at all.
      expect((await owner.patch(`/host/openwop-app/orgs/${encodeURIComponent(orgId)}`, { name: 'Renamed Co' })).status).toBe(200);
      expect(await html()).toContain('Renamed Co');
      const cached = await fetch(`${BASE}${pub(orgId, `/prerender/${slug}`)}`);
      expect(cached.headers.get('cache-control')).toBe('public, max-age=60, stale-while-revalidate=60');
      // Gone is gone.
      expect((await owner.post(`${page}/unpublish`)).status).toBe(200);
      expect((await anon.get(pub(orgId, `/prerender/${slug}`))).status).toBe(404);
    } finally {
      delete process.env.OPENWOP_PUBLIC_BASE_URL;
    }
  });

  it('nav list (ADR 0486): lists published pages (slug + title), EXCLUDES noindex pages', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const anon = client();
    const shown = await publishedPage(owner, orgId, 'Company');
    const hidden = await publishedPage(owner, orgId, 'Secret Landing');
    // A `noindex` page is kept out of the sitemap; it MUST likewise stay out of
    // the PRIMARY visible menu (a more prominent surface than the sitemap).
    const seo = await owner.put(seoUrl(orgId, hidden.pageId), { noindex: true });
    expect(seo.status, seo.text).toBe(200);

    const res = await anon.get<{ pages: Array<{ slug: string; title: string }> }>(pub(orgId, '/pages'));
    expect(res.status).toBe(200);
    const pages = res.body.pages;
    const slugs = pages.map((p) => p.slug);
    expect(slugs).toContain(shown.slug);
    expect(slugs).not.toContain(hidden.slug);            // noindex → hidden from the menu
    expect(pages.every((p) => p.slug && p.title)).toBe(true);
  });

  it('sanitizes an attacker-influenced X-Forwarded-Host (no injection into sitemap)', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    await publishedPage(owner, orgId, 'Host Test');
    // A header value with chars valid in HTTP but NOT in a host — the sitemap must
    // strip them, not reflect them into the generated absolute URL.
    const res = await fetch(`${BASE}${pub(orgId, '/sitemap.xml')}`, { headers: { 'x-forwarded-host': 'evil.com|inject' } });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain('evil.com|inject');
    expect(text).toContain('evil.cominject'); // the sanitized host
  });

  it('excludes a noindex page from the sitemap', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const { pageId, slug } = await publishedPage(owner, orgId, 'Hidden Page');
    const shown = await publishedPage(owner, orgId, 'Indexed Page');
    const put = await owner.put(seoUrl(orgId, pageId), { noindex: true });
    expect(put.status, put.text).toBe(200);
    const anon = client();
    const sitemap = await anon.get(pub(orgId, '/sitemap.xml'));
    expect(sitemap.status).toBe(200);
    expect(sitemap.text).toContain(`/pages/${shown.slug}<`); // positive control: indexable page listed
    expect(sitemap.text).not.toContain(`/pages/${slug}<`);
  });

  it('is always-on (ADR 0027): the per-page `published` status is the public gate, not a toggle', async () => {
    // ADR 0027 overturns ADR 0012 Alt 4: there is no `publishing` toggle, and the
    // public surface is never gated by one. Publishing a page makes it public;
    // UNPUBLISHING it (back to draft) takes that page offline. Sharing (ADR 0013)
    // covers private/draft access.
    expect(getToggleDefault('publishing')).toBeNull();
    const { owner, orgId } = await ownerWithMember('viewer');
    const { pageId, slug } = await publishedPage(owner, orgId, 'Live Page');
    const anon = client();
    expect((await anon.get(pub(orgId, `/pages/${slug}`))).status).toBe(200);
    // The public distribution surface (sitemap/robots/feed) serves without a toggle.
    expect((await anon.get(pub(orgId, '/robots.txt'))).status).toBe(200);

    // Unpublish the page → it (and only it) leaves the public surface.
    const cms = `/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages/${pageId}/unpublish`;
    expect((await owner.post(cms)).status).toBe(200);
    expect((await anon.get(pub(orgId, `/pages/${slug}`))).status).toBe(404);
  });
});

// ── ADR-1316 P1 (Campaign Studio PAG-12) — the pre-publish checks on the server ──
interface PageCheckCase extends Omit<PageCheckInputs, 'formStates' | 'livePictures'> { name: string; livePictures?: string[]; page: CheckedPage; formStates: Record<string, FormPublishState>; expected: PageCheckResult[] }
const PAGE_CHECK_CASES = (JSON.parse(readFileSync(new URL('./fixtures/page-check-cases.json', import.meta.url), 'utf8')) as { cases: PageCheckCase[] }).cases;

describe('publishing — page checks (ADR-1316 P1)', () => {
  it.each(PAGE_CHECK_CASES.map((c) => [c.name, c] as const))('answers like the editor: %s', (_name, c) => {
    expect(pageCheckResults(c.page, { ...c, livePictures: new Set(c.livePictures), formStates: new Map(Object.entries(c.formStates)) })).toEqual(c.expected);
  });

  it('every rule on the server has a case in the shared table, except the two that are the server\'s alone', () => {
    const src = readFileSync(new URL('../src/features/publishing/pageChecks.ts', import.meta.url), 'utf8');
    const keys = new Set([...src.matchAll(/'(check[A-Z]\w+)'/g)].map((m) => m[1]));
    for (const own of ['checkTooLarge', 'checkSharedMissing']) expect(keys.delete(own), own).toBe(true); // their cases are below
    expect(keys.size).toBeGreaterThan(20);
    expect([...keys].sort()).toEqual([...new Set(PAGE_CHECK_CASES.flatMap((c) => c.expected.map((r) => r.key)))].sort());
  });

  it('a page over the size limit with its shared sections is a `fix`, by the rule publishing refuses on', () => {
    const c = PAGE_CHECK_CASES[0]!;
    const size = (ref: boolean, length: number): PageCheckResult | undefined => {
      const section = { sectionId: 'big', type: 'richText' as const, data: { text: 'x'.repeat(length) } };
      const page: CheckedPage = { ...c.page, sections: [ref ? { ...section, data: {}, ref: { sharedSectionId: 'shsec:1' } } : section] };
      return pageCheckResults(page, { ...c, livePictures: new Set(c.livePictures), resolvedSections: [section], formStates: new Map() }).find((r) => r.key === 'checkTooLarge');
    };
    expect(size(true, PAGE_SECTIONS_MAX_BYTES)).toEqual({ id: 'size', level: 'fix', key: 'checkTooLarge', values: { kb: 976, limit: 975 } });
    expect(size(true, PAGE_SECTIONS_MAX_BYTES - 1_000), 'under the limit').toBeUndefined();
    expect(size(false, PAGE_SECTIONS_MAX_BYTES), 'publishing does not refuse a page with no shared section').toBeUndefined();
  });

  const checksUrl = (orgId: string, pageId: string): string => seoUrl(orgId, pageId).replace(/seo$/, 'checks');
  type ChecksBody = { checks: PageChecks | null };
  const draft = async (owner: Client, orgId: string, sections: unknown[]): Promise<string> => {
    const r = await owner.post<{ pageId: string }>(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages`, { title: 'Checked', sections });
    expect(r.status, r.text).toBe(201);
    return r.body.pageId;
  };
  const byId = (c: PageChecks | null, id: string): PageCheckResult | undefined => c?.results.find((r) => r.id === id);

  it('runs on the stored page, keeps the result, and reads "not run" once the page or its search settings change', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const pageId = await draft(owner, orgId, [{ type: 'cta', data: { label: 'Start', url: '' } }]);
    const url = checksUrl(orgId, pageId);
    expect((await owner.get<ChecksBody>(url)).body.checks, 'never run').toBeNull();

    const ran = await owner.post<ChecksBody>(url);
    expect(ran.status, ran.text).toBe(200);
    expect(ran.body.checks?.results.find((r) => r.id.startsWith('deadbutton:'))).toMatchObject({ level: 'warn', key: 'checkDeadButton', values: { count: 1 } });
    expect(byId(ran.body.checks, 'description')?.key).toBe('checkNoDescription');
    expect((await owner.get<ChecksBody>(url)).body.checks).toEqual(ran.body.checks);

    // Search settings do not move the page version.
    expect((await owner.put(seoUrl(orgId, pageId), { metaDescription: 'What this page is about.' })).status).toBe(200);
    expect((await owner.get<ChecksBody>(url)).body.checks, 'search settings changed').toBeNull();
    const again = await owner.post<ChecksBody>(url);
    expect(byId(again.body.checks, 'description')?.key).toBe('checkDescriptionOk');
    expect(again.body.checks?.version, 'a check is not an edit').toBe(ran.body.checks?.version);

    const patched = await fetch(`${BASE}/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages/${encodeURIComponent(pageId)}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json', cookie: owner.snapshot() }, body: JSON.stringify({ title: 'Changed' }),
    });
    expect(patched.status).toBe(200);
    expect((await owner.get<ChecksBody>(url)).body.checks, 'page changed').toBeNull();
  });

  it('a button to `/contact` is a dead end until a redirect that works answers it, or the app does', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const url = checksUrl(orgId, await draft(owner, orgId, [{ type: 'cta', data: { label: 'Write', url: '/contact' } }]));
    const link = (c: PageChecks | null): string[] => (c?.results ?? []).filter((r) => r.id.startsWith('link:')).map((r) => `${r.key} ${String(r.values?.target)}`);
    expect(link((await owner.post<ChecksBody>(url)).body.checks)).toEqual(['checkLinkNoAddress /contact']);
    const redirects = `/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/redirects`;
    const saved = await owner.post(redirects, { fromPath: '/contact', target: { page: await draft(owner, orgId, []) }, status: 301 });
    expect(saved.status, saved.text).toBe(201);
    expect(link((await owner.post<ChecksBody>(url)).body.checks), 'its page is not published').toEqual(['checkLinkNoAddress /contact']);
    // The operator chose this organization's site as the app's own: the app may answer there.
    process.env.OPENWOP_PUBLIC_SITE_ORG_ID = orgId;
    try {
      expect(link((await owner.post<ChecksBody>(url)).body.checks), 'the app may answer').toEqual([]);
      expect((await owner.get<{ site: { withApp?: true } }>(redirects)).body.site.withApp).toBe(true);
    } finally { delete process.env.OPENWOP_PUBLIC_SITE_ORG_ID; }
    expect((await owner.get<{ site: { withApp?: true } }>(redirects)).body.site.withApp).toBeUndefined();
    expect(link((await owner.post<ChecksBody>(url)).body.checks)).toEqual(['checkLinkNoAddress /contact']);
    const id = (await owner.get<{ redirects: { redirectId: string }[] }>(redirects)).body.redirects[0]!.redirectId;
    const changed = await owner.patch(`${redirects}/${encodeURIComponent(id)}`, { target: { path: '/blog' } });
    expect(changed.status, changed.text).toBe(200);
    expect((await owner.get<ChecksBody>(url)).body.checks, 'the kept result no longer holds').toBeNull();
    expect(link((await owner.post<ChecksBody>(url)).body.checks)).toEqual([]);
  });

  // Sabotage: leave `liveNotes` out of what the run reads.
  it('a note readers of a live page see already is a warning; on a draft it is a `fix`', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const pageId = await draft(owner, orgId, [{ type: 'hero', data: { heading: 'Hello', subheading: '[TODO: say what you do]' } }]);
    const notes = async (id: string): Promise<string[]> => ((await owner.post<ChecksBody>(checksUrl(orgId, id))).body.checks?.results ?? []).filter((r) => r.key === 'checkTodo').map((r) => r.level);
    expect(await notes(pageId), 'a draft').toEqual(['fix']);
    // Published before a note stopped a page: stored as such a page was, and moved over as at a start.
    const tenantId = (await owner.get<{ tenantId: string }>(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages/${encodeURIComponent(pageId)}`)).body.tenantId;
    const page = (await getPage(tenantId, orgId, pageId))!;
    const old = { ...page, pageId: `${pageId}-old`, slug: `${page.slug}-old`, status: 'published' as const };
    const rows = new DurableCollection<typeof old>('cms:page', (p) => p.pageId);
    await rows.put(old);
    await migratePagesToKernel();
    await rows.delete(old.pageId);
    expect((await getPage(tenantId, orgId, old.pageId))?.status).toBe('published');
    expect(await notes(old.pageId), 'live').toEqual(['warn']);
  });

  it('a result for a page that changed while the checks ran is dropped', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const pageId = await draft(owner, orgId, []);
    const tenantId = (await owner.get<{ tenantId: string }>(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages/${encodeURIComponent(pageId)}`)).body.tenantId;
    const page = await getPage(tenantId, orgId, pageId);
    const result = { version: page!.version, at: new Date().toISOString(), results: [] };
    expect(await recordPageChecks({ ...page!, title: 'As it was before the edit' }, result)).toBe(false);
    expect((await getPage(tenantId, orgId, pageId))?.checks).toBeUndefined();
    expect(await recordPageChecks(page!, result)).toBe(true);
  });

  it('a result kept while a change is being saved does not refuse that change; a real edit still does', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const pageId = await draft(owner, orgId, []);
    const tenantId = (await owner.get<{ tenantId: string }>(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages/${encodeURIComponent(pageId)}`)).body.tenantId;
    const kept = { version: 1, at: new Date().toISOString(), results: [] };
    // `authorize` runs after the page is read and before it is written: the race, on demand.
    const saved = await updatePage(tenantId, orgId, pageId, { title: 'Saved' }, 'test', { authorize: async (p) => { expect(await recordPageChecks(p, kept)).toBe(true); } });
    expect(saved?.title).toBe('Saved');
    expect(await getPage(tenantId, orgId, pageId)).toMatchObject({ title: 'Saved', version: saved!.version, checks: kept });

    await expect(updatePage(tenantId, orgId, pageId, { title: 'Late' }, 'test', {
      authorize: async () => { await updatePage(tenantId, orgId, pageId, { title: 'First' }, 'test'); },
    })).rejects.toMatchObject({ code: 'conflict', httpStatus: 409 });
    expect((await getPage(tenantId, orgId, pageId))?.title).toBe('First');
  });

  it('a kept result is not served once a form or a linked page changes', async () => {
    const forms = getToggleDefault('forms')!;
    await saveConfig({ ...forms, status: 'on' }, 'test');
    try {
      const { owner, orgId } = await ownerWithMember('viewer');
      const { pageId: target, slug } = await publishedPage(owner, orgId, 'Linked');
      const tenantId = (await owner.get<{ tenantId: string }>(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages/${encodeURIComponent(target)}`)).body.tenantId;
      const { formId } = await createForm({ tenantId, orgId, title: 'Lead', fields: [{ key: 'email', label: 'Email', type: 'email', required: true }], createdBy: 'test' });
      await setFormStatus(tenantId, orgId, formId, 'published');
      const url = checksUrl(orgId, await draft(owner, orgId, [{ type: 'form', data: { formId } }, { type: 'cta', data: { label: 'See it', url: `/p/${slug}` } }]));
      const kept = async (): Promise<PageChecks | null> => (await owner.get<ChecksBody>(url)).body.checks;

      expect(byId((await owner.post<ChecksBody>(url)).body.checks, 'forms')?.level).toBe('ok');
      expect(await kept(), 'nothing changed').not.toBeNull();
      await setFormStatus(tenantId, orgId, formId, 'draft');
      expect(await kept(), 'form unpublished').toBeNull();

      const again = await owner.post<ChecksBody>(url);
      expect(again.body.checks?.results.some((r) => r.key === 'checkFormDraft')).toBe(true);
      expect(await kept()).toEqual(again.body.checks);
      await transitionPage(tenantId, orgId, target, 'unpublish', 'test');
      expect(await kept(), 'linked page unpublished').toBeNull();
    } finally {
      await saveConfig({ ...forms, status: 'off' }, 'test');
    }
  });

  it('reads the text of a shared section, and reports one that no longer exists', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const probe = await draft(owner, orgId, []);
    const tenantId = (await owner.get<{ tenantId: string }>(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages/${encodeURIComponent(probe)}`)).body.tenantId;
    const shared = await createSharedSection(tenantId, orgId, { name: 'Offer', type: 'richText', data: { text: '[TODO: the offer]' } }, 'test');
    const pageId = await draft(owner, orgId, [
      { type: 'richText', data: {}, ref: { sharedSectionId: shared.sharedSectionId } },
      { type: 'richText', data: {}, ref: { sharedSectionId: 'shsec:gone' } },
    ]);
    const [todo, gone] = (await getPage(tenantId, orgId, pageId))!.sections.map((s) => s.sectionId);
    const { checks } = (await owner.post<ChecksBody>(checksUrl(orgId, pageId))).body;
    expect(byId(checks, `todo:${todo}`)).toEqual({ id: `todo:${todo}`, level: 'fix', key: 'checkTodo', sectionId: todo, fixOn: 'section' });
    expect(byId(checks, 'todo'), 'no "nothing left to do"').toBeUndefined();
    expect(checks?.results.filter((r) => r.key === 'checkSharedMissing')).toEqual([{ id: `shared:${gone}`, level: 'warn', key: 'checkSharedMissing', sectionId: gone, fixOn: 'section' }]);
  });

  it('a viewer reads the result and cannot run the checks', async () => {
    const { owner, member, orgId } = await ownerWithMember('viewer');
    const url = checksUrl(orgId, await draft(owner, orgId, []));
    expect((await member.post<ErrBody>(url)).status).toBe(403);
    expect((await owner.post(url)).status).toBe(200);
    const read = await member.get<ChecksBody>(url);
    expect(read.status).toBe(200);
    expect(byId(read.body.checks, 'nosections')?.level).toBe('warn');
  });

  it('looks up each form; another org\'s form only for someone who may read that org; the submit route reports the same', async () => {
    const forms = getToggleDefault('forms')!;
    await saveConfig({ ...forms, status: 'on' }, 'test');
    try {
      const { owner, member, orgId } = await ownerWithMember('editor');
      const other = (await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Other client' })).body.orgId;
      const pageId = await draft(owner, orgId, []);
      const pageUrl = `/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages/${encodeURIComponent(pageId)}`;
      const tenantId = (await owner.get<{ tenantId: string }>(pageUrl)).body.tenantId;
      const form = async (org: string, live: boolean): Promise<string> => {
        const f = await createForm({ tenantId, orgId: org, title: 'Lead', fields: [{ key: 'email', label: 'Email', type: 'email', required: true }], createdBy: 'test' });
        if (live) await setFormStatus(tenantId, org, f.formId, 'published');
        return f.formId;
      };
      const sections = [
        { type: 'form', data: { formId: await form(orgId, true) } }, { type: 'form', data: { formId: await form(orgId, false) } },
        { type: 'form', data: { formId: 'form:gone' } }, { type: 'form', data: { formId: await form(other, false), orgId: other } },
      ];
      const checked = await draft(owner, orgId, sections);
      const states = (c: PageChecks | null): string[] => (c?.results ?? []).filter((r) => r.id.startsWith('form')).map((r) => `${r.level} ${r.key}`);
      expect(states((await owner.post<ChecksBody>(checksUrl(orgId, checked))).body.checks)).toEqual(['warn checkFormDraft', 'warn checkFormMissing', 'warn checkFormDraft']);
      // The page keeps what every reader of it may see, whoever ran the checks.
      const keptStates = ['warn checkFormDraft', 'warn checkFormMissing', 'unknown checkFormUnchecked'];
      expect(states((await member.get<ChecksBody>(checksUrl(orgId, checked))).body.checks), 'run by someone who may read the other org').toEqual(keptStates);
      expect(states((await getPage(tenantId, orgId, checked))?.checks ?? null), 'nor on the page row').toEqual(keptStates);
      // A run records its output, so the workflow lane does not say it either, even for
      // the owner, who was just told `draft` above.
      const inRun = await draft(owner, orgId, sections);
      const actingUserId = (await getPage(tenantId, orgId, inRun))!.createdBy;
      const out = await buildCmsSurface({ tenantId, runId: 'run:checks', actingUserId }).submitPage!({ orgId, pageId: inRun });
      expect(out.submitted).toBe(true);
      expect(states(out.checks as PageChecks | null), 'recorded in a run').toEqual(keptStates);
      const asMember = await member.post<ChecksBody>(checksUrl(orgId, checked));
      expect(states(asMember.body.checks), 'not a member of the other org').toEqual(['warn checkFormDraft', 'warn checkFormMissing', 'unknown checkFormUnchecked']);

      const submitted = await member.post<ChecksBody & { status: string }>(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages/${encodeURIComponent(checked)}/submit`);
      expect(submitted.body.status, submitted.text).toBe('in_review');
      expect(submitted.body.checks?.results).toEqual(asMember.body.checks?.results);

      await saveConfig({ ...forms, status: 'off' }, 'test');
      expect(states((await owner.post<ChecksBody>(checksUrl(orgId, checked))).body.checks), 'forms off: nothing can be looked up').toEqual(Array(4).fill('unknown checkFormUnchecked'));
    } finally {
      await saveConfig({ ...forms, status: 'off' }, 'test');
    }
  });

  it('a page nobody else can see: its result is not on the public page', async () => {
    const { owner, orgId } = await ownerWithMember('viewer');
    const { pageId, slug } = await publishedPage(owner, orgId, 'Public checked');
    expect((await owner.post(checksUrl(orgId, pageId))).status).toBe(200);
    const anon = await client().get<Record<string, unknown>>(pub(orgId, `/pages/${slug}`));
    expect(anon.status).toBe(200);
    expect(anon.text).not.toContain('checkTodoOk');
  });
});
