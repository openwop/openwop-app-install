/**
 * Campaign Studio BEH-18 — a heat map is not drawn from too few page views.
 *  - Under MIN_MAP_VIEWS the route returns the counts (page views, clicks, bots, arms)
 *    and NO shapes (click squares, named elements, scroll reach, attention), with
 *    `sufficient: false` and the minimum, so the reader is told the exact shortfall.
 *  - AT the minimum the map is returned whole. One view short it is not.
 *  - The floor applies to what was asked for: a device with too few views is held
 *    back even when the page as a whole has enough.
 *
 * Sabotage witness (features/analytics/heatStore.ts `withholdSmallMap`): `>` in place
 * of `>=` reds the at-the-minimum cases; returning the view unchanged reds every
 * held-back case; (routes.ts) not calling it reds the two route cases.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { getSetCookies } from './headerCookies.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { __resetHeatStoreForTests, MIN_ARM_VIEWS, MIN_MAP_VIEWS, readHeatmap, recordHeat, withholdSmallMap, type HeatmapView } from '../src/features/analytics/heatStore.js';

let BASE: string; let server: http.Server; let seq = 0;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const [id, status] of [['analytics', 'on'], ['analytics.heatmaps', 'on'], ['consent', 'off']] as const) {
    const d = getToggleDefault(id);
    if (!d) throw new Error(`no toggle default for ${id}`);
    await saveConfig({ ...d, status }, 'test');
  }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });
beforeEach(async () => { await __resetHeatStoreForTests(); });

const VIEW = (views: number): HeatmapView => ({
  pageKey: '/pricing', device: 'all', days: 30, views, bots: 2,
  clicks: [{ cell: 'g3.4', count: 5 }, { cell: 's:cta-buy', count: 5 }], totalClicks: 5,
  scrollReach: [1, 0.5], attention: [{ section: 'hero', avgMs: 4000, views }],
  arms: [{ arm: 'exp/b', views: 3, suppressed: true }],
  sources: [], versions: [],
});

describe('(pure) withholdSmallMap', () => {
  // BEH-02 — the first screen is an average, so it is held to the same floor, counted
  // over the page views that REPORTED one.
  it('the first screen is returned only from enough reports, per device too', () => {
    const fold = (views: number) => ({ avg: 0.3, views, past: 0.5 });
    const enough = withholdSmallMap({ ...VIEW(100), fold: fold(MIN_MAP_VIEWS), foldByDevice: [{ device: 'mobile', ...fold(MIN_MAP_VIEWS - 1) }, { device: 'desktop', ...fold(MIN_MAP_VIEWS) }] });
    expect(enough.fold).toEqual(fold(MIN_MAP_VIEWS));
    expect(enough.foldByDevice).toEqual([{ device: 'desktop', ...fold(MIN_MAP_VIEWS) }]);
    const few = withholdSmallMap({ ...VIEW(100), fold: fold(MIN_MAP_VIEWS - 1), foldByDevice: [{ device: 'desktop', ...fold(MIN_MAP_VIEWS - 1) }] });
    expect(few.sufficient).toBe(true);
    expect('fold' in few).toBe(false);
    expect('foldByDevice' in few).toBe(false);
    const held = withholdSmallMap({ ...VIEW(MIN_MAP_VIEWS - 1), fold: fold(MIN_MAP_VIEWS), foldByDevice: [{ device: 'desktop', ...fold(MIN_MAP_VIEWS) }] });
    expect(held.sufficient).toBe(false);
    expect('fold' in held).toBe(false);
    expect('foldByDevice' in held).toBe(false);
  });

  it('the floor is the same number an experiment arm is held to', () => {
    expect(MIN_MAP_VIEWS).toBe(30);
    expect(MIN_MAP_VIEWS).toBe(MIN_ARM_VIEWS);
  });

  it('one view short: counts stay, shapes are gone', () => {
    const held = withholdSmallMap(VIEW(MIN_MAP_VIEWS - 1));
    expect(held).toEqual({
      pageKey: '/pricing', device: 'all', days: 30, views: 29, bots: 2, totalClicks: 5,
      clicks: [], scrollReach: [], attention: [],
      arms: [{ arm: 'exp/b', views: 3, suppressed: true }],
      sources: [], versions: [],
      minViews: 30, sufficient: false,
    });
    expect(withholdSmallMap(VIEW(1)).sufficient).toBe(false);
    expect(withholdSmallMap(VIEW(0))).toMatchObject({ sufficient: false, clicks: [], attention: [] });
  });

  it('at the minimum and above: the map is returned whole', () => {
    for (const views of [MIN_MAP_VIEWS, MIN_MAP_VIEWS + 1, 5000]) {
      expect(withholdSmallMap(VIEW(views))).toEqual({ ...VIEW(views), minViews: 30, sufficient: true });
    }
  });
});

interface Res { status: number; body: Partial<HeatmapView> & { minViews?: number; sufficient?: boolean; sections?: unknown } }
async function ownerWithOrg(): Promise<{ get: (path: string) => Promise<Res>; tenantId: string; orgId: string }> {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(ck); if (m?.[1]) cookie = m[1]; }
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const login = await call('POST', '/host/openwop-app/test/login', { email: `heat-min-${Date.now()}-${seq++}@acme.test` });
  expect(login.status).toBe(201);
  const tenantId = (login.body as { user?: { tenantId?: string } }).user?.tenantId ?? '';
  const orgId = ((await call('POST', '/host/openwop-app/orgs', { name: 'Acme' })).body as { orgId?: string }).orgId ?? '';
  // The wire is untyped: `Res` names only the fields asserted below.
  return { get: async (path) => (await call('GET', path)) as Res, tenantId, orgId };
}
async function seed(tenantId: string, orgId: string, device: 'desktop' | 'mobile', views: number): Promise<void> {
  // One scroll report is one page view (heatStore `apply`).
  for (let n = 0; n < views; n += 1) {
    expect(await recordHeat({ tenantId, orgId, pageKey: '/pricing', arm: '', device, now: new Date() }, [
      { t: 'scroll', depth: 0.5 }, { t: 'click', cell: 'g3.4', sel: 's:cta-buy' }, { t: 'attn', section: 'hero', ms: 4000 },
    ])).toBe(true);
  }
}

describe('the heat map route', () => {
  it('one view short of the minimum: counts and the shortfall, no shapes; the next view draws the map', async () => {
    const o = await ownerWithOrg();
    const url = `/host/openwop-app/analytics/orgs/${o.orgId}/heatmap?page=%2Fpricing`;
    await seed(o.tenantId, o.orgId, 'desktop', MIN_MAP_VIEWS - 1);
    const stored = await readHeatmap({ tenantId: o.tenantId, orgId: o.orgId, pageKey: '/pricing', device: 'all', days: 30 });
    expect(stored.views).toBe(MIN_MAP_VIEWS - 1);
    expect(stored.clicks.length).toBeGreaterThan(0); // the data IS there; the route holds it back

    const held = await o.get(url);
    expect(held.status).toBe(200);
    expect(held.body).toMatchObject({ views: MIN_MAP_VIEWS - 1, totalClicks: stored.totalClicks, minViews: MIN_MAP_VIEWS, sufficient: false, clicks: [], scrollReach: [], attention: [] });

    await seed(o.tenantId, o.orgId, 'desktop', 1);
    const drawn = await o.get(url);
    expect(drawn.body).toMatchObject({ views: MIN_MAP_VIEWS, minViews: MIN_MAP_VIEWS, sufficient: true });
    expect(drawn.body.clicks!.length).toBeGreaterThan(0);
    expect(drawn.body.attention).toEqual([{ section: 'hero', avgMs: 4000, views: MIN_MAP_VIEWS }]);
  });

  it('the floor applies to the device asked for, not to the page as a whole', async () => {
    const o = await ownerWithOrg();
    const url = `/host/openwop-app/analytics/orgs/${o.orgId}/heatmap?page=%2Fpricing`;
    await seed(o.tenantId, o.orgId, 'desktop', MIN_MAP_VIEWS);
    await seed(o.tenantId, o.orgId, 'mobile', 4);
    expect((await o.get(url)).body).toMatchObject({ views: MIN_MAP_VIEWS + 4, sufficient: true });
    expect((await o.get(`${url}&device=desktop`)).body).toMatchObject({ views: MIN_MAP_VIEWS, sufficient: true });
    const mobile = await o.get(`${url}&device=mobile`);
    expect(mobile.body).toMatchObject({ views: 4, sufficient: false, clicks: [], scrollReach: [], attention: [] });
  });
});
