/**
 * ADR 1030 — designed pages on a bound custom domain, through the real HTTP
 * boundary (host guard → prerender → `_rt` asset route).
 *
 *   - D4: the page links the designed-pages stylesheet, in `<head>`, and marks
 *     `<body data-owp-site>` ONLY when the workspace's
 *     `custom-domains.designed-pages` toggle is on; off, the page is unchanged.
 *     It is independent of the visitor runtime (no script needed), and a page that
 *     names the stylesheet is `no-cache` (the file belongs to this image).
 *   - D2: the stylesheet is served only when the manifest names it as a listed
 *     file, as `text/css` + nosniff; a manifest without a style links nothing.
 *   - D1: each section's root carries its `data-owp-*` hooks (type, layout,
 *     visual, motion) whether or not the toggle is on.
 *
 * Sabotage-witnessed (2026-11-02; re-measured /grade-tests wave 84, TST-FPA-1):
 * ignoring the toggle reds the off case; gating the sheet on the runtime toggle,
 * putting the link after `<body>`, dropping the site mark, dropping `style` from
 * the no-cache condition, serving an unlisted file, serving css as js or
 * dropping nosniff each red the on case; trusting a manifest style it does not
 * list reds D2; dropping the motion hook or the hook stamping reds D1; marking
 * every prerender `no-cache` reds the off case. The D2 case ends on a positive
 * control (the same host links the sheet once the manifest lists it).
 */
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { addDomain, verifyDomain, invalidateHostCache, __resetCustomDomains } from '../src/host/customDomains.js';
import type { Section } from '../src/features/cms/cmsService.js';
import { pageBodyHtml } from '../src/features/publishing/sectionHtml.js';
import { PAGE_TEMPLATES } from '../src/features/cms/pageTemplates.js';
import { DESIGNED_PAGES_TOGGLE, SITE_RUNTIME_TOGGLE, __resetSiteRuntimeForTests } from '../src/features/publishing/siteRuntime.js';

let BASE: string; let PORT = 0; let server: http.Server; let dir: string;
const ENTRY = 'main-Ab12_c.js';
const STYLE = 'site-Zz9_q.css';
const CSS = '[data-owp-site] h1 { color: var(--ink); }';
const prevDir = process.env.OPENWOP_SITE_RUNTIME_DIR;

function writeManifest(style: 'listed' | 'none' | 'unlisted'): void {
  const m = style === 'listed' ? { entry: ENTRY, style: STYLE, files: [ENTRY, STYLE] }
    : style === 'unlisted' ? { entry: ENTRY, style: 'site-unlisted.css', files: [ENTRY] }
      : { entry: ENTRY, files: [ENTRY] };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(m));
  __resetSiteRuntimeForTests();
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'owp-designed-pages-'));
  writeFileSync(join(dir, ENTRY), 'console.log(1);');
  writeFileSync(join(dir, STYLE), CSS);
  writeFileSync(join(dir, 'site-unlisted.css'), 'body{display:none}');
  process.env.OPENWOP_SITE_RUNTIME_DIR = dir;
  writeManifest('listed');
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
}, 120_000);
afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
  if (prevDir === undefined) delete process.env.OPENWOP_SITE_RUNTIME_DIR; else process.env.OPENWOP_SITE_RUNTIME_DIR = prevDir;
  __resetSiteRuntimeForTests();
  rmSync(dir, { recursive: true, force: true });
});

interface Body { user?: { tenantId?: string }; orgId: string; pageId: string; slug: string; serveToken?: string }
function client() {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Body }> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text === '' ? '{}' : text) as Body };
  };
  return { post: (p: string, b?: unknown) => call('POST', p, b), patch: (p: string, b?: unknown) => call('PATCH', p, b) };
}

interface Raw { status: number; headers: http.IncomingHttpHeaders; body: string }
function raw(path: string, host: string): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method: 'GET', path, headers: { host, 'user-agent': 'Mozilla/5.0' } }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
    });
    req.on('error', reject);
    req.end();
  });
}

const SECTIONS = [
  { type: 'hero', data: { heading: 'Welcome', visual: 'activity', motion: 'rise', activity: { items: [{ actor: 'Ana', action: 'approved' }] } } },
  { type: 'columns', data: { heading: 'Steps', layout: 'timeline', motion: 'stagger', tone: 'inverse', columns: [{ title: 'One', text: 'First.' }] } },
];

let seq = 0;
async function boundSite(host: string, sections: readonly unknown[] = SECTIONS): Promise<{ orgId: string; tenantId: string; user: ReturnType<typeof client> }> {
  const user = client();
  const login = await user.post('/host/openwop-app/test/login', { email: `dp-${Date.now()}-${seq++}@acme.test` });
  expect(login.status).toBe(201);
  const tenantId = login.body.user?.tenantId ?? '';
  const org = await user.post('/host/openwop-app/orgs', { name: 'Designed Co' });
  const orgId = org.body.orgId;
  const base = `/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages`;
  const page = await user.post(base, { title: 'Home', slug: 'home' });
  expect(page.status).toBe(201);
  expect((await user.patch(`${base}/${page.body.pageId}`, { sections })).status).toBe(200);
  expect((await user.post(`${base}/${page.body.pageId}/publish`)).status).toBe(200);
  const added = await addDomain({ tenantId, orgId, createdBy: 'u', hostname: host });
  await verifyDomain(tenantId, orgId, host, async () => [[added.verificationToken]]);
  invalidateHostCache();
  return { orgId, tenantId, user };
}

async function setToggle(id: string, tenantId: string, status: 'on' | 'off'): Promise<void> {
  const d = getToggleDefault(id);
  expect(d, `${id} is registered`).toBeTruthy();
  await saveConfig({ ...d!, tenantOverrides: { [tenantId]: { status } } }, 'test');
}

/** What a path answers, by its size on the wire. */
function rawBytes(path: string, host: string): Promise<{ status: number; bytes: number }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method: 'GET', path, headers: { host, 'user-agent': 'Mozilla/5.0' } }, (res) => {
      let bytes = 0;
      res.on('data', (c: Buffer) => { bytes += c.length; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, bytes }));
    });
    req.on('error', reject);
    req.end();
  });
}

const linkTags = (html: string): string[] => html.match(/<link rel="stylesheet"[^>]*>/g) ?? [];

describe('ADR 1030 — designed pages on a bound custom domain', () => {
  it('turned off: no stylesheet, no site mark, but the section hooks are there (D1, D4)', async () => {
    await __resetCustomDomains();
    const { tenantId } = await boundSite('plain.acme.test');
    await setToggle(DESIGNED_PAGES_TOGGLE, tenantId, 'off');
    const page = await raw('/', 'plain.acme.test');
    expect(page.status).toBe(200);
    expect(linkTags(page.body)).toEqual([]);
    expect(page.body).toContain('<body>');
    // Off, the page keeps the prerender's public cache: `no-cache` belongs only to
    // a page that names the image's stylesheet (or script).
    expect(page.headers['cache-control']).toMatch(/^public, max-age=\d+, stale-while-revalidate=\d+$/);
    expect(page.body).toMatch(/<header data-owp-section="hero" data-owp-visual="activity" data-owp-motion="rise" data-owx-section="sec:[0-9a-f-]{36}">/);
    expect(page.body).toMatch(/<section data-owp-section="columns" data-owp-layout="timeline" data-owp-motion="stagger" data-owp-tone="inverse" data-owx-section="sec:[0-9a-f-]{36}">/);
  });

  it('on: one stylesheet link in <head>, <body data-owp-site>, no-cache, and no script without the runtime toggle', async () => {
    await __resetCustomDomains();
    const { orgId, tenantId } = await boundSite('designed.acme.test');
    await setToggle(DESIGNED_PAGES_TOGGLE, tenantId, 'on');
    await setToggle(SITE_RUNTIME_TOGGLE, tenantId, 'off');
    const page = await raw('/', 'designed.acme.test');
    const href = `/host/openwop-app/public/${encodeURIComponent(orgId)}/_rt/${STYLE}`;
    expect(linkTags(page.body)).toEqual([`<link rel="stylesheet" href="${href}">`]);
    expect(page.body.indexOf(href)).toBeLessThan(page.body.indexOf('</head>'));
    expect(page.body).toContain('<body data-owp-site>');
    expect(page.headers['cache-control']).toBe('no-cache');
    expect(page.body).not.toMatch(/<script type="module"/);

    const css = await raw(href, 'designed.acme.test');
    expect(css.status).toBe(200);
    expect(css.headers['content-type']).toMatch(/^text\/css/);
    expect(css.headers['x-content-type-options']).toBe('nosniff');
    expect(css.body).toBe(CSS);
    expect((await raw(`/host/openwop-app/public/${encodeURIComponent(orgId)}/_rt/site-unlisted.css`, 'designed.acme.test')).status).toBe(404);
  });

  it('a manifest with no stylesheet, or one naming a file it does not list, links nothing (D2)', async () => {
    await __resetCustomDomains();
    const { tenantId } = await boundSite('nostyle.acme.test');
    await setToggle(DESIGNED_PAGES_TOGGLE, tenantId, 'on');
    try {
      for (const style of ['none', 'unlisted'] as const) {
        writeManifest(style);
        const page = await raw('/', 'nostyle.acme.test');
        expect(linkTags(page.body), style).toEqual([]);
        expect(page.body, style).toContain('<body>');
      }
      // Positive control: the same bound host, toggle and page DO link the sheet
      // once the manifest lists it, so the absences above are the manifest's doing.
      writeManifest('listed');
      const control = await raw('/', 'nostyle.acme.test');
      expect(linkTags(control.body)).toHaveLength(1);
      expect(control.body).toContain('<body data-owp-site>');
    } finally {
      writeManifest('listed');
    }
  });
});

/** ADR 1377 item 7 — what a phone has to fetch before a customer page is drawn, gzipped: the
 *  page itself and the site stylesheet. The script is a deferred module with its own ceiling
 *  in `vite.site-runtime.config.ts`. Each limit is about a tenth over what it measured on
 *  2026-12-25. A page that outgrows it is slower for every visitor: make it lighter, or raise
 *  the number in the same change and say why. */
const SHEET_BUDGET: Record<string, SheetLimit> = { every: { files: ['site.css'], limit: 5_800 } };
/** The stylesheet files (in `frontend/react/src/site-runtime/`) a page of one design waits for, and
 *  what they may weigh together. A design with files of its own gets a row of its own. */
interface SheetLimit { files: readonly string[]; limit: number }
const PAGE_BUDGET: Record<string, number> = {
  'lead-magnet': 1_500, 'demo-request': 1_560, consultation: 1_460, 'local-quote': 1_540,
  'product-launch': 1_560, 'free-trial': 1_560, 'webinar-signup': 1_460, waitlist: 1_380,
};
/** One of every section in every layout, as one page. */
const EVERY_SECTION_BUDGET = 3_900;

/** What a developer reads when something outgrew its limit; '' when it did not. */
function tooHeavy(what: string, bytes: number, limit: number, limitName: string, lookIn: string): string {
  if (bytes <= limit) return '';
  return `${what} is too heavy: ${bytes} bytes gzipped, ${bytes - limit} over its limit of ${limit}. Every visitor downloads this before the page is drawn. `
    + `Look at what this change added in ${lookIn} and make it lighter. If the weight is worth it, raise ${limitName} in test/adr1030-designed-pages.test.ts in the same change and say why.`;
}

/** Every design's stylesheets against that design's own limit. */
const heavySheets = (designs: Record<string, SheetLimit>, read: (file: string) => Buffer): string[] => Object.entries(designs).flatMap(([design, { files, limit }]) =>
  tooHeavy(`The stylesheet of the page design "${design}"`, files.reduce((n, f) => n + gzipSync(read(f)).length, 0), limit, `SHEET_BUDGET['${design}'].limit`, files.map((f) => `frontend/react/src/site-runtime/${f}`).join(' and ')) || []);

/** The pictures, films and fonts of the same site a phone fetches for this page: those the markup
 *  names, the largest of a set (a sharp screen takes it), and those its stylesheet names. One
 *  written into the page itself (`data:`) is already in the page's own weight. */
function loads(html: string, css: string): string[] {
  const attr = (tag: string, name: string): string | undefined => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1]?.replace(/&amp;/g, '&');
  const largest = (set: string): string | undefined => set.split(/,\s+/).map((c) => c.trim().split(/\s+/)).sort((a, b) => parseFloat(b[1] ?? '1') - parseFloat(a[1] ?? '1'))[0]?.[0];
  const out: (string | undefined)[] = [];
  for (const [tag] of html.matchAll(/<(?:img|source|video|link)\b[^>]*>/g)) {
    if (tag.startsWith('<link')) { if (/rel="preload"/.test(tag) && /as="(?:image|font)"/.test(tag)) out.push(attr(tag, 'href')); continue; }
    const set = attr(tag, 'srcset');
    out.push(set ? largest(set) : attr(tag, 'src'), attr(tag, 'poster'));
  }
  for (const [, , url] of `${html} ${css}`.matchAll(/url\((["']|&quot;)?([^"')&]+)/g)) out.push(url);
  // A picture from the library has a full address, and the app's own host serves it.
  const own = out.map((u) => u?.replace(/^https?:\/\/[^/]+(?=\/host\/openwop-app\/assets\/)/, ''));
  return [...new Set(own.filter((u): u is string => !!u && !/^(?:data:|#|(?:https?:)?\/\/)/.test(u)))];
}

describe('ADR 1377 item 7 — the weight of a customer page', () => {
  const readSheet = (file: string): Buffer => readFileSync(new URL(`../../../frontend/react/src/site-runtime/${file}`, import.meta.url));
  const sheet = Buffer.concat([...new Set(Object.values(SHEET_BUDGET).flatMap((d) => d.files))].map(readSheet));
  /** The page, and every picture and font it loads from the same site, as they are downloaded. */
  const weigh = async (html: string, host: string): Promise<number> => {
    let bytes = gzipSync(html).length;
    for (const url of loads(html, sheet.toString('utf8'))) {
      const got = await rawBytes(url, url.startsWith('/host/') ? `127.0.0.1:${PORT}` : host);
      expect(got.status, `the page loads ${url}`).toBe(200);
      bytes += got.bytes;
    }
    return bytes;
  };

  it('the stylesheet every page waits for stays inside its budget', () => {
    const over = heavySheets(SHEET_BUDGET, readSheet);
    expect(over, over.join('\n')).toEqual([]);
  });

  // Sabotage: hold every design to the first one's limit → red.
  it('each page design is held to its own limit, over all the files it waits for', () => {
    const css: Record<string, string> = { 'a.css': '.a{color:red}', 'b.css': '.b{margin:1px;padding:2px;gap:3px}' };
    const read = (f: string): Buffer => Buffer.from(css[f]!);
    const [a, b] = ['a.css', 'b.css'].map((f) => gzipSync(read(f)).length) as [number, number];
    expect(heavySheets({ first: { files: ['a.css'], limit: a }, second: { files: ['a.css', 'b.css'], limit: a + b } }, read)).toEqual([]);
    const over = heavySheets({ first: { files: ['a.css'], limit: a }, second: { files: ['a.css', 'b.css'], limit: a + b - 1 } }, read);
    expect(over).toHaveLength(1);
    for (const part of ['page design "second"', '1 over', "SHEET_BUDGET['second'].limit", 'a.css and frontend/react/src/site-runtime/b.css']) expect(over[0]).toContain(part);
  });

  it('every section and layout together stays inside its budget', () => {
    const cases = JSON.parse(readFileSync(new URL('./fixtures/site-section-parity.json', import.meta.url), 'utf8')) as { section: Section }[];
    expect(cases.length).toBeGreaterThan(40);
    const bytes = gzipSync(pageBodyHtml(cases.map((c) => c.section), { assetBase: '' }) ?? '').length;
    const said = tooHeavy('A page with one of every section', bytes, EVERY_SECTION_BUDGET, 'EVERY_SECTION_BUDGET', 'src/features/publishing/sectionHtml.ts');
    expect(said, said).toBe('');
  });

  it('every starting page stays inside its budget, waits for one file only, and loads nothing from another site', async () => {
    const over: string[] = [];
    for (const [i, template] of PAGE_TEMPLATES.entries()) {
      await __resetCustomDomains();
      const host = `weight-${i}.acme.test`;
      // The placeholders stop a page going live, so they lose their marker and keep their words.
      const { tenantId } = await boundSite(host, JSON.parse(JSON.stringify(template.sections).replaceAll('[TODO: ', '').replaceAll(']"', '"')) as unknown[]);
      await saveConfig({ ...getToggleDefault(DESIGNED_PAGES_TOGGLE)!, tenantOverrides: { [tenantId]: { status: 'on' } } }, 'test');
      await saveConfig({ ...getToggleDefault(SITE_RUNTIME_TOGGLE)!, tenantOverrides: { [tenantId]: { status: 'on' } } }, 'test');
      const page = await raw('/', host);
      expect(page.status, template.templateId).toBe(200);
      const limit = PAGE_BUDGET[template.templateId];
      expect(limit, `The starting page "${template.templateId}" has no weight limit yet: add it to PAGE_BUDGET, about a tenth over its ${gzipSync(page.body).length} bytes gzipped.`).toBeDefined();
      const said = tooHeavy(`The starting page "${template.templateId}"`, await weigh(page.body, host), limit!, `PAGE_BUDGET['${template.templateId}']`, 'its template and pictures, src/features/publishing/sectionHtml.ts or the page head (prerenderService.ts)');
      if (said) over.push(said);
      // One stylesheet, and every script deferred: nothing else holds the page back.
      expect(linkTags(page.body), template.templateId).toHaveLength(1);
      const scripts = (page.body.match(/<script\b[^>]*>/g) ?? []).filter((x) => !x.includes('application/ld+json'));
      expect(scripts, template.templateId).toHaveLength(1);
      expect(scripts[0], template.templateId).toContain('type="module"');
      const fetched = [...page.body.matchAll(/<(?:script|img|iframe|source|video)\b[^>]*?\ssrc="([^"]+)"|<link\b[^>]*rel="(?:stylesheet|preload|preconnect)"[^>]*?\shref="([^"]+)"/g)].map((m) => m[1] ?? m[2]!);
      expect(fetched.filter((u) => /^(?:https?:)?\/\//.test(u)), template.templateId).toEqual([]);
    }
    expect(over, over.join('\n')).toEqual([]);
  });

  // Sabotage: weigh the page's markup alone → red.
  it('a picture counts, at the size a phone downloads', async () => {
    await __resetCustomDomains();
    const host = 'picture-weight.acme.test';
    const { orgId, user } = await boundSite(host);
    const png = Buffer.alloc(40_000);
    Buffer.from('89504e470d0a1a0a0000000d4948445200000780000004380806', 'hex').copy(png);
    const asset = await user.post(`/host/openwop-app/media/orgs/${encodeURIComponent(orgId)}/assets`, { name: 'wide.png', contentType: 'image/png', contentBase64: png.toString('base64') });
    expect(asset.status).toBe(201);
    const pages = `/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages`;
    const page = await user.post(pages, { title: 'Photos', slug: 'photos', sections: [{ type: 'image', data: { token: asset.body.serveToken, alt: 'Wide' } }] });
    expect((await user.post(`${pages}/${page.body.pageId}/publish`)).status).toBe(200);
    const html = (await raw('/p/photos', host)).body;
    expect(html).toContain(asset.body.serveToken!);
    expect(await weigh(html, host)).toBe(gzipSync(html).length + 40_000);
    expect(loads('<link rel="preload" as="font" href="/f.woff2"><img src="/a.png" srcset="/a.png?w=480 480w, /a.png 2000w"><img src="data:image/svg+xml,x"><video src="/v.mp4" poster="/v.jpg"></video><p style="background:url(&quot;/b.png&quot;)">', '@font-face{src:url("/g.woff2")} .x{background:url(data:x)}'))
      .toEqual(['/f.woff2', '/a.png', '/v.mp4', '/v.jpg', '/b.png', '/g.woff2']);
  });

  it('says which page is too heavy, by how much, and what to do', () => {
    expect(tooHeavy('The starting page "waitlist"', 1_380, 1_380, 'x', 'y')).toBe('');
    const said = tooHeavy('The starting page "waitlist"', 1_500, 1_380, "PAGE_BUDGET['waitlist']", 'its template');
    for (const part of ['"waitlist"', '1500 bytes', '120 over', 'limit of 1380', 'make it lighter', "raise PAGE_BUDGET['waitlist']"]) expect(said).toContain(part);
  });
});
