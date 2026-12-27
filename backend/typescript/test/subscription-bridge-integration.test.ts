/**
 * MERCH-E full recurrence bridge (ADR 0279, grade-code remediation) — the gap the unit
 * tests couldn't reach: the END-TO-END money-moving path with a REAL (mocked) Stripe.
 * A mock Stripe endpoint (OPENWOP_STRIPE_API_BASE override) lets subscribeToProduct create
 * a live subscription (exercising createStripeSubscription), then a Stripe invoice.paid
 * webhook drives the next period order via the billing→commerce seam — and a re-delivered
 * invoice is idempotent.
 *
 * It also owns the TENANT-SCOPING claim for `getProductSubscriptionByStripeId`
 * (moved here in grade-tests wave 61): this is the file with a REAL
 * `stripeSubscriptionId` in a tenant, so another tenant asking for that same id
 * is a real isolation check, with the owning tenant's read as the positive
 * control. `subscription-recurrence` keeps a null-for-unknown-id case only.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { hostExtStorage, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { createProduct, listOrders, __resetCommerce, type Product } from '../src/features/commerce/commerceService.js';
import { cancelSubscription, subscribeToProduct, registerSubscriptionRecurrence, getProductSubscriptionByStripeId, __resetSubscriptions } from '../src/features/commerce/subscriptions.js';
import { processStripeEvent } from '../src/features/billing/billingService.js';
import { __platformChargeForTest } from '../src/features/commerce-connect/storefrontSettlement.js';

const T = 'default';
const ORG = 'org-bridge';
let stripe: http.Server; let priorBase: string | undefined;
/** What GET /v1/subscriptions/sub_test answers; a DELETE makes it canceled. */
let atStripe: Record<string, unknown> = {};

beforeAll(async () => {
  initHostExtPersistence(await openStorage('memory://'));
  registerSubscriptionRecurrence(); // the boot-time bridge (commerce feature.ts does this live)
  // Mock Stripe: POST /v1/customers → a customer id; POST /v1/subscriptions → a subscription id.
  stripe = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url?.startsWith('/v1/customers')) { res.end('{"id":"cus_test"}'); return; }
    if (req.url?.startsWith('/v1/subscriptions')) {
      if (!req.url.includes('/sub_test')) { res.end(JSON.stringify({ id: 'sub_test', ...atStripe })); return; }   // create
      if (req.method === 'DELETE') atStripe = { ...atStripe, status: 'canceled' };
      res.end(JSON.stringify({ id: 'sub_test', ...atStripe })); return;
    }
    res.statusCode = 404; res.end('{"error":{"message":"unmocked"}}');
  });
  await new Promise<void>((r) => stripe.listen(0, '127.0.0.1', r));
  priorBase = process.env.OPENWOP_STRIPE_API_BASE;
  process.env.OPENWOP_STRIPE_API_BASE = `http://127.0.0.1:${(stripe.address() as AddressInfo).port}`;
});
afterAll(async () => {
  if (priorBase === undefined) delete process.env.OPENWOP_STRIPE_API_BASE; else process.env.OPENWOP_STRIPE_API_BASE = priorBase;
  await new Promise<void>((r) => stripe.close(() => r()));
});
beforeEach(async () => { await __resetCommerce(); await __resetSubscriptions(); atStripe = { status: 'active' }; });

const subProduct = (): Promise<Product> =>
  createProduct({ tenantId: T, orgId: ORG, createdBy: 'u', type: 'digital', name: 'Coffee', price: 100, currency: 'USD', subscription: { enabled: true, intervals: ['monthly'], savePercent: 10 } });
const invoicePaid = (eventId: string, invoiceId: string, createdMs?: number): Parameters<typeof processStripeEvent>[1] =>
  ({ id: eventId, type: 'invoice.paid', data: { object: { subscription: 'sub_test', id: invoiceId, ...(createdMs !== undefined ? { created: Math.floor(createdMs / 1000) } : {}) } } });

describe('MERCH-E full recurrence bridge (mock Stripe)', () => {
  it('live subscribe → invoice.paid drives the next period order; re-delivery is idempotent', async () => {
    const p = await subProduct();
    const { subscription } = await subscribeToProduct({ tenantId: T, orgId: ORG, createdBy: 'u', productId: p.productId, interval: 'monthly', charge: __platformChargeForTest('sk_test_x') });
    expect(subscription.paymentMode).toBe('live');               // Stripe subscription created
    expect(subscription.stripeSubscriptionId).toBe('sub_test');  // via the mock
    // Tenant-scoped lookup: the owning tenant finds it, another tenant asking
    // for the SAME Stripe id gets nothing.
    expect((await getProductSubscriptionByStripeId(T, 'sub_test'))?.subscriptionId).toBe(subscription.subscriptionId);
    expect(await getProductSubscriptionByStripeId('other-tenant', 'sub_test')).toBeNull();
    const [first] = await listOrders(T, ORG);
    expect(first?.status).toBe('pending');                       // the first period order, awaiting its invoice
    expect((await listOrders(T, ORG))).toHaveLength(1);

    // ADR 0450 OQ3 — the FIRST invoice.paid is that pending order's payment, not a
    // second order. Before the adoption fix this step created order #2 and paid it,
    // stranding #1 as a permanent pending row; this line pinned that defect.
    expect((await processStripeEvent(T, invoicePaid('evt_1', 'inv_1'))).status).toBe('applied');
    expect((await listOrders(T, ORG))).toHaveLength(1);
    expect((await listOrders(T, ORG))[0]?.status).toBe('paid');

    // Re-delivery with a NEW event id but the SAME invoice is idempotent (no 2nd order).
    expect((await processStripeEvent(T, invoicePaid('evt_2', 'inv_1'))).status).toBe('applied');
    expect((await listOrders(T, ORG))).toHaveLength(1);

    // A genuinely new invoice ⇒ the next period's order, paid on arrival.
    expect((await processStripeEvent(T, invoicePaid('evt_3', 'inv_2'))).status).toBe('applied');
    expect((await listOrders(T, ORG))).toHaveLength(2);
    expect((await listOrders(T, ORG)).every((o) => o.status === 'paid')).toBe(true);

    // And the one after that — the seam keeps driving period orders.
    expect((await processStripeEvent(T, invoicePaid('evt_4', 'inv_3'))).status).toBe('applied');
    expect((await listOrders(T, ORG))).toHaveLength(3);
  });
});

describe('ADR-1328 D3 — Stripe\'s state reaches our row', () => {
  const KEY = 'sk_test_x';
  const PERIOD_END = 1_800_000_000;
  const DAY = 86_400_000;
  let seq = 0;
  const live = async (): Promise<string> => {
    const p = await subProduct();
    const { subscription } = await subscribeToProduct({ tenantId: T, orgId: ORG, createdBy: 'u', productId: p.productId, interval: 'monthly', charge: __platformChargeForTest(KEY) });
    return subscription.subscriptionId;
  };
  /** Deliver one event. With a key, billing reads the state from Stripe (`atStripe`), as in production. */
  const deliver = (type: 'updated' | 'deleted', status: string, stripeKey: string | null = null): ReturnType<typeof processStripeEvent> =>
    processStripeEvent(T, { id: `evt_state_${seq += 1}`, type: `customer.subscription.${type}`, data: { object: { id: 'sub_test', status, metadata: { tenantId: T, productSubscriptionId: 'x' } } } }, { stripeKey });
  const row = () => getProductSubscriptionByStripeId(T, 'sub_test');

  it('a past-due state, the end date and a cancellation at Stripe are copied; the state is read from Stripe, not from the event', async () => {
    await live();
    atStripe = { status: 'past_due', cancel_at_period_end: true, items: { data: [{ current_period_end: PERIOD_END }] } };
    expect((await deliver('updated', 'active', KEY)).status).toBe('applied');
    expect(await row()).toMatchObject({ status: 'past_due', cancelAtPeriodEnd: true, currentPeriodEnd: new Date(PERIOD_END * 1000).toISOString() });

    expect((await deliver('deleted', 'canceled', KEY)).status).toBe('applied');
    expect((await row())?.status).toBe('canceled');
  });

  it('a new subscription whose first payment is not made is pending, not active, until Stripe says so', async () => {
    atStripe = { status: 'incomplete' };
    await live();
    expect((await row())?.status).toBe('pending');
    atStripe = { status: 'active' };
    await deliver('updated', 'active', KEY);
    expect((await row())?.status).toBe('active');
  });

  it('a late event does not revive a canceled row, and its paid cycle cannot either', async () => {
    const id = await live();
    await cancelSubscription(T, ORG, id, { stripeKey: KEY });
    expect((await deliver('updated', 'active')).status).toBe('ignored');
    // Our own cancel is a known end too, and its late paid period keeps its order.
    await processStripeEvent(T, invoicePaid('evt_late_invoice', 'inv_late', Date.now() - DAY));
    expect((await listOrders(T, ORG)).map((o) => o.status)).toEqual(['paid']);
    expect((await row())?.status).toBe('canceled');
  });

  it('an invoice paid before the end but delivered after it places its order; a later or undated one is money for the audit log', async () => {
    await live();
    await processStripeEvent(T, invoicePaid('evt_p1', 'inv_p1'));
    const ended = Date.now() - 2 * DAY; // Stripe's time, not the time the event reached us
    atStripe = { status: 'canceled', ended_at: Math.floor(ended / 1000) };
    expect((await deliver('deleted', 'canceled', KEY)).status).toBe('applied');

    await processStripeEvent(T, invoicePaid('evt_p2', 'inv_p2', ended - DAY));
    expect((await listOrders(T, ORG)).map((o) => o.status)).toEqual(['paid', 'paid']);
    await processStripeEvent(T, invoicePaid('evt_p2_again', 'inv_p2', ended - DAY));
    expect(await listOrders(T, ORG)).toHaveLength(2);
    expect((await row())?.status).toBe('canceled');

    await processStripeEvent(T, invoicePaid('evt_after', 'inv_after', ended + DAY));
    await processStripeEvent(T, invoicePaid('evt_undated', 'inv_undated'));
    expect(await listOrders(T, ORG)).toHaveLength(2);
    await vi.waitFor(async () => {
      const rows = await hostExtStorage().listAudit({ actionPrefix: 'commerce.order.webhook-unresolved' });
      const found = rows.map((r) => (r.payload as { invoiceId?: string }).invoiceId).filter((i) => i === 'inv_after' || i === 'inv_undated' || i === 'inv_p2');
      expect(found.sort()).toEqual(['inv_after', 'inv_undated']);
    });
  });

  it('a paid invoice while the row is past due still places and pays the period order', async () => {
    await live();
    await deliver('updated', 'past_due');
    await processStripeEvent(T, invoicePaid('evt_recovered', 'inv_recovered'));
    expect((await listOrders(T, ORG)).map((o) => o.status)).toEqual(['paid']);
  });

  it('a status we do not know leaves the row as it is, and another workspace\'s event changes nothing', async () => {
    await live();
    expect((await deliver('updated', 'something_new')).status).toBe('ignored');
    const r = await processStripeEvent('other-tenant', { id: 'evt_other', type: 'customer.subscription.deleted', data: { object: { id: 'sub_test', status: 'canceled' } } });
    expect(r.status).toBe('ignored');
    expect((await row())?.status).toBe('active');
  });
});
