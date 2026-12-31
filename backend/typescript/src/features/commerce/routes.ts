/**
 * E-Commerce routes (ADR 0177 Phase 1) — product catalog + order lifecycle under
 * `/v1/host/openwop-app/commerce/orgs/:orgId`. Toggle `commerce` + `authorizeOrgScope`
 * (read = workspace:read, write = workspace:write); tenant+org IDOR-guarded. Customer =
 * a CRM `contactId` (validated same tenant). Payment: when the operator's Stripe
 * key is configured the supplied paymentIntentId is VERIFIED against Stripe
 * (LEAK-11); keyless keeps the honest demo posture. Public storefront = later phase.
 */
import { resolveProductMedia } from './productMedia.js';
import { serveUrl as assetServeUrl } from '../media/mediaStorage.js';
import { assertReadablePicks, parseServeToken } from '../media/mediaService.js';
import { callerSubject } from '../../host/requestSubject.js';
import type { Request, Response } from 'express';
import { OpenwopError } from '../../types.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { authorizeOrgScope, requireOrgScope, requireString, optionalString, publicBaseUrl } from '../featureRoute.js';
import type { Scope } from '../../host/accessControlService.js';
import type { User } from '../users/usersService.js';
import { ensureContact } from '../crm/contactsService.js';
import { contactViewerForRequest } from '../crm/contactVisibility.js';
import { assertOrderContact, assertPriceListBuyers, assertProjectLink } from './orderContact.js';
import { getOrg } from '../../host/accessControlService.js';
import { isSuperadmin, requireSuperadmin, superadminNeedsMfa } from '../../host/superadmin.js';
import { resolveSecret } from '../../byok/secretResolver.js';
import { verifyStripeSignature, STRIPE_KEY_REF } from '../billing/billingService.js';
import { createStripeOrderCheckoutSession, createStripeCustomer, createStripeOffSessionPaymentIntent, toStripeMinorUnits } from '../../host/stripe/stripeApi.js';
import { checkEntitlement } from '../../host/entitlementSeam.js';
import { checkOwnerPublicAccess } from '../../host/publicLapse.js';
import { createLogger } from '../../observability/logger.js';
import {
  listProductsPage, getProducts, getProduct, createProduct, updateProduct, deleteProduct, isPubliclyListed,
  listOrdersPage, orderCount, getOrder, createOrder, markAsPaid, refundOrder, cancelOrder, updateFulfillment, setOrderProject,
  listCoupons, createCoupon, setCouponActive, getCart, setCartItem, clearCart, checkoutCart,
  listStockMovements, commerceSummary, partialRefundOrder, listOrderRefunds, orderChargeTotal,
  ORDER_STATUSES, FULFILLMENT_STATUSES, type OrderStatus, type FulfillmentStatus, type Order,
  getSavedPaymentMethodForOrder, captureSavedPmFromPaidIntent, liveStripeKeyFor, MAX_LINE_QUANTITY, listChildOrders, extendReservationForSca,
  type Product, type ProductPageQuery,
} from './commerceService.js';
import { recordCommerceAction } from './telemetry.js';
import { checkoutSourceOf } from './orderSource.js';
import { getPriceList, listPriceLists, createPriceList, updatePriceList, deletePriceList, resolvePrice, resolveSellable } from './pricing.js';
import { listQuotes, getQuote, createQuote, reviseQuote, sendQuote, declineQuote, acceptQuote, listQuoteRevisions, projectQuotePublic, QUOTE_STATUSES, type QuoteStatus, type QuoteLineInput } from './quotes.js';
import { assertLiveLinkFor } from '../sharing/sharingService.js';
import { listAffiliates, createAffiliate, recordPayout, redactAffiliate, listPayouts, affiliateCodeExists, payoutExportRows } from './affiliate.js';
import { listProductFieldDefs, createProductFieldDef, deleteProductFieldDef } from './productFields.js';
import { subscribeToProduct, listProductSubscriptions, cancelSubscription, runSubscriptionCycle, confirmSubscriptionEnded, END_CONFIRMATION_WARNING } from './subscriptions.js';
import { sendError } from '../../middleware/errorEnvelope.js';
import { mintOneClickToken, verifyOneClickToken, ONE_CLICK_WINDOW_MS } from './oneClickToken.js';
import { resolveStorefrontSettlement, settlementStamp } from '../commerce-connect/storefrontSettlement.js';
import { resolvePublishedFunnelStep, getFunnel, type Funnel } from '../funnels/funnelsService.js';
import { deviceClassOf } from '../../host/traffic/botTraffic.js';
import { mintFunnelOfferToken, verifyFunnelOfferToken, offerParentValid, currentOfferStep, claimOfferDecision, settleOfferDecision, getOfferDecision, registerOfferParentReader, OFFER_STEP_KINDS } from '../funnels/offerDecisions.js';
import { isNonRootWorkspaceOrg } from '../../host/accessControlService.js';
import { resolveOne } from '../../host/featureToggles/service.js';

const FEATURE = { toggleId: 'commerce', label: 'E-Commerce' };
/** ADR 0296 — one-click money movement is operator OPT-IN (default off). Read
 *  per-request so tests and incremental env updates take effect immediately. */
const offSessionEnabled = (): boolean => process.env.OPENWOP_COMMERCE_OFFSESSION_ENABLED === 'true';
/** ADR 0875 D2 — an upsell is one add-on, not a bulk order on a stored card. */
const ONE_CLICK_MAX_QUANTITY = 10;
const BASE = '/host/openwop-app/commerce/orgs/:orgId';
const log = createLogger('commerce');
/** ADR 1211 D5.1 — a listed product's images are public and its downloads go to every buyer,
 *  so the person adding a file must be able to open it. What a list already has is kept, in
 *  that list only: a download moved to the images would become public. */
async function assertProductFiles(req: Request, ctx: { tenantId: string; orgId: string }, body: Record<string, unknown>, product: Product | null): Promise<void> {
  const tokens = (raw: unknown): string[] => (Array.isArray(raw) ? raw.flatMap((t) => (typeof t === 'string' ? parseServeToken(t) ?? [] : [])) : []);
  for (const list of ['imageAssetTokens', 'downloadAssetTokens'] as const) {
    await assertReadablePicks(ctx.tenantId, ctx.orgId, tokens(body[list]), tokens(product?.[list]), callerSubject(req));
  }
}
/** Issue 7217 — a sent `projectId` the caller may link; null clears it, absent leaves it. */
async function projectLinkOf(req: Request, ctx: { tenantId: string; orgId: string }, raw: unknown): Promise<string | null | undefined> {
  if (raw === undefined || raw === null) return raw;
  if (typeof raw !== 'string' || !raw) throw new OpenwopError('validation_error', '`projectId` must be a project id or null.', 400, { field: 'projectId' });
  await assertProjectLink(ctx.tenantId, ctx.orgId, raw, callerSubject(req));
  return raw;
}

/** GEN-2d — the client order-idempotency key: the standard `Idempotency-Key` header,
 *  or a body `idempotencyKey` fallback. Bounded so a hostile client can't bloat the
 *  claim key. Absent → keyless (a fresh order per call, unchanged). */
function idempotencyKeyOf(req: { get(name: string): string | undefined }, body: unknown): string | undefined {
  const raw = req.get('idempotency-key') ?? (typeof (body as { idempotencyKey?: unknown })?.idempotencyKey === 'string' ? (body as { idempotencyKey: string }).idempotencyKey : undefined);
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 128 ? raw : undefined;
}
/** DEF-1 — the tax + shipping Stripe line items so the checkout charge equals
 *  `orderChargeTotal` (goods + tax + shipping). Empty when neither is set. */
function taxShippingSessionLines(o: Order): { name: string; amountMinor: number; currency: string; quantity: number }[] {
  const lines: { name: string; amountMinor: number; currency: string; quantity: number }[] = [];
  for (const t of o.taxLines ?? []) if (t.amount > 0) lines.push({ name: t.name, amountMinor: toStripeMinorUnits(t.amount, o.currency), currency: o.currency, quantity: 1 });
  if ((o.shippingCost ?? 0) > 0) lines.push({ name: 'Shipping', amountMinor: toStripeMinorUnits(o.shippingCost!, o.currency), currency: o.currency, quantity: 1 });
  return lines;
}
/** ADR 0257 — resolve a product's typed customFields to LABELLED pairs for the public
 *  storefront (shoppers see "Material", not the raw `material` key). Falls back to the key
 *  when a def was deleted. Booleans render Yes/No. */
function publicCustomFields(defs: { key: string; label: string }[], cf?: Record<string, string | number | boolean>): { label: string; value: string }[] {
  if (!cf) return [];
  const label = new Map(defs.map((d) => [d.key, d.label]));
  return Object.entries(cf).map(([k, v]) => ({ label: label.get(k) ?? k, value: typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v) }));
}
/**
 * ADR 0820 §7 (G9) — the ONE org resolution for every public-store route
 * (products, product detail, checkout, one-click, quote accept). Tenant from the
 * RESOURCE, never the request. Unknown org, the merchant's `commerce` toggle
 * OFF, or the owner's lapse past the public grace window (behind
 * `OPENWOP_BILLING_PUBLIC_LAPSE_GRACE_DAYS`, off by default) all answer the SAME
 * uniform 404, so store state is no oracle.
 *
 * The toggle gate is unconditional: before this, the storefront was the only
 * public lane with NO toggle read at all, so a store switched off kept listing
 * products and taking orders (gating-audit commerce #1, a kill-switch hole).
 * The shopper is never refused for their own state, only for the merchant's.
 */
/** ADR 1122 P1b — whether this tenant's storefront serves the public now: the same
 *  toggle + owner-lapse check `publicStoreOrg` applies, exported so the storefront's
 *  public-asset provider follows the lane's own decision instead of applying the
 *  policy itself (ADR 0820 §7 keeps the set of files that apply it reviewed). */
export async function storefrontOwnerServes(tenantId: string): Promise<boolean> {
  return (await checkOwnerPublicAccess('commerce', tenantId)).serve;
}

async function publicStoreOrg(orgId: string): Promise<NonNullable<Awaited<ReturnType<typeof getOrg>>>> {
  const org = await getOrg(orgId);
  if (!org) throw new OpenwopError('not_found', 'Store not found.', 404, {});
  if (!(await checkOwnerPublicAccess('commerce', org.tenantId)).serve) throw new OpenwopError('not_found', 'Store not found.', 404, {});
  return org;
}
interface Ctx { user: User; orgId: string; tenantId: string }
// The ONE opt-in plan-entitlement gate (ADR 0176 Phase 3) rides the shared authz helper,
// so it covers every org-scoped operator route and ONLY those: the public storefront
// (shoppers must never see a merchant's plan error) and the Stripe webhook (money-state
// truth beats plan gating) do not flow through here. No-op unless an operator narrows
// OPENWOP_BILLING_PLAN_FEATURES with the billing toggle on.
const authz = async (req: Request, scope: Scope): Promise<Ctx> => {
  const ctx = await authorizeOrgScope(req, FEATURE, scope);
  await checkEntitlement(req, 'commerce');
  return ctx;
};

/** ADR-1326 D1 — what the funnel's rules may read about a buyer: the tags the paid order
 *  recorded, and the device they are on now (what the public `next` route reads). */
function buyerFacts(req: Request, order: Order): Parameters<typeof currentOfferStep>[4] {
  const device = deviceClassOf(req.get('user-agent'));
  return { ...(order.source?.utm ? { utm: order.source.utm } : {}), ...(device ? { device } : {}) };
}

/** The public viewer URL of a funnel step (ADR 0948 P2c), `?step=` being its index. */
function funnelStepUrl(base: string, orgId: string, r: { funnel: Funnel; checkoutIx: number }): string {
  return `${base}/fn/${encodeURIComponent(orgId)}/${encodeURIComponent(r.funnel.slug)}?step=${r.checkoutIx}`;
}

/** ADR 1110 P2 — the paged product read's query: `q`, `category`, `tag`, `cursor`, and
 *  `limit` (1–200; `fallback` when absent or not a whole number). */
function pageQuery(req: Request, fallback: number): ProductPageQuery {
  const raw = Number(optionalString(req.query.limit));
  const limit = Number.isInteger(raw) && raw > 0 ? Math.min(raw, 200) : fallback;
  const state = optionalString(req.query.state);
  return {
    q: optionalString(req.query.q), category: optionalString(req.query.category), tag: optionalString(req.query.tag),
    type: optionalString(req.query.type), cursor: optionalString(req.query.cursor), limit,
    ...(state === 'active' ? { activeOnly: true } : state === 'archived' ? { archivedOnly: true } : {}),
  };
}

export function registerCommerceRoutes(deps: RouteDeps): void {
  // ADR 0948 P2c — funnels derives an offer step's routing outcome from the paid
  // parent order; commerce owns orders, so it lends the read (funnels never imports it).
  registerOfferParentReader(async (tenantId, orgId, orderId) => getOrder(tenantId, orgId, orderId));
  const { app } = deps;

  // ── Products ──
  app.get(`${BASE}/products`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:read');
      // ADR 1110 P2 — `?ids=a,b` reads those products by id (up to 200; a picker showing
      // what is already chosen). Otherwise one page, never the whole catalog: `nextCursor`
      // continues it, and `total` is the org's catalog size on an unfiltered read.
      const ids = optionalString(req.query.ids);
      if (ids) { res.json({ products: await getProducts(ctx.tenantId, ctx.orgId, ids.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 200)) }); return; }
      res.json(await listProductsPage(ctx.tenantId, ctx.orgId, pageQuery(req, 50)));
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/products`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:write');
      const b = (req.body ?? {}) as Record<string, unknown>;
      await assertProductFiles(req, ctx, b, null);
      const p = await createProduct({ tenantId: ctx.tenantId, orgId: ctx.orgId, createdBy: ctx.user.userId, type: b.type, name: requireString(b.name, 'name'), description: b.description, price: b.price, currency: b.currency, imageAssetTokens: b.imageAssetTokens, downloadAssetTokens: b.downloadAssetTokens, inventory: b.inventory, lowStockThreshold: b.lowStockThreshold, variants: b.variants, categories: b.categories, tags: b.tags, attributes: b.attributes, weightGrams: b.weightGrams, dims: b.dims, customFields: b.customFields, cost: b.cost, kind: b.kind, components: b.components, subscription: b.subscription, unlisted: b.unlisted });
      res.status(201).json(p);
    } catch (err) { next(err); }
  });
  app.get(`${BASE}/products/:productId`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:read'); const p = await getProduct(ctx.tenantId, ctx.orgId, req.params.productId); if (!p) throw new OpenwopError('not_found', 'Product not found.', 404, { productId: req.params.productId }); res.json(p); } catch (err) { next(err); }
  });
  app.patch(`${BASE}/products/:productId`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:write');
      const b = (req.body ?? {}) as Record<string, unknown>;
      const patch: Parameters<typeof updateProduct>[3] = {};
      if (typeof b.name === 'string') patch.name = b.name;
      if ('description' in b) patch.description = b.description === null ? null : optionalString(b.description) ?? null;
      if (typeof b.price === 'number') patch.price = b.price;
      if (typeof b.currency === 'string') patch.currency = b.currency;
      if ('imageAssetTokens' in b || 'downloadAssetTokens' in b) await assertProductFiles(req, ctx, b, await getProduct(ctx.tenantId, ctx.orgId, req.params.productId));
      if ('imageAssetTokens' in b) patch.imageAssetTokens = b.imageAssetTokens;
      if ('downloadAssetTokens' in b) patch.downloadAssetTokens = b.downloadAssetTokens;
      if ('inventory' in b) patch.inventory = b.inventory === null ? null : (typeof b.inventory === 'number' ? b.inventory : null);
      if ('lowStockThreshold' in b) patch.lowStockThreshold = b.lowStockThreshold === null ? null : (typeof b.lowStockThreshold === 'number' ? b.lowStockThreshold : null);
      if ('variants' in b) patch.variants = b.variants;
      if ('categories' in b) patch.categories = b.categories;
      if ('tags' in b) patch.tags = b.tags;
      if ('attributes' in b) patch.attributes = b.attributes;
      if ('weightGrams' in b) patch.weightGrams = b.weightGrams === null ? null : (typeof b.weightGrams === 'number' ? b.weightGrams : null);
      if ('dims' in b) patch.dims = b.dims;
      if ('customFields' in b) patch.customFields = b.customFields;
      if ('cost' in b) patch.cost = b.cost === null ? null : (typeof b.cost === 'number' ? b.cost : null);
      if ('kind' in b) patch.kind = b.kind;
      if ('components' in b) patch.components = b.components;
      if ('subscription' in b) patch.subscription = b.subscription;
      if (typeof b.active === 'boolean') patch.active = b.active;
      if ('unlisted' in b) patch.unlisted = b.unlisted; // ADR 1098 — validated closed-world in updateProduct
      const p = await updateProduct(ctx.tenantId, ctx.orgId, req.params.productId, patch, { actor: ctx.user.userId });
      if (!p) throw new OpenwopError('not_found', 'Product not found.', 404, { productId: req.params.productId });
      res.json(p);
    } catch (err) { next(err); }
  });
  app.delete(`${BASE}/products/:productId`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:write'); const ok = await deleteProduct(ctx.tenantId, ctx.orgId, req.params.productId, { actor: ctx.user.userId }); if (!ok) throw new OpenwopError('not_found', 'Product not found.', 404, { productId: req.params.productId }); res.status(204).end(); } catch (err) { next(err); }
  });

  // ── Typed product custom-field definitions (ADR 0257) ──
  app.get(`${BASE}/product-fields`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:read'); res.json({ fields: await listProductFieldDefs(ctx.tenantId, ctx.orgId) }); } catch (err) { next(err); }
  });
  app.post(`${BASE}/product-fields`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:write');
      const b = (req.body ?? {}) as Record<string, unknown>;
      res.status(201).json(await createProductFieldDef({ tenantId: ctx.tenantId, orgId: ctx.orgId, key: b.key, label: b.label, type: b.type, required: b.required, options: b.options }));
    } catch (err) { next(err); }
  });
  app.delete(`${BASE}/product-fields/:defId`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:write'); const ok = await deleteProductFieldDef(ctx.tenantId, ctx.orgId, req.params.defId); if (!ok) throw new OpenwopError('not_found', 'Product field not found.', 404, { defId: req.params.defId }); res.status(204).end(); } catch (err) { next(err); }
  });

  // ── Orders ──
  app.get(`${BASE}/orders`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:read');
      const s = optionalString(req.query.status);
      // ADR 1110 P5 — one page, newest first; `nextCursor` continues it.
      const raw = Number(optionalString(req.query.limit));
      const status = s && (ORDER_STATUSES as readonly string[]).includes(s) ? s as OrderStatus : undefined;
      const page = await listOrdersPage(ctx.tenantId, ctx.orgId, {
        status, cursor: optionalString(req.query.cursor), limit: Number.isInteger(raw) && raw > 0 ? Math.min(raw, 200) : 50,
      });
      res.json({ ...page, ...(status ? {} : { total: await orderCount(ctx.tenantId, ctx.orgId) }) });
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/orders`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:write');
      const b = (req.body ?? {}) as { contactId?: unknown; lines?: unknown; couponCode?: unknown };
      // Customer = a CRM Contact in the SAME tenant (IDOR-safe); optional.
      let contactId: string | undefined;
      const cid = optionalString(b.contactId);
      if (cid) { await assertOrderContact(() => contactViewerForRequest(req), ctx.tenantId, ctx.orgId, cid); contactId = cid; }
      const projectId = await projectLinkOf(req, ctx, (b as { projectId?: unknown }).projectId);
      const lines = Array.isArray(b.lines) ? b.lines.map((l) => ({ productId: String((l as { productId?: unknown })?.productId ?? ''), quantity: Number((l as { quantity?: unknown })?.quantity ?? 0) })) : [];
      const coupon = optionalString(b.couponCode);
      const affiliate = optionalString((b as { affiliateCode?: unknown }).affiliateCode);
      const shippingAddress = b && typeof (b as Record<string, unknown>).shippingAddress === 'object' && (b as Record<string, unknown>).shippingAddress !== null ? (b as { shippingAddress: Record<string, unknown> }).shippingAddress : undefined;
      const idempotencyKey = idempotencyKeyOf(req, b);
      const order = await createOrder({ tenantId: ctx.tenantId, orgId: ctx.orgId, createdBy: ctx.user.userId, ...(contactId ? { contactId } : {}), ...(projectId ? { projectId } : {}), ...(coupon ? { couponCode: coupon } : {}), ...(affiliate ? { affiliateCode: affiliate } : {}), ...(shippingAddress ? { shippingAddress } : {}), ...(idempotencyKey ? { idempotencyKey } : {}), lines });
      res.status(201).json(order);
    } catch (err) { next(err); }
  });
  app.get(`${BASE}/orders/:orderId`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:read'); const o = await getOrder(ctx.tenantId, ctx.orgId, req.params.orderId); if (!o) throw new OpenwopError('not_found', 'Order not found.', 404, { orderId: req.params.orderId }); res.json(o); } catch (err) { next(err); }
  });

  const orderAction = (suffix: string, fn: (ctx: Ctx, orderId: string, body: Record<string, unknown>) => Promise<import('./commerceService.js').Order | null>) => {
    app.post(`${BASE}/orders/:orderId/${suffix}`, async (req, res, next) => {
      try {
        const ctx = await authz(req, 'workspace:write');
        const o = await fn(ctx, req.params.orderId, (req.body ?? {}) as Record<string, unknown>);
        if (!o) throw new OpenwopError('not_found', 'Order not found.', 404, { orderId: req.params.orderId });
        res.json(o);
      } catch (err) { next(err); }
    });
  };
  // Payment — LEAK-11: when the operator's Stripe key is configured, the supplied
  // paymentIntentId is VERIFIED against Stripe (succeeded + exact amount/currency)
  // before pending→paid; keyless keeps the honest demo posture. The response's
  // `paymentVerification` field says which happened.
  app.post(`${BASE}/orders/:orderId/pay`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:write');
      const b = (req.body ?? {}) as Record<string, unknown>;
      const stripeKey = await liveStripeKeyFor(ctx.tenantId); // ADR 0875 — an anon: store has no live payments to verify
      const paymentIntentId = requireString(b.paymentIntentId, 'paymentIntentId');
      // ADR 0877 (architect H1) — a DEMO-lane order (this store may not take live
      // money: it has not connected Stripe) is settled the way a keyless host settles
      // one: the owner records an offline payment. A `pi_` id is still verified with
      // the host key, so ADR 0875 D3's binding holds on every lane.
      const current = await getOrder(ctx.tenantId, ctx.orgId, req.params.orderId);
      const lane = current?.settlement?.kind ?? (await resolveStorefrontSettlement(ctx.tenantId, ctx.orgId)).kind;
      const offline = lane === 'demo' && !paymentIntentId.startsWith('pi_');
      // ADR 0875 (grade-ux COM2UX-2) — on a live host an order is paid by ITS Stripe
      // payment. A hand-recorded `manual:` id used to reach Stripe as an intent id and
      // come back as a raw 502 "No such payment_intent"; refuse it as what it is.
      if (stripeKey && !offline && !paymentIntentId.startsWith('pi_')) {
        throw new OpenwopError('validation_error', 'This store takes live payments: an order is marked paid by its Stripe payment, not by hand.', 409, { code: 'live_payment_required' });
      }
      const verifyKey = offline ? null : stripeKey;
      const o = await markAsPaid(ctx.tenantId, ctx.orgId, req.params.orderId, paymentIntentId, { stripeKey: verifyKey, actor: ctx.user.userId });
      if (!o) throw new OpenwopError('not_found', 'Order not found.', 404, { orderId: req.params.orderId });
      res.json({ ...o, paymentVerification: verifyKey ? 'stripe' : 'none' });
    } catch (err) { next(err); }
  });
  orderAction('refund', async (ctx, orderId) => refundOrder(ctx.tenantId, ctx.orgId, orderId, { actor: ctx.user.userId, stripeKey: await liveStripeKeyFor(ctx.tenantId) }));
  // DEF-7 (ADR 0238) — a PARTIAL refund (a price adjustment; repeat-safe via `refundKey`).
  app.post(`${BASE}/orders/:orderId/partial-refund`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:write');
      const b = (req.body ?? {}) as Record<string, unknown>;
      const amount = Number(b.amount);
      if (!Number.isFinite(amount) || amount <= 0) throw new OpenwopError('validation_error', 'A partial refund `amount` (> 0) is required.', 400, { field: 'amount' });
      const refundKey = requireString(b.refundKey, 'refundKey');
      const o = await partialRefundOrder(ctx.tenantId, ctx.orgId, req.params.orderId, amount, { refundKey, actor: ctx.user.userId, stripeKey: await liveStripeKeyFor(ctx.tenantId) });
      if (!o) throw new OpenwopError('not_found', 'Order not found.', 404, { orderId: req.params.orderId });
      res.json(o);
    } catch (err) { next(err); }
  });
  // The partial-refund ledger for an order (a one-shot full refund records `refundedAmount`
  // + `refundId` on the order itself, not a ledger row — see refundOrder).
  app.get(`${BASE}/orders/:orderId/refunds`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:read'); res.json({ refunds: await listOrderRefunds(ctx.tenantId, ctx.orgId, req.params.orderId) }); } catch (err) { next(err); }
  });
  app.put(`${BASE}/orders/:orderId/project`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:write');
      const sent = ((req.body ?? {}) as { projectId?: unknown }).projectId;
      if (sent === undefined) throw new OpenwopError('validation_error', '`projectId` is required: a project id, or null to clear it.', 400, { field: 'projectId' });
      const o = await setOrderProject(ctx.tenantId, ctx.orgId, req.params.orderId, (await projectLinkOf(req, ctx, sent)) ?? null, ctx.user.userId);
      if (!o) throw new OpenwopError('not_found', 'Order not found.', 404, { orderId: req.params.orderId });
      res.json(o);
    } catch (err) { next(err); }
  });
  orderAction('cancel', (ctx, orderId) => cancelOrder(ctx.tenantId, ctx.orgId, orderId, { actor: ctx.user.userId }));
  orderAction('fulfillment', (ctx, orderId, b) => {
    const fs = requireString(b.fulfillmentStatus, 'fulfillmentStatus');
    if (!(FULFILLMENT_STATUSES as readonly string[]).includes(fs)) throw new OpenwopError('validation_error', `fulfillmentStatus must be one of: ${FULFILLMENT_STATUSES.join(', ')}`, 400, { field: 'fulfillmentStatus' });
    return updateFulfillment(ctx.tenantId, ctx.orgId, orderId, fs as FulfillmentStatus, { actor: ctx.user.userId });
  });

  // ── Price lists + explainable resolution (gap plan §5C C4) ──
  app.get(`${BASE}/price-lists`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:read'); res.json({ priceLists: await listPriceLists(ctx.tenantId, ctx.orgId) }); } catch (err) { next(err); }
  });
  app.post(`${BASE}/price-lists`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:write');
      const b = (req.body ?? {}) as Record<string, unknown>;
      await assertPriceListBuyers(() => contactViewerForRequest(req), ctx.tenantId, ctx.orgId, b);
      res.status(201).json(await createPriceList({ tenantId: ctx.tenantId, orgId: ctx.orgId, createdBy: ctx.user.userId, name: b.name, currency: b.currency, entries: b.entries, contactIds: b.contactIds, companyIds: b.companyIds, priority: b.priority, exclusiveAssortment: b.exclusiveAssortment }));
    } catch (err) { next(err); }
  });
  app.patch(`${BASE}/price-lists/:priceListId`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:write');
      const patch = (req.body ?? {}) as Record<string, unknown>;
      const current = await getPriceList(ctx.tenantId, ctx.orgId, req.params.priceListId);
      if (current) await assertPriceListBuyers(() => contactViewerForRequest(req), ctx.tenantId, ctx.orgId, patch, current.assignment);
      const p = await updatePriceList(ctx.tenantId, ctx.orgId, req.params.priceListId, patch, { actor: ctx.user.userId });
      if (!p) throw new OpenwopError('not_found', 'Price list not found.', 404, { priceListId: req.params.priceListId });
      res.json(p);
    } catch (err) { next(err); }
  });
  app.delete(`${BASE}/price-lists/:priceListId`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:write'); const ok = await deletePriceList(ctx.tenantId, ctx.orgId, req.params.priceListId, { actor: ctx.user.userId }); if (!ok) throw new OpenwopError('not_found', 'Price list not found.', 404, { priceListId: req.params.priceListId }); res.status(204).end(); } catch (err) { next(err); }
  });
  // "View as buyer" preview — the explainable answer for one product + buyer context.
  app.get(`${BASE}/price`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:read');
      const productId = requireString(req.query.productId, 'productId');
      const product = await getProduct(ctx.tenantId, ctx.orgId, productId);
      if (!product) throw new OpenwopError('not_found', 'Product not found.', 404, { productId });
      const buyer = {
        ...(optionalString(req.query.contactId) ? { contactId: optionalString(req.query.contactId)! } : {}),
        ...(optionalString(req.query.companyId) ? { companyId: optionalString(req.query.companyId)! } : {}),
      };
      const resolved = await resolvePrice(ctx.tenantId, ctx.orgId, product, {
        ...(optionalString(req.query.variantId) ? { variantId: optionalString(req.query.variantId)! } : {}),
        buyer,
      });
      // D3 — the preview answers sellability beside price ("view as account").
      const sellable = await resolveSellable(ctx.tenantId, ctx.orgId, product.productId, buyer);
      res.json({ ...resolved, sellable: sellable.sellable, sellableReason: sellable.reason });
    } catch (err) { next(err); }
  });

  // ── Stock movements (gap plan §5C C5) — the auditable inventory ledger ──
  // ADR 0945 P5 — the product's own photos as grounded-creative sources (the
  // Product shots panel). An unresolvable image is the typed 422, so the
  // panel can say which photo to re-attach rather than silently drop it.
  app.get(`${BASE}/products/:productId/media`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:read');
      const sources = await resolveProductMedia({ tenantId: ctx.tenantId, orgId: ctx.orgId, productId: req.params.productId });
      res.json({ sources: sources.map((s) => ({ assetId: s.assetId, role: s.role, sha256: s.sha256, serveUrl: assetServeUrl(s.serveToken) })) });
    } catch (err) { next(err); }
  });
  app.get(`${BASE}/products/:productId/movements`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:read'); res.json({ movements: await listStockMovements(ctx.tenantId, ctx.orgId, req.params.productId) }); } catch (err) { next(err); }
  });

  // ── Quotes (gap plan §5C C3 — quote-to-order) ──
  const quoteLines = (raw: unknown): QuoteLineInput[] =>
    Array.isArray(raw) ? raw.map((l) => ({
      productId: String((l as { productId?: unknown })?.productId ?? ''),
      quantity: Number((l as { quantity?: unknown })?.quantity ?? 0),
      ...(typeof (l as { unitPrice?: unknown })?.unitPrice === 'number' ? { unitPrice: Number((l as { unitPrice: number }).unitPrice) } : {}),
    })) : [];

  app.get(`${BASE}/quotes`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:read');
      const st = optionalString(req.query.status);
      res.json({ quotes: await listQuotes(ctx.tenantId, ctx.orgId, st && (QUOTE_STATUSES as readonly string[]).includes(st) ? st as QuoteStatus : undefined) });
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/quotes`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:write');
      const b = (req.body ?? {}) as Record<string, unknown>;
      const contactId = optionalString(b.contactId); // checked in the service, for every caller
      const projectId = await projectLinkOf(req, ctx, b.projectId);
      const q = await createQuote({
        tenantId: ctx.tenantId, orgId: ctx.orgId, createdBy: ctx.user.userId, viewer: () => contactViewerForRequest(req),
        lines: quoteLines(b.lines),
        ...(contactId ? { contactId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(optionalString(b.companyId) ? { companyId: optionalString(b.companyId)! } : {}),
        ...(optionalString(b.dealId) ? { dealId: optionalString(b.dealId)! } : {}),
        note: b.note,
        ...(typeof b.expiresInDays === 'number' ? { expiresInDays: b.expiresInDays } : {}),
      });
      res.status(201).json(q);
    } catch (err) { next(err); }
  });
  app.get(`${BASE}/quotes/:quoteId`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:read'); const q = await getQuote(ctx.tenantId, ctx.orgId, req.params.quoteId); if (!q) throw new OpenwopError('not_found', 'Quote not found.', 404, { quoteId: req.params.quoteId }); res.json(q); } catch (err) { next(err); }
  });
  app.get(`${BASE}/quotes/:quoteId/revisions`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:read'); res.json({ revisions: await listQuoteRevisions(ctx.tenantId, ctx.orgId, req.params.quoteId) }); } catch (err) { next(err); }
  });
  app.patch(`${BASE}/quotes/:quoteId`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:write');
      const b = (req.body ?? {}) as Record<string, unknown>;
      const projectId = await projectLinkOf(req, ctx, b.projectId);
      const q = await reviseQuote(ctx.tenantId, ctx.orgId, req.params.quoteId, {
        ...(projectId !== undefined ? { projectId } : {}),
        ...(b.lines !== undefined ? { lines: quoteLines(b.lines) } : {}),
        ...(b.note !== undefined ? { note: b.note } : {}),
        ...(typeof b.expiresInDays === 'number' ? { expiresInDays: b.expiresInDays } : {}),
      }, { actor: ctx.user.userId });
      if (!q) throw new OpenwopError('not_found', 'Quote not found.', 404, { quoteId: req.params.quoteId });
      res.json(q);
    } catch (err) { next(err); }
  });
  const quoteAction = (suffix: string, fn: (ctx: Ctx, quoteId: string) => Promise<unknown>) => {
    app.post(`${BASE}/quotes/:quoteId/${suffix}`, async (req, res, next) => {
      try {
        const ctx = await authz(req, 'workspace:write');
        const out = await fn(ctx, req.params.quoteId);
        if (!out) throw new OpenwopError('not_found', 'Quote not found.', 404, { quoteId: req.params.quoteId });
        res.json(out);
      } catch (err) { next(err); }
    });
  };
  quoteAction('send', (ctx, id) => sendQuote(ctx.tenantId, ctx.orgId, id, { actor: ctx.user.userId }));
  quoteAction('decline', (ctx, id) => declineQuote(ctx.tenantId, ctx.orgId, id, { actor: ctx.user.userId }));
  // Operator-side accept (assisted selling: "the customer said yes on the phone").
  quoteAction('accept', (ctx, id) => acceptQuote(ctx.tenantId, ctx.orgId, id, { actor: ctx.user.userId }));

  // ── Public quote accept (C3) — the shared-offer-link last mile: the LIVE share
  // token is the capability proof (expiry + revocation enforced by the sharing
  // feature). CORRECTED (SHCD-1 / ADR 0644 D8): this used to claim the VIEW CAP
  // was enforced here too, and it never was. It still is not, and that is now a
  // deliberate, documented exemption rather than an oversight — a `maxViews:1`
  // link spends its only view when the buyer OPENS the quote, so enforcing the
  // cap on this capability proof would refuse the Accept they were invited to
  // make. A cap limits reads of an offer, not the recipient's right to act on it.
  // Acceptance converts at the NEGOTIATED snapshot prices and,
  // with a Stripe key configured, returns a hosted-checkout URL for the order. ──
  app.post('/host/openwop-app/public-store/:orgId/quotes/:quoteId/accept', async (req, res, next) => {
    try {
      const org = await publicStoreOrg(req.params.orgId);
      const token = requireString((req.body ?? {} as Record<string, unknown>).token, 'token');
      await assertLiveLinkFor(token, 'commerce_quote', req.params.quoteId, req.params.orgId);
      // ADR 0877 D2 — the ONE charge gate: platform (operator tenants), the tenant's
      // own Connect account, or demo. Never a bare key. Resolved BEFORE conversion so
      // the order records the lane its checkout opens on (grade-code CC2CD-3).
      const settlement = await resolveStorefrontSettlement(org.tenantId, req.params.orgId);
      const out = await acceptQuote(org.tenantId, req.params.orgId, req.params.quoteId, { actor: 'public:quote-accept', settlement: settlementStamp(settlement) });
      if (!out) throw new OpenwopError('not_found', 'Quote not found.', 404, {});
      if (settlement.kind !== 'demo') {
        const base = publicBaseUrl(req);
        try {
          const session = await createStripeOrderCheckoutSession(settlement.charge, {
            feeBaseMinor: toStripeMinorUnits(out.order.total, out.order.currency),
            lines: [
              { name: `Quote ${out.quote.quoteId} — ${out.order.items.length} item${out.order.items.length === 1 ? '' : 's'}`, amountMinor: toStripeMinorUnits(out.order.total, out.order.currency), currency: out.order.currency, quantity: 1 },
              ...taxShippingSessionLines(out.order), // DEF-1 — charge = goods + tax + shipping
            ],
            metadata: { orderId: out.order.orderId, tenantId: org.tenantId, orgId: req.params.orgId },
            successUrl: `${base}/store/${encodeURIComponent(req.params.orgId)}?order=${encodeURIComponent(out.order.orderId)}&paid=1`,
            cancelUrl: `${base}/store/${encodeURIComponent(req.params.orgId)}?order=${encodeURIComponent(out.order.orderId)}&canceled=1`,
          });
          res.json({ quote: projectQuotePublic(out.quote), orderId: out.order.orderId, total: out.order.total, currency: out.order.currency, mode: 'live', checkoutUrl: session.url });
          return;
        } catch (err) {
          // grade-code B7: a Stripe failure after conversion strands the order pending
          // (holding stock) with an unrepeatable-accept quote. Cancel the order to
          // release the reservation; the buyer can retry accept (the quote is already
          // converted, so the retry surfaces the converted order via the demo branch).
          await cancelOrder(org.tenantId, req.params.orgId, out.order.orderId, { actor: 'system:quote-checkout-failed' }).catch(() => undefined);
          throw err;
        }
      }
      res.json({ quote: projectQuotePublic(out.quote), orderId: out.order.orderId, total: out.order.total, currency: out.order.currency, mode: 'demo' });
    } catch (err) { next(err); }
  });

  // ── Coupons (Phase 3) ──
  app.get(`${BASE}/coupons`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:read'); res.json({ coupons: await listCoupons(ctx.tenantId, ctx.orgId) }); } catch (err) { next(err); }
  });
  app.post(`${BASE}/coupons`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:write'); const b = (req.body ?? {}) as Record<string, unknown>; res.status(201).json(await createCoupon({ tenantId: ctx.tenantId, orgId: ctx.orgId, code: b.code, type: b.type, value: b.value, currency: b.currency, actor: ctx.user.userId })); } catch (err) { next(err); }
  });
  // COM-01 — switch a coupon off or on. Closed body: `active` and nothing else, so a
  // code, type or value can never be rewritten under orders that already used it.
  app.patch(`${BASE}/coupons/:couponId`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:write');
      const b = (req.body ?? {}) as Record<string, unknown>;
      const extra = Object.keys(b).filter((k) => k !== 'active');
      if (typeof b.active !== 'boolean' || extra.length > 0) {
        throw new OpenwopError('validation_error', 'Send `active` (true or false) and nothing else.', 400, { field: extra[0] ?? 'active' });
      }
      const coupon = await setCouponActive({ tenantId: ctx.tenantId, orgId: ctx.orgId, couponId: req.params.couponId, active: b.active, actor: ctx.user.userId });
      if (!coupon) throw new OpenwopError('not_found', 'Coupon not found.', 404, {});
      res.json(coupon);
    } catch (err) { next(err); }
  });

  // ── Product subscriptions (MERCH-E, ADR 0279) — subscribe-and-save. ──
  app.get(`${BASE}/subscriptions`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:read'); res.json({ subscriptions: await listProductSubscriptions(ctx.tenantId, ctx.orgId) }); }
    catch (err) { next(err); }
  });
  app.post(`${BASE}/subscriptions`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:write');
      const b = (req.body ?? {}) as Record<string, unknown>;
      // ADR 0877 D2 — a live Stripe subscription only on a lane that may take money.
      const settlement = await resolveStorefrontSettlement(ctx.tenantId, ctx.orgId).catch(() => null);
      const charge = settlement && settlement.kind !== 'demo' ? settlement.charge : null;
      const idempotencyKey = idempotencyKeyOf(req, b);
      // ADR 0875 D9 — the same contact check every order route makes (a foreign
      // tenant's contact email must never reach a Stripe subscription).
      const cid = optionalString(b.contactId);
      if (cid) { await assertOrderContact(() => contactViewerForRequest(req), ctx.tenantId, ctx.orgId, cid); }
      const out = await subscribeToProduct({ tenantId: ctx.tenantId, orgId: ctx.orgId, createdBy: ctx.user.userId, productId: String(b.productId ?? ''), interval: b.interval, ...(cid ? { contactId: cid } : {}), ...(idempotencyKey ? { idempotencyKey } : {}), charge });
      res.status(201).json(out);
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/subscriptions/:subscriptionId/cycle`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:write');
      // ADR 0875 D9 (+ architect H2) — a manual cycle marks its order PAID with no
      // payment check; it is the DEMO clock only. With a live key, or on a row that
      // ever touched Stripe (incl. one degraded to demo by a failed Stripe call),
      // the signed `invoice.paid` webhook is the only paid path.
      const sub = (await listProductSubscriptions(ctx.tenantId, ctx.orgId)).find((x) => x.subscriptionId === req.params.subscriptionId);
      // ADR 0877 (architect H1) — the manual cycle is the demo clock for a store on the
      // DEMO lane (no Connect account yet), exactly as on a keyless host. A store that
      // may take live money still refuses it (ADR 0875 D9 / H2).
      if (sub && (sub.paymentMode === 'live' || sub.stripeSubscriptionId || sub.degradedFromLive || (await resolveStorefrontSettlement(ctx.tenantId, ctx.orgId)).kind !== 'demo')) {
        throw new OpenwopError('validation_error', 'This subscription is billed by Stripe; its cycles are placed by the paid invoice, not by hand.', 409, { code: 'live_subscription' });
      }
      const order = await runSubscriptionCycle(ctx.tenantId, ctx.orgId, req.params.subscriptionId);
      if (!order) throw new OpenwopError('not_found', 'Active subscription not found.', 404, {});
      res.json({ order });
    }
    catch (err) { next(err); }
  });
  app.delete(`${BASE}/subscriptions/:subscriptionId`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:write'); const sub = await cancelSubscription(ctx.tenantId, ctx.orgId, req.params.subscriptionId, { stripeKey: await resolveSecret(STRIPE_KEY_REF).catch(() => null) }); if (!sub) throw new OpenwopError('not_found', 'Subscription not found.', 404, {}); res.json({ subscription: sub }); }
    catch (err) { next(err); }
  });

  // ADR-1328 D7 — "I confirmed in Stripe that this subscription has ended". The host's
  // OPERATOR only, for any workspace: every subscription lives in the Stripe account behind
  // the host's own key, so a workspace administrator cannot look there. Works with the
  // commerce toggle off, as erasure does.
  app.post(`${BASE}/subscriptions/:subscriptionId/confirm-ended`, async (req, res, next) => {
    try {
      if (!isSuperadmin(req)) {
        if (superadminNeedsMfa(req)) requireSuperadmin(req, 'Confirming that a subscription has ended');
        await requireOrgScope(req, 'workspace:read'); // a stranger gets the uniform 404
        throw new OpenwopError('forbidden', 'Only the operator of this host can confirm this, because the subscription is in the host\'s Stripe account. Ask the operator to check there whether it has ended.', 403, { code: 'operator_required' });
      }
      const org = await getOrg(req.params.orgId);
      if (!org) throw new OpenwopError('not_found', 'Subscription not found.', 404, {});
      const b = (req.body ?? {}) as Record<string, unknown>;
      const reason = requireString(b.reason, 'reason').trim();
      if (reason.length > 500) throw new OpenwopError('validation_error', 'Field `reason` can have at most 500 characters.', 400, { field: 'reason' });
      if (b.endedInStripe !== true) {
        throw new OpenwopError('validation_error', `Send \`endedInStripe: true\` only after you saw in Stripe that this subscription has ended. ${END_CONFIRMATION_WARNING}`, 400, { field: 'endedInStripe' });
      }
      const done = await confirmSubscriptionEnded(org.tenantId, req.params.orgId, req.params.subscriptionId, { actor: req.principal?.principalId ?? 'superadmin', reason });
      if (!done) throw new OpenwopError('not_found', 'Subscription not found.', 404, {});
      res.json({ subscriptionId: req.params.subscriptionId, outcome: done.outcome, warning: END_CONFIRMATION_WARNING });
    } catch (err) { next(err); }
  });

  // ── Public storefront (Phase 3) — unauthenticated, published (active) products only,
  // org from the URL (tenant host-resolved), like Forms/Sharing. Read-only. ──
  app.get('/host/openwop-app/public-store/:orgId/products', async (req, res, next) => {
    try {
      // Tenant comes from the RESOURCE (the org), never the request — a public surface
      // (the Forms/Sharing discipline). An unknown org 404s (uniform, no existence leak).
      const org = await publicStoreOrg(req.params.orgId);
      const tenantId = org.tenantId;
      // C6 — public browse facets: ?q= (name/description/tag match), ?category=, ?tag=.
      // ADR 1110 P2 — one page of listed products (ADR 1098), never the whole catalog.
      const page = await listProductsPage(tenantId, req.params.orgId, { ...pageQuery(req, 48), listedOnly: true });
      const all = page.products;
      const fieldDefs = await listProductFieldDefs(tenantId, req.params.orgId); // fetch ONCE for label resolution
      // Only active, listed products (ADR 1098), and never expose internal/inventory operational fields.
      const store = all.filter(isPubliclyListed).map((p) => { const cf = publicCustomFields(fieldDefs, p.customFields); return { productId: p.productId, type: p.type, name: p.name, description: p.description, price: p.price, currency: p.currency, imageAssetTokens: p.imageAssetTokens, variants: p.variants, categories: p.categories ?? [], tags: p.tags ?? [], ...(p.attributes?.length ? { attributes: p.attributes } : {}), ...(cf.length ? { customFields: cf } : {}) }; });
      // grade-ux I9: the merchant's own name so the storefront has an identity
      // (the org display name is not sensitive — it's the public store's brand).
      res.json({ products: store, store: { name: org.name }, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) });
    } catch (err) { next(err); }
  });

  // ── Public product detail (gap plan §5C C2) — same posture as the list. ──
  app.get('/host/openwop-app/public-store/:orgId/products/:productId', async (req, res, next) => {
    try {
      const org = await publicStoreOrg(req.params.orgId);
      const p = await getProduct(org.tenantId, req.params.orgId, req.params.productId);
      if (!p || !isPubliclyListed(p)) throw new OpenwopError('not_found', 'Product not found.', 404, {});
      const cf = publicCustomFields(await listProductFieldDefs(org.tenantId, req.params.orgId), p.customFields);
      res.json({ product: { productId: p.productId, type: p.type, name: p.name, description: p.description, price: p.price, currency: p.currency, imageAssetTokens: p.imageAssetTokens, variants: p.variants, categories: p.categories ?? [], tags: p.tags ?? [], ...(p.attributes?.length ? { attributes: p.attributes } : {}), ...(cf.length ? { customFields: cf } : {}) } });
    } catch (err) { next(err); }
  });

  // ── Public guest checkout (gap plan §5C C2) — the real-capture last mile. ──
  // Creates a pending order (guest → best-effort CRM contact, the Forms pattern +
  // an email dedupe), then, when the operator's Stripe key is configured, a REAL
  // hosted Checkout Session whose payment_intent metadata lets the EXISTING
  // commerce webhook flip the order `paid` — no card datum ever touches this app.
  // Keyless operators keep the honest demo posture (`mode:'demo'`, order pending).
  // No approval gate: a customer buying from the merchant is not an agent
  // committing the merchant's money (B3 gates agent paths + refunds).
  app.post('/host/openwop-app/public-store/:orgId/checkout', async (req, res, next) => {
    try {
      const org = await publicStoreOrg(req.params.orgId);
      const tenantId = org.tenantId;
      const b = (req.body ?? {}) as { lines?: unknown; email?: unknown; name?: unknown; couponCode?: unknown; shippingAddress?: unknown; bumps?: unknown; funnel?: unknown; savePaymentMethod?: unknown; ref?: unknown; visitorKey?: unknown; consentToken?: unknown; utm?: unknown; referrer?: unknown };
      const email = requireString(b.email, 'email').trim().toLowerCase();
      // A real (if lenient) email shape — the public route is a CRM-write vector, so
      // reject obvious garbage before it reaches createContact (grade-code I2).
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320) throw new OpenwopError('validation_error', 'A valid `email` is required.', 400, { field: 'email' });
      const rawLines = Array.isArray(b.lines) ? b.lines : [];
      // Cap public cart size (grade-code I2) — the service caps at 200, but a public
      // anonymous surface should reject an oversized cart up front, not scan it.
      if (rawLines.length > 50) throw new OpenwopError('validation_error', 'Too many items in one order (max 50).', 400, { field: 'lines' });
      const lines: { productId: string; quantity: number; origin?: 'bump' }[] = rawLines.map((l) => ({ productId: String((l as { productId?: unknown })?.productId ?? ''), quantity: Number((l as { quantity?: unknown })?.quantity ?? 0) }));
      // ADR 0296 P1 — order bumps: checkbox add-ons accepted ON the payment step.
      // ROUTE-derived origin (a client cannot mark arbitrary cart lines as bumps),
      // priced by the same resolver into the SAME single charge. Cap 5.
      const rawBumps = Array.isArray(b.bumps) ? b.bumps.slice(0, 5) : [];
      for (const raw of rawBumps) {
        const productId = String((raw as { productId?: unknown })?.productId ?? '');
        const quantity = Math.min(MAX_LINE_QUANTITY, Math.max(1, Math.trunc(Number((raw as { quantity?: unknown })?.quantity ?? 1)) || 1));
        if (productId) lines.push({ productId, quantity, origin: 'bump' });
      }
      // ADR 0294 P3 contract — the funnel provenance stamp, wired here (0296):
      // both ids or nothing; createOrder re-validates + bounds.
      const rawFunnel = (b.funnel ?? undefined) as { funnelId?: unknown; stepId?: unknown } | undefined;
      // ADR 0948 D2 — a checkout that names a funnel step sells what that step
      // OFFERS: the step must be the checkout of a published funnel of this org,
      // and every bump must be one of its offered bumps. Before this, a visitor
      // could attach any active product as an "order bump". Without a funnel ref
      // the plain storefront keeps today's behaviour.
      // ADR 0948 P2c — and it sells EXACTLY the offer: one main line, one of the
      // offered products, quantity 1; bumps distinct, each offered, quantity 1.
      // Prices are always the catalog's (createOrder); nothing the page posts but
      // ids and the choice of product reaches the order.
      let funnelReturn: { funnel: Funnel; checkoutIx: number } | undefined;
      if (rawFunnel !== undefined) {
        const step = await resolvePublishedFunnelStep(tenantId, req.params.orgId, rawFunnel, ['checkout']);
        const offered = new Set(step.offer?.bumpProductIds ?? []);
        const unoffered = lines.find((l) => l.origin === 'bump' && !offered.has(l.productId));
        if (unoffered) throw new OpenwopError('validation_error', 'That add-on is not offered on this checkout.', 400, { code: 'bump_not_offered', field: 'bumps' });
        const bumpLines = lines.filter((l) => l.origin === 'bump');
        if (bumpLines.some((l) => l.quantity !== 1) || new Set(bumpLines.map((l) => l.productId)).size !== bumpLines.length) {
          throw new OpenwopError('validation_error', 'Each add-on can be added once.', 400, { code: 'bump_not_offered', field: 'bumps' });
        }
        const main = lines.filter((l) => l.origin !== 'bump');
        if (main.length !== 1 || main[0]!.quantity !== 1 || !(step.offer?.productIds ?? []).includes(main[0]!.productId)) {
          throw new OpenwopError('validation_error', 'That product is not offered on this checkout.', 400, { code: 'product_not_offered', field: 'lines' });
        }
        const funnel = await getFunnel(tenantId, req.params.orgId, String((rawFunnel as { funnelId?: unknown }).funnelId).trim());
        if (funnel) funnelReturn = { funnel, checkoutIx: funnel.steps.findIndex((st) => st.stepId === step.stepId) };
      }
      // ADR 0297 D2 — affiliate ref capture: only a code that references a REAL
      // affiliate in this org attributes (junk refs are silently dropped — a
      // public surface must not be a validation oracle for affiliate codes).
      let affiliateCode: string | undefined;
      const ref = optionalString(b.ref);
      if (ref && ref.length <= 40) {
        const code = await affiliateCodeExists(tenantId, req.params.orgId, ref); // grade fix HIGH-1: no ledger projection on the public path
        if (code) affiliateCode = code;
      }

      // Guest → CRM contact via the shared merge-aware seam (ADR 0449 P1). Was a
      // linear listContacts().find (merge-blind); ensureContact follows a merged
      // contact to its survivor and is O(1). A contact failure never blocks the
      // purchase.
      let contactId: string | undefined;
      try {
        // ADR 0627 D2 — a guest checkout IS a new lead: `contact.created` fires
        // inside the seam for a NEW row (an existing contact emits nothing).
        const contact = await ensureContact({ tenantId, orgId: req.params.orgId, email, name: optionalString(b.name) ?? email, actor: 'public:guest' });
        contactId = contact?.contactId;
      } catch { /* best-effort — guest checkout must not depend on CRM */ }

      // ADR 0877 D1/D2 — decided BEFORE the order exists, so the order records the
      // lane it was opened on (M5) and the checkout below cannot pick a different one.
      const settlement = await resolveStorefrontSettlement(tenantId, req.params.orgId);
      const source = await checkoutSourceOf(req, tenantId, b);
      const order = await createOrder({
        // grade-code B6: NO PII in the actor — it lands in audit rows + webhook fan-out.
        // The contact link (below) carries identity; the actor stays opaque.
        tenantId, orgId: req.params.orgId, createdBy: 'public:guest',
        ...(contactId ? { contactId } : {}),
        // ADR 0875 D1/D7 — a typed email proves nothing: price as anonymous; sell
        // only what the storefront lists.
        buyerVerified: false, activeOnly: true,
        ...(optionalString(b.couponCode) ? { couponCode: optionalString(b.couponCode)! } : {}),
        ...(b.shippingAddress && typeof b.shippingAddress === 'object' ? { shippingAddress: b.shippingAddress as Record<string, unknown> } : {}),
        ...(rawFunnel ? { funnelRef: rawFunnel } : {}),
        ...(affiliateCode ? { affiliateCode } : {}),
        ...(source ? { source } : {}),
        // ADR 0296 P2 — EXPLICIT consent only (unticked by default client-side),
        // meaningful only with a CRM contact to key the saved reference, and
        // only while the operator has one-click enabled.
        ...(b.savePaymentMethod === true && contactId && offSessionEnabled() ? { pmSaveRequested: true } : {}),
        ...(idempotencyKeyOf(req, b) ? { idempotencyKey: idempotencyKeyOf(req, b)! } : {}),
        settlement: settlementStamp(settlement),
        lines,
      });

      if (settlement.kind !== 'demo') {
        const base = publicBaseUrl(req);
        try {
        // A coupon discount can't be a negative Stripe line — bill ONE aggregate
        // line for the exact order total so the charge always equals the order.
        const goodsLines = order.discount > 0
          ? [{ name: `Order ${order.orderId} (${order.items.length} item${order.items.length === 1 ? '' : 's'}, coupon applied)`, amountMinor: toStripeMinorUnits(order.total, order.currency), currency: order.currency, quantity: 1 }]
          : order.items.map((i) => ({ name: i.name, amountMinor: toStripeMinorUnits(i.unitPrice, order.currency), currency: order.currency, quantity: i.quantity }));
        // ADR 0296 P2 — a consented save needs a Stripe Customer to anchor the
        // payment method; the webhook captures pm+customer ids on success.
        let customerId: string | undefined;
        if (order.pmSaveRequested) {
          try { customerId = (await createStripeCustomer(settlement.charge.key, { email })).customerId; }
          catch { /* consent is best-effort — the purchase must not fail on it */ }
        }
        const session = await createStripeOrderCheckoutSession(settlement.charge, {
          feeBaseMinor: toStripeMinorUnits(order.total, order.currency), // ADR 0877 M8 — the fee is on goods, never tax/shipping
          lines: [...goodsLines, ...taxShippingSessionLines(order)], // DEF-1 — charge = goods + tax + shipping
          metadata: { orderId: order.orderId, tenantId, orgId: req.params.orgId },
          // ADR 0875 D2 — `oc` is the one-click capability: only the browser that
          // completed THIS checkout lands on this URL.
          // ADR 0948 P2c — a funnel checkout returns to its own checkout step, and the
          // offer capability (`ft`, bound to this order AND funnel) rides the URL
          // FRAGMENT: never sent to a server, never in a Referer or request log.
          ...(funnelReturn
            ? {
              successUrl: `${funnelStepUrl(base, req.params.orgId, funnelReturn)}&paid=1#order=${encodeURIComponent(order.orderId)}&ft=${encodeURIComponent(mintFunnelOfferToken(tenantId, req.params.orgId, order.orderId, funnelReturn.funnel.funnelId))}`,
              cancelUrl: `${funnelStepUrl(base, req.params.orgId, funnelReturn)}&canceled=1`,
            }
            : {
              successUrl: `${base}/store/${encodeURIComponent(req.params.orgId)}?order=${encodeURIComponent(order.orderId)}&paid=1&oc=${encodeURIComponent(mintOneClickToken(tenantId, req.params.orgId, order.orderId))}`,
              cancelUrl: `${base}/store/${encodeURIComponent(req.params.orgId)}?order=${encodeURIComponent(order.orderId)}&canceled=1`,
            }),
          ...(customerId ? { customerId, setupFutureUsage: 'off_session' as const } : {}),
        });
        res.status(201).json({ orderId: order.orderId, total: order.total, taxTotal: order.taxTotal ?? 0, shippingCost: order.shippingCost ?? 0, charge: orderChargeTotal(order), currency: order.currency, mode: 'live', checkoutUrl: session.url });
        return;
        } catch (err) {
          // A Stripe hiccup must not strand the reservation for the full TTL —
          // release the stock now; the shopper can simply retry checkout.
          await cancelOrder(tenantId, req.params.orgId, order.orderId, { actor: 'system:checkout-failed' }).catch(() => undefined);
          throw err;
        }
      }
      // R2 CM-P2-M6 — the demo placement returns the SAME breakdown the live branch
      // does, so the confirmation can state what was actually charged rather than the
      // goods-only number the shopper saw in the cart.
      res.status(201).json({ orderId: order.orderId, total: order.total, taxTotal: order.taxTotal ?? 0, shippingCost: order.shippingCost ?? 0, charge: orderChargeTotal(order), currency: order.currency, mode: 'demo' });
    } catch (err) { next(err); }
  });

  // ── Cart (deferred Phase 1) — server-persisted, one per user+org ──
  app.get(`${BASE}/cart`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:read'); res.json(await getCart(ctx.tenantId, ctx.orgId, ctx.user.userId)); } catch (err) { next(err); }
  });
  app.put(`${BASE}/cart/items/:productId`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:write'); const q = Number((req.body ?? {}).quantity ?? 1); res.json(await setCartItem(ctx.tenantId, ctx.orgId, ctx.user.userId, req.params.productId, q)); } catch (err) { next(err); }
  });
  app.delete(`${BASE}/cart`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:write'); await clearCart(ctx.tenantId, ctx.orgId, ctx.user.userId); res.status(204).end(); } catch (err) { next(err); }
  });
  app.post(`${BASE}/cart/checkout`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:write');
      const b = (req.body ?? {}) as { contactId?: unknown; couponCode?: unknown };
      let contactId: string | undefined;
      const cid = optionalString(b.contactId);
      if (cid) { await assertOrderContact(() => contactViewerForRequest(req), ctx.tenantId, ctx.orgId, cid); contactId = cid; }
      const idempotencyKey = idempotencyKeyOf(req, b);
      const order = await checkoutCart(ctx.tenantId, ctx.orgId, ctx.user.userId, { ...(contactId ? { contactId } : {}), ...(optionalString(b.couponCode) ? { couponCode: optionalString(b.couponCode)! } : {}), ...(idempotencyKey ? { idempotencyKey } : {}) });
      res.status(201).json(order);
    } catch (err) { next(err); }
  });

  // ── ADR 0877 D6 — which lane this store's checkout settles on, for the owner.
  // `settlement` + `reason` come from the ONE charge gate; `connectAvailable` says
  // whether the owner can onboard (the Commerce Connect toggle). The key never
  // leaves the server.
  app.get(`${BASE}/payments`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:read');
      const s = await resolveStorefrontSettlement(ctx.tenantId, ctx.orgId);
      // The SAME subject the charge gate resolves (tenant only): a per-user cohort
      // must not tell an owner Connect is available while their store stays demo
      // (grade-code CC2CD-9 / grade-ux CC2UX-4).
      const connect = await resolveOne('commerce-connect', { tenantId: ctx.tenantId }).catch(() => null);
      const clientOrg = isNonRootWorkspaceOrg(ctx.tenantId, ctx.orgId);
      // ADR 0948 P0b — whether THIS caller can onboard the client org, by the same
      // predicate the onboard route enforces (owner scope + the Connect toggle),
      // so the page never offers a button whose only outcome is a refusal.
      const canOnboardClient = clientOrg && !!connect?.enabled
        && await requireOrgScope(req, 'host:org:manage').then(() => true, () => false);
      res.json({
        settlement: s.kind,
        ...(s.kind === 'demo' ? { reason: s.reason } : {}),
        ...(s.kind === 'connect' ? { applicationFeePct: s.applicationFeePct } : {}),
        connectAvailable: !!connect?.enabled,
        // ADR 0948 P0b — a client org onboards its OWN account (the org-scoped
        // Commerce Connect routes), never through the agency's Connect page.
        clientOrg,
        ...(clientOrg ? { canOnboardClient } : {}),
      });
    } catch (err) { next(err); }
  });

  // ── Revenue summary (gap plan §5C C9) — ONE read for the whole dashboard tab. ──
  app.get(`${BASE}/reports/summary`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:read'); res.json(await commerceSummary(ctx.tenantId, ctx.orgId)); } catch (err) { next(err); }
  });

  // ── Affiliates / commission / payout (deferred P5) — advisory ledger ──
  app.get(`${BASE}/affiliates`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:read'); res.json({ affiliates: await listAffiliates(ctx.tenantId, ctx.orgId) }); } catch (err) { next(err); }
  });
  app.post(`${BASE}/affiliates`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:write'); const b = (req.body ?? {}) as Record<string, unknown>; res.status(201).json(await createAffiliate({ tenantId: ctx.tenantId, orgId: ctx.orgId, code: b.code, name: b.name, commissionType: b.commissionType, commissionRate: b.commissionRate, currency: b.currency })); } catch (err) { next(err); }
  });
  // ADR 0297 D2 — payout export (CSV): the advisory ledger as a file the
  // operator pays from. No money movement.
  app.get(`${BASE}/affiliates/payouts.csv`, async (req, res, next) => {
    try {
      const ctx = await authz(req, 'workspace:read');
      const rows = await payoutExportRows(ctx.tenantId, ctx.orgId);
      // ADR 0875 D9 — a leading = + - @ (or tab/CR) makes a spreadsheet evaluate the
      // cell; prefix a quote so an affiliate's name stays text (OWASP CSV injection).
      const esc = (v: string): string => `"${(/^[=+\-@\t\r]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`;
      const csv = ['code,name,currency,balance_owed,pending_payouts',
        ...rows.map((r: { code: string; name: string; currency: string; balanceOwed: number; pendingPayouts: number }) => [esc(r.code), esc(r.name), esc(r.currency), String(r.balanceOwed), String(r.pendingPayouts)].join(','))].join('\n');
      res.setHeader('content-type', 'text/csv; charset=utf-8');
      res.setHeader('content-disposition', 'attachment; filename="affiliate-payouts.csv"');
      res.send(csv);
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/affiliates/:affiliateId/payout`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:write'); res.status(201).json(await recordPayout(ctx.tenantId, ctx.orgId, req.params.affiliateId)); } catch (err) { next(err); }
  });
  // CHAN-F19 #5 (ADR 0464 §9) — an affiliate's DSAR: the name becomes `[erased]`; the
  // code, ledger and payouts stay. It cannot be undone, so it is an org-management act.
  app.post(`${BASE}/affiliates/:affiliateId/redact`, async (req, res, next) => {
    try { const ctx = await authz(req, 'host:org:manage'); res.json(await redactAffiliate(ctx.tenantId, ctx.orgId, req.params.affiliateId, ctx.user.userId)); } catch (err) { next(err); }
  });
  app.get(`${BASE}/payouts`, async (req, res, next) => {
    try { const ctx = await authz(req, 'workspace:read'); res.json({ payouts: await listPayouts(ctx.tenantId, ctx.orgId) }); } catch (err) { next(err); }
  });

  /**
   * ADR-1326 D1 — a buyer whose capability is already verified acts on an offer that is
   * not open: its page was unpublished, the "serve defaults" switch changed the route, or
   * the step was answered in another tab. "Nothing was charged" is said only when the
   * step's record proves it: a charge is always preceded by a `charging` claim, so no
   * record, or a declined one, means none was made.
   */
  async function offerNotOpen(tenantId: string, parentOrderId: string, funnelId: string, stepId: string): Promise<OpenwopError> {
    const decision = (await getOfferDecision(tenantId, parentOrderId, funnelId, stepId))?.decision;
    if (decision === undefined || decision === 'declined') {
      return new OpenwopError('not_found', 'This offer is not available now. Nothing was charged for it.', 404, { code: 'offer_closed' });
    }
    return new OpenwopError('not_found', 'This offer was already answered for this order.', 404, { code: 'offer_decided' });
  }

  // ── ADR 0296 P3 — one-click post-purchase upsell (env-gated, DEFAULT OFF).
  // Charges the parent purchase's SAVED payment method off-session for ONE
  // server-priced product. Money-movement posture: amount always resolved
  // server-side (LEAK-11), OPENWOP_COMMERCE_OFFSESSION_ENABLED must be 'true',
  // chain depth ≤ 3, per-product duplicate guard, SCA challenge falls back to
  // an on-session confirm (clientSecret returned), a decline cancels the child
  // so the funnel can route to a downsell.
  app.post('/host/openwop-app/public-store/:orgId/orders/:orderId/one-click', async (req, res, next) => {
    try {
      if (!offSessionEnabled()) { sendError(res, 503, 'not_configured', 'One-click offers are not enabled on this host.'); return; }
      const org = await publicStoreOrg(req.params.orgId);
      const tenantId = org.tenantId;
      const orgId = req.params.orgId;
      const b = (req.body ?? {}) as { productId?: unknown; quantity?: unknown; funnel?: unknown; oc?: unknown; ft?: unknown };
      const productId = requireString(b.productId, 'productId');
      const rawFunnel = (b.funnel ?? undefined) as { funnelId?: unknown; stepId?: unknown } | undefined;
      const rawQty = b.quantity === undefined ? 1 : Number(b.quantity);
      // ADR 0948 P2c (architect H2) — a funnel offer is ONE of the offered product:
      // the holder of a leaked capability must not be able to buy ten.
      const maxQty = rawFunnel !== undefined ? 1 : ONE_CLICK_MAX_QUANTITY;
      if (!Number.isInteger(rawQty) || rawQty < 1 || rawQty > maxQty) {
        throw new OpenwopError('validation_error', `quantity must be a whole number from 1 to ${maxQty}.`, 400, { field: 'quantity' });
      }
      const quantity = rawQty;

      const parent = await getOrder(tenantId, orgId, req.params.orderId);
      let funnelOffer: { funnel: Funnel; stepId: string } | undefined;
      if (rawFunnel !== undefined) {
        // ADR 0948 P2c — a funnel purchase is extended only through its funnel's
        // offer capability (`ft`, bound to this order AND funnel, open for
        // FUNNEL_OFFER_WINDOW_MS after payment). `oc` is never accepted here.
        const funnelId = typeof rawFunnel.funnelId === 'string' ? rawFunnel.funnelId.trim() : '';
        if (!offerParentValid(tenantId, orgId, parent, funnelId, b.ft)) throw new OpenwopError('not_found', 'Order not found.', 404, {});
        const step = await resolvePublishedFunnelStep(tenantId, orgId, rawFunnel, OFFER_STEP_KINDS);
        if (step.offer?.oneClickProductId !== productId) {
          throw new OpenwopError('validation_error', 'That product is not offered on this step.', 400, { code: 'one_click_not_offered', field: 'productId' });
        }
        const funnel = await getFunnel(tenantId, orgId, funnelId);
        if (!funnel) throw new OpenwopError('not_found', 'Order not found.', 404, {});
        funnelOffer = { funnel, stepId: step.stepId };
        // A second click on an accepted offer returns that purchase (no second
        // charge), before any limit could answer it differently.
        const already = await getOfferDecision(tenantId, parent.orderId, funnelId, step.stepId);
        if (already?.decision === 'accepted' && already.childOrderId) {
          const prior = await getOrder(tenantId, orgId, already.childOrderId);
          res.status(200).json({ orderId: already.childOrderId, status: prior?.status ?? 'paid', duplicate: true });
          return;
        }
      } else {
        // ADR 0875 D2 — the capability from the parent's success URL, bound to
        // (tenant, org, order), inside the post-purchase window. Every refusal is
        // the same 404 as an unknown order, so the route is no oracle.
        if (!parent || parent.status !== 'paid' || !verifyOneClickToken(tenantId, orgId, parent.orderId, b.oc)
          || Date.now() - Date.parse(parent.paidAt ?? parent.updatedAt ?? parent.createdAt) > ONE_CLICK_WINDOW_MS) {
          throw new OpenwopError('not_found', 'Order not found.', 404, {});
        }
        // ADR 0948 P2c (architect L3) — a funnel purchase never falls back to the
        // storefront capability, which has no per-step single use.
        if (parent.funnelRef) throw new OpenwopError('not_found', 'Order not found.', 404, {});
      }
      if (!parent) throw new OpenwopError('not_found', 'Order not found.', 404, {});
      if (!parent.contactId) throw new OpenwopError('validation_error', 'This purchase has no saved payment profile.', 400, {});
      // Architect B1 — only the method captured from THIS purchase, never "the
      // contact's" card (the contact is whatever a typed email resolved to).
      const saved = await getSavedPaymentMethodForOrder(tenantId, orgId, parent.orderId);
      if (!saved) throw new OpenwopError('validation_error', 'No saved payment method for this purchase.', 400, {});

      const children = await listChildOrders(tenantId, orgId, parent.orderId);
      if (children.filter((c) => c.status !== 'canceled').length >= 3) {
        throw new OpenwopError('validation_error', 'One-click chain limit reached for this purchase.', 400, { code: 'chain_limit' });
      }
      if (!funnelOffer) {
        // Duplicate guard: an accepted offer for the same product returns the
        // existing child (refresh/double-click can never double-charge).
        const dup = children.find((c) => c.status !== 'canceled' && c.items.some((i) => i.productId === productId && i.origin === 'upsell'));
        if (dup) { res.status(200).json({ orderId: dup.orderId, status: dup.status, duplicate: true }); return; }
      }

      // ADR 0877 (architect H3) — the saved card was consented to under the PARENT's
      // merchant (the platform, or the tenant's connected account). A child charged
      // under a different lane would be a merchant-initiated charge the cardholder
      // never agreed to, so a lane change since the parent is the uniform 404.
      // A pre-0877 parent carries no stamp; every live one of those was platform.
      const settlement = await resolveStorefrontSettlement(tenantId, orgId);
      const parentLane = parent.settlement ?? { kind: 'platform' as const };
      const now = settlementStamp(settlement);
      if (now.kind !== parentLane.kind || now.destinationAccountId !== parentLane.destinationAccountId) {
        throw new OpenwopError('not_found', 'Order not found.', 404, {});
      }

      // ADR 0948 P2c — the step's ONE decision, claimed after every cheap refusal and
      // before any order or charge. Only the step the funnel's own routing reaches
      // now may be claimed, so a downsell is closed while its upsell is undecided or
      // charging, and a replay or an accept after a decline finds the step taken.
      let claim: Awaited<ReturnType<typeof claimOfferDecision>> = null;
      if (funnelOffer) {
        const { funnel, stepId } = funnelOffer;
        const current = await currentOfferStep(tenantId, funnel, parent.funnelRef!.stepId, parent.orderId, buyerFacts(req, parent));
        if (current?.stepId !== stepId) throw await offerNotOpen(tenantId, parent.orderId, funnel.funnelId, stepId);
        claim = await claimOfferDecision(tenantId, orgId, parent.orderId, funnel.funnelId, stepId, 'charging');
        if (!claim) throw await offerNotOpen(tenantId, parent.orderId, funnel.funnelId, stepId);
      }

      let child: Awaited<ReturnType<typeof createOrder>>;
      try {
        child = await createOrder({
          tenantId, orgId, createdBy: 'public:one-click', settlement: now,
          contactId: parent.contactId, buyerVerified: false, activeOnly: true,
          parentOrderId: parent.orderId,
          ...(parent.source ? { source: parent.source } : {}), // the same visit, minutes later
          // provenance: the explicit upsell step when supplied, else the parent's stamp
          ...(rawFunnel ? { funnelRef: rawFunnel } : parent.funnelRef ? { funnelRef: parent.funnelRef } : {}),
          lines: [{ productId, quantity, origin: 'upsell' }],
        });
      } catch (err) {
        // Nothing was charged: the offer could not be bought, so it routes as declined.
        if (claim) await settleOfferDecision(claim, 'declined').catch(() => undefined);
        throw err;
      }
      const settle = async (decision: 'charging' | 'accepted' | 'declined'): Promise<void> => {
        if (claim) await settleOfferDecision(claim, decision, child.orderId).catch((e) => log.error('funnel_offer_settle_failed', { orderId: child.orderId, error: String(e) }));
      };

      if (settlement.kind === 'demo') {
        // Keyless demo posture — the child order exists, honestly unpaid.
        await settle('accepted');
        res.status(201).json({ orderId: child.orderId, status: child.status, mode: 'demo' });
        return;
      }
      const stripeKey = await liveStripeKeyFor(tenantId);
      let outcome: Awaited<ReturnType<typeof createStripeOffSessionPaymentIntent>>;
      try {
        outcome = await createStripeOffSessionPaymentIntent(settlement.charge, {
          customerId: saved.stripeCustomerId, paymentMethodId: saved.paymentMethodId,
          feeBaseMinor: toStripeMinorUnits(child.total, child.currency),
          amountMinor: toStripeMinorUnits(orderChargeTotal(child), child.currency), currency: child.currency,
          metadata: { orderId: child.orderId, tenantId, orgId },
          // ADR 0948 P2c (architect H3) — per STEP on the funnel path: an upsell and
          // its downsell may offer the same product, and must not share a key.
          idempotencyKey: funnelOffer ? `oneclick:${parent.orderId}:${funnelOffer.funnel.funnelId}:${funnelOffer.stepId}` : `oneclick:${parent.orderId}:${productId}`,
        });
      } catch (err) {
        if (!claim) throw err;
        // ADR 0948 P2c (architect H1) — the charge may have gone through. Keep the
        // child (and its stock) alive for the webhook, which marks it paid by the
        // intent's metadata, and keep the step `charging`: it routes as the end of
        // the offers, never as a silent downsell after a possible charge.
        log.error('funnel_one_click_charge_unknown', { orderId: child.orderId, error: err instanceof Error ? err.message : String(err) });
        await extendReservationForSca(tenantId, orgId, child.orderId).catch(() => undefined);
        await settle('charging');
        res.status(202).json({ orderId: child.orderId, pending: true });
        return;
      }
      if (outcome.outcome === 'succeeded') {
        await markAsPaid(tenantId, orgId, child.orderId, outcome.paymentIntentId, { actor: 'public:one-click', stripeKey });
        await settle('accepted');
        res.status(201).json({ orderId: child.orderId, status: 'paid', paid: true });
        return;
      }
      if (outcome.outcome === 'requires_action' && !claim) {
        // SCA challenge — the chain never silently drops revenue: the SPA
        // confirms on-session with this clientSecret; the webhook flips paid.
        // GC-OC-2: keep the child's stock reservation alive through the
        // challenge window so the expiry sweep can't cancel it mid-confirm.
        await extendReservationForSca(tenantId, orgId, child.orderId).catch(() => undefined);
        res.status(202).json({ orderId: child.orderId, requiresAction: true, clientSecret: outcome.clientSecret, paymentIntentId: outcome.paymentIntentId });
        return;
      }
      // Declined — release the child (stock restored) so the funnel can downsell.
      // ADR 0948 P2c (architect Q4): the funnel viewer has no on-page confirm, so a
      // bank challenge there is a decline too; nothing can complete it.
      await cancelOrder(tenantId, orgId, child.orderId, { actor: 'system:one-click-declined' }).catch(() => undefined);
      await settle('declined');
      res.status(402).json({ declined: true, reason: outcome.outcome === 'requires_action' ? 'authentication_required' : outcome.reason });
    } catch (err) { next(err); }
  });

  /** ADR 0948 P2c — the shared checks of the offer-step routes: a paid funnel parent,
   *  its capability, and a published upsell/downsell step of that funnel. */
  async function offerStepContext(req: Request): Promise<{ tenantId: string; orgId: string; parent: NonNullable<Awaited<ReturnType<typeof getOrder>>>; funnel: Funnel; stepId: string }> {
    const org = await publicStoreOrg(req.params.orgId);
    const tenantId = org.tenantId;
    const orgId = req.params.orgId;
    const b = (req.body ?? {}) as { funnel?: unknown; ft?: unknown };
    const ref = (b.funnel ?? {}) as { funnelId?: unknown; stepId?: unknown };
    const funnelId = typeof ref.funnelId === 'string' ? ref.funnelId.trim() : '';
    const parent = await getOrder(tenantId, orgId, req.params.orderId);
    if (!offerParentValid(tenantId, orgId, parent, funnelId, b.ft) || !parent) throw new OpenwopError('not_found', 'Order not found.', 404, {});
    const step = await resolvePublishedFunnelStep(tenantId, orgId, ref, OFFER_STEP_KINDS);
    const funnel = await getFunnel(tenantId, orgId, funnelId);
    if (!funnel) throw new OpenwopError('not_found', 'Order not found.', 404, {});
    return { tenantId, orgId, parent, funnel, stepId: step.stepId };
  }

  // ADR 0948 P2c — "No thanks" on an upsell/downsell: records the step's ONE decision
  // as declined (no order, no charge), so the funnel routes on and the offer cannot
  // be accepted later through a replayed capability.
  app.post('/host/openwop-app/public-store/:orgId/orders/:orderId/funnel-decline', async (req, res, next) => {
    try {
      const { tenantId, orgId, parent, funnel, stepId } = await offerStepContext(req);
      const already = await getOfferDecision(tenantId, parent.orderId, funnel.funnelId, stepId);
      if (already?.decision === 'declined') { res.json({ declined: true, duplicate: true }); return; }
      const current = await currentOfferStep(tenantId, funnel, parent.funnelRef!.stepId, parent.orderId, buyerFacts(req, parent));
      if (current?.stepId !== stepId) throw await offerNotOpen(tenantId, parent.orderId, funnel.funnelId, stepId);
      if (!(await claimOfferDecision(tenantId, orgId, parent.orderId, funnel.funnelId, stepId, 'declined'))) {
        throw await offerNotOpen(tenantId, parent.orderId, funnel.funnelId, stepId);
      }
      res.json({ declined: true });
    } catch (err) { next(err); }
  });

  // ADR 0948 P2c — the viewer, back from Stripe, asks whether the purchase is paid yet
  // (the webhook may lag the redirect) and whether this step's offer is open. Same
  // capability check as the routes it gates; a bad capability is the uniform 404.
  app.post('/host/openwop-app/public-store/:orgId/orders/:orderId/funnel-offer', async (req, res, next) => {
    try {
      const org = await publicStoreOrg(req.params.orgId);
      const tenantId = org.tenantId;
      const orgId = req.params.orgId;
      const b = (req.body ?? {}) as { funnel?: unknown; ft?: unknown };
      const ref = (b.funnel ?? {}) as { funnelId?: unknown; stepId?: unknown };
      const funnelId = typeof ref.funnelId === 'string' ? ref.funnelId.trim() : '';
      const parent = await getOrder(tenantId, orgId, req.params.orderId);
      if (!parent || parent.funnelRef?.funnelId !== funnelId) throw new OpenwopError('not_found', 'Order not found.', 404, {});
      // Before the webhook lands the parent is still pending: the capability is
      // checked against the order and funnel alone, and the answer is "not yet".
      if (parent.status === 'pending') {
        if (!verifyFunnelOfferToken(tenantId, orgId, parent.orderId, funnelId, b.ft)) throw new OpenwopError('not_found', 'Order not found.', 404, {});
        res.json({ paid: false, open: false });
        return;
      }
      if (!offerParentValid(tenantId, orgId, parent, funnelId, b.ft)) throw new OpenwopError('not_found', 'Order not found.', 404, {});
      const funnel = await getFunnel(tenantId, orgId, funnelId);
      const current = funnel ? await currentOfferStep(tenantId, funnel, parent.funnelRef!.stepId, parent.orderId, buyerFacts(req, parent)) : null;
      const stepId = typeof ref.stepId === 'string' ? ref.stepId : '';
      res.json({ paid: true, open: Boolean(current && current.stepId === stepId) });
    } catch (err) { next(err); }
  });

  // ── Commerce Stripe webhook (deferred Phase-3) — PUBLIC, signature-is-credential (reuses
  // billing's verify). On a successful payment referencing an order (metadata.orderId +
  // tenantId/orgId), advance it via markAsPaid. Demo-mode: 503 until the signing secret is
  // set. Idempotency rides markAsPaid's pending-only guard (a re-delivery is a 409 → ack). ──
  app.post('/host/openwop-app/commerce/webhook', async (req: Request, res: Response) => {
    try {
      const rawBody = req.rawBody?.toString('utf8');
      if (!rawBody) { sendError(res, 400, 'invalid_request', 'The raw request body is required to verify the Stripe signature.'); return; }
      const signingSecret = await resolveSecret('commerce:webhook-secret');
      if (!signingSecret) { sendError(res, 503, 'not_configured', 'No commerce webhook signing secret is configured on this host.'); return; }
      const verdict = verifyStripeSignature({ signingSecret, signatureHeader: req.get('stripe-signature'), rawBody, now: Date.now() });
      if (!verdict.ok) { log.warn('commerce webhook rejected', { reason: verdict.reason }); sendError(res, 401, 'unauthorized', 'Stripe signature verification failed.'); return; }
      const event = (req.body ?? {}) as { type?: unknown; data?: unknown };
      const obj = ((event.data as { object?: unknown })?.object ?? {}) as Record<string, unknown>;
      const meta = (obj.metadata ?? {}) as { orderId?: unknown; tenantId?: unknown; orgId?: unknown };
      const type = typeof event.type === 'string' ? event.type : '';
      if ((type === 'payment_intent.succeeded' || type === 'checkout.session.completed') && typeof meta.orderId === 'string' && typeof meta.tenantId === 'string' && typeof meta.orgId === 'string') {
        // grade-code B1: a checkout.session.completed fires with payment_status 'unpaid'
        // for async methods (boleto/SEPA) — do NOT flip paid until the money is actually
        // captured. payment_intent.succeeded is already terminal-captured.
        const paymentStatus = typeof obj.payment_status === 'string' ? obj.payment_status : undefined;
        if (type === 'checkout.session.completed' && paymentStatus !== undefined && paymentStatus !== 'paid' && paymentStatus !== 'no_payment_required') {
          log.info('commerce webhook: session completed but not yet paid — ignoring', { orderId: meta.orderId, paymentStatus });
          res.status(202).json({ received: true, ignored: 'payment_pending' });
          return;
        }
        // For a payment_intent event the id IS the intent → verify amount/currency against
        // the order (grade-code B1). A session event carries payment_intent as a field.
        const paymentIntentId = type === 'payment_intent.succeeded' && typeof obj.id === 'string'
          ? obj.id
          : (typeof obj.payment_intent === 'string' ? obj.payment_intent : `evt:${type}`);
        // Pass the resolved Stripe key so markAsPaid VERIFIES the intent — a re-verified
        // amount/currency is the money-truth guard the weblhook lacked.
        const stripeKey = paymentIntentId.startsWith('evt:') ? null : await resolveSecret(STRIPE_KEY_REF);
        try {
          await markAsPaid(String(meta.tenantId), String(meta.orgId), String(meta.orderId), paymentIntentId, { actor: 'stripe-webhook', stripeKey });
          // ADR 0296 P2 — capture the consented saved payment method (idempotent,
          // best-effort; only orders that REQUESTED the save carry the marker).
          // NOTE: only payment_intent.succeeded carries payment_method+customer —
          // a checkout.session.completed obj lacks payment_method, so capture
          // no-ops there and relies on the intent event Stripe also delivers.
          const paidOrder = await getOrder(String(meta.tenantId), String(meta.orgId), String(meta.orderId));
          if (paidOrder?.pmSaveRequested) await captureSavedPmFromPaidIntent(paidOrder, obj);
        } catch (err) {
          // grade-code B2: DON'T silently swallow — a payment landing on a canceled/
          // expired order means money captured with no order to fulfil (an operator
          // must refund). Audit + log it; still 202 so Stripe stops retrying a
          // permanently-unfulfillable delivery.
          const code = err instanceof OpenwopError ? err.code : 'internal_error';
          if (code === 'validation_error') {
            recordCommerceAction('order.webhook-unresolved', { tenantId: String(meta.tenantId), orgId: String(meta.orgId) }, 'stripe-webhook', { orderId: meta.orderId, paymentIntentId, reason: err instanceof Error ? err.message : String(err) });
            log.error('commerce webhook: payment could not be applied to its order (operator refund may be needed)', { orderId: meta.orderId, paymentIntentId, error: err instanceof Error ? err.message : String(err) });
          } else {
            throw err; // a real internal error → 500 so Stripe retries
          }
        }
      }
      res.status(202).json({ received: true });
    } catch (err) {
      log.error('commerce webhook error', { error: err instanceof Error ? err.message : String(err) });
      sendError(res, 500, 'internal_error', 'An unexpected error occurred.');
    }
  });
}
