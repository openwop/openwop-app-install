/**
 * E-Commerce (ADR 0177) — ROUTE harness: toggle gating, product CRUD, order create +
 * the lifecycle state machine (pay→inventory decrement, refund→restore, cancel guard,
 * fulfillment→delivered flips to fulfilled), RBAC, IDOR, CRM contactId validation.
 */
import http from 'node:http';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createContact, deleteContact, getContact } from '../src/features/crm/contactsService.js';
import { createCompany, createDeal } from '../src/features/crm/crmEntitiesService.js';
import type { Cart, Coupon, Order, Product } from '../src/features/commerce/commerceService.js';
import { setSecret } from '../src/byok/secretResolver.js';
import { getProductSubscription, __putSubscriptionForTest } from '../src/features/commerce/subscriptions.js';
import * as stripeApi from '../src/host/stripe/stripeApi.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { buildHostSurfaceBundle } from '../src/host/inMemorySurfaces.js';
import { createScopedAgentToolProvider } from '../src/host/agentToolProvider.js';
import { COMMERCE_CREATE_QUOTE_TOOL_ID } from '../src/features/commerce/agentTools.js';
import { clearRetentionHold, setRetentionHold } from '../src/host/retentionHold.js';
import { OpenwopError } from '../src/types.js';
import type { Affiliate, Payout } from '../src/features/commerce/affiliate.js';

function portOf(s: http.Server): number {
  const a = s.address();
  if (a === null || typeof a === 'string') throw new Error('server is not listening on a TCP port');
  return a.port;
}
let BASE: string; let server: http.Server;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${portOf(server)}`; res(); }); });
  const u = getToggleDefault('users'); if (u) await saveConfig({ ...u, status: 'on' }, 'test');
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

/** The host error envelope (`middleware/errorEnvelope.ts`). */
interface ErrBody { error?: string; message?: string; details?: Record<string, unknown> }
interface Res<T> { status: number; body: T }
interface Client {
  get: <T = ErrBody>(p: string) => Promise<Res<T>>;
  post: <T = ErrBody>(p: string, b?: unknown) => Promise<Res<T>>;
  patch: <T = ErrBody>(p: string, b?: unknown) => Promise<Res<T>>;
  put: <T = ErrBody>(p: string, b?: unknown) => Promise<Res<T>>;
  del: <T = ErrBody>(p: string) => Promise<Res<T>>;
}
function client(): Client {
  let cookie = '';
  // The ONE deserialization boundary: `res.json()` is untyped, so each call site names the
  // body it expects (the product's exported row type where one exists, else a narrow local
  // interface). A 204 / non-JSON body reads as `null`.
  const call = async <T,>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const sc of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(sc); if (m) cookie = m[1]; }
    const text = await res.text();
    let out: T;
    try { out = JSON.parse(text || 'null'); } catch { out = JSON.parse('null'); }
    return { status: res.status, body: out };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), patch: (p, b) => call('PATCH', p, b), put: (p, b) => call('PUT', p, b), del: (p) => call('DELETE', p) };
}
/** Login + org bodies (the test-auth and orgs routes). */
interface LoginBody extends ErrBody { user: { userId: string; tenantId: string } }
interface OrgBody extends ErrBody { orgId: string }
let n = 0;
const enable = async (id: string, status: 'on' | 'off') => { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status }, 'test'); };
async function ownerWithMember(role: string): Promise<{ owner: Client; member: Client; memberId: string; orgId: string; tenantId: string }> {
  const tenantId = `org:test-${Date.now()}-${n++}`;
  const owner = client(); await owner.post<LoginBody>('/host/openwop-app/test/login', { email: `co-${Date.now()}-${n++}@acme.test`, tenantId });
  const member = client(); const mr = await member.post<LoginBody>('/host/openwop-app/test/login', { email: `co-${Date.now()}-${n++}@acme.test`, tenantId });
  const org = await owner.post<OrgBody>('/host/openwop-app/orgs', { name: 'Shop' }); const orgId = org.body.orgId;
  await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'M', subject: mr.body.user.userId, roles: [role] });
  return { owner, member, memberId: mr.body.user.userId, orgId, tenantId };
}
/** The public storefront's product projection (commerce/routes.ts) — operational fields are never present. */
interface PublicProductBody { productId: string; name: string; inventory?: undefined; cost?: undefined }
const c = (orgId: string, suffix = '') => `/host/openwop-app/commerce/orgs/${encodeURIComponent(orgId)}${suffix}`;

describe('commerce — toggle gating', () => {
  it('404s when off', async () => {
    await enable('commerce', 'off');
    try {
      const { owner, orgId } = await ownerWithMember('viewer');
      const r = await owner.get<{ products: Product[] } & ErrBody>(c(orgId, '/products'));
      expect(r.status).toBe(404);
      expect(r.body.message).toMatch(/not enabled for this tenant/);
    } finally {
      await enable('commerce', 'on');
    }
  });
});

describe('commerce — product CRUD + order lifecycle', () => {
  it('creates a physical product, orders it (reserves stock at create), pays, refunds (restores)', async () => {
    await enable('commerce', 'on');
    const { owner, orgId } = await ownerWithMember('owner');
    const prod = await owner.post<Product & ErrBody>(c(orgId, '/products'), { type: 'physical', name: 'Widget', price: 25, currency: 'USD', inventory: 10 });
    expect(prod.status, JSON.stringify(prod.body)).toBe(201);
    const productId = prod.body.productId;

    const order = await owner.post<Order & ErrBody>(c(orgId, '/orders'), { lines: [{ productId, quantity: 3 }] });
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    expect(order.body.subtotal).toBe(75);
    expect(order.body.status).toBe('pending');
    const orderId = order.body.orderId;
    expect((await owner.get<Product & ErrBody>(c(orgId, `/products/${productId}`))).body.inventory).toBe(7); // C5: reserved at create

    const paid = await owner.post<Order & ErrBody>(c(orgId, `/orders/${orderId}/pay`), { paymentIntentId: 'pi_ext_123' });
    expect(paid.body.status).toBe('paid');
    expect(paid.body.paymentIntentId).toBe('pi_ext_123');
    expect((await owner.get<Product & ErrBody>(c(orgId, `/products/${productId}`))).body.inventory).toBe(7); // pay consumes the reservation

    const refunded = await owner.post<Order & ErrBody>(c(orgId, `/orders/${orderId}/refund`), {});
    expect(refunded.body.status).toBe('refunded');
    const stored = (await owner.get<Order & ErrBody>(c(orgId, `/orders/${orderId}`))).body; // money truth = the persisted row
    expect(stored.status).toBe('refunded');
    expect(stored.refundedAmount).toBe(75);
    expect((await owner.get<Product & ErrBody>(c(orgId, `/products/${productId}`))).body.inventory).toBe(10); // restored
  });

  it('fulfillment → delivered flips the order to fulfilled; lifecycle guards hold', async () => {
    await enable('commerce', 'on');
    const { owner, orgId } = await ownerWithMember('owner');
    const prod = await owner.post<Product & ErrBody>(c(orgId, '/products'), { type: 'digital', name: 'Ebook', price: 9 });
    const order = await owner.post<Order & ErrBody>(c(orgId, '/orders'), { lines: [{ productId: prod.body.productId, quantity: 1 }] });
    const orderId = order.body.orderId;
    // cannot fulfill a pending (unpaid) order
    const early = await owner.post<Order & ErrBody>(c(orgId, `/orders/${orderId}/fulfillment`), { fulfillmentStatus: 'shipped' });
    expect(early.status).toBe(409);
    expect(early.body.message).toMatch(/Fulfillment applies to a paid order/);
    await owner.post<Order & ErrBody>(c(orgId, `/orders/${orderId}/pay`), { paymentIntentId: 'pi_x' });
    const delivered = await owner.post<Order & ErrBody>(c(orgId, `/orders/${orderId}/fulfillment`), { fulfillmentStatus: 'delivered' });
    expect(delivered.body.fulfillmentStatus).toBe('delivered');
    expect(delivered.body.status).toBe('fulfilled');
    // cannot cancel a fulfilled order (only pending)
    const cancel = await owner.post<Order & ErrBody>(c(orgId, `/orders/${orderId}/cancel`), {});
    expect(cancel.status).toBe(409);
    expect(cancel.body.message).toMatch(/Only a pending order can be canceled/);
    expect((await owner.get<Order & ErrBody>(c(orgId, `/orders/${orderId}`))).body.status).toBe('fulfilled');
  });

  it('rejects a foreign contactId + an order with an unknown product', async () => {
    await enable('commerce', 'on');
    const { owner, orgId, tenantId } = await ownerWithMember('owner');
    const prod = await owner.post<Product & ErrBody>(c(orgId, '/products'), { type: 'service', name: 'Svc', price: 5 });
    const lines = [{ productId: prod.body.productId, quantity: 1 }];
    // A REAL contact in ANOTHER tenant (a missing id would only prove 404-on-missing).
    const foreign = await createContact({ tenantId: `org:foreign-${Date.now()}-${n++}`, name: 'Elsewhere' });
    const own = await createContact({ tenantId, name: 'Mine' });
    const rejected = await owner.post<Order & ErrBody>(c(orgId, '/orders'), { contactId: foreign.contactId, lines });
    expect(rejected.status).toBe(400);
    expect(rejected.body.message).toMatch(/contactId does not reference a contact in this tenant/);
    // Positive control: the same request with this tenant's contact goes through.
    const ok = await owner.post<Order & ErrBody>(c(orgId, '/orders'), { contactId: own.contactId, lines });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.contactId).toBe(own.contactId);
    const unknown = await owner.post<Order & ErrBody>(c(orgId, '/orders'), { lines: [{ productId: 'prod:nope', quantity: 1 }] });
    expect(unknown.status).toBe(400);
    expect(unknown.body.message).toMatch(/Product not found: prod:nope/);
  });
});

describe('commerce — the contact on an order, quote or subscription (ADR 1256 D2)', () => {
  it('is one the caller can see, in the store\'s own client; anything else reads as missing', async () => {
    await enable('commerce', 'on');
    const { owner, member, memberId, orgId, tenantId } = await ownerWithMember('editor');
    const orgB = (await owner.post<OrgBody>('/host/openwop-app/orgs', { name: 'Bravo' })).body.orgId;
    const a = (await createContact({ tenantId, name: 'Ann', orgId })).contactId;
    const b = (await createContact({ tenantId, name: 'Bob', orgId: orgB })).contactId;
    const none = (await createContact({ tenantId, name: 'Nia' })).contactId;
    const prod = await owner.post<Product & ErrBody>(c(orgId, '/products'), { type: 'digital', name: 'Monthly', price: 9, currency: 'USD', subscription: { enabled: true, intervals: ['monthly'] } });
    const { productId } = prod.body;
    const lines = [{ productId, quantity: 1 }];
    const refusal = 'contactId does not reference a contact in this tenant.';
    const lanes: Array<[string, Record<string, unknown>]> = [['/orders', { lines }], ['/quotes', { lines }], ['/subscriptions', { productId, interval: 'monthly' }], ['/cart/checkout', {}]];
    for (const [path, body] of lanes) {
      const as = async (who: Client, contactId: string): Promise<[number, string | undefined]> => {
        if (path === '/cart/checkout') await who.put(c(orgId, `/cart/items/${productId}`), { quantity: 1 });
        const r = await who.post<ErrBody>(c(orgId, path), { ...body, contactId });
        return [r.status, r.status === 201 ? undefined : r.body.message];
      };
      for (const id of ['crm:does-not-exist', b, none]) expect(await as(member, id), `${path} as a member`).toEqual([400, refusal]);
      expect(await as(owner, b), `${path} as an admin, another client's contact`).toEqual([400, refusal]);
      expect(await as(member, a), path).toEqual([201, undefined]);
      expect(await as(owner, none), `${path} as an admin, not assigned`).toEqual([201, undefined]);
    }
    // The workflow steps and the chat tool answer as the routes do.
    const scope = { tenantId, runId: `run-link-${n++}`, actingUserId: memberId };
    const shop = buildHostSurfaceBundle(scope).features.commerce!;
    const draft = async (contactId: string): Promise<string> => JSON.stringify(await createScopedAgentToolProvider(scope).executeTool({ name: COMMERCE_CREATE_QUOTE_TOOL_ID, input: { orgId, lines, contactId } }));
    for (const id of [b, none]) {
      await expect(shop.createOrder!({ orgId, lines, contactId: id })).rejects.toMatchObject({ httpStatus: 400, message: refusal });
      await expect(shop.createQuote!({ orgId, lines, contactId: id })).rejects.toMatchObject({ httpStatus: 400, message: refusal });
      expect(await draft(id)).toContain(refusal);
    }
    await expect(shop.createOrder!({ orgId, lines, contactId: a })).resolves.toMatchObject({ order: { contactId: a } });
    await expect(shop.createQuote!({ orgId, lines, contactId: a })).resolves.toMatchObject({ quote: { contactId: a } });
    expect(await draft(a)).toContain('Quote drafted');
  });
});

describe('commerce — the buyers a quote or a price list names (ADR 1256 D2)', () => {
  it('a quote names a company and a deal of its own org; a price list only buyers the caller could link', async () => {
    await enable('commerce', 'on');
    const { owner, member, orgId, tenantId } = await ownerWithMember('editor');
    const orgB = (await owner.post<OrgBody>('/host/openwop-app/orgs', { name: 'Bravo' })).body.orgId;
    const yes = async (): Promise<boolean> => true;
    const rows = async (org: string) => ({
      contact: (await createContact({ tenantId, name: 'C', orgId: org })).contactId,
      company: (await createCompany({ tenantId, orgId: org, name: 'Co', createdBy: 'test' })).companyId,
      deal: (await createDeal({ tenantId, orgId: org, title: 'D', createdBy: 'test', actor: 'test', validateCompany: yes, validateContact: yes })).dealId,
    });
    const [a, b, gone] = [await rows(orgId), await rows(orgB), 'x:does-not-exist'];
    const none = (await createContact({ tenantId, name: 'Nia' })).contactId;
    const { productId } = (await owner.post<Product & ErrBody>(c(orgId, '/products'), { type: 'digital', name: 'P', price: 9, currency: 'USD' })).body;
    const answer = (r: Res<ErrBody>): unknown[] => (r.status < 300 ? [r.status] : [r.status, r.body.message]);

    const quote = async (link: Record<string, string>) => answer(await member.post(c(orgId, '/quotes'), { lines: [{ productId, quantity: 1 }], ...link }));
    for (const id of [gone, b.company]) expect(await quote({ companyId: id })).toEqual([400, 'companyId does not reference a company in this org.']);
    for (const id of [gone, b.deal]) expect(await quote({ dealId: id })).toEqual([400, 'dealId does not reference a deal in this org.']);
    expect(await quote({ companyId: a.company, dealId: a.deal, contactId: a.contact })).toEqual([201]);

    const create = async (who: Client, ids: Record<string, string[]>) => who.post<ErrBody & { priceListId: string }>(c(orgId, '/price-lists'), { name: `L${n++}`, currency: 'USD', entries: [{ productId, price: 5 }], ...ids });
    const noContact = [400, 'contactIds does not reference a contact in this tenant.'];
    const noCompany = [400, 'companyIds does not reference a company in this org.'];
    for (const id of [gone, b.contact, none]) expect(answer(await create(member, { contactIds: [a.contact, id] }))).toEqual(noContact);
    expect(answer(await create(owner, { contactIds: [b.contact] })), 'an admin').toEqual(noContact);
    for (const id of [gone, b.company]) expect(answer(await create(member, { companyIds: [a.company, id] }))).toEqual(noCompany);

    // Editing asks about what is added, not about a buyer the list already has.
    const list = await create(owner, { contactIds: [a.contact, none], companyIds: [a.company] });
    expect(list.status, JSON.stringify(list.body)).toBe(201);
    const edit = async (ids: Record<string, unknown>) => answer(await member.patch(c(orgId, `/price-lists/${encodeURIComponent(list.body.priceListId)}`), ids));
    expect(await edit({ contactIds: [a.contact, none, b.contact] })).toEqual(noContact);
    expect(await edit({ companyIds: [a.company, b.company] })).toEqual(noCompany);
    await deleteContact(a.contact);
    expect(await edit({ name: 'Kept', contactIds: [a.contact, none], companyIds: [a.company] })).toEqual([200]);
  });
});

describe('commerce — coupons + public storefront (Phases 2-3)', () => {
  it('applies a coupon (discount + total) and rejects an invalid code', async () => {
    await enable('commerce', 'on');
    const { owner, orgId } = await ownerWithMember('owner');
    const prod = await owner.post<Product & ErrBody>(c(orgId, '/products'), { type: 'service', name: 'Consulting', price: 100 });
    await owner.post<Coupon & ErrBody>(c(orgId, '/coupons'), { code: 'SAVE20', type: 'percentage', value: 20 });
    const order = await owner.post<Order & ErrBody>(c(orgId, '/orders'), { lines: [{ productId: prod.body.productId, quantity: 1 }], couponCode: 'save20' });
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    expect(order.body.subtotal).toBe(100);
    expect(order.body.discount).toBe(20);
    expect(order.body.total).toBe(80);
    const badCoupon = await owner.post<Order & ErrBody>(c(orgId, '/orders'), { lines: [{ productId: prod.body.productId, quantity: 1 }], couponCode: 'NOPE' });
    expect(badCoupon.status).toBe(400);
    expect(badCoupon.body.message).toMatch(/Invalid or inactive coupon code/);
  });

  it('public storefront lists only active products (no auth), hiding operational fields', async () => {
    await enable('commerce', 'on');
    const { owner, orgId } = await ownerWithMember('owner');
    await owner.post<Product & ErrBody>(c(orgId, '/products'), { type: 'physical', name: 'Public Widget', price: 5, inventory: 3, cost: 2 });
    const hidden = await owner.post<Product & ErrBody>(c(orgId, '/products'), { type: 'physical', name: 'Retired Widget', price: 5, inventory: 3 });
    expect((await owner.patch<Product & ErrBody>(c(orgId, `/products/${hidden.body.productId}`), { active: false })).body.active).toBe(false);
    const anon = client(); // no login
    const r = await anon.get<{ products: PublicProductBody[] } & ErrBody>(`/host/openwop-app/public-store/${encodeURIComponent(orgId)}/products`);
    expect(r.status).toBe(200);
    const names = r.body.products.map((p) => p.name);
    expect(names).toEqual(['Public Widget']); // the inactive product is not listed
    expect(r.body.products[0].inventory).toBeUndefined(); // operational fields hidden
    expect(r.body.products[0].cost).toBeUndefined();
  });

  it('ADR-1329 — a price record cannot be sent in, an edit changes what is charged and nothing else, and no public read shows the record', async () => {
    await enable('commerce', 'on');
    const { owner, orgId } = await ownerWithMember('owner');
    type WithHistory = Product & ErrBody & { priceHistory?: Array<{ priceMinor: number }> };
    const forged = [{ priceMinor: 99900, currency: 'USD', from: '2020-01-01T00:00:00.000Z', listed: true }];
    const made = await owner.post<WithHistory>(c(orgId, '/products'), { type: 'service', name: 'Class', price: 50, priceHistory: forged });
    expect(made.body.priceHistory?.map((e) => e.priceMinor)).toEqual([5000]);
    const edited = await owner.patch<WithHistory>(c(orgId, `/products/${made.body.productId}`), { price: 40, priceHistory: forged });
    expect(edited.body.priceHistory?.map((e) => e.priceMinor)).toEqual([5000, 4000]);
    const order = await owner.post<Order & ErrBody>(c(orgId, '/orders'), { lines: [{ productId: made.body.productId, quantity: 2 }] });
    expect(order.body.total).toBe(80);
    const store = `/host/openwop-app/public-store/${encodeURIComponent(orgId)}/products`;
    const list = await client().get<{ products: PublicProductBody[] } & ErrBody>(store);
    const one = await client().get<{ product: PublicProductBody } & ErrBody>(`${store}/${encodeURIComponent(made.body.productId)}`);
    expect([list.status, one.status, list.body.products.length, one.body.product.name]).toEqual([200, 200, 1, 'Class']);
    expect(JSON.stringify([list.body, one.body])).not.toContain('priceHistory');
  });
});

describe('commerce — cart + multi-currency + webhook (deferred P1/P3)', () => {
  it('cart: set item → checkout → order created + cart cleared', async () => {
    await enable('commerce', 'on');
    const { owner, orgId } = await ownerWithMember('owner');
    const prod = await owner.post<Product & ErrBody>(c(orgId, '/products'), { type: 'physical', name: 'Cart Widget', price: 12, inventory: 5 });
    await owner.put<Cart & ErrBody>(c(orgId, `/cart/items/${prod.body.productId}`), { quantity: 2 });
    expect((await owner.get<Cart & ErrBody>(c(orgId, '/cart'))).body.lines).toHaveLength(1);
    const order = await owner.post<Order & ErrBody>(c(orgId, '/cart/checkout'), {});
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    expect(order.body.subtotal).toBe(24);
    expect((await owner.get<Cart & ErrBody>(c(orgId, '/cart'))).body.lines).toHaveLength(0); // cleared
    expect((await owner.post<Order & ErrBody>(c(orgId, '/cart/checkout'), {})).status).toBe(400); // empty now
  });

  it('rejects a mixed-currency order', async () => {
    await enable('commerce', 'on');
    const { owner, orgId } = await ownerWithMember('owner');
    const usd = await owner.post<Product & ErrBody>(c(orgId, '/products'), { type: 'service', name: 'A', price: 10, currency: 'USD' });
    const eur = await owner.post<Product & ErrBody>(c(orgId, '/products'), { type: 'service', name: 'B', price: 10, currency: 'EUR' });
    const r = await owner.post<Order & ErrBody>(c(orgId, '/orders'), { lines: [{ productId: usd.body.productId, quantity: 1 }, { productId: eur.body.productId, quantity: 1 }] });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/must share one currency/);
  });

  it('commerce Stripe webhook reports not_configured in demo-mode', async () => {
    const anon = client();
    const r = await anon.post('/host/openwop-app/commerce/webhook', { type: 'payment_intent.succeeded', data: { object: {} } });
    expect(r.status).toBe(503);
    expect(r.body.error).toBe('not_configured');
  });
});

describe('commerce — transactional email seam (deferred P6)', () => {
  it('sends only with a recipient + a wired transport (else honest no-op)', async () => {
    const { sendTransactionalEmail, setTransactionalEmailTransport, __resetTransactionalEmail } = await import('../src/host/transactionalEmail.js');
    __resetTransactionalEmail();
    expect(await sendTransactionalEmail({ to: 'not-an-email', subject: 's', text: 't' })).toEqual({ sent: false, reason: 'no_recipient' });
    expect(await sendTransactionalEmail({ to: 'a@b.com', subject: 's', text: 't' })).toEqual({ sent: false, reason: 'no_transport' });
    const sent: { to: string }[] = [];
    setTransactionalEmailTransport(async (e) => { sent.push(e); return true; });
    expect(await sendTransactionalEmail({ to: 'a@b.com', subject: 'Order confirmed', text: 'Total: 10 USD.' })).toEqual({ sent: true });
    expect(sent[0]?.to).toBe('a@b.com');
    __resetTransactionalEmail();
  });
});

describe('commerce — affiliate commission + payout (deferred P5)', () => {
  it('accrues commission on a paid affiliate-attributed order, then pays out', async () => {
    await enable('commerce', 'on');
    const { owner, orgId } = await ownerWithMember('owner');
    const aff = await owner.post<Affiliate & ErrBody>(c(orgId, '/affiliates'), { code: 'REF10', name: 'Ref', commissionType: 'percentage', commissionRate: 10 });
    expect(aff.status, JSON.stringify(aff.body)).toBe(201);
    const affiliateId = aff.body.affiliateId;
    const prod = await owner.post<Product & ErrBody>(c(orgId, '/products'), { type: 'service', name: 'Course', price: 200 });
    const order = await owner.post<Order & ErrBody>(c(orgId, '/orders'), { lines: [{ productId: prod.body.productId, quantity: 1 }], affiliateCode: 'ref10' });
    expect(order.body.affiliateCode).toBe('ref10');
    // no commission until paid
    expect((await owner.get<{ affiliates: Affiliate[] } & ErrBody>(c(orgId, '/affiliates'))).body.affiliates[0].balanceOwed).toBe(0);
    await owner.post<Order & ErrBody>(c(orgId, `/orders/${order.body.orderId}/pay`), { paymentIntentId: 'pi_ref' });
    expect((await owner.get<{ affiliates: Affiliate[] } & ErrBody>(c(orgId, '/affiliates'))).body.affiliates[0].balanceOwed).toBe(20); // 10% of 200
    // payout
    const payout = await owner.post<Payout & ErrBody>(c(orgId, `/affiliates/${affiliateId}/payout`), {});
    expect(payout.body.amount).toBe(20);
    expect(payout.body.status).toBe('pending');
    expect((await owner.get<{ affiliates: Affiliate[] } & ErrBody>(c(orgId, '/affiliates'))).body.affiliates[0].balanceOwed).toBe(0); // zeroed
    expect((await owner.get<{ payouts: Payout[] } & ErrBody>(c(orgId, '/payouts'))).body.payouts).toHaveLength(1);
    // no balance → payout rejected
    expect((await owner.post<Payout & ErrBody>(c(orgId, `/affiliates/${affiliateId}/payout`), {})).status).toBe(409);
  });
});

describe('commerce — RBAC + isolation', () => {
  it('viewer reads but cannot write; cross-tenant is fenced (404)', async () => {
    await enable('commerce', 'on');
    const { member, orgId } = await ownerWithMember('viewer');
    expect((await member.get<{ products: Product[] } & ErrBody>(c(orgId, '/products'))).status).toBe(200);
    const denied = await member.post<Product & ErrBody>(c(orgId, '/products'), { name: 'X', type: 'service', price: 1 });
    expect(denied.status).toBe(403);
    expect(denied.body.message).toMatch(/workspace:write/);
    expect((await member.get<{ products: Product[] } & ErrBody>(c(orgId, '/products'))).body.products).toEqual([]); // nothing was written
    const outsider = client(); await outsider.post<LoginBody>('/host/openwop-app/test/login', { email: `co-out-${Date.now()}-${n++}@acme.test`, tenantId: `org:other-${Date.now()}-${n++}` });
    expect((await outsider.get<{ products: Product[] } & ErrBody>(c(orgId, '/products'))).status).toBe(404);
  });
});

describe('ADR-1328 D7 — confirming that a subscription ended in Stripe', () => {
  it('is for the operator only, in any workspace, with a reason and an explicit yes; an admin is sent to the operator', async () => {
    await enable('commerce', 'on');
    const { owner, member, orgId, tenantId } = await ownerWithMember('editor');
    const put = async (name: string): Promise<string> => {
      const at = new Date().toISOString();
      const subscriptionId = `psub:${tenantId}-${name}`;
      await __putSubscriptionForTest({ subscriptionId, tenantId, orgId, productId: 'p', contactId: 'contact:x', interval: 'monthly', unitPrice: 10, currency: 'USD', status: 'active', paymentMode: 'live', stripeSubscriptionId: `sub_${name}`, erasureOwed: ['h'], nextOrderAt: at, createdBy: 'u', createdAt: at, updatedAt: at });
      return subscriptionId;
    };
    const one = await put('one');
    const path = (id: string): string => c(orgId, `/subscriptions/${encodeURIComponent(id)}/confirm-ended`);
    const yes = { reason: 'Old account closed', endedInStripe: true };
    const gone = (): OpenwopError => new OpenwopError('internal_error', 'Stripe error: No such subscription', 502, { stripeStatus: 404 });
    await setSecret('billing:stripe-key', 'sk_test_x');
    vi.spyOn(stripeApi, 'cancelStripeSubscription').mockRejectedValue(gone());
    vi.spyOn(stripeApi, 'getStripeSubscription').mockRejectedValue(gone());
    const priorOperators = process.env.OPENWOP_SUPERADMIN_TENANTS;
    try {
      for (const [who, caller] of [['owner', owner], ['editor', member]] as const) {
        const r = await caller.post(path(one), yes);
        expect(r.status, who).toBe(403);
        expect(r.body.details?.code, who).toBe('operator_required');
        expect(r.body.message, who).toMatch(/Ask the operator/);
      }
      const operatorTenant = `org:operator-${Date.now()}-${n++}`;
      const operator = client(); await operator.post<LoginBody>('/host/openwop-app/test/login', { email: `op-${Date.now()}-${n++}@acme.test`, tenantId: operatorTenant });
      expect((await operator.post(path(one), yes)).status, 'a stranger').toBe(404);
      expect(await getProductSubscription(tenantId, orgId, one)).not.toHaveProperty('endConfirmedAt');
      process.env.OPENWOP_SUPERADMIN_TENANTS = operatorTenant;
      expect((await operator.post(path(one), { endedInStripe: true })).status).toBe(400);
      const unsure = await operator.post(path(one), { reason: 'x' });
      expect(unsure.status).toBe(400);
      expect(unsure.body.message).toMatch(/may still be charged/);
      expect(await getProductSubscription(tenantId, orgId, one)).not.toHaveProperty('endConfirmedAt');

      await enable('commerce', 'off'); // an erasure does not wait for a toggle
      const ok = await operator.post<{ outcome: string; warning: string }>(path(one), yes);
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(ok.body).toMatchObject({ outcome: 'confirmed', warning: expect.stringMatching(/may still be charged/) });
      expect((await getProductSubscription(tenantId, orgId, one))?.endConfirmedAt).toEqual(expect.any(String));
      const entries = await hostExtStorage().listAudit({ actionPrefix: 'commerce.subscription.end-confirmed', tenantId });
      expect(entries.map((r) => r.resource)).toEqual([one]);
      expect(entries[0]!.payload).toMatchObject({ reason: yes.reason });
    } finally {
      if (priorOperators === undefined) delete process.env.OPENWOP_SUPERADMIN_TENANTS; else process.env.OPENWOP_SUPERADMIN_TENANTS = priorOperators;
      vi.restoreAllMocks();
      await setSecret('billing:stripe-key', '');
      await enable('commerce', 'on');
    }
  });
});

describe('ADR 1328 D7 — an erasure refused by a legal hold stops the charge', () => {
  it('through both erase doors, for whoever may erase; any other refusal cancels nothing', async () => {
    const { owner, member, orgId, tenantId } = await ownerWithMember('editor');
    const email = `co-held-${Date.now()}-${n++}@acme.test`;
    const buyerLogin = await client().post<LoginBody>('/host/openwop-app/test/login', { email, tenantId });
    const contactId = (await createContact({ tenantId, name: 'Held', email })).contactId;
    const put = async (name: string): Promise<string> => {
      const at = new Date().toISOString();
      const subscriptionId = `psub:${tenantId}-${name}`;
      await __putSubscriptionForTest({ subscriptionId, tenantId, orgId, productId: 'p', contactId, interval: 'monthly', unitPrice: 10, currency: 'USD', status: 'active', paymentMode: 'live', stripeSubscriptionId: `sub_${name}`, nextOrderAt: at, createdBy: 'u', createdAt: at, updatedAt: at });
      return subscriptionId;
    };
    const one = await put('one');
    const consentDoor = `/host/openwop-app/consent/orgs/${encodeURIComponent(orgId)}/subjects/${encodeURIComponent(contactId)}`;
    const usersDoor = (id: string): string => `/host/openwop-app/users/users/${encodeURIComponent(id)}`;
    await setSecret('billing:stripe-key', 'sk_test_x');
    const cancel = vi.spyOn(stripeApi, 'cancelStripeSubscription').mockImplementation(async (_key, id) => ({ id, status: 'canceled' }));
    try {
      await setRetentionHold(tenantId, 'litigation');
      const stranger = client(); await stranger.post<LoginBody>('/host/openwop-app/test/login', { email: `co-str-${Date.now()}-${n++}@acme.test`, tenantId: `org:stranger-${Date.now()}-${n++}` });
      expect((await member.del(consentDoor)).status, 'an editor may not erase').toBe(403);
      expect((await member.del(usersDoor(buyerLogin.body.user.userId))).status).toBe(403);
      expect((await stranger.del(consentDoor)).status).toBe(404);
      expect([403, 404]).toContain((await stranger.del(usersDoor(buyerLogin.body.user.userId))).status);
      expect(cancel).not.toHaveBeenCalled();

      const refused = await owner.del(consentDoor);
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body).toMatchObject({ error: 'legal_hold', details: { held: true, charges: 'stopped' } });
      expect(refused.body.message).toMatch(/cannot be erased\. Lift the hold.*charges have stopped/);
      expect(cancel.mock.calls).toEqual([['sk_test_x', 'sub_one']]);
      expect(await getProductSubscription(tenantId, orgId, one)).toMatchObject({ status: 'canceled', contactId });
      const denied = await hostExtStorage().listAudit({ actionPrefix: 'governance.decision.retention', tenantId });
      expect(JSON.stringify(denied.map((r) => r.payload))).toMatch(/"charges":"stopped"/);

      cancel.mockRejectedValue(new Error('Stripe request failed: timed out.'));
      const two = await put('two');
      const user = await owner.del(usersDoor(buyerLogin.body.user.userId)); // reaches the contact by their address
      expect(user.status, JSON.stringify(user.body)).toBe(409);
      expect(user.body).toMatchObject({ error: 'legal_hold', details: { charges: 'retrying' } });
      expect(user.body.message).toMatch(/could not be stopped yet/);
      expect(user.body.message).not.toMatch(/have stopped/);
      expect(await getProductSubscription(tenantId, orgId, two)).toMatchObject({ status: 'active', contactId, chargeStopOwedSince: expect.any(String) });
    } finally {
      await clearRetentionHold(tenantId);
      vi.restoreAllMocks();
      await setSecret('billing:stripe-key', '');
    }
  });
});

describe('ADR 1328 D7 — "Stop their charges" can never erase', () => {
  it('stops charges only under a hold, checked when it runs; with no hold it changes nothing', async () => {
    const { owner, member, orgId, tenantId } = await ownerWithMember('editor');
    const contactId = (await createContact({ tenantId, name: 'Kept', email: `co-kept-${Date.now()}-${n++}@acme.test` })).contactId;
    const at = new Date().toISOString();
    const subscriptionId = `psub:${tenantId}-kept`;
    await __putSubscriptionForTest({ subscriptionId, tenantId, orgId, productId: 'p', contactId, interval: 'monthly', unitPrice: 10, currency: 'USD', status: 'active', paymentMode: 'live', stripeSubscriptionId: 'sub_kept', nextOrderAt: at, createdBy: 'u', createdAt: at, updatedAt: at });
    const subject = `/host/openwop-app/consent/orgs/${encodeURIComponent(orgId)}/subjects/${encodeURIComponent(contactId)}`;
    await setSecret('billing:stripe-key', 'sk_test_x');
    const cancel = vi.spyOn(stripeApi, 'cancelStripeSubscription').mockImplementation(async (_key, id) => ({ id, status: 'canceled' }));
    const untouched = async (): Promise<void> => {
      expect(cancel).not.toHaveBeenCalled();
      expect(await getContact(contactId)).toMatchObject({ name: 'Kept' });
      expect(await getProductSubscription(tenantId, orgId, subscriptionId)).toMatchObject({ status: 'active', contactId });
      expect((await owner.get<{ erased?: boolean }>(subject)).body.erased ?? false).toBe(false);
    };
    try {
      // The hold was on when the page loaded and is lifted before the click.
      await setRetentionHold(tenantId, 'litigation');
      await clearRetentionHold(tenantId);
      const late = await owner.post<ErrBody & { details?: Record<string, unknown> }>(`${subject}/stop-charges`, {});
      expect(late.status, JSON.stringify(late.body)).toBe(409);
      expect(late.body).toMatchObject({ error: 'conflict', details: { reason: 'no_legal_hold' } });
      await untouched();
      expect((await owner.post(`${subject}/stop-charge`, {})).status, 'a misspelled path reaches nothing').toBe(404);
      expect((await owner.post(subject, {})).status, 'nor does a lost one').toBe(404);
      await untouched();

      await setRetentionHold(tenantId, 'litigation');
      expect((await member.post(`${subject}/stop-charges`, {})).status, 'an editor may not').toBe(403);
      await untouched();
      const done = await owner.post<Record<string, unknown>>(`${subject}/stop-charges`, {});
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect(done.body).toMatchObject({ ok: true, held: true, charges: 'stopped' });
      expect(cancel.mock.calls).toEqual([['sk_test_x', 'sub_kept']]);
      expect(await getProductSubscription(tenantId, orgId, subscriptionId)).toMatchObject({ status: 'canceled', contactId });
      expect(await getContact(contactId)).toMatchObject({ name: 'Kept' });
    } finally {
      await clearRetentionHold(tenantId);
      vi.restoreAllMocks();
      await setSecret('billing:stripe-key', '');
    }
  });
});

describe('commerce — plan-entitlement gate (ADR 0176 correction / gap-analysis A2)', () => {
  it('403s org-scoped routes only when an operator narrows the plan; public store stays open; default unaffected', async () => {
    await enable('commerce', 'on');
    const { owner, orgId } = await ownerWithMember('editor');
    // Entitled by default (billing off, no narrowing) — create a live product.
    const p = await owner.post<Product & ErrBody>(c(orgId, '/products'), { type: 'physical', name: 'Gate Widget', price: 3, currency: 'USD' });
    expect(p.status).toBe(201);

    // Double guard (round-1 probe removing commerce's own `checkEntitlement` was vacuous):
    // the central `requireFeatureEnabled` choke (features/featureRoute.ts, ADR 0419) runs the
    // SAME `checkEntitlement` for every sellable-bundle toggle, so commerce's extra call in
    // its `authz` helper is redundant. This case guards the OUTCOME through either.
    await enable('billing', 'on');
    process.env.OPENWOP_BILLING_PLAN_FEATURES = JSON.stringify({ free: ['crm'] });
    try {
      // Org-scoped operator surface: blocked with the canonical envelope.
      const blocked = await owner.get<{ products: Product[] } & ErrBody>(c(orgId, '/products'));
      expect(blocked.status).toBe(403);
      expect(blocked.body.error).toBeDefined();
      // Public storefront: a shopper must NEVER see the merchant's plan error.
      const pub = await owner.get<{ products: PublicProductBody[] } & ErrBody>(`/host/openwop-app/public-store/${encodeURIComponent(orgId)}/products`);
      expect(pub.status).toBe(200);
      expect(pub.body.products.some((x: { name: string }) => x.name === 'Gate Widget')).toBe(true);
    } finally {
      delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
      await enable('billing', 'off');
    }
    // Back to default: unaffected.
    expect((await owner.get<{ products: Product[] } & ErrBody>(c(orgId, '/products'))).status).toBe(200);
  });
});
