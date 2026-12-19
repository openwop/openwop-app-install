/**
 * unique-kill: backend/typescript/src/features/analytics/analyticsService.ts — the tracking check counting any conversion as a form, taking the first arrival, or reading another organisation
 *
 * Campaign Studio ANL-06 — the tracking check: the last arrival of a page view, a
 * stored form submission and a paid order, per org.
 *
 * Unit cases on the pure fold, then the real app.
 *
 * Sabotage (analyticsService.ts / routes.ts), one at a time: counting ANY conversion
 * as a form reds 1 and 4; taking the first arrival in place of the last reds 2;
 * dropping the org filter reds 5; dropping the route's authz reds 6.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { foldTrackingCheck, recordEvent, type TrackingCheck } from '../src/features/analytics/analyticsService.js';

const NONE = [
  { signal: 'pageview', lastAt: null, count: 0 },
  { signal: 'form', lastAt: null, count: 0 },
  { signal: 'purchase', lastAt: null, count: 0 },
];

describe('ANL-06 — foldTrackingCheck', () => {
  it('1. nothing recorded: all three signals, none arrived; other events prove nothing', () => {
    expect(foldTrackingCheck([])).toEqual(NONE);
    expect(foldTrackingCheck([
      { type: 'event', name: 'form.submitted', ts: '2026-12-01T00:00:00.000Z' }, // not a conversion
      { type: 'conversion', name: 'signup', ts: '2026-12-01T00:00:00.000Z' },     // some other conversion
      { type: 'conversion', ts: '2026-12-01T00:00:00.000Z' },                       // unnamed
    ])).toEqual(NONE);
  });

  it('2. each signal reports its LAST arrival and how many are retained', () => {
    expect(foldTrackingCheck([
      { type: 'pageview', ts: '2026-12-03T00:00:00.000Z' },
      { type: 'pageview', ts: '2026-12-05T00:00:00.000Z' },
      { type: 'pageview', ts: '2026-12-04T00:00:00.000Z' },
      { type: 'conversion', name: 'form.submitted', ts: '2026-12-02T00:00:00.000Z' },
      { type: 'conversion', name: 'commerce.order.paid', ts: '2026-12-06T00:00:00.000Z' },
      { type: 'conversion', name: 'commerce.order.paid', ts: '2026-12-01T00:00:00.000Z' },
    ])).toEqual([
      { signal: 'pageview', lastAt: '2026-12-05T00:00:00.000Z', count: 3 },
      { signal: 'form', lastAt: '2026-12-02T00:00:00.000Z', count: 1 },
      { signal: 'purchase', lastAt: '2026-12-06T00:00:00.000Z', count: 2 },
    ]);
  });
});

let BASE: string;
let server: http.Server;
let n = 0;

function client() {
  let cookie = '';
  return async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const h = res.headers as { getSetCookie?: () => string[] };
    for (const c of typeof h.getSetCookie === 'function' ? h.getSetCookie() : []) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    return { status: res.status, body: (await res.json().catch(() => undefined)) as T };
  };
}
async function ownerWithOrg(): Promise<{ call: ReturnType<typeof client>; orgId: string; tenantId: string }> {
  const call = client();
  const su = await call<{ user?: { tenantId?: string } }>('POST', '/host/openwop-app/test/login', { email: `trk-${Date.now()}-${n++}@acme.test` });
  expect(su.status).toBe(201);
  const org = await call<{ orgId: string }>('POST', '/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status).toBe(201);
  return { call, orgId: org.body.orgId, tenantId: su.body.user?.tenantId ?? '' };
}
const check = (orgId: string): string => `/host/openwop-app/analytics/orgs/${orgId}/tracking-check`;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'analytics']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

describe('ANL-06 — the tracking check route', () => {
  it('3. a new org: nothing has arrived, and nothing was purged', async () => {
    const { call, orgId } = await ownerWithOrg();
    const r = await call<TrackingCheck>('GET', check(orgId));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ signals: NONE, retainedSince: null });
  });

  it('4. a page view from the beacon and a server-recorded form and order each show; a browser cannot fake the last two', async () => {
    const { call, orgId, tenantId } = await ownerWithOrg();
    const anon = client();
    expect((await anon('POST', `/host/openwop-app/public-analytics/${orgId}/collect`, { type: 'pageview', path: '/p', sessionKey: 's1' })).status).toBe(201);
    // The beacon refuses the server-recorded names, so this adds no form line.
    await anon('POST', `/host/openwop-app/public-analytics/${orgId}/collect`, { type: 'conversion', name: 'form.submitted', sessionKey: 's1' });
    // Some other conversion from the beacon is recorded, and is neither a form nor a purchase.
    expect((await anon('POST', `/host/openwop-app/public-analytics/${orgId}/collect`, { type: 'conversion', name: 'signup', sessionKey: 's1' })).status).toBe(201);
    let r = await call<TrackingCheck>('GET', check(orgId));
    expect(r.body.signals.map((s) => [s.signal, s.count])).toEqual([['pageview', 1], ['form', 0], ['purchase', 0]]);
    expect(r.body.signals[0]!.lastAt).toMatch(/^\d{4}-\d\d-\d\dT/);

    await recordEvent({ tenantId, orgId, raw: { type: 'conversion', name: 'form.submitted' } });
    await recordEvent({ tenantId, orgId, raw: { type: 'conversion', name: 'commerce.order.paid' } });
    r = await call<TrackingCheck>('GET', check(orgId));
    expect(r.body.signals.map((s) => [s.signal, s.count])).toEqual([['pageview', 1], ['form', 1], ['purchase', 1]]);
    for (const s of r.body.signals) expect(s.lastAt, s.signal).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('5. another org of the same workspace sees none of it', async () => {
    const { call, orgId, tenantId } = await ownerWithOrg();
    await recordEvent({ tenantId, orgId, raw: { type: 'pageview', path: '/p' } });
    const other = await call<{ orgId: string }>('POST', '/host/openwop-app/orgs', { name: 'Second client' });
    expect(other.status).toBe(201);
    expect((await call<TrackingCheck>('GET', check(other.body.orgId))).body.signals).toEqual(NONE);
    expect((await call<TrackingCheck>('GET', check(orgId))).body.signals[0]).toMatchObject({ signal: 'pageview', count: 1 });
  });

  it('6. a signed-out caller and a stranger are refused', async () => {
    const { orgId } = await ownerWithOrg();
    expect((await client()('GET', check(orgId))).status).toBe(401);
    const stranger = await ownerWithOrg();
    const r = await stranger.call<{ signals?: unknown }>('GET', check(orgId));
    expect([403, 404]).toContain(r.status);
    expect(r.body?.signals).toBeUndefined();
  });
});
