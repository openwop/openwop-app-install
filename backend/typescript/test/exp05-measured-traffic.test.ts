/**
 * unique-kill: backend/typescript/src/features/experiments/experimentsService.ts — measuredTraffic counting a returning visitor once per day, or averaging a new page over the whole window
 *
 * Campaign Studio EXP-05 — the duration estimate can use the page's own traffic.
 *  - `GET …/experiments/:id/traffic` answers the daily rate of NEW visitors on the
 *    experiment's page over the last 14 whole UTC days: each visitor once, however
 *    often they returned; today is left out; a page first visited inside the window
 *    is averaged from that day.
 *  - Only that page's views count (`/p/<slug>`, `/blog/<slug>`, `/` for home), in
 *    this org, with a session key (a visitor who allowed analytics).
 *  - Nothing to go on is said as such: `no_visitors`, and `unsupported` for a target
 *    that keeps no traffic of its own (a funnel step). A deleted page takes its
 *    experiment with it, so the read is then the ordinary 404.
 *  - The read is org-scoped (404 for another org's experiment) and, for a page, needs
 *    Analytics, as the results do.
 *
 * Sabotage witness: see the PR. Each case names the break it catches.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { __putRawEventForTests, pageVisitorsInWindow } from '../src/features/analytics/analyticsService.js';
import { createPage, deletePage } from '../src/features/cms/cmsService.js';
import { createFunnel } from '../src/features/funnels/funnelsService.js';
import { pageSlugOfPath } from '../src/features/cms/pagePath.js';
import { measuredTraffic, TRAFFIC_WINDOW_DAYS, type MeasuredTraffic } from '../src/features/experiments/experimentsService.js';

let BASE: string;
let server: http.Server;
let n = 0;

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
  for (const id of ['experiments', 'analytics', 'funnels']) await setToggle(id, 'on');
}, 120_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Body { orgId?: string; experiment?: { experimentId: string }; traffic?: MeasuredTraffic; error?: string; details?: { reason?: string; feature?: string } }
interface Res { status: number; body: Body }
function client() {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const c of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(c); if (m?.[1]) cookie = m[1]; }
    const decoded: unknown = await res.json().catch(() => ({}));
    return { status: res.status, body: (decoded ?? {}) as Body };
  };
  return { get: (p: string) => call('GET', p), post: (p: string, b?: unknown) => call('POST', p, b) };
}

const X = (orgId: string, suffix = ''): string => `/host/openwop-app/experiments/orgs/${encodeURIComponent(orgId)}${suffix}`;
const ARMS = [{ key: 'control', ref: null, weight: 50 }, { key: 'b', ref: null, weight: 50 }];

/** A fixed "now": the window is the 14 whole days 1–14 June; 15 June is today. */
const NOW = '2026-06-15T10:30:00.000Z';
const day = (d: number, time = '12:00:00.000'): string => `2026-06-${String(d).padStart(2, '0')}T${time}Z`;

async function setup() {
  const tenantId = `org:exp05-${Date.now()}-${n++}`;
  const owner = client();
  expect((await owner.post('/host/openwop-app/test/login', { email: `exp05-${n++}@acme.test`, tenantId })).status).toBe(201);
  const orgId = (await owner.post('/host/openwop-app/orgs', { name: 'Client A' })).body.orgId as string;
  const otherOrgId = (await owner.post('/host/openwop-app/orgs', { name: 'Client B' })).body.orgId as string;
  const page = await createPage({ tenantId, orgId, title: `Spring ${n++}`, createdBy: 'u', sections: [{ type: 'hero', data: { heading: 'Hi' } }] });
  const created = await owner.post(X(orgId, '/experiments'), { name: 'Hero test', surface: { kind: 'cms.page', ref: page.pageId }, arms: ARMS });
  expect(created.status).toBe(201);
  return { tenantId, orgId, otherOrgId, owner, page, experimentId: created.body.experiment!.experimentId };
}

type S = Awaited<ReturnType<typeof setup>>;
const view = (s: S, sessionKey: string | undefined, ts: string, over: { path?: string; orgId?: string; type?: 'pageview' | 'event' | 'conversion' } = {}): Promise<void> =>
  __putRawEventForTests({
    eventId: `ev-exp05-${n++}`, tenantId: s.tenantId, orgId: over.orgId ?? s.orgId, type: over.type ?? 'pageview', ts,
    path: over.path ?? `/p/${s.page.slug}`, ...(sessionKey ? { sessionKey } : {}),
  });

describe('(pure) which page a public path shows', () => {
  it.each([
    ['/', 'home'], ['/pricing', 'pricing'], ['/p/spring-sale', 'spring-sale'], ['/blog/launch-notes', 'launch-notes'], ['/p/caf%C3%A9', 'café'],
    ['/p/spring-sale/extra', null], ['/p/', null], ['/dashboard', null], ['/p/%E0%A4%A', null], ['', null],
  ])('%s → %s', (path, slug) => {
    expect(pageSlugOfPath(path)).toBe(slug);
  });
});

describe('EXP-05 — measured traffic for an experiment on a page', () => {
  it('counts each visitor once over the 14 whole days before today, and leaves out everything that is not this page', async () => {
    const s = await setup();
    // 28 visitors, two on each of the 14 days; four of them come back on later days.
    for (let d = 1; d <= TRAFFIC_WINDOW_DAYS; d++) { await view(s, `v-${d}-a`, day(d)); await view(s, `v-${d}-b`, day(d, '23:59:59.999')); }
    for (const d of [2, 3, 9, 14]) await view(s, 'v-1-a', day(d));
    await view(s, 'v-3-a', day(8), { path: `/blog/${s.page.slug}` }); // the same page at its other address: still one visitor
    // None of these may count:
    await view(s, 'today', day(15, '00:00:00.000'));                    // today is not a whole day
    await view(s, 'before', '2026-05-31T23:59:59.999Z');                // before the window
    await view(s, undefined, day(5));                                   // no session key: did not allow analytics
    await view(s, 'elsewhere', day(5), { path: '/p/another-page' });    // another page
    await view(s, 'app', day(5), { path: `/dashboard/${s.page.slug}` });  // not a public page address
    await view(s, 'other-org', day(5), { orgId: s.otherOrgId });        // another org's page of the same slug
    await view(s, 'converted', day(5), { type: 'conversion' });         // not a page view
    const t = await measuredTraffic(s.tenantId, s.orgId, s.experimentId, NOW);
    expect(t).toEqual({ available: true, units: 28, days: 14, dailyUnits: 2, since: '2026-06-01T00:00:00.000Z', until: '2026-06-15T00:00:00.000Z' });
  });

  it('a page first visited inside the window is averaged from that day, and a quiet page keeps one decimal', async () => {
    const s = await setup();
    for (let i = 0; i < 9; i++) await view(s, `new-${i}`, day(12 + (i % 3), '08:00:00.000')); // 12, 13 and 14 June
    expect(await measuredTraffic(s.tenantId, s.orgId, s.experimentId, NOW))
      .toEqual({ available: true, units: 9, days: 3, dailyUnits: 3, since: '2026-06-12T00:00:00.000Z', until: '2026-06-15T00:00:00.000Z' });
    const quiet = await setup();
    await view(quiet, 'only', day(1, '00:00:00.000'));
    await view(quiet, 'second', day(9));
    await view(quiet, 'third', day(14));
    expect(await measuredTraffic(quiet.tenantId, quiet.orgId, quiet.experimentId, NOW)).toMatchObject({ available: true, units: 3, days: 14, dailyUnits: 0.2 });
    const one = await setup();
    await view(one, 'only', day(1));
    expect(await measuredTraffic(one.tenantId, one.orgId, one.experimentId, NOW)).toMatchObject({ available: true, units: 1, days: 14, dailyUnits: 0.1 });
  });

  it('nothing to go on is said as such: no visitors, a target with no traffic of its own; a deleted page takes the experiment with it', async () => {
    const s = await setup();
    await view(s, 'today-only', day(15));
    expect(await measuredTraffic(s.tenantId, s.orgId, s.experimentId, NOW)).toEqual({ available: false, reason: 'no_visitors' });
    await view(s, 'yesterday', day(14));
    await deletePage(s.tenantId, s.orgId, s.page.pageId);
    await expect(measuredTraffic(s.tenantId, s.orgId, s.experimentId, NOW)).rejects.toMatchObject({ code: 'not_found', httpStatus: 404 });
    // A funnel step keeps no page views of its own.
    const f = await setup();
    const funnel = await createFunnel({ tenantId: f.tenantId, orgId: f.orgId, createdBy: 'u', name: 'F', steps: [{ kind: 'landing', pageId: f.page.pageId, name: 'Land' }] });
    const step = await f.owner.post(X(f.orgId, '/experiments'), { name: 'Step test', surface: { kind: 'funnel.step', ref: `${funnel.funnelId}:${funnel.steps[0]!.stepId}` }, arms: [{ key: 'control', ref: null, weight: 50 }, { key: 'b', ref: f.page.pageId, weight: 50 }] });
    expect(step.status).toBe(201);
    await view(f, 'landed', day(14));
    expect(await measuredTraffic(f.tenantId, f.orgId, step.body.experiment!.experimentId, NOW)).toEqual({ available: false, reason: 'unsupported' });
  });

  it('the analytics read reports the first matching view, and nothing for an empty window', async () => {
    const s = await setup();
    await view(s, 'b', day(6));
    await view(s, 'a', day(4));
    const all = (): boolean => true;
    expect(await pageVisitorsInWindow(s.tenantId, s.orgId, all, day(1), day(15))).toEqual({ visitors: 2, firstAt: day(4) });
    expect(await pageVisitorsInWindow(s.tenantId, s.orgId, all, day(4), day(6))).toEqual({ visitors: 1, firstAt: day(4) }); // since is inclusive, until is not
    expect(await pageVisitorsInWindow(s.tenantId, s.orgId, all, day(7), day(15))).toEqual({ visitors: 0, firstAt: null });
    expect(await pageVisitorsInWindow(s.tenantId, s.otherOrgId, all, day(1), day(15))).toEqual({ visitors: 0, firstAt: null });
  });
});

describe('EXP-05 — the route', () => {
  it('answers the reading for the org that owns the experiment; another org and a missing id are the same 404', async () => {
    const s = await setup();
    const yesterday = `${new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)}T12:00:00.000Z`;
    await view(s, 'r-1', yesterday);
    await view(s, 'r-2', yesterday);
    const ok = await s.owner.get(X(s.orgId, `/experiments/${encodeURIComponent(s.experimentId)}/traffic`));
    expect(ok.status).toBe(200);
    expect(ok.body.traffic).toMatchObject({ available: true, units: 2, days: 1, dailyUnits: 2 });
    const cross = await s.owner.get(X(s.otherOrgId, `/experiments/${encodeURIComponent(s.experimentId)}/traffic`));
    const missing = await s.owner.get(X(s.orgId, '/experiments/exp%3Anope/traffic'));
    expect([cross.status, cross.body.error, missing.status, missing.body.error]).toEqual([404, 'not_found', 404, 'not_found']);
    expect(cross.body.traffic).toBeUndefined();
    // Signed out: refused before anything is read.
    expect((await client().get(X(s.orgId, `/experiments/${encodeURIComponent(s.experimentId)}/traffic`))).status).toBe(401);
  });

  it("a page's traffic comes from Analytics: with Analytics off the read is refused, not answered with zero", async () => {
    const s = await setup();
    await setToggle('analytics', 'off');
    try {
      const r = await s.owner.get(X(s.orgId, `/experiments/${encodeURIComponent(s.experimentId)}/traffic`));
      expect(r.status).toBe(403);
      expect(r.body.details).toMatchObject({ feature: 'analytics', reason: 'feature_disabled' });
      expect(r.body.traffic).toBeUndefined();
    } finally { await setToggle('analytics', 'on'); }
  });
});
