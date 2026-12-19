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

async function shop(): Promise<{ tenantId: string; orgId: string; productId: string; campaignId: string }> {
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
  return { tenantId, orgId, productId: product.productId, campaignId: campaign.id };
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
