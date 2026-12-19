/**
 * ADR 0951 P1 — the server half of the heat-map path, on the page and the visit in
 * the shared fixture (`frontend/react/src/features/site/__tests__/heatFixture.ts`).
 * The browser half proves both renderers' markup posts exactly `HEAT_EVENTS`; this
 * half publishes that page through the real CMS routes and checks that the server
 * renderer emits exactly `HEAT_SERVER_HTML`, and that posting `HEAT_EVENTS` reads back
 * as `HEAT_VIEW`: every click on the map, sections measured, and their names.
 *
 * Sabotage (each should red a named case): store only the element id of a click; drop
 * the attribute, or stamp the index instead of the stored id; narrow one copy of the
 * id alphabet; unregister the section-name resolver; skip the version history.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { getSetCookies } from './headerCookies.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { SECTION_ANCHOR_RE, sectionAnchorId } from '../src/host/sectionAnchor.js';
import { getPublishedBySlug, type Section } from '../src/features/cms/cmsService.js';
import { pageBodyHtml } from '../src/features/publishing/sectionHtml.js';
import { __listHeatRowsForTests, __resetHeatStoreForTests, readHeatmap, recordHeat, MIN_MAP_VIEWS } from '../src/features/analytics/heatStore.js';
import { __resetOrgBeaconBudgetForTests } from '../src/features/analytics/routes.js';
import { SECTION_ANCHOR_RE as SPA_RE, sectionAnchorId as spaSectionAnchorId } from '../../../frontend/react/src/lib/sectionAnchorId.js';
import { HEAT_EVENTS, HEAT_PAGE, HEAT_SECTIONS, HEAT_SECTION_IDS, HEAT_SERVER_HTML, HEAT_VIEW } from '../../../frontend/react/src/features/site/__tests__/heatFixture.js';

const OPTS = { assetBase: 'https://app.example.test' };
const HEAT = '/host/openwop-app/analytics/orgs';
let BASE: string;
let server: http.Server;
const setToggle = async (id: string, status: 'on' | 'off'): Promise<void> => {
  const d = getToggleDefault(id);
  if (!d) throw new Error(`no toggle default for ${id}`);
  await saveConfig({ ...d, status }, 'test');
};

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  await setToggle('analytics', 'on');
  await setToggle('analytics.heatmaps', 'on');
}, 120_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });
afterEach(async () => { await __resetHeatStoreForTests(); __resetOrgBeaconBudgetForTests(); });

interface Body { user?: { tenantId?: string }; orgId: string; pageId: string; sections?: unknown }
function client() {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: Body }> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text === '' ? '{}' : text) as Body };
  };
  return {
    get: (p: string) => call('GET', p), post: (p: string, b?: unknown, h?: Record<string, string>) => call('POST', p, b, h), patch: (p: string, b?: unknown) => call('PATCH', p, b),
  };
}

const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
/** The one-visit fixture view after `n` identical visits: every count is `n` times
 *  larger, every share and average is the same. */
type FoldOf = { avg: number; views: number; past: number };
/** BEH-02 — `n` visits report `n` first screens. The average is a sum of fractions
 *  divided back, so it is compared closely, not bit for bit. */
const scaleFold = (f: FoldOf, n: number): FoldOf => ({ avg: expect.closeTo(f.avg, 10), views: f.views * n, past: f.past });
function times<V extends { views: number; totalClicks: number; clicks: Array<{ cell: string; count: number }>; attention: Array<{ section: string; avgMs: number; views: number }>; fold: FoldOf; foldByDevice: Array<FoldOf & { device: string }> }>(view: V, n: number): V {
  return { ...view, views: view.views * n, totalClicks: view.totalClicks * n, clicks: view.clicks.map((c) => ({ ...c, count: c.count * n })), attention: view.attention.map((a) => ({ ...a, views: a.views * n })), fold: scaleFold(view.fold, n), foldByDevice: view.foldByDevice.map((d) => ({ ...d, ...scaleFold(d, n) })) };
}

async function postVisit(orgId: string, page: string): Promise<void> {
  const r = await client().post(`/host/openwop-app/public-analytics/${orgId}/heat`, { sessionKey: 'vk-1', page, device: 'desktop', events: HEAT_EVENTS }, { 'user-agent': BROWSER_UA });
  expect(r.status).toBe(204);
}

let seq = 0;
/** An org whose fixture page was saved and published through the CMS routes. */
async function publishedPage() {
  const owner = client();
  const login = await owner.post('/host/openwop-app/test/login', { email: `heat-markup-${Date.now()}-${seq++}@acme.test` });
  expect(login.status).toBe(201);
  const tenantId = login.body.user?.tenantId ?? '';
  const { orgId } = (await owner.post('/host/openwop-app/orgs', { name: 'Acme' })).body;
  const pages = `/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages`;
  const page = await owner.post(pages, { title: 'Spring', slug: HEAT_PAGE });
  expect(page.status).toBe(201);
  // With the approval gate off, saving a published page changes the live page.
  const save = async (sections: readonly unknown[]): Promise<void> => {
    expect((await owner.patch(`${pages}/${page.body.pageId}`, { sections })).status).toBe(200);
  };
  await save(HEAT_SECTIONS);
  expect((await owner.post(`${pages}/${page.body.pageId}/publish`)).status).toBe(200);
  // BEH-18 — a map is held back under MIN_MAP_VIEWS page views, so "a visit" here is
  // that many identical visits: the smallest map the route will draw.
  const visit = async (pageKey = HEAT_PAGE): Promise<void> => { for (let n = 0; n < MIN_MAP_VIEWS; n += 1) await postVisit(orgId, pageKey); };
  const heatmap = (pageKey = HEAT_PAGE) => owner.get(`${HEAT}/${orgId}/heatmap?page=${encodeURIComponent(pageKey)}`);
  return { tenantId, orgId, save, visit, heatmap };
}

describe('ADR 0951 P1 — the server renderer stamps the stored section id', () => {
  it('a published page renders exactly the markup the browser half captures from', async () => {
    const { tenantId, orgId } = await publishedPage();
    const live = await getPublishedBySlug(tenantId, orgId, HEAT_PAGE);
    expect(live!.page.sections.map((s) => s.sectionId)).toEqual(HEAT_SECTIONS.map((s) => s.sectionId));
    expect(pageBodyHtml(live!.page.sections, OPTS)).toBe(HEAT_SERVER_HTML);
  });

  it('the id follows its section when the page is reordered, and an unsafe one is left off', () => {
    const html = pageBodyHtml([...HEAT_SECTIONS].reverse(), OPTS)!;
    expect([...html.matchAll(/data-owx-section="([^"]*)"/g)].map((m) => m[1])).toEqual(HEAT_SECTIONS.map((s) => s.sectionId).reverse());
    const bad: Section = { sectionId: 'sec:"><script>', type: 'cta', data: { heading: 'Act', label: 'Go', url: '/p/next' } };
    expect(pageBodyHtml([bad], OPTS)).not.toContain('data-owx-section');
  });

  it('both renderers accept the same ids', () => {
    expect(SECTION_ANCHOR_RE.source).toBe(SPA_RE.source);
    expect(SECTION_ANCHOR_RE.flags).toBe(SPA_RE.flags);
    for (const id of [HEAT_SECTION_IDS.hero, HEAT_SECTION_IDS.intro, 'sec:a b', '', 7, undefined]) expect(spaSectionAnchorId(id)).toBe(sectionAnchorId(id));
  });
});

describe('ADR 0951 P1 — a captured visit ends up on the map', () => {
  it.each([HEAT_PAGE, `/${HEAT_PAGE}`])('page key %s: every click is a square, sections have time, and ids have names', async (pageKey) => {
    const { visit, heatmap } = await publishedPage();
    await visit(pageKey);
    const r = await heatmap(pageKey);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ...times(HEAT_VIEW, MIN_MAP_VIEWS), pageKey, minViews: MIN_MAP_VIEWS, sufficient: true });
  });

  it('a section removed since still has its name, without a place on the page', async () => {
    const { save, visit, heatmap } = await publishedPage();
    await visit();
    await save(HEAT_SECTIONS.slice(0, 2));
    expect((await heatmap()).body.sections).toContainEqual({ id: HEAT_SECTION_IDS.faq, type: 'faq', heading: 'Common questions' });
  });

  // Campaign Studio BEH-03 — a section nobody clicked or spent time on has no heat
  // row, so the map can only call it unmeasured if it is told the section exists.
  // Sabotage: returning only the asked-for ids (`take(s, i + 1)`) reds this.
  it('a section on the page that nobody touched is still returned, with its place', async () => {
    const { save, visit, heatmap } = await publishedPage();
    await save([...HEAT_SECTIONS, { sectionId: 'sec:untouched1', type: 'cta', data: { heading: 'Act now', label: 'Go', url: '/p/next' } }]);
    await visit();
    const sections = (await heatmap()).body.sections as Array<{ id: string; position?: number; heading: string }>;
    const added = sections.find((x) => x.heading === 'Act now');
    expect(added, JSON.stringify(sections)).toMatchObject({ position: 4 });
    expect(sections.map((x) => x.position)).toEqual([1, 2, 3, 4]);
  });

  it('the same ids measured in another org are never named from this org\'s page', async () => {
    await publishedPage();
    const other = client();
    expect((await other.post('/host/openwop-app/test/login', { email: `heat-other-${Date.now()}-${seq++}@acme.test` })).status).toBe(201);
    const { orgId } = (await other.post('/host/openwop-app/orgs', { name: 'Other' })).body;
    await postVisit(orgId, HEAT_PAGE);
    const r = await other.get(`${HEAT}/${orgId}/heatmap?page=${HEAT_PAGE}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ totalClicks: HEAT_VIEW.totalClicks, sections: [] });
  });
});

it('rows from before the fix read back: their clicks count, and the page wrapper is not listed as an element', async () => {
  const base = { tenantId: 't-old', orgId: 'o-old', pageKey: 'spring', arm: '', device: 'desktop' as const, now: new Date() };
  // What the old ingest stored for a click on an app-served page: the wrapper's id alone.
  await recordHeat(base, [{ t: 'click', cell: 's:site-main' }, { t: 'click', cell: 's:cta-buy' }]);
  await recordHeat(base, [{ t: 'click', cell: 'g1.1', sel: 's:cta-buy' }]);
  expect((await __listHeatRowsForTests())[0]!.clicks).toEqual({ 's:site-main': 1, 's:cta-buy': 1, 'g1.1': 1 });
  const v = await readHeatmap({ ...base, device: 'all', days: 7 });
  expect(v.totalClicks).toBe(3);
  expect(v.clicks).toEqual([{ cell: 'g1.1', count: 1 }, { cell: 's:cta-buy', count: 2 }]);
});
