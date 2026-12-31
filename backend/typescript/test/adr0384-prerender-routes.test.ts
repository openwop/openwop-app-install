/**
 * ADR 0384 Phases 2–4 — crawler-prerender route gates:
 *  - the custom-domain prerender route serves full HTML (head + JSON-LD +
 *    semantic body) to ALL clients; kill-switch reverts it to 404;
 *  - published-only: a draft slug is a uniform 404; unknown org is 404;
 *  - platform-origin document paths UA-branch (bot → prerender, human → shell/
 *    404 without a configured shell) and ALWAYS carry `Vary: User-Agent`;
 *  - no-cloaking: the prerendered body's visible text ⊆ the projected section
 *    text (the same page the SPA renders);
 *  - custom-domain documents: `/` + `/p/:slug` on a bound host rewrite to the
 *    org's prerender (bots AND humans), cross-org API paths still 404.
 *
 * TST-BQR-6. Red when: the kill-switch is ignored; a draft page is served;
 * the platform door drops `Vary: User-Agent`, answers bots `public`-cacheable,
 * or serves the prerender to a human UA; the body carries text the projection
 * lacks (cloaking); og:site_name stops coming from the org record; the
 * bound-host `/p/:slug` rewrite is removed; a bound host reaches ANOTHER org's
 * public page. Honest ceiling: "no site org ⇒ no guessing" can only show a
 * 404 with no page content — a guess at an org id that has no published `home`
 * is indistinguishable from not guessing.
 */
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { __resetAiCrawlersForTests, AI_CRAWLERS, flushAiCrawlerHits } from '../src/host/traffic/aiCrawlers.js';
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
afterEach(() => {
  delete process.env.OPENWOP_SEO_PRERENDER_DISABLED;
  delete process.env.OPENWOP_PUBLIC_SITE_ORG_ID;
  delete process.env.OPENWOP_SPA_SHELL_FILE;
});

interface Res<T> { status: number; body: T }
interface OrgBody { orgId: string }
interface PageBody { pageId: string; slug: string }
function client() {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
  };
  return { post: <T>(p: string, b?: unknown) => call<T>('POST', p, b), get: <T>(p: string) => call<T>('GET', p) };
}

/** Raw GET with arbitrary Host / User-Agent headers, returning raw text. */
function rawGet(path: string, headers: Record<string, string>): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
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

const HEADING = 'Prerender Test Heading';
const SUBTEXT = 'A rich paragraph for crawlers.';

/** An org with one PUBLISHED page (slug returned) + one DRAFT page. */
async function siteOrg(owner = client()): Promise<{ orgId: string; slug: string; draftSlug: string }> {
  await owner.post('/host/openwop-app/test/login', { email: `pre-${Date.now()}-${n++}@acme.test` });
  const org = await owner.post<OrgBody>('/host/openwop-app/orgs', { name: 'Prerender Co' });
  const orgId = org.body.orgId;
  const page = await owner.post<PageBody>(cms(orgId, '/pages'), {
    title: 'Prerender Page',
    sections: [
      { type: 'hero', data: { heading: HEADING, subheading: 'Sub with **bold**' } },
      { type: 'richText', data: { heading: 'Body', text: SUBTEXT } },
    ],
  });
  expect(page.status, JSON.stringify(page.body)).toBe(201);
  const pageId = page.body.pageId;
  const slug = page.body.slug;
  expect((await owner.post(cms(orgId, `/pages/${pageId}/publish`))).status).toBe(200);
  const draft = await owner.post<PageBody>(cms(orgId, '/pages'), { title: 'Draft Page', sections: [{ type: 'hero', data: { heading: 'Draft heading' } }] });
  return { orgId, slug, draftSlug: draft.body.slug };
}

const prerenderPath = (orgId: string, slug: string): string =>
  `/host/openwop-app/public/${encodeURIComponent(orgId)}/prerender/${encodeURIComponent(slug)}`;

describe('ADR 0384 — prerender route (custom-domain door)', () => {
  it('serves a full HTML document: head from the projection, JSON-LD, semantic body', async () => {
    const { orgId, slug } = await siteOrg();
    const res = await rawGet(prerenderPath(orgId, slug), {});
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['cache-control']).toContain('public');
    expect(res.body).toContain('<!doctype html>');
    expect(res.body).toContain('<title>Prerender Page</title>');
    expect(res.body).toContain('<link rel="canonical"');
    expect(res.body).toContain('og:title');
    expect(res.body).toContain('application/ld+json');
    expect(res.body).toContain(`<h1>${HEADING}</h1>`);
    // og:site_name honestly from the org record (never invented)
    expect(res.body).toContain('Prerender Co');
  });

  // ADR 1279 (BEH-09) — the visitor runtime on a custom domain reads the version these
  // sections are from the head, the same number the page JSON gives the SPA.
  it('names the page version it rendered, the same one the page JSON names', async () => {
    const { orgId, slug } = await siteOrg();
    const json = JSON.parse((await rawGet(`/host/openwop-app/public/${encodeURIComponent(orgId)}/pages/${encodeURIComponent(slug)}`, {})).body) as { layoutVersion?: number };
    expect(json.layoutVersion).toBeGreaterThan(0);
    const res = await rawGet(prerenderPath(orgId, slug), {});
    expect(res.body).toContain(`<meta name="owp-layout-version" content="${json.layoutVersion}">`);
    expect(res.body.match(/owp-layout-version/g)).toHaveLength(1);
  });

  it('no-cloaking: every visible body text is present in the projected page JSON', async () => {
    const { orgId, slug } = await siteOrg();
    const [html, json] = await Promise.all([
      rawGet(prerenderPath(orgId, slug), {}),
      rawGet(`/host/openwop-app/public/${encodeURIComponent(orgId)}/pages/${encodeURIComponent(slug)}`, {}),
    ]);
    const body = /<body>([\s\S]*)<\/body>/.exec(html.body)?.[1] ?? '';
    const texts = body.replace(/<[^>]+>/g, '\n').split('\n').map((s) => s.trim()).filter((s) => s.length > 3);
    expect(texts.length).toBeGreaterThan(0);
    const projected = JSON.stringify(JSON.parse(json.body));
    for (const t of texts) {
      expect(projected, `prerendered text "${t}" must come from the projection`).toContain(t.replace(/&amp;/g, '&'));
    }
  });

  // ADR 1351 (PAG-10) — dynamic text renders its default in one cacheable document;
  // the visitor runtime fills the span from the visitor's own link.
  it('dynamic text: text tokens become fillable spans, attribute and title tokens their default, and the link is never reflected', async () => {
    const owner = client();
    await owner.post('/host/openwop-app/test/login', { email: `pre-dt-${Date.now()}-${n++}@acme.test` });
    const orgId = (await owner.post<OrgBody>('/host/openwop-app/orgs', { name: 'Dynamic Co' })).body.orgId;
    const page = await owner.post<PageBody>(cms(orgId, '/pages'), {
      title: '{{utm_term|Shoes}} sale',
      sections: [
        { type: 'hero', data: { heading: '{{utm_term|Running shoes}} for every run', subheading: 'From {{utm_source|our store}} & more' } },
        { type: 'richText', data: { heading: 'Body', text: 'Bad {{utm_term}} and {{name|x}} stay as written.' } },
      ],
    });
    expect(page.status, JSON.stringify(page.body)).toBe(201);
    expect((await owner.post(cms(orgId, `/pages/${page.body.pageId}/publish`))).status).toBe(200);
    const res = await rawGet(`${prerenderPath(orgId, page.body.slug)}?utm_term=%3Cscript%3Ex%3C%2Fscript%3E&utm_source=Evil`, {});
    expect(res.status).toBe(200);
    expect(res.body).toContain('<h1><span data-owp-dt="utm_term">Running shoes</span> for every run</h1>');
    expect(res.body).toContain('<span data-owp-dt="utm_source">our store</span> &amp; more');
    expect(res.body).toContain('<title>Shoes sale</title>');
    expect(res.body).toMatch(/<meta property="og:title" content="Shoes sale">/);
    expect(res.body).not.toMatch(/\{\{utm_\w+\|/);
    expect(res.body).toContain('Bad {{utm_term}} and {{name|x}} stay as written.');
    expect(res.body).not.toContain('Evil');
    expect(res.body).not.toContain('<script>x');
    // The platform door (a crawler on the app's own origin) renders the defaults too.
    process.env.OPENWOP_PUBLIC_SITE_ORG_ID = orgId;
    const bot = await rawGet(`/p/${encodeURIComponent(page.body.slug)}?utm_term=Evil`, { 'user-agent': 'Mozilla/5.0 (compatible; ClaudeBot/1.0)' });
    expect(bot.status).toBe(200);
    expect(bot.body).toContain('<span data-owp-dt="utm_term">Running shoes</span> for every run');
    expect(bot.body).not.toMatch(/\{\{utm_\w+\|/);
    expect(bot.body).not.toContain('Evil');
    // Security review F2/F4: a default never changes where a link goes (the link was
    // checked with the token in it), and a page that documents a token shows it.
    const { renderDynamicText } = await import('../src/features/publishing/dynamicText.js');
    expect(renderDynamicText('<a href="/{{utm_term|/evil.com}}" title="{{utm_term|Shoes}}">Buy</a>'))
      .toBe('<a href="/{{utm_term|/evil.com}}" title="Shoes">Buy</a>');
    expect(renderDynamicText('<img src=x{{utm_term|y}} alt={{utm_term|Pic}}><meta http-equiv="refresh" content="0;url=/{{utm_term|/x}}">'))
      .toBe('<img src=x{{utm_term|y}} alt=Pic><meta http-equiv="refresh" content="0;url=/{{utm_term|/x}}">');
    expect(renderDynamicText('<pre>{{utm_term|X}}</pre><code>{{utm_term|Y}}</code><p>{{utm_term|Z}}</p>'))
      .toBe('<pre>{{utm_term|X}}</pre><code>{{utm_term|Y}}</code><p><span data-owp-dt="utm_term">Z</span></p>');
    // One grammar: the server's token pattern is the editor's and the runtime's.
    const { DYNAMIC_TOKEN_SOURCE } = await import('../src/features/publishing/dynamicText.js');
    const fe = readFileSync(resolve(__dirname, '../../../frontend/react/src/features/cms/dynamicText.ts'), 'utf8');
    expect(fe).toContain(`export const DYNAMIC_TOKEN_SOURCE = String.raw\`${DYNAMIC_TOKEN_SOURCE}\`;`);
  });

  it('published-only + uniform 404: draft slug and unknown org both 404', async () => {
    const { orgId, draftSlug } = await siteOrg();
    expect((await rawGet(prerenderPath(orgId, draftSlug), {})).status).toBe(404);
    expect((await rawGet(prerenderPath('org-does-not-exist', 'home'), {})).status).toBe(404);
  });

  it('kill-switch reverts the route to 404', async () => {
    const { orgId, slug } = await siteOrg();
    process.env.OPENWOP_SEO_PRERENDER_DISABLED = 'true';
    expect((await rawGet(prerenderPath(orgId, slug), {})).status).toBe(404);
  });
});

describe('ADR 0384 — platform-origin document paths', () => {
  it('bot UA gets the prerendered page; Vary includes User-Agent', async () => {
    const { orgId, slug } = await siteOrg();
    process.env.OPENWOP_PUBLIC_SITE_ORG_ID = orgId;
    const res = await rawGet(`/p/${encodeURIComponent(slug)}`, { 'user-agent': 'Mozilla/5.0 (compatible; ClaudeBot/1.0)' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(String(res.headers.vary)).toContain('User-Agent');
    // no-store on the PLATFORM door: the Hosting CDN strips Vary, so a
    // public-cached UA-branched response would cross audiences (cache poisoning).
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toContain(`<h1>${HEADING}</h1>`);
  });

  it('human UA without a configured shell: honest 404, still Vary: User-Agent', async () => {
    const { orgId, slug } = await siteOrg();
    process.env.OPENWOP_PUBLIC_SITE_ORG_ID = orgId;
    const res = await rawGet(`/p/${encodeURIComponent(slug)}`, { 'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605.1' });
    expect(res.status).toBe(404);
    expect(String(res.headers.vary)).toContain('User-Agent');
  });

  it('bot UA with no site org configured falls to the human path (no guessing)', async () => {
    await siteOrg(); // a published page exists somewhere; it must not be served
    const res = await rawGet('/', { 'user-agent': 'Slackbot-LinkExpanding 1.0' });
    expect(res.status).toBe(404);
    expect(res.body).not.toContain(HEADING);
    expect(String(res.headers.vary)).toContain('User-Agent');
  });
});

// ADR 1377 item 19. Sabotage: drop the count from either branch of the door; count the shell.
describe('ADR 1377 — AI crawlers are counted on the app\'s own address too', () => {
  it('every named crawler gets the page and is counted; a missing page, the app shell and a person are not', async () => {
    __resetAiCrawlersForTests(async () => { throw new Error('down'); });
    process.env.OPENWOP_SPA_SHELL_FILE = resolve(__dirname, '../package.json'); // any readable file: this is not a page
    try {
      const owner = client();
      const { orgId, slug, draftSlug } = await siteOrg(owner);
      const post = await owner.post<PageBody>(cms(orgId, '/pages'), { title: 'First post', kind: 'post', sections: [{ type: 'richText', data: { heading: 'Hello', text: 'Words.' } }] });
      expect((await owner.post(cms(orgId, `/pages/${post.body.pageId}/publish`))).status).toBe(200);
      process.env.OPENWOP_PUBLIC_SITE_ORG_ID = orgId;
      const path = `/p/${encodeURIComponent(slug)}`;
      for (const c of AI_CRAWLERS) {
        const res = await rawGet(`${path}?token=secret`, { 'user-agent': `Mozilla/5.0 (compatible; ${c.name}/1.0)` });
        expect(res.body, c.name).toContain(`<h1>${HEADING}</h1>`);
      }
      const GPT = { 'user-agent': 'GPTBot/1.0' };
      expect((await rawGet('/blog', GPT)).body).toContain('First post');
      expect((await rawGet(`/blog/${encodeURIComponent(post.body.slug)}`, GPT)).status).toBe(200);
      expect((await rawGet(`/p/${encodeURIComponent(draftSlug)}`, GPT)).status).toBe(404);
      await rawGet(`/blog/${encodeURIComponent(slug)}`, GPT); // not a post: the shell
      await rawGet('/pricing', GPT); // no such page: the shell
      await rawGet(path, { 'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605.1' });
      await rawGet(path, { 'user-agent': 'Googlebot/2.1' });
      await flushAiCrawlerHits();
      const { body } = await owner.get<{ crawlers: Array<{ path: string; crawler: string; hits: number; confirmed: number }>; crawlerTotal: number }>(`/host/openwop-app/analytics/orgs/${encodeURIComponent(orgId)}/ai-visits?days=7`);
      expect(body.crawlers.filter((c) => c.path === path).map((c) => c.crawler).sort()).toEqual(AI_CRAWLERS.map((c) => c.name).sort());
      expect(body.crawlers.filter((c) => c.path !== path).map((c) => [c.path, c.crawler, c.hits]).sort()).toEqual([['/blog', 'GPTBot', 1], [`/blog/${post.body.slug}`, 'GPTBot', 1]]);
      expect(body.crawlers.every((c) => c.confirmed === 0)).toBe(true);
      expect(body.crawlerTotal).toBe(AI_CRAWLERS.length + 2);
    } finally { __resetAiCrawlersForTests(); }
  });
});

describe('ADR 0384 — custom-domain document rewrite', () => {
  it('`/` and `/p/:slug` on a bound host serve the org prerender to bots AND humans; cross-org API still 404', async () => {
    const { orgId, slug } = await siteOrg();
    await __resetCustomDomains();
    const host = `docs-${n}.example.com`;
    const d = await addDomain({ tenantId: 't-any', orgId, createdBy: 'u', hostname: host });
    await verifyDomain('t-any', orgId, host, async () => [[d.verificationToken]]);
    invalidateHostCache();

    const asHuman = await rawGet(`/p/${encodeURIComponent(slug)}`, { host, 'user-agent': 'Mozilla/5.0 Safari' });
    expect(asHuman.status).toBe(200);
    expect(asHuman.body).toContain(`<h1>${HEADING}</h1>`);
    const asBot = await rawGet(`/p/${encodeURIComponent(slug)}`, { host, 'user-agent': 'GPTBot/1.0' });
    expect(asBot.status).toBe(200);
    expect(asBot.body).toContain(`<h1>${HEADING}</h1>`);

    // `/` maps to the published `home` slug — this org has none → uniform 404.
    expect((await rawGet('/', { host, 'user-agent': 'GPTBot/1.0' })).status).toBe(404);
    // The org-pinning invariant is untouched for API paths: a REAL second org's
    // published page is 404 through this org's bound host…
    const other = await siteOrg();
    const otherPage = `/host/openwop-app/public/${encodeURIComponent(other.orgId)}/pages/${encodeURIComponent(other.slug)}`;
    expect((await rawGet(otherPage, { host })).status).toBe(404);
    // …while the same path on the platform origin serves it (positive control).
    expect((await rawGet(otherPage, {})).status).toBe(200);
  });
});
