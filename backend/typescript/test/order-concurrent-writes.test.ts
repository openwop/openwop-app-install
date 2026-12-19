/**
 * An erasure and a payment on the same order, at the same time.
 *
 * Three erasure writers listed a tenant's orders and then stored the LISTED copy. A
 * payment or refund that landed in between was overwritten: the money was taken, the
 * order went back to `pending` and its payment intent was gone. In the other direction,
 * a write that landed while `markAsPaid` waited for Stripe made its swap fail, and the
 * webhook acknowledged that failure, so the payment was never recorded.
 *
 * Red when: an eraser stores a listed copy (`orders.put`); `markAsPaid` gives up on the
 * first lost swap; it takes the payment for an order whose charge changed or that was
 * canceled; two deliveries of one payment fulfil twice; a swap that can never win is
 * acknowledged to Stripe; one order that cannot be erased keeps the person's other orders,
 * saved card, cart and id, or the erasure reports success; a payment delivered again after
 * an erasure, or while one runs, saves the erased person's card again; a one-click order
 * made while an erasure runs copies the erased visit from the order before it; a finished refund brings back what an erasure removed; or an
 * extended reservation undoes a payment.
 */
import http from 'node:http';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { setSecret } from '../src/byok/secretResolver.js';
import { createContact } from '../src/features/crm/contactsService.js';
import { fireCrmRecordDeleted } from '../src/host/crmRecordLifecycle.js';
import { eraseSubject } from '../src/host/subjectErasure.js';
import { listConversions } from '../src/features/analytics/analyticsService.js';
import {
  anonymizeOrderShippingForContacts, cancelOrder, captureSavedPmFromPaidIntent, clearOrderSourceForSubject, createOrder, createProduct, deleteSavedPaymentMethodsForContact, extendReservationForSca,
  getCart, getOrder, getProduct, getSavedPaymentMethodForOrder, listStockMovements, markAsPaid, refundOrder, registerOrderPaidObserver, scrubOrderCreator, setCartItem, type Order,
} from '../src/features/commerce/commerceService.js';

const WEBHOOK_SECRET = 'whsec_order_races';
const KEY = 'sk_test_races';
const ORG = 'org-races';
const VISITOR = 'vk-races';
/** Stripe's own API paths, without its version prefix (the mock below strips it). */
const STRIPE_INTENTS = '/payment_intents/';
const STRIPE_REFUNDS = '/refunds';

let BASE = ''; let server: http.Server; let stripe: http.Server; let n = 0;
const intents = new Map<string, Record<string, unknown>>();
/** Runs while Stripe "thinks", before it answers. */
const during: { intentRead?: () => Promise<void>; refund?: () => Promise<void> } = {};
/** Runs once, after the next listing of orders is read and before its caller sees it. */
let afterOrderList: (() => Promise<void>) | undefined;
/** Runs before the next swap of an order. */
let beforeOrderSwap: (() => Promise<void>) | undefined;
let ordersNeverSwap = false;
/** One order whose swaps always lose. */
let stuckOrder: string | undefined;
let onPaid: ((o: Order) => Promise<void>) | undefined;
const paidNotices: string[] = [];
/** The order store itself, for a write from another instance. */
const rows = new DurableCollection<Order>('commerce:order', (o) => o.orderId, undefined, (o) => o.tenantId);

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  stripe = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      void (async () => {
        const url = (req.url ?? '').replace(/^\/v\d+/, '');
        if (url === STRIPE_REFUNDS) await during.refund?.();
        if (url.startsWith(STRIPE_INTENTS)) await during.intentRead?.();
        const body = url === STRIPE_REFUNDS ? { id: 're_1', status: 'succeeded' } : intents.get(url.slice(STRIPE_INTENTS.length)) ?? {};
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body));
      })();
    });
  });
  await new Promise<void>((r) => stripe.listen(0, '127.0.0.1', () => r()));
  process.env.OPENWOP_STRIPE_API_BASE = `http://127.0.0.1:${(stripe.address() as AddressInfo).port}`;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['commerce', 'crm', 'analytics', 'consent']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
  await setSecret('billing:stripe-key', KEY);
  await setSecret('commerce:webhook-secret', WEBHOOK_SECRET);
  registerOrderPaidObserver(async (o) => { paidNotices.push(o.orderId); await onPaid?.(o); });

  const isOrders = (c: unknown): boolean => Reflect.get(Object(c), 'name') === 'commerce:order';
  const list = DurableCollection.prototype.listForTenantIndexed;
  vi.spyOn(DurableCollection.prototype, 'listForTenantIndexed').mockImplementation(async function (this: DurableCollection<unknown>, tenantId: string) {
    const read = await list.call(this, tenantId);
    if (afterOrderList && isOrders(this)) { const act = afterOrderList; afterOrderList = undefined; await act(); }
    return read;
  });
  const swap = DurableCollection.prototype.compareAndSwap;
  vi.spyOn(DurableCollection.prototype, 'compareAndSwap').mockImplementation(async function (this: DurableCollection<unknown>, expected: unknown, next: unknown) {
    if (isOrders(this)) {
      if (ordersNeverSwap || (stuckOrder !== undefined && Reflect.get(Object(next), 'orderId') === stuckOrder)) return false;
      if (beforeOrderSwap) { const act = beforeOrderSwap; beforeOrderSwap = undefined; await act(); }
    }
    return swap.call(this, expected, next);
  });
}, 300_000);
afterAll(async () => {
  vi.restoreAllMocks();
  delete process.env.OPENWOP_STRIPE_API_BASE;
  await setSecret('billing:stripe-key', ''); await setSecret('commerce:webhook-secret', '');
  await new Promise<void>((res) => server.close(() => res()));
  await new Promise<void>((res) => stripe.close(() => res()));
});
afterEach(() => {
  delete during.intentRead; delete during.refund;
  afterOrderList = undefined; beforeOrderSwap = undefined; ordersNeverSwap = false; stuckOrder = undefined; onPaid = undefined;
});

/** A customer's pending order from a tracked visit, with an address, and its settled payment. */
async function pendingOrder(): Promise<{ t: string; contactId: string; order: Order; productId: string; pi: string }> {
  const t = `t-races-${Date.now()}-${n++}`;
  const contact = await createContact({ tenantId: t, name: 'Ann', email: `ann-${n}@x.test` });
  const product = await createProduct({ tenantId: t, orgId: ORG, createdBy: 'user:seller', type: 'physical', name: 'Mug', price: 19.99, currency: 'USD', inventory: 5 });
  const order = await createOrder({
    tenantId: t, orgId: ORG, createdBy: 'user:clerk', contactId: contact.contactId,
    source: { visitorKey: VISITOR, utm: { campaign: 'aug' } },
    shippingAddress: { name: 'Ann', line1: '1 High St', city: 'Leeds', country: 'GB' },
    lines: [{ productId: product.productId, quantity: 1 }],
  });
  const pi = `pi_races_${n++}`;
  intents.set(pi, { id: pi, status: 'succeeded', amount: 1999, currency: 'usd', metadata: { orderId: order.orderId, tenantId: t, orgId: ORG } });
  return { t, contactId: contact.contactId, order, productId: product.productId, pi };
}
const read = async (t: string, order: Order): Promise<Order> => (await getOrder(t, ORG, order.orderId))!;
const paidEvents = async (t: string) => (await listConversions(t, ORG)).filter((e) => e.name === 'commerce.order.paid');
async function deliver(t: string, order: Order, pi: string, card: Record<string, string> = {}): Promise<number> {
  const raw = JSON.stringify({ type: 'payment_intent.succeeded', data: { object: { id: pi, ...card, metadata: { orderId: order.orderId, tenantId: t, orgId: ORG } } } });
  const at = Math.floor(Date.now() / 1000);
  const signature = `t=${at},v1=${createHmac('sha256', WEBHOOK_SECRET).update(`${at}.${raw}`).digest('hex')}`;
  return (await fetch(`${BASE}/host/openwop-app/commerce/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body: raw })).status;
}

const erasers: Array<[string, (t: string, contactId: string) => Promise<number>, (o: Order) => void]> = [
  ['the visit', (t, contactId) => clearOrderSourceForSubject(t, contactId), (o) => expect(o).not.toHaveProperty('source')],
  ['the address', (t, contactId) => anonymizeOrderShippingForContacts(t, new Set([contactId])), (o) => expect(o.shippingAddress).toEqual({ line1: '[redacted]', country: 'GB' })],
  ['the creator', (t) => scrubOrderCreator(t, (id) => id === 'user:clerk', 'erased'), (o) => expect(o.createdBy).toBe('erased')],
];

describe('an erasure never undoes a payment or a refund', () => {
  it.each(erasers)('erasing %s keeps a payment that lands after the orders were listed', async (_what, erase, erased) => {
    const { t, contactId, order, pi } = await pendingOrder();
    afterOrderList = async () => { await markAsPaid(t, ORG, order.orderId, pi, { stripeKey: KEY }); };
    expect(await erase(t, contactId)).toBe(1);
    const after = await read(t, order);
    expect(after).toMatchObject({ status: 'paid', paymentIntentId: pi, paidAt: expect.any(String) });
    erased(after);
  });

  it.each(erasers)('erasing %s keeps a refund that lands after the orders were listed', async (_what, erase, erased) => {
    const { t, contactId, order, pi } = await pendingOrder();
    await markAsPaid(t, ORG, order.orderId, pi, { stripeKey: KEY });
    afterOrderList = async () => { await refundOrder(t, ORG, order.orderId, { stripeKey: KEY }); };
    expect(await erase(t, contactId)).toBe(1);
    const after = await read(t, order);
    expect(after).toMatchObject({ status: 'refunded', refundedAmount: 19.99, refundId: 're_1', paymentIntentId: pi });
    erased(after);
  });

  it.each(erasers)('erasing %s between the claim and the end of a refund is not brought back', async (_what, erase, erased) => {
    const { t, contactId, order, pi } = await pendingOrder();
    await markAsPaid(t, ORG, order.orderId, pi, { stripeKey: KEY });
    during.refund = async () => { await erase(t, contactId); };
    await refundOrder(t, ORG, order.orderId, { stripeKey: KEY });
    const after = await read(t, order);
    expect(after).toMatchObject({ status: 'refunded', refundId: 're_1' });
    erased(after);
  });

  it("one order that cannot be rewritten does not keep the person's other data, and the erasure reports it", async () => {
    const t = `t-races-${Date.now()}-${n++}`;
    const { contactId } = await createContact({ tenantId: t, name: 'Ann', email: `ann-${n++}@x.test` });
    const { productId } = await createProduct({ tenantId: t, orgId: ORG, createdBy: 'user:seller', type: 'physical', name: 'Mug', price: 10, currency: 'USD', inventory: 9 });
    // One key for every leg: the person is the customer, the creator and the cart's owner.
    const place = (): Promise<Order> => createOrder({
      tenantId: t, orgId: ORG, createdBy: contactId, contactId, pmSaveRequested: true, source: { visitorKey: VISITOR },
      shippingAddress: { name: 'Ann', line1: '1 High St', country: 'GB' }, lines: [{ productId, quantity: 1 }],
    });
    await place(); await place(); await place();
    // The stuck order is the FIRST one listed, so the others come after its failure.
    const [stuck, ...others] = await rows.listForTenantIndexed(t);
    expect(others).toHaveLength(2);
    expect(await captureSavedPmFromPaidIntent(others[0]!, { customer: 'cus_1', payment_method: 'pm_1' })).toBe(true);
    await setCartItem(t, ORG, contactId, productId, 1);

    stuckOrder = stuck!.orderId;
    const first = await eraseSubject(t, contactId);
    expect(first.failedFeatures).toEqual(['eraseCommerce']);
    expect(await read(t, stuck!)).toEqual(stuck);
    const erased = { createdBy: expect.not.stringContaining(contactId), shippingAddress: { line1: '[redacted]', country: 'GB' } };
    for (const o of others) {
      const after = await read(t, o);
      expect(after).toMatchObject(erased);
      expect(after).not.toHaveProperty('source');
    }
    expect(await getSavedPaymentMethodForOrder(t, ORG, others[0]!.orderId)).toBeNull();
    expect((await getCart(t, ORG, contactId)).lines).toEqual([]);
    expect(JSON.stringify(await listStockMovements(t, ORG)), 'the legs after the orders ran too').not.toContain(contactId);

    // Once the order settles, the same erasure finishes the job.
    stuckOrder = undefined;
    expect((await eraseSubject(t, contactId)).failed).toBe(0);
    const last = await read(t, stuck!);
    expect(last).toMatchObject(erased);
    expect(last).not.toHaveProperty('source');
  });

  it('an extended reservation never undoes a payment', async () => {
    const { t, order, pi } = await pendingOrder();
    beforeOrderSwap = async () => { await markAsPaid(t, ORG, order.orderId, pi, { stripeKey: KEY }); };
    process.env.OPENWOP_COMMERCE_SCA_RESERVATION_MS = String(30 * 86_400_000); // past any default hold
    try { expect(await extendReservationForSca(t, ORG, order.orderId)).toBeNull(); }
    finally { delete process.env.OPENWOP_COMMERCE_SCA_RESERVATION_MS; }
    expect(await read(t, order)).toMatchObject({ status: 'paid', paymentIntentId: pi });
  });
});

describe('a saved card that was erased stays erased', () => {
  const CARD = { customer: 'cus_races', payment_method: 'pm_races' };
  const saved = (t: string, order: Order) => getSavedPaymentMethodForOrder(t, ORG, order.orderId);
  /** A pending order whose customer asked to save the card. */
  async function savingOrder(): ReturnType<typeof pendingOrder> {
    const made = await pendingOrder();
    await rows.put({ ...(await read(made.t, made.order)), pmSaveRequested: true });
    return made;
  }
  const erasures: Array<[string, (t: string, contactId: string) => Promise<void>]> = [
    ['the person is erased', async (t, contactId) => { expect((await eraseSubject(t, contactId)).failed).toBe(0); }],
    ['their contact is deleted', async (t, contactId) => { await fireCrmRecordDeleted({ tenantId: t, entity: 'contact', recordId: contactId }); }],
  ];

  it.each(erasures)('when %s, the same payment delivered again does not save it again', async (_what, erase) => {
    const { t, contactId, order, pi } = await savingOrder();
    expect(await deliver(t, order, pi, CARD)).toBe(202);
    expect(await saved(t, order)).toMatchObject({ contactId, paymentMethodId: CARD.payment_method });
    await erase(t, contactId);
    expect(await saved(t, order)).toBeNull();
    expect(await deliver(t, order, pi, CARD)).toBe(202);
    expect(await saved(t, order)).toBeNull();
    expect(await read(t, order)).toMatchObject({ status: 'paid', paymentIntentId: pi });
  });

  it('when the person is erased before the payment lands, the payment is taken and no card is saved', async () => {
    const { t, contactId, order, pi } = await savingOrder();
    expect((await eraseSubject(t, contactId)).failed).toBe(0);
    expect(await deliver(t, order, pi, CARD)).toBe(202);
    expect(await read(t, order)).toMatchObject({ status: 'paid', paymentIntentId: pi });
    expect(await saved(t, order)).toBeNull();
  });

  it('an erasure that finishes after the order was read and before the card is stored leaves no card', async () => {
    const { t, contactId, order, pi } = await savingOrder();
    const paid = (await markAsPaid(t, ORG, order.orderId, pi, { stripeKey: KEY }))!;
    expect(paid.pmSaveRequested).toBe(true);
    await deleteSavedPaymentMethodsForContact(t, contactId);
    expect(await captureSavedPmFromPaidIntent(paid, CARD)).toBe(false); // holds the order as read before
    expect(await saved(t, order)).toBeNull();
  });

  it("erasing one person keeps another customer's card and request", async () => {
    const { t, contactId, order, productId, pi } = await savingOrder();
    const other = await createContact({ tenantId: t, name: 'Ben', email: `ben-${n++}@x.test` });
    const kept = await createOrder({ tenantId: t, orgId: ORG, createdBy: 'user:clerk', contactId: other.contactId, pmSaveRequested: true, lines: [{ productId, quantity: 1 }] });
    expect(await captureSavedPmFromPaidIntent(kept, CARD)).toBe(true);
    expect(await deliver(t, order, pi, CARD)).toBe(202);
    expect(await deleteSavedPaymentMethodsForContact(t, contactId)).toBe(1);
    expect(await saved(t, kept)).toMatchObject({ contactId: other.contactId });
    expect((await read(t, kept)).pmSaveRequested).toBe(true);
  });
});

describe('a one-click order never brings an erased visit back', () => {
  /** The child the one-click route creates, from the parent as that request read it. */
  const child = (t: string, parent: Order, productId: string): Promise<Order> => createOrder({
    tenantId: t, orgId: ORG, createdBy: 'public:one-click', contactId: parent.contactId!, parentOrderId: parent.orderId,
    ...(parent.source ? { source: parent.source } : {}), lines: [{ productId, quantity: 1, origin: 'upsell' }],
  });
  const expectNoVisit = async (t: string, o: Order): Promise<void> => {
    expect(await read(t, o)).not.toHaveProperty('source');
    await markAsPaid(t, ORG, o.orderId, `pi_child_${n++}`);
    const paid = (await paidEvents(t)).find((e) => e.props?.orderId === o.orderId);
    expect(paid).toBeTruthy();
    for (const gone of ['sessionKey', 'utm']) expect(paid).not.toHaveProperty(gone);
  };

  it('keeps the visit when nothing was erased', async () => {
    const { t, order, productId } = await pendingOrder();
    const made = await child(t, order, productId);
    expect(made.source).toEqual(order.source);
    expect((await read(t, made)).source).toEqual(order.source);
  });

  it('an erasure that finishes after the parent was read leaves no visit on the child', async () => {
    const { t, contactId, order, productId } = await pendingOrder();
    expect(order.source).toBeTruthy();
    expect(await clearOrderSourceForSubject(t, contactId)).toBe(1);
    const made = await child(t, order, productId); // holds the parent as read before
    expect(made).not.toHaveProperty('source');
    expect(made.total).toBe(order.total);
    await expectNoVisit(t, made);
  });

  it('a child stored after the erasure listed the orders is cleared too', async () => {
    const { t, contactId, order, productId } = await pendingOrder();
    const made: { child?: Order } = {};
    afterOrderList = async () => { made.child = await child(t, order, productId); };
    await clearOrderSourceForSubject(t, contactId);
    expect(made.child?.source, 'the parent still had its visit then').toEqual(order.source);
    expect(await read(t, order)).not.toHaveProperty('source');
    await expectNoVisit(t, made.child!);
  });

  it('when the parent cannot be read again, the child keeps no visit', async () => {
    const { t, order, productId } = await pendingOrder();
    const get = DurableCollection.prototype.get;
    // The listing reads every row through `get`, so the probe's own reads must pass
    // through: without the guard this mock calls itself until the heap is gone.
    let probing = false;
    const down = vi.spyOn(DurableCollection.prototype, 'get').mockImplementation(async function (this: DurableCollection<unknown>, id: string) {
      // Only once the child is stored: the re-read is what must fail, not the creation.
      if (id === order.orderId && !probing) {
        probing = true;
        let childStored = false;
        try { childStored = (await rows.listForTenantIndexed(t)).some((o) => o.parentOrderId === id); } finally { probing = false; }
        if (childStored) throw new Error('store down');
      }
      return get.call(this, id);
    });
    let made: Order;
    try { made = await child(t, order, productId); } finally { down.mockRestore(); }
    expect(await read(t, made)).not.toHaveProperty('source');
  });
});

describe('a payment survives a write that lands while Stripe answers', () => {
  it('two deliveries of one payment, with an erasure in the middle: paid once, fulfilled once', async () => {
    const { t, contactId, order, productId, pi } = await pendingOrder();
    // An order from before reservations takes its stock when it is paid, so a second
    // fulfilment would show in the stock.
    const { reservationExpiresAt: _hold, ...legacy } = await read(t, order);
    await rows.put(legacy);
    const stock = (await getProduct(t, ORG, productId))!.inventory!;

    // Both deliveries have read the pending order before the erasure writes it.
    let waiting = 0; let release!: () => void;
    const both = new Promise<void>((r) => { release = r; });
    during.intentRead = async () => {
      waiting += 1;
      if (waiting === 2) { await clearOrderSourceForSubject(t, contactId); release(); }
      await both;
    };
    expect(await Promise.all([deliver(t, order, pi), deliver(t, order, pi)])).toEqual([202, 202]);

    const after = await read(t, order);
    expect(after).toMatchObject({ status: 'paid', paymentIntentId: pi });
    expect(after).not.toHaveProperty('source');
    expect(paidNotices.filter((id) => id === order.orderId)).toHaveLength(1);
    expect((await getProduct(t, ORG, productId))!.inventory).toBe(stock - 1);
    const events = await paidEvents(t);
    expect(events).toHaveLength(1);
    expect(events[0]).not.toHaveProperty('sessionKey');
  });

  it('an erasure between the payment and its event leaves no visit on the event', async () => {
    const { t, contactId, order, pi } = await pendingOrder();
    onPaid = async () => { await clearOrderSourceForSubject(t, contactId); };
    await markAsPaid(t, ORG, order.orderId, pi, { stripeKey: KEY });
    const events = await paidEvents(t);
    expect(events).toHaveLength(1);
    expect(events[0]).not.toHaveProperty('sessionKey');
    expect(events[0]).not.toHaveProperty('utm');
  });

  const changes: Array<[string, (o: Order) => Order]> = [
    ['the amount', (o) => ({ ...o, total: 5 })],
    ['the shipping cost', (o) => ({ ...o, shippingCost: 4 })],
    ['the currency', (o) => ({ ...o, currency: 'EUR' })],
    ['the lines', (o) => ({ ...o, items: o.items.map((i) => ({ ...i, quantity: 2 })) })],
  ];
  it.each(changes)('if %s changed meanwhile, the payment is refused and the order stays pending', async (_what, change) => {
    const { t, order, pi } = await pendingOrder();
    during.intentRead = async () => { await rows.put(change(await read(t, order))); };
    await expect(markAsPaid(t, ORG, order.orderId, pi, { stripeKey: KEY })).rejects.toMatchObject({ code: 'validation_error', httpStatus: 409 });
    const after = await read(t, order);
    expect(after.status).toBe('pending');
    expect(after).not.toHaveProperty('paymentIntentId');
    expect(await paidEvents(t)).toEqual([]);
  });

  it('an order canceled meanwhile stays canceled', async () => {
    const { t, order, pi } = await pendingOrder();
    during.intentRead = async () => { await cancelOrder(t, ORG, order.orderId); };
    await expect(markAsPaid(t, ORG, order.orderId, pi, { stripeKey: KEY })).rejects.toMatchObject({ code: 'validation_error', httpStatus: 409 });
    expect((await read(t, order)).status).toBe('canceled');
  });

  it('an order that never settles answers 500, so Stripe sends the payment again', async () => {
    const { t, order, pi } = await pendingOrder();
    ordersNeverSwap = true;
    expect(await deliver(t, order, pi)).toBe(500);
    expect((await read(t, order)).status).toBe('pending');
    ordersNeverSwap = false;
    expect(await deliver(t, order, pi)).toBe(202);
    expect(await read(t, order)).toMatchObject({ status: 'paid', paymentIntentId: pi });
    expect(await paidEvents(t)).toHaveLength(1);
  });
});
