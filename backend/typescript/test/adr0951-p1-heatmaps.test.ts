/**
 * ADR 0951 P1 — heat maps: aggregate, identifier-free, consent-gated, bot-free.
 *
 * Exit criteria:
 *  - NO identifier in `analytics:heat` (schema test): the row type's field set is
 *    pinned and contains no visitor-identifying field, AND the stored JSON after a
 *    real ingest carrying a sessionKey, consent token, IP and UA contains none of
 *    their values;
 *  - bot traffic is excluded from the aggregates and counted separately.
 * Plus: consent refusal records nothing (uniform 204), the sub-toggle gates both
 * lanes, the input contract is closed-world (typed 400s), the per-row cell cap and
 * the experiment arm k-anonymity floor hold, and the authed read is member-only.
 *
 * Sabotage measured (wave 75, each red, then restored): a new row field; the bot
 * branch; a bot batch creating a page; the consent refusal; the toggle on either
 * lane; the query strip; the section alphabet; the cell, page and section caps
 * (the 500/200/100/30 numbers are pinned as literals); the catalog CAS; retention
 * either way (the 390-day row); the arm floor; the membership check.
 */
import http from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { setPolicy } from '../src/features/consent/consentService.js';
import {
  HEAT_ROW_FIELDS, MAX_CELLS_PER_ROW, MAX_SECTIONS_PER_ROW, MAX_PAGES_PER_ORG, MIN_ARM_VIEWS, OTHER_CELL, listHeatPages, __listHeatRowsForTests, __resetHeatStoreForTests, gridCell, readHeatmap, recordHeat,
} from '../src/features/analytics/heatStore.js';
import { heatSourceOf } from '../src/features/analytics/heatSource.js';
import { isAutomatedTraffic } from '../src/features/analytics/botTraffic.js';
import { __resetOrgBeaconBudgetForTests } from '../src/features/analytics/routes.js';
import { __runKvAgeOutOnce } from '../src/host/kvAgeOut.js';
import { __hostExtStorage } from '../src/host/hostExtPersistence.js';
import { __resetHeatVersionCacheForTests, heatVersionKnown, registerHeatPageVersions } from '../src/host/heatSectionResolver.js';
import { registerCmsHeatSectionResolver } from '../src/features/cms/heatSectionLabels.js';
import { FORM_DAILY_ROW_FIELDS, MIN_FORM_STARTS, __listFormDailyRowsForTests, __resetFormBehaviorForTests } from '../src/features/analytics/formBehavior.js';
import { createForm, deleteForm } from '../src/features/forms/formsService.js';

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
}, 120_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });
afterEach(async () => {
  await __resetHeatStoreForTests();
  await __resetFormBehaviorForTests();
  __resetOrgBeaconBudgetForTests();
  await setToggle('analytics.heatmaps', 'off');
  await setToggle('consent', 'off');
});

interface Res<T = unknown> { status: number; body: T }
function client() {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const h = res.headers as { getSetCookie?: () => string[] };
    for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    return { status: res.status, body: (res.status === 204 ? undefined : await res.json().catch(() => undefined)) as T };
  };
  return { get: <T>(p: string) => call<T>('GET', p), post: <T>(p: string, b?: unknown, h?: Record<string, string>) => call<T>('POST', p, b, h) };
}
let seq = 0;
async function ownerWithOrg(tenantId?: string) {
  const owner = client();
  const su = await owner.post('/host/openwop-app/test/login', { email: `heat-${Date.now()}-${seq++}@acme.test`, ...(tenantId ? { tenantId } : {}) });
  expect(su.status).toBe(201);
  const org = await owner.post<{ orgId: string; tenantId?: string }>('/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status).toBe(201);
  return { owner, orgId: org.body.orgId, tenantId: String(org.body.tenantId ?? '') };
}
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const SESSION_SENTINEL = 'vk-0951-SENTINEL-session';
const IP_SENTINEL = '203.0.113.51';
const pub = client();
const heat = <T = unknown>(orgId: string, body: Record<string, unknown>, ua = BROWSER_UA) =>
  pub.post<T>(`/host/openwop-app/public-analytics/${orgId}/heat`, { sessionKey: SESSION_SENTINEL, page: '/pricing', device: 'desktop', ...body }, { 'user-agent': ua, 'x-forwarded-for': IP_SENTINEL });
const EVENTS = [
  { t: 'click', x: 0.5, y: 0.1 },
  { t: 'click', x: 0.9, y: 0.2, sel: 'cta-buy' },
  { t: 'scroll', depth: 0.6 },
  { t: 'attn', section: 'hero', ms: 4000 },
];

describe('ADR 0951 P1 — no identifier in analytics:heat (exit criterion)', () => {
  it('the row type carries no visitor-identifying field', () => {
    const forbidden = /session|visitor|subject|user|ip|agent|ua$|hash|token|email|phone|key$/i;
    // `pageKey` is the page, not a person — the only `*Key` field, named explicitly.
    const offenders = HEAT_ROW_FIELDS.filter((f) => f !== 'pageKey' && forbidden.test(f));
    expect(offenders).toEqual([]);
    expect([...HEAT_ROW_FIELDS].sort()).toEqual(['arm', 'attention', 'bots', 'clicks', 'day', 'dayStart', 'device', 'fold', 'named', 'orgId', 'pageKey', 'scroll', 'source', 'tenantId', 'updatedAt', 'version', 'views'].sort());
  });

  it('a real ingest with a session key, token, IP and UA stores none of them', async () => {
    const { orgId } = await ownerWithOrg();
    await setToggle('analytics.heatmaps', 'on');
    const r = await heat(orgId, { events: EVENTS });
    expect(r.status).toBe(204);
    const stored = await __listHeatRowsForTests();
    expect(stored).toHaveLength(1);
    const json = JSON.stringify(stored);
    for (const s of [SESSION_SENTINEL, IP_SENTINEL, 'Safari/605']) expect(json).not.toContain(s);
    // Exactly the pinned fields; `version` (ADR 1279) only on a row whose visits reported a stored one.
    for (const row of stored) expect(Object.keys(row).sort()).toEqual(HEAT_ROW_FIELDS.filter((f) => f !== 'version' || 'version' in row).sort());
    expect(stored[0]).toMatchObject({ pageKey: '/pricing', device: 'desktop', views: 1, bots: 0, arm: '' });
    // Each click is a square, so it can be drawn; the one on a named element is named too.
    expect(stored[0]!.clicks).toEqual({ [gridCell(0.5, 0.1)]: 1, [gridCell(0.9, 0.2)]: 1 });
    expect(stored[0]!.named).toEqual({ 's:cta-buy': 1 });
    expect(stored[0]!.attention).toEqual({ hero: { ms: 4000, views: 1 } });
    // BEH-02 — the first screen arrives over HTTP as three totals.
    expect((await heat(orgId, { events: [{ t: 'scroll', depth: 0.8, fold: 0.25 }] })).status).toBe(204);
    expect((await __listHeatRowsForTests())[0]!.fold).toEqual({ sum: 0.25, views: 1, past: 1 });
  });
});

describe('ADR 0951 P1 — bots are excluded and counted separately (exit criterion)', () => {
  it('classifies crawlers, AI agents, headless browsers, HTTP libraries and a missing UA as automated', () => {
    for (const ua of ['Googlebot/2.1', 'Mozilla/5.0 HeadlessChrome/120', 'python-requests/2.31', 'curl/8.4', 'ChatGPT-User/1.0', '']) {
      expect(isAutomatedTraffic(ua, false), ua).toBe(true);
    }
    expect(isAutomatedTraffic(BROWSER_UA, false)).toBe(false);
    expect(isAutomatedTraffic(BROWSER_UA, true), 'the page reported navigator.webdriver').toBe(true);
  });

  it('a bot batch adds no cells, no views and no scroll; it increments `bots`', async () => {
    const { owner, orgId } = await ownerWithOrg();
    await setToggle('analytics.heatmaps', 'on');
    expect((await heat(orgId, { events: EVENTS })).status).toBe(204); // a human first: the page exists
    expect((await heat(orgId, { events: EVENTS }, 'Mozilla/5.0 (compatible; Googlebot/2.1)')).status).toBe(204);
    expect((await heat(orgId, { events: EVENTS, automation: true })).status).toBe(204);
    const v = await owner.get<{ views: number; bots: number; totalClicks: number }>(`/host/openwop-app/analytics/orgs/${orgId}/heatmap?page=%2Fpricing`);
    expect(v.status).toBe(200);
    expect(v.body).toMatchObject({ views: 1, bots: 2, totalClicks: 2 });
  });

  it('bot traffic alone never creates a page (so it cannot fill the page cap)', async () => {
    const { orgId } = await ownerWithOrg();
    await setToggle('analytics.heatmaps', 'on');
    await heat(orgId, { page: '/bots-only', events: EVENTS }, 'AhrefsBot/7.0');
    expect(await __listHeatRowsForTests()).toEqual([]);
  });
});

describe('ADR 0951 P1 — consent and toggles', () => {
  it('a visitor whose analytics consent is refused records nothing (uniform 204)', async () => {
    const { orgId, tenantId } = await ownerWithOrg();
    await setToggle('analytics.heatmaps', 'on');
    await setToggle('consent', 'on');
    await setPolicy(tenantId, { defaultMode: 'opt-in' });
    const r = await heat(orgId, { events: EVENTS });
    expect(r.status).toBe(204);
    expect(await __listHeatRowsForTests()).toEqual([]);
  });

  it('heat maps OFF: the beacon records nothing (same 204), the config says off, the read 404s', async () => {
    const { owner, orgId } = await ownerWithOrg();
    expect((await heat(orgId, { events: EVENTS })).status).toBe(204);
    expect(await __listHeatRowsForTests()).toEqual([]);
    const cfg = await pub.get<{ heatmaps: boolean }>(`/host/openwop-app/public-analytics/${orgId}/capture-config`);
    expect(cfg.body).toEqual({ heatmaps: false });
    expect((await owner.get(`/host/openwop-app/analytics/orgs/${orgId}/heatmap/pages`)).status).toBe(404);
    await setToggle('analytics.heatmaps', 'on');
    expect((await pub.get<{ heatmaps: boolean }>(`/host/openwop-app/public-analytics/${orgId}/capture-config`)).body).toEqual({ heatmaps: true });
  });
});

describe('ADR 0951 P1 — closed-world input', () => {
  it.each([
    [{ page: '' }, 'page'],
    [{ device: 'watch' }, 'device'],
    [{ events: [] }, 'events'],
    [{ events: new Array(51).fill({ t: 'scroll', depth: 0.1 }) }, 'events'],
    [{ events: [{ t: 'click', x: 2, y: 0 }] }, 'events[0]'],
    [{ events: [{ t: 'click', x: 0.1, y: 0.1, sel: 'has space' }] }, 'events[0].sel'],
    [{ events: [{ t: 'click' }] }, 'events[0]'], // neither a position nor an element
    [{ events: [{ t: 'click', x: 0.1, sel: 'cta-buy' }] }, 'events[0]'], // half a position is malformed, not old
    [{ events: [{ t: 'attn', section: 'a@b.com', ms: 1 }] }, 'events[0].section'],
    [{ events: [{ t: 'keypress', key: 'a' }] }, 'events[0].t'],
    [{ events: [{ t: 'scroll', depth: 0.5, fold: 1.5 }] }, 'events[0].fold'],
    [{ events: [{ t: 'scroll', depth: 0.5, fold: '0.3' }] }, 'events[0].fold'],
    // ADR 1279 — a page version is a whole number from 1.
    [{ events: EVENTS, version: 0 }, 'version'],
    [{ events: EVENTS, version: 2.5 }, 'version'],
    [{ events: EVENTS, version: '3' }, 'version'],
    [{ events: EVENTS, version: 1_000_001 }, 'version'],
  ])('%j is a typed 400 naming %s', async (body, field) => {
    const { orgId } = await ownerWithOrg();
    await setToggle('analytics.heatmaps', 'on');
    const r = await heat<{ error?: { details?: { field?: string } }; details?: { field?: string } }>(orgId, body);
    expect(r.status).toBe(400);
    expect(r.body.error?.details?.field ?? r.body.details?.field).toBe(field);
    expect(await __listHeatRowsForTests()).toEqual([]);
  });

  it("an old tab's click with an element and no position is left out; the rest of its batch counts", async () => {
    const { orgId } = await ownerWithOrg();
    await setToggle('analytics.heatmaps', 'on');
    expect((await heat(orgId, { events: [{ t: 'click', sel: 'cta-buy' }] })).status, 'a batch of only old clicks is accepted').toBe(204);
    expect(await __listHeatRowsForTests()).toEqual([]);
    expect((await heat(orgId, { events: [{ t: 'click', sel: 'cta-buy' }, ...EVENTS] })).status).toBe(204);
    const mixed = await __listHeatRowsForTests();
    const { orgId: other } = await ownerWithOrg();
    expect((await heat(other, { events: EVENTS })).status).toBe(204);
    const plain = (await __listHeatRowsForTests()).find((r) => r.orgId === other)!;
    expect(mixed).toHaveLength(1);
    expect({ clicks: mixed[0]!.clicks, named: mixed[0]!.named, scroll: mixed[0]!.scroll, attention: mixed[0]!.attention })
      .toEqual({ clicks: plain.clicks, named: plain.named, scroll: plain.scroll, attention: plain.attention });
    expect(Object.keys(plain.clicks).length).toBeGreaterThan(0);
  });

  it('a page key loses its query and fragment', async () => {
    const { orgId } = await ownerWithOrg();
    await setToggle('analytics.heatmaps', 'on');
    await heat(orgId, { page: '/pricing?email=a@b.com#x', events: EVENTS });
    expect((await __listHeatRowsForTests())[0]!.pageKey).toBe('/pricing');
  });
});

describe('ADR 0951 P1 — bounds and k-anonymity', () => {
  const base = { tenantId: 't-heat', orgId: 'o-heat', pageKey: '/p', arm: '', device: 'desktop' as const, now: new Date() };

  it('valid section names that match Object prototype members retain finite attention totals', async () => {
    await recordHeat(base, [
      { t: 'attn', section: 'constructor', ms: 4000 }, { t: 'attn', section: 'toString', ms: 2000 },
      { t: 'attn', section: 'constructor', ms: 1000 },
    ]);
    const [row] = await __listHeatRowsForTests();
    if (!row) throw new Error('Heat row missing');
    expect(Object.getOwnPropertyDescriptor(row.attention, 'constructor')?.value).toEqual({ ms: 5000, views: 2 });
    expect(Object.getOwnPropertyDescriptor(row.attention, 'toString')?.value).toEqual({ ms: 2000, views: 1 });
  });

  it('simultaneous new pages cannot overfill the last org page slot', async () => {
    expect(MAX_PAGES_PER_ORG).toBe(200);
    const input = { ...base, tenantId: 't-page-cap', orgId: 'o-page-cap' };
    for (let i = 0; i < MAX_PAGES_PER_ORG - 1; i++) {
      expect(await recordHeat({ ...input, pageKey: `/seed-${i}` }, [{ t: 'scroll', depth: 1 }])).toBe(true);
    }
    const accepted = await Promise.all(['/last-a', '/last-b', '/last-c'].map((pageKey) => recordHeat({ ...input, pageKey }, [{ t: 'scroll', depth: 1 }])));
    expect(accepted.filter(Boolean)).toHaveLength(1);
    expect(await listHeatPages(input.tenantId, input.orgId)).toHaveLength(MAX_PAGES_PER_ORG);
  });

  it('valid section names cannot bypass the section cap through Object prototype members', async () => {
    expect(MAX_SECTIONS_PER_ROW).toBe(100);
    const events = Array.from({ length: MAX_SECTIONS_PER_ROW }, (_, i) => ({ t: 'attn' as const, section: `section-${i}`, ms: 1000 }));
    await recordHeat(base, [...events, { t: 'attn', section: 'constructor', ms: 4000 }, { t: 'attn', section: 'toString', ms: 2000 }]);
    const [row] = await __listHeatRowsForTests();
    if (!row) throw new Error('Heat row missing');
    expect(Object.keys(row.attention)).toHaveLength(MAX_SECTIONS_PER_ROW);
    expect(Object.hasOwn(row.attention, 'constructor')).toBe(false);
    expect(Object.hasOwn(row.attention, 'toString')).toBe(false);
  });

  it('expired page slots are reusable without aging an active page out', async () => {
    const old = new Date(Date.now() - 400 * 86_400_000);
    for (let i = 0; i < MAX_PAGES_PER_ORG; i++) await recordHeat({ ...base, pageKey: `/expired-${i}`, now: old }, [{ t: 'scroll', depth: 1 }]);
    expect(await recordHeat({ ...base, pageKey: '/active' }, [{ t: 'scroll', depth: 1 }])).toBe(true);
    expect((await listHeatPages(base.tenantId, base.orgId)).map((p) => p.pageKey)).toEqual(['/active']);
  });

  it.each([MAX_PAGES_PER_ORG, MAX_PAGES_PER_ORG + 1])('legacy metadata for %i pages is retained and denies new admissions', async (count) => {
    const storage = __hostExtStorage();
    if (!storage) throw new Error('Heat storage missing');
    const at = new Date().toISOString();
    for (let i = 0; i < count; i++) {
      const pageKey = `/legacy-${i}`;
      const hash = createHash('sha256').update(pageKey).digest('hex').slice(0, 24);
      await storage.kvSet(`hostext:analytics:heat-page:${base.tenantId}:${base.orgId}:${hash}`, JSON.stringify({ tenantId: base.tenantId, orgId: base.orgId, pageKey, firstSeen: at, lastSeen: at }));
    }
    expect(await listHeatPages(base.tenantId, base.orgId)).toHaveLength(count);
    expect(await recordHeat({ ...base, pageKey: '/extra' }, [{ t: 'scroll', depth: 1 }])).toBe(false);
    expect(await recordHeat({ ...base, pageKey: '/legacy-0' }, [{ t: 'scroll', depth: 1 }])).toBe(true);
    expect(await listHeatPages(base.tenantId, base.orgId)).toHaveLength(count);
  });

  it('a row keeps at most 500 cells; the rest fold into `other`', async () => {
    expect(MAX_CELLS_PER_ROW).toBe(500);
    const clicks = [];
    for (let i = 0; i < MAX_CELLS_PER_ROW + 20; i++) clicks.push({ t: 'click' as const, cell: `g${i % 50}.${Math.floor(i / 50)}`, sel: `s:c${i}` });
    await recordHeat(base, clicks);
    const [row] = await __listHeatRowsForTests();
    expect(Object.keys(row!.clicks)).toHaveLength(MAX_CELLS_PER_ROW + 1);
    expect(row!.clicks[OTHER_CELL]).toBe(20);
    expect(Object.keys(row!.named!)).toHaveLength(MAX_CELLS_PER_ROW + 1);
    const v = await readHeatmap({ ...base, device: 'all', days: 7 });
    expect(v.totalClicks).toBe(MAX_CELLS_PER_ROW + 20); // named or not, a click counts once
  });

  it('an experiment arm below the view floor is suppressed and its cells are not returned', async () => {
    expect(MIN_ARM_VIEWS).toBe(30);
    for (let i = 0; i < MIN_ARM_VIEWS - 1; i++) await recordHeat({ ...base, arm: 'exp/b' }, [{ t: 'scroll', depth: 1 }, { t: 'click', cell: 'g3.4', sel: 's:only-b' }]);
    const v = await readHeatmap({ ...base, device: 'all', days: 30, arm: 'exp/b' });
    expect(v.arms).toEqual([{ arm: 'exp/b', views: MIN_ARM_VIEWS - 1, suppressed: true }]);
    expect(v.clicks).toEqual([]);
    await recordHeat({ ...base, arm: 'exp/b' }, [{ t: 'scroll', depth: 1 }]);
    const v2 = await readHeatmap({ ...base, device: 'all', days: 30, arm: 'exp/b' });
    expect(v2.arms[0]!.suppressed).toBe(false);
    expect(v2.clicks).toEqual([{ cell: 'g3.4', count: MIN_ARM_VIEWS - 1 }, { cell: 's:only-b', count: MIN_ARM_VIEWS - 1 }]);
  });

  // ADR 1279 (BEH-09) — a version is one more dimension, like the arm.
  it('a version is its own row; the read lists versions under the chosen arm, and one version reads only its rows', async () => {
    await recordHeat({ ...base, version: 3 }, [{ t: 'scroll', depth: 1 }, { t: 'click', cell: 'g1.1' }]);
    await recordHeat({ ...base, version: 3 }, [{ t: 'scroll', depth: 1 }]);
    await recordHeat({ ...base, version: 4 }, [{ t: 'scroll', depth: 1 }, { t: 'click', cell: 'g2.2' }]);
    await recordHeat(base, [{ t: 'scroll', depth: 1 }, { t: 'click', cell: 'g9.9' }]); // no version
    await recordHeat({ ...base, arm: 'exp/b', version: 5 }, [{ t: 'scroll', depth: 1 }]);
    const stored = await __listHeatRowsForTests();
    expect(stored.map((r) => r.version ?? null).sort()).toEqual([3, 4, 5, null]);
    const all = await readHeatmap({ ...base, device: 'all', days: 30 });
    expect(all.views).toBe(5);
    expect(all.versions).toEqual([{ version: 5, views: 1 }, { version: 4, views: 1 }, { version: 3, views: 2 }]);
    expect(all.version).toBeUndefined();
    const v3 = await readHeatmap({ ...base, device: 'all', days: 30, version: 3 });
    expect([v3.views, v3.version, v3.clicks]).toEqual([2, 3, [{ cell: 'g1.1', count: 1 }]]);
    // An arm narrows the versions listed (version 5 was only seen in that arm).
    for (let i = 0; i < MIN_ARM_VIEWS - 1; i++) await recordHeat({ ...base, arm: 'exp/b', version: 5 }, [{ t: 'scroll', depth: 1 }]);
    const armed = await readHeatmap({ ...base, device: 'all', days: 30, arm: 'exp/b' });
    expect(armed.versions).toEqual([{ version: 5, views: MIN_ARM_VIEWS }]);
    expect((await readHeatmap({ ...base, device: 'all', days: 30, arm: 'exp/b', version: 3 })).views).toBe(0);
  });

  it('rows age out at 13 months on the kv lane; a recent row stays', async () => {
    const old = new Date(Date.now() - 400 * 86_400_000);
    await recordHeat({ ...base, pageKey: '/old', now: old }, [{ t: 'scroll', depth: 1 }]);
    await recordHeat({ ...base, pageKey: '/edge', now: new Date(Date.now() - 390 * 86_400_000) }, [{ t: 'scroll', depth: 1 }]);
    await recordHeat({ ...base, pageKey: '/new' }, [{ t: 'scroll', depth: 1 }]);
    await __runKvAgeOutOnce(__hostExtStorage()!);
    expect((await __listHeatRowsForTests()).map((r) => r.pageKey).sort()).toEqual(['/edge', '/new']);
  });

  it('scroll reach is the share of views reaching each 5% step', async () => {
    await recordHeat(base, [{ t: 'scroll', depth: 1 }, { t: 'scroll', depth: 0.5 }]);
    const v = await readHeatmap({ ...base, device: 'all', days: 7 });
    expect(v.views).toBe(2);
    expect(v.scrollReach[0]).toBe(1);
    expect(v.scrollReach[10]).toBe(1);
    expect(v.scrollReach[11]).toBe(0.5);
    expect(v.scrollReach[20]).toBe(0.5);
  });

  // BEH-02 — the first screen ("the fold").
  it('the first screen is averaged over the page views that reported one, with the share that went past it', async () => {
    await recordHeat(base, [
      { t: 'scroll', depth: 0.2, fold: 0.2 },   // never scrolled
      { t: 'scroll', depth: 0.9, fold: 0.4 },   // went past
      { t: 'scroll', depth: 0.304, fold: 0.3 }, // inside the margin: not past
      { t: 'scroll', depth: 0.7 },              // an old tab: no first screen, still a page view
      { t: 'scroll', depth: 0.5, fold: 0 },     // a page with no height: not averaged
    ]);
    const v = await readHeatmap({ ...base, device: 'desktop', days: 7 });
    expect(v.views).toBe(5);
    expect(v.fold!.views).toBe(3);
    expect(v.fold!.avg).toBeCloseTo(0.3, 10);
    expect(v.fold!.past).toBeCloseTo(1 / 3, 10);
    expect(v.foldByDevice).toBeUndefined(); // one device was asked for
    const [row] = await __listHeatRowsForTests();
    expect(row!.fold).toEqual({ sum: expect.closeTo(0.9, 10), views: 3, past: 1 });
  });

  it('all devices: one average over every report, and each device on its own', async () => {
    await recordHeat(base, [{ t: 'scroll', depth: 1, fold: 0.5 }, { t: 'scroll', depth: 0.5, fold: 0.5 }]);
    await recordHeat({ ...base, device: 'mobile' }, [{ t: 'scroll', depth: 0.1, fold: 0.1 }, { t: 'scroll', depth: 0.1, fold: 0.1 }, { t: 'scroll', depth: 0.6, fold: 0.1 }, { t: 'scroll', depth: 0.1, fold: 0.1 }]);
    await recordHeat({ ...base, device: 'tablet' }, [{ t: 'scroll', depth: 0.4 }]); // reported none
    const v = await readHeatmap({ ...base, device: 'all', days: 7 });
    expect(v.fold).toEqual({ avg: expect.closeTo(1.4 / 6, 10), views: 6, past: expect.closeTo(2 / 6, 10) });
    expect(v.foldByDevice).toEqual([
      { device: 'mobile', avg: expect.closeTo(0.1, 10), views: 4, past: 0.25 },
      { device: 'desktop', avg: 0.5, views: 2, past: 0.5 },
    ]);
  });

  it('page views that reported no first screen give no average at all, and a row from before it still reads', async () => {
    await recordHeat(base, [{ t: 'scroll', depth: 0.7 }]);
    const v = await readHeatmap({ ...base, device: 'all', days: 7 });
    expect(v.views).toBe(1);
    expect('fold' in v).toBe(false);
    expect('foldByDevice' in v).toBe(false);
  });

  it('a day already begun keeps its totals when the next batch arrives', async () => {
    await recordHeat(base, [{ t: 'scroll', depth: 0.9, fold: 0.4 }]);
    await recordHeat(base, [{ t: 'click', cell: 'g1.1' }]);
    await recordHeat(base, [{ t: 'scroll', depth: 0.2, fold: 0.2 }]);
    const [row] = await __listHeatRowsForTests();
    expect(row!.fold).toEqual({ sum: expect.closeTo(0.6, 10), views: 2, past: 1 });
  });
});

describe('ADR 0951 P1 — the authed read', () => {
  it('lists pages and is member-only', async () => {
    // A same-tenant non-member: a stranger in another tenant is refused before the
    // membership check runs. NOT a personal `user:` tenant, where every signed-in
    // caller is an implicit owner.
    const tenantId = `heat-t-${seq++}`;
    const { owner, orgId } = await ownerWithOrg(tenantId);
    await setToggle('analytics.heatmaps', 'on');
    await heat(orgId, { events: EVENTS });
    const pages = await owner.get<{ pages: Array<{ pageKey: string }> }>(`/host/openwop-app/analytics/orgs/${orgId}/heatmap/pages`);
    expect(pages.body.pages.map((p) => p.pageKey)).toEqual(['/pricing']);
    const url = `/host/openwop-app/analytics/orgs/${orgId}/heatmap?page=%2Fpricing`;
    expect((await owner.get(url)).status).toBe(200);
    const peer = client();
    expect((await peer.post('/host/openwop-app/test/login', { email: `heat-x-${seq++}@acme.test`, tenantId })).status).toBe(201);
    const refused = await peer.get<{ error: string }>(url);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe('forbidden_scope');
  });
});

// Campaign Studio BEH-01 (ADR 1288) — the click map by where visits came from.
// Red when: the classifier's rules or host matching change (a substring match, the
// AI list skipped, medium ignored); the ingest stores the raw tags or referrer, or
// drops the source; a row without a source moves to a new id; the read ignores the
// filter, or shows a source with too few views; the route takes an unknown source.
describe('BEH-01 — heat by source', () => {
  it('classifies a visit into one closed source', () => {
    expect(heatSourceOf({})).toBe('direct');
    expect(heatSourceOf({ referrerHost: 'www.google.co.uk' })).toBe('search');
    expect(heatSourceOf({ referrerHost: 'notgoogle.com' })).toBe('referral');
    expect(heatSourceOf({ referrerHost: 'duckduckgo.com' })).toBe('search');
    expect(heatSourceOf({ referrerHost: 'm.facebook.com' })).toBe('social');
    expect(heatSourceOf({ referrerHost: 'notfacebook.com' })).toBe('referral');
    expect(heatSourceOf({ referrerHost: 'chatgpt.com' })).toBe('ai');
    expect(heatSourceOf({ utmSource: 'perplexity' })).toBe('ai');
    expect(heatSourceOf({ utmSource: 'google', utmMedium: 'CPC', referrerHost: 'www.google.com' })).toBe('paid');
    expect(heatSourceOf({ utmSource: 'spring', utmMedium: 'newsletter' })).toBe('email');
    expect(heatSourceOf({ utmSource: 'li', utmMedium: 'social' })).toBe('social');
    expect(heatSourceOf({ utmSource: 'partner-site' })).toBe('campaign');
    expect(heatSourceOf({ referrerHost: 'blog.example.org' })).toBe('referral');
    expect(heatSourceOf({ referrerHost: 'not a host' })).toBe('direct');
  });

  it('stores the source word only, never the tags or the referrer', async () => {
    const { orgId } = await ownerWithOrg(`heat-t-${seq++}`);
    await setToggle('analytics.heatmaps', 'on');
    const r = await heat(orgId, { events: EVENTS, source: { utmSource: 'SENTINEL-src', utmMedium: 'newsletter', referrerHost: 'mail.sentinel-host.example' } });
    expect(r.status).toBe(204);
    const stored = (await __listHeatRowsForTests()).filter((row) => row.orgId === orgId);
    expect(stored.map((row) => row.source)).toEqual(['email']);
    expect(JSON.stringify(stored)).not.toMatch(/SENTINEL|sentinel-host|newsletter/);
  });

  it('a malformed source is a typed 400 naming the field', async () => {
    const { orgId } = await ownerWithOrg(`heat-t-${seq++}`);
    await setToggle('analytics.heatmaps', 'on');
    const r = await heat<{ details?: { field?: string } }>(orgId, { events: EVENTS, source: { utmSource: 7 } });
    expect(r.status).toBe(400);
    expect(r.body.details?.field).toBe('source.utmSource');
    expect((await heat<{ details?: { field?: string } }>(orgId, { events: EVENTS, source: 'google' })).body.details?.field).toBe('source');
  });

  const base = { tenantId: 't-src', orgId: 'o-src', pageKey: '/p', arm: '', device: 'desktop' as const, now: new Date() };
  it('a batch with no source keeps the row it always had', async () => {
    await recordHeat(base, [{ t: 'scroll', depth: 1 }]);
    await recordHeat({ ...base, source: undefined }, [{ t: 'scroll', depth: 1 }]);
    const stored = (await __listHeatRowsForTests()).filter((row) => row.orgId === 'o-src');
    expect(stored).toHaveLength(1);
    expect(stored[0]!.views).toBe(2);
    expect(stored[0]!.source).toBe('');
  });

  it('filters by source, and withholds a source with too few views', async () => {
    for (let i = 0; i < MIN_ARM_VIEWS; i++) await recordHeat({ ...base, source: 'search' }, [{ t: 'scroll', depth: 1 }, { t: 'click', cell: 'g1.1' }]);
    for (let i = 0; i < 3; i++) await recordHeat({ ...base, source: 'email' }, [{ t: 'scroll', depth: 1 }, { t: 'click', cell: 'g9.9' }]);
    await recordHeat(base, [{ t: 'scroll', depth: 1 }, { t: 'click', cell: 'g5.5' }]);
    const every = await readHeatmap({ ...base, device: 'all', days: 30 });
    expect(every.views).toBe(MIN_ARM_VIEWS + 4);
    expect(every.sources).toEqual([{ source: 'search', views: MIN_ARM_VIEWS, suppressed: false }, { source: 'email', views: 3, suppressed: true }]);
    const search = await readHeatmap({ ...base, device: 'all', days: 30, source: 'search' });
    expect(search.views).toBe(MIN_ARM_VIEWS);
    expect(search.clicks).toEqual([{ cell: 'g1.1', count: MIN_ARM_VIEWS }]);
    const email = await readHeatmap({ ...base, device: 'all', days: 30, source: 'email' });
    expect(email.views).toBe(0);
    expect(email.clicks).toEqual([]);
  });

  // With ADR 1279: a source and a page version are separate row segments, each list
  // is counted under the other filter, and both filters narrow one read together.
  it('a source and a page version keep separate rows and filter together', async () => {
    const b = { ...base, orgId: 'o-srcv' };
    await recordHeat({ ...b, version: 2 }, [{ t: 'scroll', depth: 1 }]);
    await recordHeat({ ...b, version: 2, source: 'email' }, [{ t: 'scroll', depth: 1 }]);
    for (let i = 0; i < MIN_ARM_VIEWS; i++) await recordHeat({ ...b, version: 3, source: 'search' }, [{ t: 'scroll', depth: 1 }, { t: 'click', cell: 'g3.3' }]);
    for (let i = 0; i < MIN_ARM_VIEWS; i++) await recordHeat({ ...b, version: 2, source: 'search' }, [{ t: 'scroll', depth: 1 }, { t: 'click', cell: 'g2.2' }]);
    const stored = (await __listHeatRowsForTests()).filter((row) => row.orgId === 'o-srcv');
    expect(stored.map((r) => [r.version, r.source]).sort()).toEqual([[2, ''], [2, 'email'], [2, 'search'], [3, 'search']].sort());
    const v2 = await readHeatmap({ ...b, device: 'all', days: 30, version: 2 });
    expect(v2.sources).toEqual([{ source: 'search', views: MIN_ARM_VIEWS, suppressed: false }, { source: 'email', views: 1, suppressed: true }]);
    const search = await readHeatmap({ ...b, device: 'all', days: 30, source: 'search' });
    expect(search.versions).toEqual([{ version: 3, views: MIN_ARM_VIEWS }, { version: 2, views: MIN_ARM_VIEWS }]);
    const both = await readHeatmap({ ...b, device: 'all', days: 30, source: 'search', version: 2 });
    expect(both.views).toBe(MIN_ARM_VIEWS);
    expect(both.clicks).toEqual([{ cell: 'g2.2', count: MIN_ARM_VIEWS }]);
  });

  it('the read route takes a known source and refuses an unknown one', async () => {
    const { owner, orgId, tenantId } = await ownerWithOrg(`heat-t-${seq++}`);
    await setToggle('analytics.heatmaps', 'on');
    // One visit through the beacon (classified there), the rest of the floor seeded.
    await heat(orgId, { events: EVENTS, source: { referrerHost: 'www.bing.com' } });
    for (let i = 1; i < MIN_ARM_VIEWS; i++) await recordHeat({ tenantId, orgId, pageKey: '/pricing', arm: '', device: 'desktop', source: 'search', now: new Date() }, [{ t: 'scroll', depth: 1 }]);
    await recordHeat({ tenantId, orgId, pageKey: '/pricing', arm: '', device: 'desktop', now: new Date() }, [{ t: 'scroll', depth: 1 }]);
    const url = `/host/openwop-app/analytics/orgs/${orgId}/heatmap?page=%2Fpricing`;
    const ok = await owner.get<{ views: number; sources: Array<{ source: string; views: number }> }>(`${url}&source=search`);
    expect(ok.status).toBe(200);
    expect(ok.body.sources.map((x) => [x.source, x.views])).toEqual([['search', MIN_ARM_VIEWS]]);
    expect(ok.body.views).toBe(MIN_ARM_VIEWS);
    expect((await owner.get<{ views: number }>(`${url}&source=all`)).body.views).toBe(MIN_ARM_VIEWS + 1);
    const other = await owner.get<{ views: number }>(`${url}&source=email`);
    expect(other.status).toBe(200);
    expect(other.body.views).toBe(0);
    const bad = await owner.get<{ details?: { field?: string } }>(`${url}&source=tv`);
    expect(bad.status).toBe(400);
    expect(bad.body.details?.field).toBe('source');
  });
});

describe('ADR 1279 (BEH-09) — which versions the intake keeps', () => {
  afterEach(() => { registerCmsHeatSectionResolver(); __resetHeatVersionCacheForTests(); });

  it('only a version the page stored is known; the answer is held a minute per page, and a newer number re-asks after 5 s', async () => {
    let asked = 0;
    let stored = [{ version: 2, versionId: 'pver:a' }];
    registerHeatPageVersions(async (_t, _o, pageKey) => { asked += 1; return pageKey === '/p' ? { pageId: 'page-1', versions: stored } : null; });
    const t0 = 1_000_000;
    expect(await heatVersionKnown('t', 'o', '/p', 2, t0)).toBe(true);
    expect(await heatVersionKnown('t', 'o', '/p', 3, t0 + 1_000)).toBe(false); // newer, but inside 5 s: held
    expect(asked).toBe(1);
    stored = [{ version: 3, versionId: 'pver:b' }, { version: 2, versionId: 'pver:a' }];
    expect(await heatVersionKnown('t', 'o', '/p', 3, t0 + 6_000)).toBe(true); // newer than any held: asked again
    expect(asked).toBe(2);
    // An older unknown number never re-asks early; a forged high one re-asks at most every 5 s.
    expect(await heatVersionKnown('t', 'o', '/p', 1, t0 + 20_000)).toBe(false);
    expect(await heatVersionKnown('t', 'o', '/p', 9_999, t0 + 10_000)).toBe(false);
    expect(await heatVersionKnown('t', 'o', '/p', 9_999, t0 + 10_500)).toBe(false);
    expect(asked).toBe(2);
    expect(await heatVersionKnown('t', 'o', '/p', 9_999, t0 + 12_000)).toBe(false);
    expect(asked).toBe(3);
    stored = [{ version: 2, versionId: 'pver:a' }];
    expect(await heatVersionKnown('t', 'o', '/p', 3, t0 + 13_000)).toBe(true); // still the held answer
    expect(await heatVersionKnown('t', 'o', '/p', 3, t0 + 73_000)).toBe(false); // the minute is up
    expect(asked).toBe(4);
    expect(await heatVersionKnown('t', 'o', '/other', 2, t0)).toBe(false); // no such page
    expect(await heatVersionKnown('t', 'o2', '/p', 2, t0)).toBe(true); // keyed per org, asked anew
    expect(asked).toBe(6);
  });

  it('a failing versions read keeps the batch, without a version', async () => {
    registerHeatPageVersions(async () => { throw new Error('store down'); });
    const { orgId } = await ownerWithOrg();
    await setToggle('analytics.heatmaps', 'on');
    expect((await heat(orgId, { events: EVENTS, version: 2 })).status).toBe(204);
    const rows = await __listHeatRowsForTests();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.version).toBeUndefined();
  });

  it('a stored version is kept with the batch', async () => {
    registerHeatPageVersions(async () => ({ pageId: 'page-1', versions: [{ version: 2, versionId: 'pver:a' }] }));
    const { orgId } = await ownerWithOrg();
    await setToggle('analytics.heatmaps', 'on');
    expect((await heat(orgId, { events: EVENTS, version: 2 })).status).toBe(204);
    expect((await __listHeatRowsForTests())[0]).toMatchObject({ pageKey: '/pricing', version: 2 });
  });
});

describe('ADR 1322 D1 (BEH-06) — form analysis: counts and timing, never content', () => {
  const TYPED = 'jane.doe@example.com SECRET-TYPED-4111';
  const formEvent = (outcome: string, fields: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => ({ t: 'form', formId: 'PLACEHOLDER', outcome, fields, ...extra });
  const field = (key: string, ms = 4000, extra: Record<string, unknown> = {}) => ({ key, ms, returns: 0, deletes: 0, errors: 0, ...extra });
  async function setup() {
    const { owner, orgId, tenantId } = await ownerWithOrg();
    await setToggle('analytics.heatmaps', 'on');
    const form = await createForm({ tenantId, orgId, title: 'Quote', createdBy: 'u', fields: [
      { key: 'company', label: 'Company', type: 'text', required: true },
      { key: 'card', label: 'Card', type: 'text', required: false, sensitivity: 'payment' },
      { key: 'source', label: 'Source', type: 'hidden', required: false, hidden: { param: 'utm_source' } },
    ] });
    const send = (events: Array<Record<string, unknown>>) => heat(orgId, { events: events.map((e) => ({ ...e, formId: form.formId })) });
    return { owner, orgId, tenantId, formId: form.formId, send };
  }

  it('the row type carries no visitor-identifying field', () => {
    const forbidden = /session|visitor|subject|user|ip|agent|ua$|hash|token|email|phone|key$|value|label|text/i;
    expect(FORM_DAILY_ROW_FIELDS.filter((f) => forbidden.test(f))).toEqual([]);
  });

  it('a form event holding a value, a label or any other key is a typed 400, and nothing is stored', async () => {
    const { send } = await setup();
    for (const bad of [
      formEvent('left', [field('company', 4000, { value: TYPED })]),
      formEvent('left', [field('company')], { label: TYPED }),
      formEvent('left', [{ ...field('company'), key: TYPED }]),
      formEvent('typed', [field('company')]),
      formEvent('submitted', [field('company')], { lastField: 'company' }),
    ]) {
      const r = await send([bad]);
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }
    expect(await __listFormDailyRowsForTests()).toEqual([]);
  });

  it('a sensitive, hidden or unknown field is not stored; nothing typed reaches the row', async () => {
    const { send, formId } = await setup();
    const r = await send([formEvent('left', [field('company', 9000, { returns: 2, deletes: 3, errors: 1 }), field('card'), field('source'), field('notAField')], { lastField: 'company' })]);
    expect(r.status).toBe(204);
    const stored = await __listFormDailyRowsForTests();
    expect(stored).toHaveLength(1);
    for (const row of stored) expect(Object.keys(row).sort()).toEqual([...FORM_DAILY_ROW_FIELDS].sort());
    expect(Object.keys(stored[0]!.fields)).toEqual(['company']);
    expect(stored[0]).toMatchObject({ formId, device: 'desktop', views: 1, started: 1, submitted: 0 });
    expect(stored[0]!.fields.company).toMatchObject({ reached: 1, returns: 2, deletes: 3, errors: 1, leftAt: 1 });
    const json = JSON.stringify(stored);
    for (const s of [SESSION_SENTINEL, IP_SENTINEL, 'Safari/605', 'card', 'notAField']) expect(json).not.toContain(s);
  });

  it('another org\'s form, or no form, records nothing', async () => {
    const a = await setup();
    const b = await ownerWithOrg();
    expect((await heat(b.orgId, { events: [{ ...formEvent('submitted', [field('company')]), formId: a.formId }] })).status).toBe(204);
    expect((await heat(b.orgId, { events: [{ ...formEvent('submitted', [field('company')]), formId: 'no-such-form' }] })).status).toBe(204);
    expect(await __listFormDailyRowsForTests()).toEqual([]);
  });

  it(`under ${MIN_FORM_STARTS} starts the read withholds the fields and says how many more; at ${MIN_FORM_STARTS} it shows them`, async () => {
    const { owner, orgId, formId, send } = await setup();
    await send([formEvent('seen', [])]);
    // One batch may carry many page views' form events (each is one view).
    await send(Array.from({ length: MIN_FORM_STARTS - 2 }, () => formEvent('left', [field('company', 12_000)], { lastField: 'company' })));
    await send([formEvent('submitted', [field('company', 2000)])]);
    const path = `/host/openwop-app/analytics/orgs/${orgId}/forms/${formId}/behavior?days=30`;
    const under = await owner.get<{ views: number; started: number; submitted: number; shortfall: number; fields: unknown[] }>(path);
    expect(under.status).toBe(200);
    expect(under.body).toMatchObject({ views: MIN_FORM_STARTS, started: MIN_FORM_STARTS - 1, submitted: 1, shortfall: 1, fields: [] });
    await send([formEvent('submitted', [field('company', 2000)])]);
    const at = await owner.get<{ shortfall: number; serverSubmitted: number; fields: Array<{ key: string; label: string; reachedShare: number; leftShare: number; typicalSlot: number }> }>(path);
    expect(at.body.shortfall).toBe(0);
    expect(at.body.serverSubmitted).toBe(0);
    expect(at.body.fields).toEqual([expect.objectContaining({ key: 'company', label: 'Company', reachedShare: 1, typicalSlot: 1 })]);
    expect(at.body.fields[0]!.leftShare).toBeCloseTo((MIN_FORM_STARTS - 2) / MIN_FORM_STARTS);
    // Members only, and another org's form id is the same 404 as none.
    expect((await client().get(path)).status).toBe(401);
    const other = await ownerWithOrg();
    expect((await other.owner.get(`/host/openwop-app/analytics/orgs/${other.orgId}/forms/${formId}/behavior`)).status).toBe(404);
  });

  it('deleting the form deletes its counts', async () => {
    const { send, formId, orgId, tenantId } = await setup();
    await send([formEvent('submitted', [field('company')])]);
    expect(await __listFormDailyRowsForTests()).toHaveLength(1);
    expect(await deleteForm(tenantId, orgId, formId)).toBe(true);
    expect(await __listFormDailyRowsForTests()).toEqual([]);
  });
});
