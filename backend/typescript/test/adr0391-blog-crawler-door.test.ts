/**
 * ADR 0391 (a) / ADR 0384 — `/blog` and `/blog/:slug` are platform-origin
 * document doors; ADR 0824 D5 — `llms.txt` serves the site's head without docs.
 *
 * MEASURED on myndhyve.ai (2026-12-01, two published posts): a Googlebot GET of
 * `/blog/digital-products-that-think` and of `/blog` was the generic shell
 * (site title, no canonical, no og:*), while the org prerender routes rendered
 * both in full. The root platform host had doors for `/`, `/p/:slug` and
 * `/pricing` only. The same day `/llms.txt` answered 404 "No documentation site
 * here." although the site profile carried an llms head: the head was only ever
 * printed above a docs listing.
 *
 * Red on `origin/main` `885b2cd920` (witnessed before the fix): no backend route
 * answered `/blog` or `/blog/:slug` and neither was an auth-public path, so this
 * host 401'd the crawler; `llmsTxt` threw for an org without docs.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createPage, transitionPage, updatePage } from '../src/features/cms/cmsService.js';
import { llmsTxt } from '../src/features/docs/docsService.js';
import { isPublicPath } from '../src/middleware/auth.js';

let PORT = 0; let server: http.Server;
type Layer = { regexp?: RegExp & { fast_slash?: boolean }; route?: { path?: unknown }; name?: string; handle?: { stack?: Layer[] } };
let routerStack: Layer[] = [];
let TENANT = ''; let ORG = '';
const BOT = 'Googlebot/2.1 (+http://www.google.com/bot.html)';
const HUMAN = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36';
const SHELL = '<!doctype html><html><head><title>shell</title></head><body><div id="root"></div></body></html>';
let shellFile = '';
const OTHER_SECRET = 'ZQBLOGOTHERTENANT';

function rawGet(path: string, ua: string): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method: 'GET', path, headers: { 'user-agent': ua } }, (res) => {
      let raw = '';
      res.on('data', (c) => (raw += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: raw, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_PUBLIC_BASE_URL;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { PORT = (server.address() as AddressInfo).port; res(); }); });
  routerStack = ((app as unknown as { _router?: { stack?: Layer[] } })._router?.stack) ?? [];
  const d = getToggleDefault('users'); if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  const base = `http://127.0.0.1:${PORT}`;
  let cookie = '';
  const call = async (path: string, body: unknown): Promise<{ user?: { tenantId?: string }; tenantId?: string; orgId?: string }> => {
    const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
    for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]!; }
    return (await res.json()) as { user?: { tenantId?: string }; tenantId?: string; orgId?: string };
  };
  const login = await call('/host/openwop-app/test/login', { email: `blog0391-${Date.now()}@acme.test` });
  TENANT = login.user?.tenantId ?? login.tenantId ?? '';
  ORG = (await call('/host/openwop-app/orgs', { name: 'Blog Door Co' })).orgId ?? '';
  expect(TENANT).not.toBe('');
  expect(ORG).not.toBe('');
  const publishPost = async (title: string, slug: string, text: string): Promise<void> => {
    const p = await createPage({ tenantId: TENANT, orgId: ORG, title, slug, sections: [{ type: 'richText', data: { text } }], createdBy: 'u1' });
    await updatePage(TENANT, ORG, p.pageId, { kind: 'post' }, 'u1');
    await transitionPage(TENANT, ORG, p.pageId, 'publish', 'u1');
  };
  await publishPost('Why software should think', 'software-should-think', 'Thinking software reads the context of a request.');
  // A published marketing PAGE: `/blog/<its slug>` must not render it.
  const page = await createPage({ tenantId: TENANT, orgId: ORG, title: 'About us', slug: 'about', sections: [{ type: 'richText', data: { text: 'Who we are.' } }], createdBy: 'u1' });
  await transitionPage(TENANT, ORG, page.pageId, 'publish', 'u1');
  // A draft post: not public, so the crawler gets the shell.
  const draft = await createPage({ tenantId: TENANT, orgId: ORG, title: 'Draft thoughts', slug: 'draft-thoughts', sections: [{ type: 'richText', data: { text: 'Not yet.' } }], createdBy: 'u1' });
  await updatePage(TENANT, ORG, draft.pageId, { kind: 'post' }, 'u1');
  // ADR 1185 ISO-10: a second tenant (its own sign-in and org) publishes posts the
  // site-org door must never render: one under a slug only it has, one colliding
  // with the site's own post slug.
  cookie = '';
  const other = await call('/host/openwop-app/test/login', { email: `blog0391-other-${Date.now()}@acme.test` });
  const OTHER_TENANT = other.user?.tenantId ?? other.tenantId ?? '';
  const OTHER_ORG = (await call('/host/openwop-app/orgs', { name: 'Other Tenant Co' })).orgId ?? '';
  expect(OTHER_TENANT).not.toBe(''); expect(OTHER_TENANT).not.toBe(TENANT); expect(OTHER_ORG).not.toBe(ORG);
  for (const slug of ['iso10-other-post', 'software-should-think']) {
    const p = await createPage({ tenantId: OTHER_TENANT, orgId: OTHER_ORG, title: `Other ${OTHER_SECRET}`, slug, sections: [{ type: 'richText', data: { text: OTHER_SECRET } }], createdBy: 'u2' });
    await updatePage(OTHER_TENANT, OTHER_ORG, p.pageId, { kind: 'post' }, 'u2');
    await transitionPage(OTHER_TENANT, OTHER_ORG, p.pageId, 'publish', 'u2');
  }
  shellFile = join(mkdtempSync(join(tmpdir(), 'blog0391-')), 'shell.html');
  writeFileSync(shellFile, SHELL);
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });
afterEach(() => {
  delete process.env.OPENWOP_PUBLIC_SITE_ORG_ID;
  delete process.env.OPENWOP_SPA_SHELL_FILE;
});
const asSite = (): void => { process.env.OPENWOP_PUBLIC_SITE_ORG_ID = ORG; process.env.OPENWOP_SPA_SHELL_FILE = shellFile; };

describe('the /blog and /blog/:slug document doors', () => {
  it('`/blog` is an auth-public path, segment-bounded', () => {
    expect(isPublicPath('/blog')).toBe(true);
    expect(isPublicPath('/blog/any-post')).toBe(true);
    expect(isPublicPath('/blogx')).toBe(false);
  });

  // The public prefix makes every `/blog/…` path anonymous, so only the two doors
  // may live under it. A deeper route added later must move off this prefix.
  it('no route answers deeper than `/blog/:slug`, which the public prefix would expose', () => {
    expect(routerStack.length).toBeGreaterThan(100);
    const probes = ['/blog/x/y', '/blog/x/y/z'];
    const hits: string[] = [];
    let routesSeen = 0;
    const walk = (stack: Layer[]): void => {
      for (const layer of stack) {
        if (layer.route) {
          routesSeen += 1;
          for (const p of probes) if (layer.regexp?.test(p)) hits.push(`${String(layer.route.path)} answers ${p}`);
        } else if (layer.name === 'router' && layer.handle?.stack && layer.regexp?.fast_slash) {
          walk(layer.handle.stack);
        } else if (layer.name === 'router' && layer.handle?.stack && probes.some((p) => layer.regexp?.test(p))) {
          hits.push(`a router mounted at ${String(layer.regexp)} answers under /blog/`);
        }
      }
    };
    walk(routerStack);
    expect(routesSeen).toBeGreaterThan(100);
    expect(hits).toEqual([]);
  });

  it('a crawler gets a published post prerendered, canonical at /blog/<slug>', async () => {
    asSite();
    const r = await rawGet('/blog/software-should-think', BOT);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('text/html');
    expect(r.body).toContain('<title>Why software should think');
    expect(r.body).toMatch(/<link rel="canonical" href="[^"]*\/blog\/software-should-think">/);
    expect(r.body).toContain('Thinking software reads the context of a request.');
    expect(r.body).not.toContain('<div id="root"></div>');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(String(r.headers.vary)).toMatch(/User-Agent/i);
  });

  it('a crawler gets the blog index with the post linked', async () => {
    asSite();
    const r = await rawGet('/blog', BOT);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('text/html');
    expect(r.body).toContain('href="/blog/software-should-think"');
    expect(r.body).not.toContain('draft-thoughts');
    expect(r.body).not.toContain('<div id="root"></div>');
    expect(r.headers['cache-control']).toBe('no-store');
  });

  it('a page that is not a post, a draft post and a missing slug are the shell, never the page', async () => {
    asSite();
    for (const slug of ['about', 'draft-thoughts', 'no-such-post']) {
      const r = await rawGet(`/blog/${slug}`, BOT);
      expect(r.status, slug).toBe(200);
      expect(r.body, slug).toBe(SHELL);
    }
    // The page itself still renders at its own address.
    expect((await rawGet('/p/about', BOT)).body).toContain('Who we are.');
  });

  it('another tenant\'s published posts never render at the site-org door (ADR 1185 ISO-10)', async () => {
    asSite();
    const own = await rawGet('/blog/iso10-other-post', BOT);
    expect(own.status).toBe(200);
    expect(own.body).toBe(SHELL);
    // A slug collision serves the SITE org's post, never the other tenant's.
    const clash = await rawGet('/blog/software-should-think', BOT);
    expect(clash.body).toContain('Thinking software reads the context of a request.');
    expect(clash.body).not.toContain(OTHER_SECRET);
    const index = await rawGet('/blog', BOT);
    expect(index.body).not.toContain(OTHER_SECRET);
    expect(index.body).not.toContain('iso10-other-post');
  });

  it('a browser gets the SPA shell at both doors, uncached', async () => {
    asSite();
    for (const path of ['/blog', '/blog/software-should-think']) {
      const r = await rawGet(path, HUMAN);
      expect(r.status, path).toBe(200);
      expect(r.body, path).toBe(SHELL);
      expect(r.headers['cache-control'], path).toBe('no-cache, no-store, must-revalidate');
    }
  });
});

describe('ADR 0824 D5 — llms.txt for a site with a profile and no docs', () => {
  const HEAD = { title: 'Acme', summary: 'Digital products that think.', body: 'We build and run them for companies.' };

  it('serves the head alone instead of a 404', async () => {
    const out = await llmsTxt(ORG, 'https://acme.example', 'Documentation', HEAD);
    expect(out).toBe('# Acme\n\n> Digital products that think.\n\nWe build and run them for companies.\n');
    expect(out).not.toContain('## Docs');
  });

  it('with no head and no docs it is still an honest 404', async () => {
    await expect(llmsTxt(ORG, 'https://acme.example', 'Documentation', null)).rejects.toMatchObject({ httpStatus: 404 });
  });
});
