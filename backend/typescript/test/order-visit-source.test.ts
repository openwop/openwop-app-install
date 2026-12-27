/**
 * A paid order says which visit bought it.
 *
 * The real path, end to end: a visitor allows analytics on the public consent lane,
 * the page view beacon records the campaign, the public checkout carries the visitor
 * key, the payment lands later with no browser behind it (`markAsPaid`, what the
 * Stripe webhook calls), and attribution finds the path from the campaign to the sale.
 *
 * Red when: the paid event has no session or campaign (the defect); a checkout
 * without consent keeps the key; a refused consent token fails the checkout; the
 * person's export or erasure misses the key on the order; an export by visitor key hands
 * over somebody's address; erasing a customer by email leaves their visit on the paid
 * event; erasing a visit restarts the clock on a guest's address; the operator's AI tools are
 * shown it; or an order with no visit stops recording its conversion. (A one-click
 * child keeping its parent's visit is in `adr0875-commerce-trust-live.test.ts`.)
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createOrder, createProduct, exportCommerceSubject, getOrder, GUEST_SHIPPING_RETENTION_DAYS, markAsPaid, purgeStaleGuestShipping, type Order } from '../src/features/commerce/commerceService.js';
import { buildCommerceSurface } from '../src/features/commerce/surface.js';
import { listConversions } from '../src/features/analytics/analyticsService.js';
import { loadAttributionContext } from '../src/features/campaign-intel/attribution.js';
import { createBrief, setKernel, updateBrief } from '../src/features/campaign-brief/briefService.js';
import { finalizeFromBrief } from '../src/features/campaign-orchestration/campaignService.js';
import { eraseSubject } from '../src/host/subjectErasure.js';
import { createContact } from '../src/features/crm/contactsService.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { readCustomerCohorts } from '../src/features/campaign-intel/customerCohorts.js';
import { linkSession } from '../src/features/analytics/identityLinkService.js';

let BASE: string; let server: http.Server; let n = 0;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_GEO_COUNTRY_HEADER; // unknown region ⇒ opt-in: only a recorded yes allows
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'commerce', 'crm', 'analytics', 'consent']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
}, 300_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Body { orgId?: string; subjectToken?: string; orderId?: string; recorded?: boolean }
async function post(path: string, body: unknown, cookie = ''): Promise<{ status: number; body: Body; cookie: string }> {
  const res = await fetch(`${BASE}/host/openwop-app${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  const session = getSetCookies(res.headers).map((c) => /(__session=[^;]+)/.exec(c)?.[1]).find(Boolean) ?? cookie;
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Body, cookie: session };
}

async function shop(): Promise<{ tenantId: string; orgId: string; productId: string; campaignId: string; cookie: string }> {
  const tenantId = `org:ovs-${Date.now()}-${n++}`;
  const login = await post('/test/login', { email: `ovs-${Date.now()}-${n++}@acme.test`, tenantId });
  expect(login.status).toBe(201);
  const org = await post('/orgs', { name: 'Source Shop' }, login.cookie);
  expect(org.status).toBe(201);
  const orgId = org.body.orgId!;
  const product = await createProduct({ tenantId, orgId, createdBy: 'u', type: 'digital', name: 'Course', price: 40, currency: 'USD' });
  const brief = await createBrief(tenantId, orgId, 'test', {
    name: 'August', objective: 'o', productName: 'p', personaIds: ['x'], messaging: { primaryValueProp: 'v' },
    channels: [{ type: 'ad_variants', enabled: true, config: {} }], utm: { campaign: 'aug' },
  });
  const kernel = { headline: 'H', supportingStatement: 'S', proofPoints: ['p'], primaryCta: 'go', secondaryCta: 'see', tone: 'warm', channelTones: {}, sourceDocIds: [], generatedAt: '2026-07-01T00:00:00Z' };
  await setKernel(tenantId, brief.id, kernel);
  await updateBrief(tenantId, brief.id, { status: 'confirmed' }, 'test');
  const campaign = await finalizeFromBrief(tenantId, { ...brief, kernel, status: 'confirmed' as const, utm: { campaign: 'aug' } }, 'test');
  return { tenantId, orgId, productId: product.productId, campaignId: campaign.id, cookie: login.cookie };
}

/** A visitor who allowed analytics and whose page view was recorded with its campaign. */
async function consentedVisitor(orgId: string): Promise<{ visitorKey: string; consentToken: string }> {
  const visitorKey = `vk-ovs-${n++}`;
  const granted = await post(`/public-consent/${orgId}`, { categories: { analytics: true } });
  expect(granted.status).toBe(201);
  const consentToken = granted.body.subjectToken!;
  const pv = await post(`/public-analytics/${orgId}/collect`, { type: 'pageview', path: '/p/launch', sessionKey: visitorKey, consentToken, utm: { source: 'news', campaign: 'aug' } });
  expect(pv.body.recorded).toBe(true);
  return { visitorKey, consentToken };
}
const checkout = (orgId: string, productId: string, extra: Record<string, unknown>) =>
  post(`/public-store/${orgId}/checkout`, { email: `buyer-${n++}@x.test`, lines: [{ productId, quantity: 1 }], ...extra });
const paidEvent = async (tenantId: string, orgId: string, orderId: string) =>
  (await listConversions(tenantId, orgId)).find((e) => e.name === 'commerce.order.paid' && e.props?.orderId === orderId);

describe('the visit behind a paid order', () => {
  it('a consented checkout is credited to its campaign when the payment lands', async () => {
    const { tenantId, orgId, productId, campaignId } = await shop();
    const v = await consentedVisitor(orgId);
    const co = await checkout(orgId, productId, { ...v, utm: { source: 'news', campaign: 'aug', junk: 'x' }, referrer: 'https://social.example/p?token=secret' });
    expect(co.status, JSON.stringify(co.body)).toBe(201);
    const orderId = co.body.orderId!;
    expect((await getOrder(tenantId, orgId, orderId))?.source).toEqual({ visitorKey: v.visitorKey, utm: { source: 'news', campaign: 'aug' }, referrer: 'https://social.example/p' });

    await markAsPaid(tenantId, orgId, orderId, 'pi_later', { actor: 'webhook' });
    expect(await paidEvent(tenantId, orgId, orderId)).toMatchObject({ type: 'conversion', sessionKey: v.visitorKey, utm: { source: 'news', campaign: 'aug' }, props: { total: 40, currency: 'USD' } });

    const { paths } = await loadAttributionContext(tenantId, orgId);
    expect(paths).toHaveLength(1);
    expect(paths[0]!.touches.map((x) => x.campaignId)).toEqual([campaignId]);
    expect(paths[0]!.value).toEqual({ minor: 4000, currency: 'USD' });
  });

  it('without consent, or with a token the server refuses, the sale is recorded with no visitor', async () => {
    const { tenantId, orgId, productId } = await shop();
    const refusals = [
      { visitorKey: 'vk-no-choice', utm: { campaign: 'aug' } },
      { visitorKey: 'vk-bad-token', consentToken: 'not-a-token', utm: { campaign: 'aug' } },
      {},
    ];
    for (const extra of refusals) {
      const co = await checkout(orgId, productId, extra);
      expect(co.status, JSON.stringify(co.body)).toBe(201);
      const orderId = co.body.orderId!;
      expect(await getOrder(tenantId, orgId, orderId)).not.toHaveProperty('source');
      await markAsPaid(tenantId, orgId, orderId, `pi_${orderId}`, { actor: 'webhook' });
      const ev = await paidEvent(tenantId, orgId, orderId);
      expect(ev).toMatchObject({ type: 'conversion', props: { total: 40 } });
      expect(ev).not.toHaveProperty('sessionKey');
      expect(ev).not.toHaveProperty('utm');
    }
  });

  it('with analytics off for the workspace, a consented checkout keeps no visit', async () => {
    const { tenantId, orgId, productId } = await shop();
    const v = await consentedVisitor(orgId);
    await saveConfig({ ...getToggleDefault('analytics')!, status: 'on', tenantOverrides: { [tenantId]: { status: 'off' } } }, 'test');
    const co = await checkout(orgId, productId, { ...v, utm: { campaign: 'aug' } });
    expect(co.status, JSON.stringify(co.body)).toBe(201);
    expect(await getOrder(tenantId, orgId, co.body.orderId!)).not.toHaveProperty('source');
  });

  it('export finds the order by the visitor key; erasure removes the visit and keeps the sale', async () => {
    const { tenantId, orgId, productId } = await shop();
    const source = { visitorKey: 'vk-erase-me', utm: { campaign: 'aug' } };
    const mine = await createOrder({ tenantId, orgId, createdBy: 'public:guest', source, lines: [{ productId, quantity: 1 }] });
    const other = await createOrder({ tenantId, orgId, createdBy: 'public:guest', source: { visitorKey: 'vk-someone-else' }, lines: [{ productId, quantity: 1 }] });
    expect((await exportCommerceSubject(tenantId, 'vk-erase-me')).orders?.map((o) => o.orderId)).toEqual([mine.orderId]);

    expect((await eraseSubject(tenantId, 'vk-erase-me')).failed).toBe(0);
    const after = await getOrder(tenantId, orgId, mine.orderId);
    expect(after).not.toHaveProperty('source');
    expect(after?.total).toBe(mine.total);
    expect((await getOrder(tenantId, orgId, other.orderId))?.source).toEqual({ visitorKey: 'vk-someone-else' });
  });

  it('an export by visitor key alone gives the order id and the visit, never the address', async () => {
    const { tenantId, orgId, productId } = await shop();
    const contact = await createContact({ tenantId, name: 'Ann', email: `ann-${n++}@x.test` });
    const source = { visitorKey: 'vk-shared-browser', utm: { campaign: 'aug' } };
    const o = await createOrder({
      tenantId, orgId, createdBy: 'public:guest', contactId: contact.contactId, source,
      shippingAddress: { name: 'Ann', line1: '1 High St', country: 'GB' }, lines: [{ productId, quantity: 1 }],
    });
    expect((await exportCommerceSubject(tenantId, 'vk-shared-browser')).orders).toEqual([{ orderId: o.orderId, source }]);
    // The customer's own key still gives the whole order.
    expect((await exportCommerceSubject(tenantId, contact.contactId)).orders).toEqual([await getOrder(tenantId, orgId, o.orderId)]);
  });

  it("erasing a customer by email takes their visit off the order's paid event too, and keeps the sale", async () => {
    const { tenantId, orgId, productId } = await shop();
    const place = async (email: string, visitorKey: string): Promise<string> => {
      const contact = await createContact({ tenantId, name: 'C', email });
      const o = await createOrder({ tenantId, orgId, createdBy: 'public:guest', contactId: contact.contactId, source: { visitorKey, utm: { campaign: 'aug' }, referrer: 'https://social.example/p' }, lines: [{ productId, quantity: 1 }] });
      await markAsPaid(tenantId, orgId, o.orderId, `pi_${o.orderId}`, { actor: 'webhook' });
      return o.orderId;
    };
    const email = `erase-${n++}@x.test`;
    const mine = await place(email, 'vk-erased-buyer');
    const other = await place(`keep-${n++}@x.test`, 'vk-other-buyer');
    expect(await paidEvent(tenantId, orgId, mine)).toMatchObject({ sessionKey: 'vk-erased-buyer', utm: { campaign: 'aug' } });

    expect((await eraseSubject(tenantId, email)).failed).toBe(0);
    const ev = await paidEvent(tenantId, orgId, mine);
    expect(ev).toMatchObject({ type: 'conversion', props: { orderId: mine, total: 40 } });
    for (const gone of ['sessionKey', 'utm', 'referrer']) expect(ev).not.toHaveProperty(gone);
    expect(await getOrder(tenantId, orgId, mine)).not.toHaveProperty('source');
    expect(await paidEvent(tenantId, orgId, other)).toMatchObject({ sessionKey: 'vk-other-buyer', utm: { campaign: 'aug' } });
  });

  it("erasing a visit does not restart the clock on a guest's address", async () => {
    const { tenantId, orgId, productId } = await shop();
    const o = await createOrder({ tenantId, orgId, createdBy: 'public:guest', source: { visitorKey: 'vk-guest' }, shippingAddress: { name: 'Guest', line1: '1 High St', country: 'GB' }, lines: [{ productId, quantity: 1 }] });
    // An order placed just outside the window.
    const old = new Date(Date.now() - (GUEST_SHIPPING_RETENTION_DAYS + 1) * 86_400_000).toISOString();
    await new DurableCollection<Order>('commerce:order', (r) => r.orderId, undefined, (r) => r.tenantId).put({ ...o, createdAt: old, updatedAt: old });

    expect((await eraseSubject(tenantId, 'vk-guest')).failed).toBe(0);
    const erased = await getOrder(tenantId, orgId, o.orderId);
    expect(erased).not.toHaveProperty('source');
    expect(erased?.updatedAt).toBe(old);
    await purgeStaleGuestShipping();
    expect((await getOrder(tenantId, orgId, o.orderId))?.shippingAddress).toEqual({ line1: '[redacted]', country: 'GB' });
  });

  it('the store assistant surface never shows the visitor key', async () => {
    const { tenantId, orgId, productId } = await shop();
    const o = await createOrder({ tenantId, orgId, createdBy: 'public:guest', source: { visitorKey: 'vk-hidden' }, lines: [{ productId, quantity: 1 }] });
    const surface = buildCommerceSurface({ tenantId });
    const seen = await surface.getOrder!({ orgId, orderId: o.orderId });
    expect(JSON.stringify(seen)).toContain(o.orderId);
    expect(JSON.stringify(seen)).not.toContain('vk-hidden');
  });
});

// ADR 1343 D3/D4 (ANL-12): cohorts and observed lifetime value, read from these orders.
// Red when: refunds do not lower value; currencies are added together; the month
// that has not ended is drawn as a drop (or not marked); a fully refunded order makes
// a customer; a guest order joins a cohort; 19 customers get an average; the source
// ignores the first touch, or the order's own source, or drops the `unknown` row;
// the route skips the org scope or takes a time zone it cannot use.
describe('ADR 1343 — customer cohorts and lifetime value', () => {
  const rows = new DurableCollection<Order>('commerce:order', (r) => r.orderId, undefined, (r) => r.tenantId);
  type Shop = Awaited<ReturnType<typeof shop>>;
  async function sale(s: Shop, contactId: string | undefined, paidAt: string, over: Partial<Order> = {}): Promise<void> {
    const o = await createOrder({ tenantId: s.tenantId, orgId: s.orgId, createdBy: 'test', lines: [{ productId: s.productId, quantity: 1 }] });
    const { contactId: _drop, ...rest } = o;
    await rows.put({ ...rest, ...(contactId ? { contactId } : {}), status: 'paid', paidAt, createdAt: paidAt, updatedAt: paidAt, ...over });
  }
  const person = async (s: Shop, name: string) => (await createContact({ tenantId: s.tenantId, orgId: s.orgId, name, email: `${name}-${n++}@x.test` })).contactId;
  const NOW = new Date('2026-12-15T12:00:00Z');

  it('refunds lower value, currencies stay apart, the open month is marked open, guests and full refunds join no cohort', async () => {
    const s = await shop();
    const [ann, ben, cat, dee] = [await person(s, 'ann'), await person(s, 'ben'), await person(s, 'cat'), await person(s, 'dee')];
    await sale(s, ann, '2026-09-03T10:00:00Z');
    await sale(s, ann, '2026-09-20T10:00:00Z');
    await sale(s, ann, '2026-11-02T10:00:00Z', { status: 'partially_refunded', refundedAmount: 15 });
    await sale(s, ben, '2026-09-10T10:00:00Z', { currency: 'EUR', total: 30 });
    await sale(s, ben, '2026-12-01T10:00:00Z');
    await sale(s, undefined, '2026-09-11T10:00:00Z');
    await sale(s, cat, '2026-10-01T10:00:00Z', { status: 'refunded', refundedAmount: 40 });
    await sale(s, dee, '2026-12-02T10:00:00Z');

    const r = await readCustomerCohorts(s.tenantId, s.orgId, { now: NOW });
    expect(r.openMonth).toBe('2026-12');
    expect(r.coverage).toMatchObject({ ordersWithoutContact: 1, customers: 3 });
    expect(r.cohorts.map((c) => [c.cohort, c.size])).toEqual([['2026-12', 1], ['2026-09', 2]]);
    const sep = r.cohorts[1]!;
    expect(sep.retention).toEqual([
      { month: 0, active: 1, share: 0.5, open: false },
      { month: 1, active: 0, share: 0, open: false },
      { month: 2, active: 1, share: 0.5, open: false },
      { month: 3, active: 1, share: 0.5, open: true },
    ]);
    expect(sep.value).toEqual([
      { currency: 'EUR', totalMinor: 3000, customers: 1, perCustomerMinor: null },
      { currency: 'USD', totalMinor: 4000 + 4000 + 2500 + 4000, customers: 2, perCustomerMinor: null },
    ]);
    expect(r.cohorts[0]!.retention).toEqual([{ month: 0, active: 0, share: 0, open: true }]);
  });

  it('a lifetime value needs 20 customers old enough; 19 show their count and no average; unknown is always a row', async () => {
    const s = await shop();
    for (let i = 0; i < 20; i += 1) await sale(s, await person(s, `cpc${i}`), '2026-01-10T10:00:00Z', { source: { visitorKey: `vk-c${i}`, utm: { medium: 'CPC' } } });
    for (let i = 0; i < 19; i += 1) await sale(s, await person(s, `em${i}`), '2026-02-10T10:00:00Z', { source: { visitorKey: `vk-e${i}`, utm: { medium: 'email' } } });
    const r = await readCustomerCohorts(s.tenantId, s.orgId, { now: NOW });
    const row = (src: string) => r.sources.find((x) => x.source === src)!;
    expect(row('cpc').customers).toBe(20);
    expect(row('cpc').ltv).toEqual([
      { months: 3, eligible: 20, value: [{ currency: 'USD', avgMinor: 4000 }] },
      { months: 6, eligible: 20, value: [{ currency: 'USD', avgMinor: 4000 }] },
      { months: 12, eligible: 0, value: [] },
    ]);
    expect(row('email').ltv[0]).toEqual({ months: 3, eligible: 19, value: [{ currency: 'USD', avgMinor: null }] });
    expect(row('unknown')).toEqual({ source: 'unknown', customers: 0, ltv: [{ months: 3, eligible: 0, value: [] }, { months: 6, eligible: 0, value: [] }, { months: 12, eligible: 0, value: [] }] });
    const only = await readCustomerCohorts(s.tenantId, s.orgId, { now: NOW, source: 'email' });
    expect(only.cohorts.map((c) => [c.cohort, c.size])).toEqual([['2026-02', 19]]);
  });

  it('the source is the first touch before the first order; the signup basis shows who later bought', async () => {
    const s = await shop();
    const v = { visitorKey: `vk-coh-${n++}`, consentToken: (await post(`/public-consent/${s.orgId}`, { categories: { analytics: true } })).body.subjectToken! };
    expect((await post(`/public-analytics/${s.orgId}/collect`, { type: 'pageview', path: '/p/x', sessionKey: v.visitorKey, consentToken: v.consentToken, utm: { source: 'fb', medium: 'Social', campaign: 'aug' } })).body.recorded).toBe(true);
    const eve = await person(s, 'eve');
    await person(s, 'fay');
    expect(await linkSession(s.tenantId, v.visitorKey, eve, 'form-submit')).not.toBeNull();
    await sale(s, eve, new Date(Date.now() + 1000).toISOString(), { source: { visitorKey: v.visitorKey, utm: { medium: 'email' } } });
    const r = await readCustomerCohorts(s.tenantId, s.orgId);
    // The visit's touch comes before the order, so the order's own `email` does not win.
    expect(r.sources.filter((x) => x.customers > 0).map((x) => [x.source, x.customers])).toEqual([['social', 1]]);
    expect(r.coverage.customersWithTouch).toBe(1);
    const signup = await readCustomerCohorts(s.tenantId, s.orgId, { basis: 'signup' });
    expect(signup.cohorts.map((c) => [c.size, c.buyers])).toEqual([[2, 1]]);
  });

  it('the route checks the org and the time zone, and answers per org', async () => {
    const s = await shop();
    const d = getToggleDefault('campaign-intel'); if (d) await saveConfig({ ...d, status: 'on' }, 'test');
    const get = async (q: string, cookie = s.cookie) => { const res = await fetch(`${BASE}/host/openwop-app/campaign-intel/orgs/${s.orgId}/cohorts${q}`, { headers: { cookie } }); return { status: res.status, body: await res.json() as Record<string, unknown> }; };
    expect((await get('?tz=Not/AZone')).status).toBe(400);
    expect((await get('?basis=forecast')).status).toBe(400);
    const stranger = await post('/test/login', { email: `coh-x-${n++}@acme.test`, tenantId: `org:coh-other-${n++}` });
    expect([403, 404]).toContain((await get('', stranger.cookie)).status);
    const ok = await get('?tz=America/New_York');
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ status: 'ok', timeZone: 'America/New_York', basis: 'purchase', note: 'computed_from_data_held_today' });
  });
});
