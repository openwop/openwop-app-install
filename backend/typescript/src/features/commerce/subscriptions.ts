/**
 * Product subscriptions (ADR 0279 / MERCH-E) — subscribe-and-save. EXTENDS the
 * commerce package (no new package/toggle): a buy-side `ProductSubscription` store
 * (distinct DIRECTION from the sell-side `Order`, like `UcpPurchase`) + the recurring
 * order cycle. COMPOSES `createOrder` (the discounted period order rides the internal
 * unitPriceOverride seam — a subscription's negotiated recurring price) and, in LIVE
 * mode, the single `host/stripe/stripeApi` client as the recurrence clock.
 *
 * Demo-mode default (ADR 0279 posture): without a Stripe key the subscription is
 * RECORDED and the first period order is placed, but no live recurring charge is set
 * up (`paymentMode:'demo'`, honest `not_configured`) — byte-identical to the rest of
 * commerce/billing demo posture. Live Stripe-subscription creation + the invoice.paid
 * webhook that drives each cycle is the operator last-mile (the ONLY recurrence clock;
 * no host tick).
 *
 * @see docs/adr/0279-merch-e-product-subscriptions.md
 */
import { randomUUID } from 'node:crypto';
import { declareCollection } from '../../host/dataCatalog.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { OpenwopError } from '../../types.js';
import { getProduct, getOrder, createOrder, markAsPaid, quantizeMoney, type Order, type SubscriptionInterval, SUBSCRIPTION_INTERVALS } from './commerceService.js';
import { resolvePrice } from './pricing.js';
import { setSubscriptionInvoiceHook, setSubscriptionStatusHook, type SubscriptionStateChanged } from '../billing/subscriptionInvoiceHook.js';
import { currentErasureRequest, type HeldErasureRequest, type SubjectEraserRowGuard } from '../../host/subjectErasure.js';
import { dsarSubjectHash } from '../../host/dsarSubjectHash.js';
import { assertNoRetentionHold, getRetentionHold, HELD_CHARGE_OUTCOMES, type HeldChargeOutcome } from '../../host/retentionHold.js';
import { onProductDeleted } from './productLifecycleSeam.js';
import { createStripeSubscription, cancelStripeSubscription, getStripeSubscription, isPermanentStripeReadError, type StorefrontCharge } from '../../host/stripe/stripeApi.js';
import { getContact } from '../crm/contactsService.js';
import { createLogger } from '../../observability/logger.js';
import { recordCommerceAction } from './telemetry.js';
import { hostExtStorage } from '../../host/hostExtPersistence.js';
import { resolveSecret } from '../../byok/secretResolver.js';
import { STRIPE_KEY_REF } from '../billing/billingService.js';

const log = createLogger('commerce.subscriptions');

const nowIso = (): string => new Date().toISOString();
// R2 CM-P2-I3 — the recurring unit price is quantized in the PRODUCT's currency.
const INTERVAL_MS: Record<SubscriptionInterval, number> = {
  weekly: 7 * 864e5, monthly: 30 * 864e5, quarterly: 90 * 864e5, yearly: 365 * 864e5,
};

export type ProductSubscriptionStatus = 'pending' | 'active' | 'past_due' | 'canceled';

export interface ProductSubscription {
  subscriptionId: string; tenantId: string; orgId: string;
  productId: string; variantId?: string;
  contactId?: string;
  interval: SubscriptionInterval;
  /** The DISCOUNTED recurring unit price (resolvePrice × (1 − savePercent/100)), frozen. */
  unitPrice: number; currency: string;
  /** ADR-1328 D3 — copied from Stripe for a live row (`productSubscriptionStatus`).
   *  `canceled` is final: no later event or write brings the row back. */
  status: ProductSubscriptionStatus;
  /** demo = recorded, no live recurring charge; live = a Stripe subscription drives it. */
  paymentMode: 'demo' | 'live';
  /** R2 CM-P2-B2 — a key WAS configured but the Stripe subscription call failed, so this
   *  is a demo RECORD of a live intent. The first order stays PENDING (no auto-grant), and
   *  the degrade is distinguishable from a deliberate demo subscribe — which it was not
   *  before. Honest scope (review M-6): nothing RENDERS this yet (there is no subscription
   *  UI), so it reaches an operator via the API response and the log line only; a surface
   *  is deferred with the other lanes in the tracker. */
  degradedFromLive?: true;
  stripeSubscriptionId?: string;
  nextOrderAt: string;
  lastOrderId?: string;
  /** MERCH-E (ADR 0279 /architect finding 1) — the Stripe invoice id of the last period
   *  order placed. A re-delivered `invoice.paid` for the same invoice no-ops (idempotent
   *  per invoice, beyond billing's event.id dedupe). */
  lastInvoiceId?: string;
  /** ADR-1328 D3 — Stripe will end it at the period's end; it bills nothing more. */
  cancelAtPeriodEnd?: boolean;
  /** ADR-1328 D3 — the end of the period Stripe has billed. */
  currentPeriodEnd?: string;
  /** When it ended (Stripe's own time when Stripe told us). An invoice older than this is a
   *  period the buyer had; absent on a canceled row = not known. */
  canceledAt?: string;
  /** When Stripe was read for the state above. An older read never overwrites a newer one. */
  syncedAtMs?: number;
  /** ADR-1328 D7 — an erasure asked for this buyer and Stripe has not yet confirmed the
   *  charge stopped. Holds the hashes of the keys the request named (never the key), so a
   *  repeat of the SAME request finds the row even after CRM has forgotten the address. */
  erasureOwed?: string[];
  /** ADR 1328 D7 — when an erasure of this buyer was refused by a legal hold and Stripe has not
   *  yet confirmed the charge stopped. Only the charge is owed: finishing it never clears
   *  `contactId`, whether or not the hold is lifted meanwhile. */
  chargeStopOwedSince?: string;
  /** ADR-1328 D7 — the host's operator looked in Stripe and confirmed that it has ended, for a
   *  subscription our key cannot see. Who and why are in the audit log. Believed only while
   *  Stripe still answers that it does not know it. */
  endConfirmedAt?: string;
  createdBy: string; createdAt: string; updatedAt: string;
}

const subs = new DurableCollection<ProductSubscription>('commerce:product-sub', (s) => s.subscriptionId, undefined, (s) => s.tenantId);
declareCollection('commerce:product-sub', { // ADR 1169 P2
  owner: 'commerce', description: 'A subscribe-and-save product subscription: product, CRM contact, interval, frozen price, status, Stripe subscription id and the creating user', tenantKey: 'indexed', pii: ['contactId', 'createdBy'], erasure: 'eraser', eraser: 'eraseCommerce', retention: { kind: 'permanent', reason: 'no delete path; canceled rows are kept, including when the product is deleted' },
});

/** Every change to a stored row: re-read, `fn` computes the next row (`null` = no change),
 *  compare-and-swap, retry. A webhook, a paid cycle, a cancel and an erasure can meet on
 *  one row, and a plain put would let the slower one bring a canceled row back. Exhaustion
 *  throws: a webhook is then delivered again and an erasure reports itself incomplete. */
async function mutateSub(subscriptionId: string, fn: (cur: ProductSubscription) => ProductSubscription | null): Promise<ProductSubscription | null> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const cur = await subs.get(subscriptionId);
    const next = cur ? fn(cur) : null;
    if (!cur || !next) return null;
    if (await subs.compareAndSwap(cur, next)) return next;
  }
  throw new OpenwopError('conflict', 'This subscription is being changed by something else. Try again.', 409, { subscriptionId });
}

export async function listProductSubscriptions(tenantId: string, orgId: string): Promise<ProductSubscription[]> {
  return (await subs.listForTenantIndexed(tenantId)).filter((s) => s.orgId === orgId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
export async function getProductSubscription(tenantId: string, orgId: string, subscriptionId: string): Promise<ProductSubscription | null> {
  const s = await subs.get(subscriptionId);
  return s && s.tenantId === tenantId && s.orgId === orgId ? s : null;
}
/** Resolve a product subscription by its Stripe subscription id within a tenant — the
 *  `invoice.paid` webhook bridge (MERCH-E). Tenant-scoped (no cross-tenant leak). */
export async function getProductSubscriptionByStripeId(tenantId: string, stripeSubscriptionId: string): Promise<ProductSubscription | null> {
  return (await subs.listForTenantIndexed(tenantId)).find((s) => s.stripeSubscriptionId === stripeSubscriptionId) ?? null;
}

/** Subscribe a customer to a product at a save-and-save cadence. Validates the product
 *  opts in + supports the interval, freezes the discounted price, records the
 *  subscription, and places the FIRST period order immediately. Demo-mode by default
 *  (no live Stripe charge; `paymentMode:'demo'`). */
export async function subscribeToProduct(input: {
  tenantId: string; orgId: string; createdBy: string; productId: string; interval: unknown; contactId?: string; /** ADR 0877 D2 — the settlement lane's charge (platform or the tenant's Connect account); absent/null ⇒ demo. Minted only by `resolveStorefrontSettlement`. */ charge?: StorefrontCharge | null; idempotencyKey?: string;
}): Promise<{ subscription: ProductSubscription; firstOrder: Order; providerError?: string }> {
  const product = await getProduct(input.tenantId, input.orgId, input.productId);
  if (!product) throw new OpenwopError('validation_error', 'Product not found.', 400, { productId: input.productId });
  if (!product.subscription?.enabled) throw new OpenwopError('validation_error', 'This product is not available as a subscription.', 400, { productId: input.productId, code: 'not_subscribable' });
  const interval = String(input.interval) as SubscriptionInterval;
  if (!(SUBSCRIPTION_INTERVALS as readonly string[]).includes(interval) || !product.subscription.intervals.includes(interval)) {
    throw new OpenwopError('validation_error', `Unsupported interval. Product offers: ${product.subscription.intervals.join(', ')}`, 400, { field: 'interval' });
  }
  const base = (await resolvePrice(input.tenantId, input.orgId, product, { buyer: { ...(input.contactId ? { contactId: input.contactId } : {}) } })).price;
  const save = product.subscription.savePercent ?? 0;
  const unitPrice = quantizeMoney(base * (1 - save / 100), product.currency);
  const paymentMode: 'demo' | 'live' = input.charge ? 'live' : 'demo';
  const now = nowIso();
  const subscriptionId = `psub:${randomUUID()}`;
  // Place the first period order at the discounted price (the internal override seam —
  // a subscription's negotiated recurring price; route callers never populate it).
  const firstOrder = await createOrder({
    tenantId: input.tenantId, orgId: input.orgId, createdBy: input.createdBy,
    ...(input.contactId ? { contactId: input.contactId } : {}),
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    lines: [{ productId: input.productId, quantity: 1, unitPriceOverride: unitPrice }],
  });
  // LIVE mode (a Stripe key is configured) — create the REAL recurring subscription; its
  // invoice.paid events drive each subsequent period order via the billing seam. Best-effort:
  // a Stripe failure never blocks the (already-placed) first order — we degrade to demo.
  let stripeSubscriptionId: string | undefined;
  let status: ProductSubscriptionStatus = 'active';
  let mode: 'demo' | 'live' = paymentMode;
  let providerError: string | undefined;
  const stripeConfigured = !!input.charge;
  if (input.charge) {
    try {
      const email = input.contactId ? (await getContact(input.contactId).catch(() => null))?.email : undefined;
      const created = await createStripeSubscription(input.charge, {
        ...(email ? { email } : {}), unitPrice, currency: product.currency, interval, productName: product.name,
        metadata: { productSubscriptionId: subscriptionId, tenantId: input.tenantId, orgId: input.orgId },
      });
      stripeSubscriptionId = created.subscriptionId;
      // ADR-1328 D3 — Stripe's word from the start: `incomplete` is a first payment not made.
      status = productSubscriptionStatus(created.status) ?? 'pending';
    } catch (e) {
      // R2 CM-P2-B2 — degrade the RECORD, never the money. `mode` is what we managed to
      // set up; `stripeConfigured` is what the operator asked for. Conflating them let a
      // rate-limited Stripe call mark the first order PAID below (see the auto-grant).
      mode = 'demo'; providerError = e instanceof Error ? e.message : String(e);
      log.warn('live Stripe subscription failed — recorded as demo', { subscriptionId, error: providerError });
    }
  }
  const sub: ProductSubscription = {
    subscriptionId, tenantId: input.tenantId, orgId: input.orgId, productId: input.productId,
    ...(input.contactId ? { contactId: input.contactId } : {}),
    interval, unitPrice, currency: product.currency, status, paymentMode: mode,
    ...(stripeSubscriptionId ? { stripeSubscriptionId } : {}),
    ...(providerError ? { degradedFromLive: true as const } : {}),
    nextOrderAt: new Date(Date.parse(now) + INTERVAL_MS[interval]).toISOString(),
    lastOrderId: firstOrder.orderId,
    createdBy: input.createdBy, createdAt: now, updatedAt: now,
  };
  await subs.put(sub);
  // ADR 0450 — a DEMO subscribe grants immediately: there is no Stripe
  // `invoice.paid` to drive fulfilment, so the first period order is marked PAID
  // here (the demo/operator subscribe IS the confirmation), firing the entitlement
  // grant. LIVE mode leaves the first order `pending` — the Stripe subscription's
  // first `invoice.paid` drives the grant through `runSubscriptionCycle`.
  // R2 CM-P2-B2 — the auto-grant is gated on the GENUINE demo posture (no key
  // configured), not on the post-catch `mode`. A configured store whose Stripe call
  // failed leaves the first order PENDING: marking it paid fired the whole paid
  // fan-out — GMV, conversion event, confirmation email, affiliate commission, a WON
  // deal and an entitlement grant — on zero money collected, traced only by a log line.
  const placedFirst = !stripeConfigured
    ? (await markAsPaid(input.tenantId, input.orgId, firstOrder.orderId, `subinit:${subscriptionId}`, {}) ?? firstOrder)
    : firstOrder;
  return { subscription: sub, firstOrder: placedFirst, ...(providerError ? { providerError } : {}) };
}

/** Run one recurring cycle — the function the LIVE Stripe `invoice.paid` webhook (or a
 *  demo-mode operator/scheduler) calls to place the next period order. Advances
 *  `nextOrderAt`. Stripe is the recurrence CLOCK in live mode (no host tick).
 *  Idempotent per `invoiceId` (ADR 0279 /architect finding 1): a re-delivered invoice
 *  no-ops, so a hook-throw-then-retry never double-orders.
 *
 *  ADR-1328 D3 — a paid invoice can be delivered AFTER the cancellation. Created before the
 *  end, it paid for a period the buyer had, so its order is placed and the row stays
 *  canceled. Any other one is money with no order: it goes to the audit log, as a payment
 *  on a canceled order does. */
export async function runSubscriptionCycle(tenantId: string, orgId: string, subscriptionId: string, invoiceId?: string, invoiceCreatedAt?: string): Promise<Order | null> {
  const sub = await getProductSubscription(tenantId, orgId, subscriptionId);
  if (!sub) return null;
  // ADR-1328 D3 — a paid invoice is a paid period while the row is `past_due` or `pending`:
  // it can arrive before the event that says the subscription recovered. A cycle with no
  // invoice (the demo clock) still needs an active row.
  if (!invoiceId && sub.status !== 'active') return null;
  if (invoiceId && sub.lastInvoiceId === invoiceId) return null; // already placed this period's order
  const over = sub.status === 'canceled';
  const unresolved = (reason: string): void => {
    recordCommerceAction('order.webhook-unresolved', sub, 'stripe-webhook', { subscriptionId, productId: sub.productId, invoiceId, reason });
    log.error('paid invoice for a canceled product subscription — no order placed (operator refund may be needed)', { subscriptionId, invoiceId, reason });
  };
  if (over && !(invoiceCreatedAt && sub.canceledAt && Date.parse(invoiceCreatedAt) < Date.parse(sub.canceledAt))) {
    unresolved('The invoice is not known to be older than the end of the subscription.');
    return null;
  }
  // ADR 0450 OQ3 — in LIVE mode `subscribeToProduct` placed a first order and left it
  // `pending` for the FIRST `invoice.paid` to confirm. Before this, that invoice
  // created a SECOND order and paid that one, stranding the first as a permanent
  // pending row. Adopt instead: if this subscription has never seen an invoice and
  // its last order is still pending, THIS invoice is that order's payment.
  const pendingFirst = !sub.lastInvoiceId && sub.lastOrderId ? await getOrder(tenantId, orgId, sub.lastOrderId) : null;
  const order = pendingFirst && pendingFirst.status === 'pending'
    ? pendingFirst
    : await createOrder({
      tenantId, orgId, createdBy: sub.createdBy,
      ...(sub.contactId ? { contactId: sub.contactId } : {}),
      lines: [{ productId: sub.productId, quantity: 1, unitPriceOverride: sub.unitPrice }],
    }).catch((err: unknown) => {
      if (over) unresolved(err instanceof Error ? err.message : String(err)); // e.g. its product was deleted
      throw err;
    });
  // ADR 0450 (OQ1 resolved) — the cycle is placed IN RESPONSE to a CONFIRMED
  // payment: the LIVE Stripe `invoice.paid` (already webhook-signature-verified
  // before this hook fires) or a trusted demo/operator trigger. So mark the order
  // PAID here — which fires the paid-observers, i.e. the entitlement RE-GRANT on
  // renewal (the whole point of ADR 0450). NO Stripe re-verification: the invoice
  // is the payment authority; the order carries no paymentIntent to check. Marked
  // BEFORE advancing `lastInvoiceId` so a mid-way failure re-runs rather than
  // stranding a `pending` order (markAsPaid is idempotent — a re-paid order no-ops).
  const paid = await markAsPaid(tenantId, orgId, order.orderId, invoiceId ?? `subcycle:${sub.subscriptionId}`, {});
  await mutateSub(subscriptionId, (cur) => ({
    ...cur, lastOrderId: order.orderId,
    ...(invoiceId ? { lastInvoiceId: invoiceId } : {}),
    ...(cur.status === 'canceled' ? {} : { nextOrderAt: new Date(Date.parse(nowIso()) + INTERVAL_MS[cur.interval]).toISOString() }), updatedAt: nowIso(),
  }));
  return paid ?? order;
}

/** MERCH-E (ADR 0279) — register the billing `invoice.paid` → recurring-order bridge.
 *  Called once at boot from commerce's registerRoutes. Billing fires the hook (it never
 *  imports commerce); this handler resolves the product subscription + runs the cycle. */
export function registerSubscriptionRecurrence(): void {
  setSubscriptionInvoiceHook(async (e) => {
    const sub = await getProductSubscriptionByStripeId(e.tenantId, e.stripeSubscriptionId);
    if (sub) await runSubscriptionCycle(e.tenantId, sub.orgId, sub.subscriptionId, e.invoiceId, e.invoiceCreatedAt);
  });
  setSubscriptionStatusHook(applyStripeSubscriptionState);
}

/** Stripe's status in our four words, or `null` for one we do not know (the row is left
 *  as it is). `unpaid` and `paused` can recover, so they are not `canceled`. */
function productSubscriptionStatus(stripeStatus: string): ProductSubscriptionStatus | null {
  switch (stripeStatus) {
    case 'active': case 'trialing': return 'active';
    case 'past_due': case 'unpaid': case 'paused': return 'past_due';
    case 'incomplete': return 'pending';
    case 'canceled': case 'incomplete_expired': return 'canceled';
    default: return null;
  }
}

/** ADR-1328 D3 — copy Stripe's state onto our row. `canceled` is final, and an older read
 *  of Stripe never overwrites a newer one. Returns whether the row changed. */
async function applyStripeSubscriptionState(e: SubscriptionStateChanged): Promise<boolean> {
  const row = await getProductSubscriptionByStripeId(e.tenantId, e.stripeSubscriptionId);
  if (!row) return false;
  const status = productSubscriptionStatus(e.status);
  if (!status) {
    log.warn('unknown Stripe subscription status — the row keeps its own', { subscriptionId: row.subscriptionId, stripeStatus: e.status });
    return false;
  }
  return (await mutateSub(row.subscriptionId, (cur) => {
    if (cur.status === 'canceled') return null;
    if (status !== 'canceled' && e.syncedAtMs !== undefined && (cur.syncedAtMs ?? 0) > e.syncedAtMs) return null;
    return {
      ...cur, status,
      ...(e.cancelAtPeriodEnd !== undefined ? { cancelAtPeriodEnd: e.cancelAtPeriodEnd } : {}),
      ...(e.currentPeriodEnd ? { currentPeriodEnd: e.currentPeriodEnd } : {}),
      ...(status === 'canceled' && e.endedAt ? { canceledAt: e.endedAt } : {}),
      ...(e.syncedAtMs !== undefined ? { syncedAtMs: e.syncedAtMs } : {}),
      updatedAt: nowIso(),
    };
  })) !== null;
}

/** The row once its charge is known to be over. The first end time stays; without one (Stripe
 *  did not say when) it stays unknown rather than guessed, because `canceledAt` decides
 *  whether a late paid invoice bought something. */
const ended = (cur: ProductSubscription, endedAt: string | undefined): ProductSubscription =>
  ({ ...cur, status: 'canceled', ...(!cur.canceledAt && endedAt ? { canceledAt: endedAt } : {}), updatedAt: nowIso() });

const UNKNOWN_TO_KEY = 'subscription_unknown_to_key';
/** Stripe answered, and has no such subscription for this key. Never an outage. */
const isUnknownToKey = (err: unknown): boolean =>
  err instanceof OpenwopError && (err.details as { code?: unknown } | undefined)?.code === UNKNOWN_TO_KEY;

/** Stop the charge at Stripe, now, and return when it ended (when Stripe says). Resolves only
 *  when Stripe says it is over; anything else throws and the caller must not record it as
 *  stopped.
 *
 *  Stripe refuses to cancel a subscription that has already ended with "No such subscription"
 *  (review M-5), and gives the SAME answer when it runs in another account or mode because the
 *  key was changed. So that refusal is settled by reading the subscription: an ended one can
 *  still be read, one the key cannot see may still be charging. */
async function stopChargeAtStripe(stripeKey: string, sub: Pick<ProductSubscription, 'subscriptionId'>, stripeSubscriptionId: string): Promise<string | undefined> {
  let refusal: unknown;
  try {
    const { status } = await cancelStripeSubscription(stripeKey, stripeSubscriptionId);
    if (productSubscriptionStatus(status) === 'canceled') return nowIso();
    refusal = new OpenwopError('internal_error', 'Stripe did not confirm that the subscription has ended.', 502, { subscriptionId: sub.subscriptionId, provider: 'stripe' });
  } catch (err) {
    if (!isPermanentStripeReadError(err)) throw err;
    refusal = err;
  }
  const read = await getStripeSubscription(stripeKey, stripeSubscriptionId).catch((err: unknown) => {
    if (!(err instanceof OpenwopError) || (err.details as { stripeStatus?: unknown } | undefined)?.stripeStatus !== 404) throw err;
    throw new OpenwopError('service_unavailable', 'Stripe does not know this subscription under the configured key, so it may still be charging in another Stripe account or mode. Configure the key of the account it was created in, then try again. If that account is gone, ask the operator of this host to check there.', 503, { subscriptionId: sub.subscriptionId, provider: 'stripe', code: UNKNOWN_TO_KEY });
  });
  if (productSubscriptionStatus(typeof read.status === 'string' ? read.status : '') !== 'canceled') throw refusal;
  log.info('stripe subscription had already ended at the provider — completing the local cancel', { subscriptionId: sub.subscriptionId });
  return typeof read.ended_at === 'number' ? new Date(read.ended_at * 1000).toISOString() : undefined;
}

export async function cancelSubscription(tenantId: string, orgId: string, subscriptionId: string, opts: { stripeKey?: string | null } = {}): Promise<ProductSubscription | null> {
  const sub = await getProductSubscription(tenantId, orgId, subscriptionId);
  if (!sub) return null;
  // R2 CM-P2-M8 — cancel it AT STRIPE first, and fail loudly if that fails. Writing the
  // local `canceled` alone stopped the recurring ORDERS while the recurring CHARGES
  // continued forever, with the customer's cancellation confirmed on screen. A local-only
  // cancel is honest ONLY when there is nothing provider-side to cancel.
  let endedAt: string | undefined = nowIso();
  if (sub.stripeSubscriptionId && opts.stripeKey) {
    endedAt = await stopChargeAtStripe(opts.stripeKey, sub, sub.stripeSubscriptionId);
  } else if (sub.stripeSubscriptionId) {
    throw new OpenwopError('validation_error', 'This subscription bills through Stripe and no Stripe key is configured — cancelling here would stop the orders while the charges continued. Configure the key, then cancel.', 409, { subscriptionId, provider: 'stripe' });
  }
  return (await mutateSub(subscriptionId, (cur) => ended(cur, endedAt))) ?? sub;
}

/** Before ADR 1328 a row could say `canceled` while Stripe went on charging, so only an end we
 *  have a time for (`canceledAt`: Stripe confirmed or reported it) is over without asking. */
const isOver = (sub: ProductSubscription): boolean => sub.status === 'canceled' && !!(sub.canceledAt || !sub.stripeSubscriptionId);

/** ADR-1328 D7 — stop the charge of one row, whatever the row says. */
async function stopCharge(sub: ProductSubscription): Promise<void> {
  if (isOver(sub)) return;
  let endedAt: string | undefined = nowIso();
  if (sub.stripeSubscriptionId) {
    const stripeKey = await resolveSecret(STRIPE_KEY_REF);
    if (!stripeKey) throw new OpenwopError('service_unavailable', 'This buyer has a subscription that bills through Stripe and no Stripe key is configured, so the charge could not be stopped.', 503, { subscriptionId: sub.subscriptionId, provider: 'stripe' });
    endedAt = await stopChargeAtStripe(stripeKey, sub, sub.stripeSubscriptionId).catch((err: unknown) => {
      if (sub.endConfirmedAt && isUnknownToKey(err)) return undefined; // ended, at a time we do not know
      throw err;
    });
  }
  await mutateSub(sub.subscriptionId, (cur) => ended(cur, endedAt));
}

export const END_CONFIRMATION_WARNING = 'If this is wrong, the person may still be charged, and once the erasure finishes nothing here links the charge to them.';

/** ADR-1328 D7 — the way out when the Stripe account a subscription lives in is gone from
 *  this host: the operator, the only one who can look there, confirms that it has ended. Stripe is asked again FIRST, and only its
 *  "no such subscription" is accepted, so nobody can confirm over an outage or a running
 *  subscription. It only records the confirmation; the next retry (or a repeated request)
 *  finishes the erasure, and under a legal hold the link to the person still stays.
 *
 *  The audit entry is written before the row, and a failure to write it refuses. */
export async function confirmSubscriptionEnded(tenantId: string, orgId: string, subscriptionId: string, by: { actor: string; reason: string }): Promise<{ outcome: 'confirmed' | 'already_confirmed' | 'ended_at_stripe' } | null> {
  const sub = await getProductSubscription(tenantId, orgId, subscriptionId);
  if (!sub) return null;
  if (!sub.erasureOwed?.length && !sub.chargeStopOwedSince) throw new OpenwopError('conflict', 'No erasure is waiting for this subscription, so there is nothing to confirm.', 409, { subscriptionId, code: 'erasure_not_owed' });
  if (sub.endConfirmedAt) return { outcome: 'already_confirmed' };
  try {
    await stopCharge(sub);
    return { outcome: 'ended_at_stripe' }; // no confirmation needed
  } catch (err) {
    if (!isUnknownToKey(err)) {
      throw new OpenwopError('conflict', 'This can be confirmed only when Stripe answers that it does not know the subscription. It is still running there, or Stripe could not be asked. Try again later.', 409, { subscriptionId, provider: 'stripe', code: 'confirmation_not_allowed' });
    }
  }
  const at = nowIso();
  await hostExtStorage().appendAudit({
    timestamp: at, principalId: by.actor, action: 'commerce.subscription.end-confirmed', resource: subscriptionId, outcome: 'success',
    payload: { tenantId, orgId, actor: by.actor, at, subscriptionId, stripeSubscriptionId: sub.stripeSubscriptionId, provider: 'stripe', reason: by.reason, warning: END_CONFIRMATION_WARNING },
  });
  await mutateSub(subscriptionId, (cur) => (cur.erasureOwed?.length || cur.chargeStopOwedSince ? { ...cur, endConfirmedAt: at, updatedAt: at } : null));
  return { outcome: 'confirmed' };
}

/** Only after `stopCharge`: a row that lost its contact while Stripe refused would be a
 *  charge nobody can trace. A legal hold placed meanwhile keeps the link. */
async function forgetBuyer(sub: ProductSubscription): Promise<void> {
  await assertNoRetentionHold(sub.tenantId);
  await mutateSub(sub.subscriptionId, (cur) => {
    // The charge was stopped for the erasure, so a stop still owed under an earlier hold is done too.
    const { contactId: _buyer, erasureOwed: _owed, chargeStopOwedSince: _stop, ...rest } = cur;
    return { ...rest, updatedAt: nowIso() };
  });
}

/** The hashes an owed row is stored and found under: the key as given and, for an address,
 *  trimmed and lower-cased, so a repeat that types the address differently finds the row.
 *  Folded HERE: `dsarSubjectHash` also names stored logs and export links. */
const owedHashes = (tenantId: string, key: string): string[] =>
  [...new Set([key, ...(key.includes('@') ? [key.trim().toLowerCase()] : [])])].map((k) => dsarSubjectHash(tenantId, k));

/** ADR-1328 D7 — the commerce eraser's subscription leg. `subjectKey` is a contact id, or
 *  (on a repeat) any key an earlier unfinished request named. A row is marked as owed
 *  BEFORE Stripe is called, so a refusal, a timeout or a crash leaves something the next
 *  request and `retryOwedSubscriptionErasures` both find.
 *
 *  The rows are listed a second time at the end, for a purchase made while Stripe answered.
 *  One whose row is written after that second list is NOT reached.
 *
 *  Returns whether an erased row had a Stripe subscription, so the result can say what
 *  Stripe itself still holds, and whether a row waits for the operator (see
 *  `confirmSubscriptionEnded`). */
export async function eraseSubscriptionsForContact(tenantId: string, subjectKey: string, guard: SubjectEraserRowGuard): Promise<{ atStripe: boolean; needsOperator: boolean }> {
  let atStripe = false; let needsOperator = false;
  if (!tenantId || !subjectKey) return { atStripe, needsOperator };
  const asked = owedHashes(tenantId, subjectKey);
  const requested = currentErasureRequest()?.requestedKey;
  const hashes = [...new Set([...asked, ...(requested ? owedHashes(tenantId, requested) : [])])];
  const done = new Set<string>();
  for (let pass = 0; pass < 2; pass += 1) for (const row of await subs.listForTenantIndexed(tenantId)) {
    if (done.has(row.subscriptionId)) continue;
    if (row.contactId !== subjectKey && !row.erasureOwed?.some((h) => asked.includes(h))) continue;
    done.add(row.subscriptionId);
    await guard.row(async () => {
      const owed = await mutateSub(row.subscriptionId, (cur) => ({ ...cur, erasureOwed: [...new Set([...(cur.erasureOwed ?? []), ...hashes])] }));
      if (!owed) return;
      await stopCharge(owed).catch((err: unknown) => { needsOperator ||= isUnknownToKey(err); throw err; });
      await forgetBuyer(owed);
      if (owed.stripeSubscriptionId) atStripe = true;
    }, row.subscriptionId);
  }
  return { atStripe, needsOperator };
}

const providerOf = (row: ProductSubscription): Record<string, string> =>
  (row.stripeSubscriptionId ? { provider: 'stripe', stripeSubscriptionId: row.stripeSubscriptionId } : { provider: 'none' });

/** Stop one owed charge and clear the marker. The buyer's link and the rest of the row stay. */
async function finishChargeStop(row: ProductSubscription, actor: string): Promise<void> {
  await stopCharge(row);
  const settled = await mutateSub(row.subscriptionId, (cur) => {
    const { chargeStopOwedSince, ...rest } = cur;
    return chargeStopOwedSince ? { ...rest, updatedAt: nowIso() } : null;
  });
  if (settled) recordCommerceAction('subscription.stopped-under-hold', row, actor, { subscriptionId: row.subscriptionId, ...providerOf(row), askedAt: row.chargeStopOwedSince });
}

/** ADR 1328 D7 — a legal hold refused this person's erasure: stop their charges and keep every
 *  record. The rows are the ones `eraseSubscriptionsForContact` would match, listed ONCE: a
 *  subscription bought later is not part of this request.
 *
 *  Per row, in this order: the audit entry (who asked; without it nothing is done and the
 *  answer is `failed`), the marker the retry sweep finds, and only then Stripe. */
export async function stopChargesUnderHold(tenantId: string, keys: ReadonlySet<string>, request: HeldErasureRequest): Promise<HeldChargeOutcome> {
  if (!tenantId) return 'none';
  const hashes = new Set([...keys].flatMap((k) => owedHashes(tenantId, k)));
  const theirs = (await subs.listForTenantIndexed(tenantId)).filter((s) => !isOver(s)
    && ((!!s.contactId && keys.has(s.contactId)) || !!s.erasureOwed?.some((h) => hashes.has(h))));
  const seen = new Set<HeldChargeOutcome>();
  const owed: ProductSubscription[] = [];
  // Every row is marked before the first call to Stripe: a slow answer must not lose the rest.
  for (const row of theirs) {
    try {
      const at = nowIso();
      await hostExtStorage().appendAudit({
        timestamp: at, principalId: request.actor, action: 'commerce.subscription.stop-asked-under-hold', resource: row.subscriptionId, outcome: 'success',
        payload: { tenantId, orgId: row.orgId, actor: request.actor, at, subscriptionId: row.subscriptionId, ...providerOf(row), holdSince: request.holdSince, refund: 'none' },
      });
      const marked = await mutateSub(row.subscriptionId, (cur) => (isOver(cur) ? null : { ...cur, chargeStopOwedSince: cur.chargeStopOwedSince ?? at, updatedAt: at }));
      if (marked) owed.push(marked);
    } catch (err) {
      seen.add('failed');
      log.error('a charge stop under a legal hold could not be recorded: the buyer may still be charged', { tenantId, subscriptionId: row.subscriptionId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (!seen.has('failed')) request.recorded();
  for (const row of owed) {
    try {
      await finishChargeStop(row, request.actor);
      seen.add('stopped');
    } catch (err) {
      seen.add(isUnknownToKey(err) ? 'ask-operator' : 'retrying');
      log.error('a charge under a legal hold is not stopped yet — will retry', { tenantId, subscriptionId: row.subscriptionId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return HELD_CHARGE_OUTCOMES.find((o) => seen.has(o)) ?? 'none';
}

const UNKNOWN_LOG_MS = 24 * 60 * 60 * 1000;
/** When each row Stripe does not know was last logged, in this process. Only a person can
 *  change that answer, so it is said once a day, not on every retry. */
const unknownLoggedAt = new Map<string, number>();

function logOwedFailure(row: ProductSubscription, err: unknown): void {
  if (isUnknownToKey(err)) {
    const last = unknownLoggedAt.get(row.subscriptionId);
    if (last !== undefined && Date.now() - last < UNKNOWN_LOG_MS) return;
    unknownLoggedAt.set(row.subscriptionId, Date.now());
  } else unknownLoggedAt.delete(row.subscriptionId);
  log.error('an erasure is not finished: the buyer may still be charged by Stripe — will retry', { tenantId: row.tenantId, subscriptionId: row.subscriptionId, error: err instanceof Error ? err.message : String(err) });
}

/** ADR-1328 D7 — finish erasures Stripe refused, without waiting for someone to ask again.
 *  Called on the commerce sweep. Under a legal hold the charge is still stopped (that
 *  destroys no evidence), but the link to the person stays until the hold is lifted.
 *
 *  First the charges owed by an erasure the hold REFUSED (`stopChargesUnderHold`). Those
 *  rows owe no erasure: nobody's link is cleared for them, now or after the hold. */
export async function retryOwedSubscriptionErasures(): Promise<{ finished: number; owed: number }> {
  let finished = 0; let owed = 0;
  const failed = new Set<string>();
  for (const row of await subs.listContainingText('chargeStopOwedSince', (r) => !!r.chargeStopOwedSince)) {
    try {
      await finishChargeStop(row, 'system:erasure-retry');
      unknownLoggedAt.delete(row.subscriptionId);
    } catch (err) {
      owed += 1;
      failed.add(row.subscriptionId);
      logOwedFailure(row, err);
    }
  }
  // Every tenant's rows, but only those that carry the marker: a sweep must not read the whole store.
  for (const row of await subs.listContainingText('erasureOwed', (r) => !!r.erasureOwed?.length)) {
    if (failed.has(row.subscriptionId)) continue; // Stripe was asked a moment ago
    try {
      await stopCharge(row);
      if (await getRetentionHold(row.tenantId)) { owed += 1; continue; }
      await forgetBuyer(row);
      finished += 1;
      unknownLoggedAt.delete(row.subscriptionId);
      // No receipt will say this: the request that asked was refused, and a repeat finds nothing.
      if (row.stripeSubscriptionId) recordCommerceAction('subscription.erased-customer-kept-at-stripe', row, 'system:erasure-retry', { subscriptionId: row.subscriptionId, stripeSubscriptionId: row.stripeSubscriptionId, provider: 'stripe', todo: 'The erasure is finished here. Stripe still holds the customer of this subscription and their past invoices: delete the customer in Stripe.' });
    } catch (err) {
      owed += 1;
      logOwedFailure(row, err);
    }
  }
  return { finished, owed };
}

/** ADR 1170 — the access-export mirror of the subscription leg: the person's
 *  subscriptions as buyer or as the creating user, without the provider id. */
export async function exportCommerceSubscriptions(tenantId: string, subjectKey: string): Promise<{ subscriptions?: Array<Omit<ProductSubscription, 'stripeSubscriptionId' | 'erasureOwed' | 'chargeStopOwedSince'>> }> {
  if (!tenantId || !subjectKey) return {};
  const rows = (await subs.listForTenantIndexed(tenantId))
    .filter((s) => s.contactId === subjectKey || s.createdBy === subjectKey)
    .map(({ stripeSubscriptionId: _s, erasureOwed: _o, chargeStopOwedSince: _c, ...rest }) => rest);
  return rows.length ? { subscriptions: rows } : {};
}

/**
 * grade-data: when a product is deleted, cancel its active subscriptions. Without this,
 * an `active` ProductSubscription outlives its product and `runSubscriptionCycle` keeps
 * minting recurring orders for a deleted `productId` (it never re-checks the product
 * exists). Registers into the commerce product-lifecycle seam (commerce can't import
 * this module back — it would cycle). Keyed + idempotent, so a repeated boot is safe.
 *
 * R2 CM-P2-M8 — the "documented follow-up" this note used to describe (cancel the
 * customer's STRIPE subscription too) is now implementable, so it is done here: the
 * cleanup resolves the key and cancels provider-side. What it must NOT do is take the
 * new local-only refusal as a reason to fail the product delete, nor quietly write
 * `canceled` over a subscription that is still charging the customer — a Stripe-linked
 * subscription we cannot cancel stays ACTIVE (its orders keep flowing, which is the
 * honest posture while the customer is still being billed) and is recorded for the
 * operator instead of being silently mislabelled.
 */
export function registerProductDeletionCleanup(): void {
  onProductDeleted('subscriptions', async ({ tenantId, orgId, productId }) => {
    const active = (await listProductSubscriptions(tenantId, orgId)).filter((s) => s.productId === productId && s.status !== 'canceled');
    const stripeKey = await resolveSecret(STRIPE_KEY_REF).catch(() => null);
    for (const s of active) {
      try {
        await cancelSubscription(tenantId, orgId, s.subscriptionId, { stripeKey });
      } catch (err) {
        log.warn('product-deletion cleanup could not cancel a provider-billed subscription', { subscriptionId: s.subscriptionId, error: err instanceof Error ? err.message : String(err) });
        recordCommerceAction('subscription.cancel-blocked', s, 'system', { subscriptionId: s.subscriptionId, productId, provider: 'stripe', reason: 'provider_cancel_unavailable' });
      }
    }
  });
}

/** Test-only: write a subscription row directly (shapes a LIVE-mode state no demo path can reach). */
export async function __putSubscriptionForTest(sub: ProductSubscription): Promise<void> {
  await subs.put(sub);
}

export async function __resetSubscriptions(): Promise<void> {
  await subs.__clear();
}

/** Data A+ assessment — redact an erased person's user id in `createdBy`; the row
 *  stays (the org's commercial record). Called by the commerce subject eraser. */
export async function scrubProductSubCreator(tenantId: string, matches: (id: string) => boolean, marker: string): Promise<number> {
  let n = 0;
  for (const row of await subs.listForTenantIndexed(tenantId)) {
    const v = row.createdBy;
    if (typeof v !== 'string' || v === marker || !matches(v)) continue;
    if (await mutateSub(row.subscriptionId, (cur) => ({ ...cur, createdBy: marker }))) n += 1;
  }
  return n;
}
