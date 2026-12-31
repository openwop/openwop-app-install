/**
 * E-Commerce store (ADR 0177 Phase 1) — Products + Orders with the order lifecycle
 * state machine on real org-scoped persistence (MyndHyve's is in-memory). Composes
 * existing owners: product images / digital-download bytes = Media tokens (RFC 0055);
 * customer = a CRM `contactId` reference (ADR 0008 — no net-new Customer). Payment is
 * DEMO-MODE / external-intent (`markAsPaid(paymentIntentId)`, `not_configured`) — faithful
 * to MyndHyve, no capture fn. Every record tenant+org-scoped; every accessor verifies
 * BOTH (CTI-1 IDOR guard). Pure host-extension — no wire, no RFC.
 *
 * @see docs/adr/0177-e-commerce.md
 */
import { schedulePublicAssetResync } from '../../host/assetGrants.js';
import { createHash, randomUUID } from 'node:crypto';
import { declareCollection } from '../../host/dataCatalog.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { registerRetentionPurger, purgeRowsByAge } from '../../host/retentionPurger.js';
import { OpenwopError } from '../../types.js';
import { cleanContent, cleanString, optionalCleanContent, optionalCleanString } from '../../host/boundedStrings.js';
import { getNotificationEmitter } from '../../notifications/emitter.js';
import { createLogger } from '../../observability/logger.js';
import { getGovernancePolicy } from '../../host/governanceService.js';
import { getApproval, createCommerceSpendApproval } from '../../host/approvalService.js';
import { recordCommerceAction } from './telemetry.js';
import { resolvePrice, resolveSellable } from './pricing.js';
import { nextPriceHistory, type PriceHistoryEntry } from './priceHistory.js';
import { computeOrderPromotions, commitOrderPromotionHolds, releaseOrderPromotionHolds, type AppliedPromotion } from './promotionSeam.js';
import { fireProductDeleted } from './productLifecycleSeam.js';
import { accrueCommission, reverseCommission, __resetAffiliates } from './affiliate.js';
import { getContact } from '../crm/contactsService.js';
import { createActivity, createDeal, makeLinkValidators, orderDealId } from '../crm/crmEntitiesService.js';
import { sendTransactional } from '../../host/transactionalEmail.js';
import { ORDER_CONFIRMED_KIND, type OrderConfirmedData } from './transactionalTemplates.js';
import { getStripePaymentIntent, createStripeRefund, toStripeMinorUnits, fromStripeMinorUnits } from '../../host/stripe/stripeApi.js';
import { quoteTaxAndShipping } from './taxShipping.js';
import { validateProductCustomFields, __clearProductFieldDefs } from './productFields.js';
import { subjectEraserRowGuard, type SubjectEraserRowGuard } from '../../host/subjectErasure.js';
import { clearOrderEventVisits, ORDER_PAID_EVENT, recordEvent } from '../analytics/analyticsService.js';
import { eventFieldsOf, type OrderSource } from './orderSource.js';
import { registerKvAgeOut } from '../../host/kvAgeOut.js';
import { isAnonTenantId } from '../../host/requestSubject.js';
import { resolveSecret } from '../../byok/secretResolver.js';
import { STRIPE_KEY_REF } from '../billing/billingService.js';
import type { OrderSettlementStamp } from '../commerce-connect/storefrontSettlement.js';

export { recordCommerceAction } from './telemetry.js';

const log = createLogger('commerce.service');

const MAX = { name: 200, short: 120, desc: 4000, currency: 8, variants: 60, items: 200, images: 24, perOrg: 5000 } as const;
/** C5 — how long a pending order holds its stock before the expiry sweep auto-cancels. */
const RESERVATION_TTL_MS = (() => {
  const raw = Number(process.env.OPENWOP_COMMERCE_RESERVATION_TTL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 24 * 60 * 60 * 1000;
})();
const nowIso = (): string => new Date().toISOString();
const cleanStr = (raw: unknown, max: number, fb = ''): string => cleanString(raw, max, fb);
const optStr = (raw: unknown, max: number): string | undefined => optionalCleanString(raw, max);
const nonNeg = (raw: unknown): number | undefined => (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined);
/** C6 — bounded, lowercase, de-duped facet list (categories/tags). */
function cleanFacets(raw: unknown, max = 20): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== 'string') continue;
    const f = v.trim().toLowerCase().slice(0, 60);
    if (f && !out.includes(f)) out.push(f);
    if (out.length >= max) break;
  }
  return out;
}

/** DEF-4 — bounded product attributes: up to 20 {label, value} pairs, each trimmed and
 *  length-capped, blanks/dupe-labels dropped. Returns undefined when none survive so the
 *  field stays absent (byte-identical to a product with no attributes). */
function cleanAttributes(raw: unknown): { label: string; value: string }[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: { label: string; value: string }[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    const label = optionalCleanContent((r as { label?: unknown })?.label, MAX.short, 'attributes.label');
    const value = optionalCleanContent((r as { value?: unknown })?.value, MAX.short, 'attributes.value');
    if (!label || !value) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ label, value });
    if (out.length >= 20) break;
  }
  return out.length ? out : undefined;
}

/** ADR 0250 — sanitize a product's parcel metadata. Returns {weightGrams?, dims?} with
 *  only the positive-finite fields that survived; an all-empty result is `{}` (the field
 *  is then omitted upstream). Bounds keep a hostile payload from poisoning a rate quote. */
function cleanParcel(weightRaw: unknown, dimsRaw: unknown): { weightGrams?: number; dims?: { l: number; w: number; h: number } } {
  const out: { weightGrams?: number; dims?: { l: number; w: number; h: number } } = {};
  const w = nonNeg(weightRaw);
  if (w !== undefined && w > 0 && w <= 1_000_000) out.weightGrams = Math.round(w); // ≤ 1 tonne
  const d = dimsRaw as { l?: unknown; w?: unknown; h?: unknown } | undefined;
  const l = nonNeg(d?.l), dw = nonNeg(d?.w), h = nonNeg(d?.h);
  if (l !== undefined && dw !== undefined && h !== undefined && l > 0 && dw > 0 && h > 0 && [l, dw, h].every((n) => n <= 100_000)) {
    out.dims = { l: Math.round(l), w: Math.round(dw), h: Math.round(h) };
  }
  return out;
}

/** ADR 0875 D7 — the largest whole quantity one order or quote line may carry. */
export const MAX_LINE_QUANTITY = 10_000;

function assertCap(count: number, label: string): void {
  if (count >= MAX.perOrg) throw new OpenwopError('validation_error', `This org has the maximum ${MAX.perOrg} ${label}.`, 409, { max: MAX.perOrg });
}

// ── Order/refund-value approval gate (gap plan §5B B3 — the adsAdapter
// `evaluateSpendGate` pattern). Enforced HERE in the service (direct node calls
// bypass the capability-firewall — the adsAdapter placement lesson). A gated
// mutation parks a `commerce-spend` PendingApproval in the ONE approvals inbox
// and throws `approval_required` (409); the caller retries after the human
// decision and the deterministic `spendIdemKey` resumes it. NOTE: the error
// envelope's entropy scrub redacts the raw approvalId on the wire (DATA-6 /
// secret-leakage-error-envelope — by design, not weakened for this); callers
// key off `details.approvalStatus` and the reviews inbox. ────────────────────
interface CommerceApprovalMapRow { gateKey: string; tenantId: string; approvalId: string }
const commerceApprovals = new DurableCollection<CommerceApprovalMapRow>('commerce:spend-approval', (r) => r.gateKey);
declareCollection('commerce:spend-approval', { // ADR 1169 P2
  owner: 'commerce', description: 'The map from a commerce spend gate key (order, refund or quote send) to its pending approval id', tenantKey: 'field', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'an order gate row is deleted when its order is created; refund and quote gate rows have no delete path' },
});

// GEN-2d — client order-idempotency claim (money-safe): a per-checkout `idempotencyKey`
// claims a `${tenant}:${org}:${key}` slot via insert-if-absent CAS BEFORE any stock is
// reserved, so a retry/double-submit can never mint a second order OR a second
// reserve-on-create (which the release path can't un-do — it restores an order's line
// qty once, so a double-reserve would leak inventory). `orderId` is filled after the
// order persists; a still-`pending` claim (a concurrent in-flight create) 409s the
// retry, and a claim whose creator died mid-flight is treated as stale after
// `ORDER_IDEM_STALE_MS`. `tenantId` is in the ROW so tenant teardown reaps it (GEN-6);
// no `tenantOf` — this is a point-read claim, a secondary index would be pure overhead.
interface OrderIdemRow { key: string; tenantId: string; orgId: string; orderId?: string; at: string }
const orderIdem = new DurableCollection<OrderIdemRow>('commerce:order-idem', (r) => r.key);
declareCollection('commerce:order-idem', { // ADR 1169 P2
  owner: 'commerce', description: 'A client order idempotency claim keyed by tenant, org and key, holding the order id once the order exists', tenantKey: 'id-prefix', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'operational', days: 30 },
});
export const ORDER_IDEM_STALE_MS = 120_000; // > any createOrder; a pending claim older than this = a dead creator (also the promotion budget-hold TTL, ADR 1025 D1)

// Retention (ADR 0077 P3) — order-idempotency claims are opaque, short-lived checkout
// dedup tokens (no PII → `internal`) that today accrue forever once their order persists.
// Age them out on `at` under the operator's opt-in `retention.internalDays` window. The
// claim's own retry horizon is ORDER_IDEM_STALE_MS (minutes), so ANY configured window is
// far past the point the claim can still guard a live retry — purging a settled claim only
// reclaims storage. Key is tenant-prefixed ⇒ the scan is bounded to the tenant slice.
registerRetentionPurger({
  feature: 'commerce:order-idem',
  dryRun: 'rows-by-age',
  async purge(tenantId, classification, cutoffIso) {
    if (!tenantId || classification !== 'internal') return 0;
    return purgeRowsByAge('commerce:order-idem', await orderIdem.listByPrefix(`${tenantId}:`), tenantId, cutoffIso,
      (r) => ({ tenantId: r.tenantId, updatedAt: r.at, id: r.key }),
      (id) => orderIdem.delete(id));
  },
});
// ADR 0380 §3 — the SIZE-hygiene ceiling COMPOSING with the opt-in policy window
// above (two lanes, one tick): the governance purge is per-tenant, admin-tunable,
// and dormant until an operator enables the sweep; this is the global default-on
// backstop (the claim's retry horizon is ORDER_IDEM_STALE_MS = minutes; 30d is
// pure forensics headroom). Deletes compose idempotently. Index-free store.
registerKvAgeOut({ id: 'commerce:order-idem', prefix: 'hostext:commerce:order-idem:', ttlDays: 30, timestampField: 'at' });

async function assertCommerceGate(input: {
  tenantId: string; orgId: string;
  kind: 'order' | 'refund';
  gateKey: string;
  totalMajor: number; currency: string;
  orderId?: string;
  proposal: string;
}): Promise<void> {
  let policy: Awaited<ReturnType<typeof getGovernancePolicy>> = null;
  try { policy = await getGovernancePolicy(input.tenantId); }
  catch (e) {
    // grade-code I3: a money control must FAIL CLOSED on a policy read error — refuse
    // the action rather than silently disabling the approval gate during a storage
    // hiccup. (A tenant that never set a threshold is still unaffected: the throw is
    // only reached when the read itself errors.)
    log.error('commerce gate policy read failed — failing closed', { tenantId: input.tenantId, kind: input.kind, error: e instanceof Error ? e.message : String(e) });
    throw new OpenwopError('internal_error', 'The spend-approval policy could not be read — the action is held. Please retry.', 503, { kind: input.kind });
  }
  const threshold = input.kind === 'order' ? policy?.commerce?.orderApprovalThresholdMinor : policy?.commerce?.refundApprovalThresholdMinor;
  if (threshold === undefined) return;
  const totalMinor = toStripeMinorUnits(input.totalMajor, input.currency);
  if (totalMinor < threshold) return;

  const mapped = await commerceApprovals.get(input.gateKey).catch(() => undefined);
  if (mapped && mapped.tenantId === input.tenantId) {
    const approval = await getApproval(mapped.approvalId);
    if (approval && approval.tenantId === input.tenantId) {
      if (approval.status === 'approved') return; // human signed off — proceed
      throw new OpenwopError(
        'approval_required',
        approval.status === 'rejected'
          ? `This ${input.kind} was rejected by an approver.`
          : `This ${input.kind} exceeds the approval threshold — a sign-off is pending in the reviews inbox.`,
        409,
        { approvalId: approval.approvalId, approvalStatus: approval.status === 'rejected' ? 'rejected' : 'pending' },
      );
    }
  }
  const approval = await createCommerceSpendApproval({
    tenantId: input.tenantId, orgId: input.orgId,
    spendKind: input.kind,
    ...(input.orderId ? { orderId: input.orderId } : {}),
    amountMinor: totalMinor, amountCurrency: input.currency,
    spendIdemKey: input.gateKey,
    proposal: input.proposal,
  });
  await commerceApprovals.put({ gateKey: input.gateKey, tenantId: input.tenantId, approvalId: approval.approvalId }).catch((e) =>
    log.warn('commerce approval map write failed', { gateKey: input.gateKey, error: e instanceof Error ? e.message : String(e) }));
  recordCommerceAction(`${input.kind}.approval-required`, { tenantId: input.tenantId, orgId: input.orgId }, 'system', {
    approvalId: approval.approvalId, amountMinor: totalMinor, currency: input.currency,
    ...(input.orderId ? { orderId: input.orderId } : {}),
  });
  throw new OpenwopError(
    'approval_required',
    `This ${input.kind} exceeds the approval threshold — a sign-off has been requested in the reviews inbox.`,
    409,
    { approvalId: approval.approvalId, approvalStatus: 'pending' },
  );
}

/** C3 — the quote SEND gate: the negotiation-side commitment moment. Rides the
 *  ONE assertCommerceGate machinery (order threshold), keyed per (quote, version)
 *  so a revised quote re-gates. */
export async function assertQuoteSendGate(q: { tenantId: string; orgId: string; quoteId: string; version: number; total: number; currency: string; lines?: readonly { productId: string; quantity: number; unitPrice: number }[] }): Promise<void> {
  // ADR 0875 D8 — the key binds the CONTENT, not just the version: revising a draft
  // does not bump `version`, so a `v1` key let an approval for T send the quote at 10T.
  const content = createHash('sha256').update(JSON.stringify([q.total, q.currency, (q.lines ?? []).map((l) => [l.productId, l.quantity, l.unitPrice])])).digest('hex').slice(0, 16);
  await assertCommerceGate({
    tenantId: q.tenantId, orgId: q.orgId, kind: 'order',
    gateKey: `commerce-quote-send:${q.quoteId}:v${q.version}:${content}`,
    totalMajor: q.total, currency: q.currency,
    proposal: `Send quote (v${q.version}) — ${q.total} ${q.currency}`,
  });
}

// ── Product ──────────────────────────────────────────────────────────────────
// ADR 0420 P3 — `challenge`: a sellable KickTodo challenge. Behaves as a
// non-physical, non-download type everywhere here (no inventory/weight/
// download tokens); its FULFILMENT is the kicktodo entitlement observer via
// product links (ADR 0420 P1), not a commerce-side behavior.
export const PRODUCT_TYPES = ['physical', 'digital', 'service', 'challenge'] as const;
export type ProductType = (typeof PRODUCT_TYPES)[number];
export const CURRENCIES = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY'] as const;

export interface ProductVariant { variantId: string; name: string; sku?: string; price?: number; inventory?: number }
export interface Product {
  productId: string; tenantId: string; orgId: string;
  type: ProductType; name: string; description?: string;
  price: number; currency: string;
  /** MERCH-B (ADR 0274) — merchant unit cost, MAJOR units (matches `price`), for
   *  basket-margin analytics + margin-aware recommendation ranking (MERCH-A). Optional;
   *  absent ⇒ margin unknown and those features degrade gracefully. Named `cost` (major),
   *  NOT `costMinor` — an ADR-text correction to match commerce's major-unit convention. */
  cost?: number;
  imageAssetTokens: string[];        // Media tokens
  downloadAssetTokens: string[];     // digital: Media tokens (the /assets/:id/use cap = the download limit)
  inventory?: number;                // physical
  lowStockThreshold?: number;
  /** ADR 0250 — parcel metadata for carrier rate-shopping (a physical product's shipping
   *  weight in grams, optional L×W×H in cm). Absent ⇒ the product can't be rate-shopped, so
   *  checkout falls back to the flat shipping rate (additive-optional, no migration). */
  weightGrams?: number;
  dims?: { l: number; w: number; h: number };
  variants: ProductVariant[];
  /** MERCH-D (ADR 0276) — a `bundle` is a Product whose `components` are decremented
   *  (all-or-nothing) and whose price allocates to components by weight; `simple`
   *  (default/absent) is an ordinary product. No second store (ruling 1). */
  kind?: 'simple' | 'bundle';
  components?: BundleComponent[];
  /** MERCH-E (ADR 0279) — subscribe-and-save opt-in. When `enabled`, a shopper may
   *  subscribe at the given intervals for a `savePercent` discount off the resolved
   *  price. Absent ⇒ one-time purchase only (additive). */
  subscription?: { enabled: boolean; intervals: SubscriptionInterval[]; savePercent?: number };
  /** C6 — browse/merchandising facets (bounded, lowercase-normalized). Categories
   *  are the storefront's browse tree floor; tags feed collections + CMS product
   *  blocks. NOT a taxonomy engine. */
  categories: string[];
  tags: string[];
  /** DEF-4 (ADR 0240) — bounded custom attributes ({label, value} pairs, e.g. Material →
   *  Cotton). A deliberately-lean key/value bag, NOT the CRM typed-FieldDef registry
   *  (extending that here would couple CRM to a commerce concept — see the ADR). Shown on
   *  the admin form + storefront; absent ⇒ no attributes (additive, no migration). */
  attributes?: { label: string; value: string }[];
  /** ADR 0257 — TYPED custom fields, validated against org-scoped ProductFieldDefs
   *  (string/number/boolean/date/enum) via the shared host/customFields seam. The typed
   *  layer above the untyped DEF-4 `attributes` bag (both stay). Absent ⇒ no typed fields
   *  (additive, no migration). */
  customFields?: Record<string, string | number | boolean>;
  active: boolean;
  /** ADR 1098 — quote-only. An unlisted product is on sale only through a quote
   *  (and operator lanes): every public lane hides it, and every outward-facing
   *  reference refuses it. Absent ⇒ listed (additive, no migration). Read it only
   *  through `isPubliclyListed`. */
  unlisted?: boolean;
  /** ADR-1329 D3 — what this product really sold at, oldest first, at most 60 entries.
   *  Server-written only. Absent on a product not saved since that ADR. Proves value
   *  claims (`priceHistory.ts`); never read to charge. */
  priceHistory?: PriceHistoryEntry[];
  createdBy: string; createdAt: string; updatedAt: string;
}

/** ADR 1098 — the ONE public-visibility predicate: active AND not unlisted. Every
 *  public or outward-facing product lane filters through this (pinned by
 *  `adr1098-unlisted-products.test.ts`); quotes and operator lanes use
 *  `active` alone. */
export function isPubliclyListed(p: Pick<Product, 'active' | 'unlisted'>): boolean {
  return p.active !== false && p.unlisted !== true;
}

/** ADR 1098 — `unlisted` is closed-world: a boolean or absent. */
function cleanUnlisted(v: unknown): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') throw new OpenwopError('validation_error', '`unlisted` must be true or false.', 400, { field: 'unlisted' });
  return v;
}

/** ADR 1098 — the typed refusal for an outward-facing reference (a funnel offer, a
 *  campaign link, an ad variant) to a quote-only product. */
export function refuseUnlistedProduct(p: Pick<Product, 'productId' | 'unlisted'>, where: string): void {
  if (p.unlisted === true) {
    throw new OpenwopError('validation_error', `${where}: this product is unlisted (quote only), so it cannot be offered publicly.`, 400, { productId: p.productId, reason: 'product_unlisted' });
  }
}
// ── commerce.product kernel adapter (ADR 0410 Phase 1) ──────────────────────
// The product CATALOG lives in the content kernel (the cms.page/CRM façade
// pattern). ONLY the catalog — orders/carts/coupons/refunds/stock-movement/
// payouts/quotes/price-lists/UCP are money-truth transactional and STAY. Full
// Product → ext.product (SoT); queryable scalars → values; org-scoped via the
// opaque top-level orgId. commerce.product is publicRead-ELIGIBLE (products are
// legitimately public) but v1 sets NEITHER flag → façade-only (the storefront
// read stays the commerce /public-store route); flipping publicRead is the
// Phase-3 productGrid→entityList convergence. Inventory is a façade-maintained
// PROJECTION: the ONLY mutators are updateProduct (admin) + casAdjustProduct-
// Inventory (ledger), both here — generic kernel writes are blocked, so the
// stock ledger stays authoritative by construction (money-truth).
import {
  mintSystemType, getSystemEntities, countSystemEntities, iterateSystemEntities, listSystemTypeTenants, systemEntityTargetResolver, type EntityRecord,
} from '../../host/contentKernel/entitiesService.js';
import { registerReferenceTargetResolver } from '../../host/referenceTargetResolvers.js';
import { makeKernelAdapter } from '../../host/contentKernel/kernelAdapter.js';
import {
  afterSystemWrite, beforeSystemWrite, ensureSystemIndexBuilt, indexedCount, indexedFamilyCount,
  indexedTenantCount, listIndexPage, pendingIntentCount, queuedBuildCount, queueSystemIndexBuild, registerStoreIndex, registerSystemIndex,
} from '../../host/contentKernel/systemIndex.js';
import {
  PRODUCT_INDEX, foldText, nameKeyOf, readRowProjection, readSearchProjection, searchProjection, tokensOf, type ProductRowProjection, type ProductSearchProjection,
} from './productIndex.js';

const COMMERCE_PRODUCT_TYPE = 'commerce.product';
const PRODUCT_SCALARS = [
  { key: 'org_id', label: 'Org', type: 'string', required: true },
  { key: 'type', label: 'Type', type: 'string', required: true },
  { key: 'name', label: 'Name', type: 'string', required: true },
  { key: 'price', label: 'Price', type: 'number', required: true },
  { key: 'currency', label: 'Currency', type: 'string', required: true },
  { key: 'cost', label: 'Cost', type: 'number', required: false },
  { key: 'inventory', label: 'Inventory', type: 'number', required: false },
  { key: 'active', label: 'Active', type: 'boolean', required: false },
];
/** ADR 1110 D2 — the kernel's sanity ceiling for products per TENANT. The host has no
 *  cap on workspaces per tenant, so this cannot be derived from the per-org cap, which
 *  stays commerce's (`maxProductsPerOrg`, ADR 1110 P4). */
const PRODUCT_ROW_CAP_PER_TENANT = 5_000_000;
registerSystemIndex(COMMERCE_PRODUCT_TYPE, PRODUCT_INDEX); // ADR 1110 D1
async function ensureProductType(tenantId: string): Promise<void> {
  await mintSystemType({ tenantId, name: COMMERCE_PRODUCT_TYPE, displayName: 'Product', fields: PRODUCT_SCALARS, rowCap: PRODUCT_ROW_CAP_PER_TENANT, actor: 'system:commerce' });
}
function productToKernel(p: Product): { values: Record<string, unknown>; ext: Record<string, unknown> } {
  return {
    values: {
      org_id: p.orgId, type: p.type, name: p.name, price: p.price, currency: p.currency, active: p.active,
      ...(p.cost !== undefined ? { cost: p.cost } : {}),
      ...(p.inventory !== undefined ? { inventory: p.inventory } : {}),
    },
    ext: { product: p },
  };
}
/** ADR 1110 — the row's own tenant and org win over the copies inside `ext.product`.
 *  The anon→user fold (`tenantMigration.rewriteRowContentTenant`) rewrites a row's
 *  TOP-LEVEL fields only, so after a fold `ext.product.tenantId` still named the anon
 *  tenant and `getProduct` refused every folded product. The next write stores the
 *  corrected copy. */
const kernelToProduct = (rec: EntityRecord): Product => {
  const p = rec.ext?.product as Product;
  return p ? { ...p, tenantId: rec.tenantId, ...(rec.orgId !== undefined ? { orgId: rec.orgId } : {}) } : p;
};
const legacyProducts = new DurableCollection<Product>('commerce:product', (p) => p.productId, undefined, (p) => p.tenantId);
declareCollection('commerce:product', { // ADR 1169 P2
  owner: 'commerce', description: 'The legacy pre-kernel product row: catalog fields, price, inventory, variants, media tokens and the creating user, read by the kernel migration', tenantKey: 'indexed', pii: ['createdBy'], erasure: 'tenant-only', retention: { kind: 'permanent', reason: 'superseded by the entity kernel store; the migration copies rows and no code deletes them' },
});
// ADR 1222 D8 — the live rows are kernel `commerce.product` records; the scan and the delete engine resolve ids there.
registerReferenceTargetResolver('commerce:product', systemEntityTargetResolver(COMMERCE_PRODUCT_TYPE));

/** The kernel-backed product store (KERNEL-5 shared factory). `cas` is
 *  byte-identical over ext.product — the inventory-decrement money path. */
const products = makeKernelAdapter<Product>({
  typeName: COMMERCE_PRODUCT_TYPE,
  ensureType: ensureProductType,
  toKernel: productToKernel,
  fromKernel: kernelToProduct,
  idOf: (p) => p.productId,
  tenantOf: (p) => p.tenantId,
  orgOf: (p) => p.orgId,
  actorOf: (p) => p.createdBy,
  updatedAtOf: (p) => p.updatedAt,
  legacy: legacyProducts,
});

/** ADR 0410 Phase 1 — id-preserving legacy→kernel product migration (idempotent). */
export async function migrateProductsToKernel(): Promise<{ migrated: number; skipped: number }> {
  return products.migrate();
}

function cleanVariants(raw: unknown): ProductVariant[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX.variants).map((v) => {
    const o = (v ?? {}) as Record<string, unknown>;
    const name = optionalCleanContent(o.name, MAX.short, 'variants.name');
    if (!name) return null;
    const out: ProductVariant = { variantId: `var:${randomUUID()}`, name };
    if (optStr(o.sku, MAX.short)) out.sku = optStr(o.sku, MAX.short);
    if (nonNeg(o.price) !== undefined) out.price = nonNeg(o.price);
    if (nonNeg(o.inventory) !== undefined) out.inventory = nonNeg(o.inventory);
    return out;
  }).filter((v): v is ProductVariant => v !== null);
}
const cleanTokens = (raw: unknown): string[] => (Array.isArray(raw) ? raw.filter((t): t is string => typeof t === 'string' && t.length > 0).slice(0, MAX.images) : []);
/** MERCH-E (ADR 0279) — subscribe-and-save opt-in on a product. */
function cleanSubscription(raw: unknown): Product['subscription'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  if (o.enabled !== true) return undefined;
  const intervals = Array.isArray(o.intervals) ? o.intervals.filter((i): i is SubscriptionInterval => (SUBSCRIPTION_INTERVALS as readonly string[]).includes(String(i))) : [];
  if (intervals.length === 0) return undefined;
  const savePercent = nonNeg(o.savePercent);
  return { enabled: true, intervals, ...(savePercent !== undefined && savePercent <= 100 ? { savePercent } : {}) };
}
/** MERCH-D (ADR 0276) — a bundle's component list. No nested bundles in Phase 1 (a
 *  component that is itself a bundle is validated away at order time, not here). */
function cleanComponents(raw: unknown): BundleComponent[] {
  if (!Array.isArray(raw)) return [];
  const out: BundleComponent[] = [];
  for (const c of raw.slice(0, MAX.items)) {
    const o = (c ?? {}) as Record<string, unknown>;
    const productId = optStr(o.productId, MAX.short);
    const quantity = nonNeg(o.quantity);
    if (!productId || !quantity || quantity <= 0) continue;
    out.push({ productId, quantity: Math.trunc(quantity), ...(optStr(o.variantId, MAX.short) ? { variantId: optStr(o.variantId, MAX.short) } : {}) });
  }
  return out;
}
/** R2 CM-P2-I4 — REFUSE an unsupported currency instead of relabelling the money.
 *  `createProduct({ currency: 'CHF' })` used to yield a **USD** product at the CHF
 *  number, silently. Absent/empty stays the historical 'USD' default. */
const currencyOf = (raw: unknown): string => {
  const c = cleanStr(raw, MAX.currency, 'USD').toUpperCase();
  if (!(CURRENCIES as readonly string[]).includes(c)) {
    throw new OpenwopError('validation_error', `Unsupported currency '${c}'. Supported: ${CURRENCIES.join(', ')}.`, 400, { field: 'currency', supported: CURRENCIES });
  }
  return c;
};

/** R2 CM-P2-I3 — quantize a MAJOR-unit amount to the currency's smallest real unit.
 *  `Math.round(x * 100) / 100` was hardcoded at a dozen sites; JPY is a SUPPORTED
 *  currency, so a 10% coupon on a ¥12345 order stored ¥1234.5 — an amount that cannot
 *  exist. Routes through the same zero-decimal table the Stripe charge uses, so the
 *  stored figure and the billed figure can never disagree. Identical output for every
 *  two-decimal currency (the pre-R2 behaviour, byte for byte). */
export const quantizeMoney = (amount: number, currency: string): number => fromStripeMinorUnits(toStripeMinorUnits(amount, currency), currency);

/** ADR 1110 P3 — `listProducts` (the whole catalog, scored in memory) is DELETED. Read
 *  a page (`listProductsPage`), by id (`getProduct`, `getProducts`), or, for a job that
 *  needs every product, `iterateCatalog` / `collectCatalog`. `test/adr1110-no-whole-catalog-read`
 *  fails if a whole-catalog read comes back. */
/** ADR 1122 P1b — the asset tokens a product makes public: its images while it is
 *  publicly listed (the ADR 1098 predicate every storefront lane reads), else none.
 *  Download tokens are never public: they are delivered after purchase. */
export async function publicAssetTokensForProduct(tenantId: string, productId: string): Promise<string[]> {
  const p = await products.get(tenantId, productId);
  if (!p || p.tenantId !== tenantId || !isPubliclyListed(p)) return [];
  return [...(p.imageAssetTokens ?? [])];
}

export async function getProduct(tenantId: string, orgId: string, productId: string): Promise<Product | null> {
  const p = await products.get(tenantId, productId);
  return p && p.tenantId === tenantId && p.orgId === orgId ? p : null;
}

// ── ADR 1110 — the paged catalog read (D2 counted cap, D3 paged read, D4 iterator) ──
// Reads go through the kernel's declared index for commerce.product (productIndex.ts),
// never a whole-catalog load. Each page is hydrated to full products and every filter
// is applied again to the full row, so a marker a crash left stale can hide a product
// until the repair sweep reaches it, never show one that no longer matches.

/** Matches ranked per search, and markers read to fill one window or page. */
const SEARCH_WINDOW = 2000;
const SCAN_BUDGET_FACTOR = 4;
const MAX_QUERY_TOKENS = 4;
const MAX_PAGE = 200;

/** Tenants whose index this process has seen built (a point read saved per call). */
const catalogIndexReady = new Set<string>();
/** Is the tenant's catalog index usable? False while a large tenant's index is built in
 *  the background (ADR 1110 round fix): the caller reads through its fallback. */
async function ensureCatalogIndex(tenantId: string): Promise<boolean> {
  if (catalogIndexReady.has(tenantId)) return true;
  await ensureProductType(tenantId);
  if ((await ensureSystemIndexBuilt(tenantId, COMMERCE_PRODUCT_TYPE)) !== 'built') return false;
  catalogIndexReady.add(tenantId);
  return true;
}

// ── ADR 1110 round fix — the fallback while a tenant's index is being built ──────────
// Only a tenant whose products predate the index is ever unbuilt for long (a new tenant
// builds inline), so the fallback is the old shape: scan the kernel rows of the type.
// It is bounded by the size that tenant had under the old caps, and lasts until the
// background sweep finishes the build.
async function* scanOrgProducts(tenantId: string, orgId: string): AsyncGenerator<Product> {
  for await (const rec of iterateSystemEntities(tenantId, COMMERCE_PRODUCT_TYPE)) {
    const p = kernelToProduct(rec);
    if (p && p.orgId === orgId) yield p;
  }
}
const CURSOR_FALLBACK = 'f.';
async function fallbackProductsPage(tenantId: string, orgId: string, query: ProductPageQuery, limit: number): Promise<ProductPage> {
  const keep = facetFilter(query);
  const q = (query.q ?? '').trim();
  const tokens = [...new Set(tokensOf(q).filter((t) => t.length >= 2))].slice(0, MAX_QUERY_TOKENS);
  const phrase = tokensOf(q).join(' ');
  const prefix = q && tokens.length === 0 ? nameKeyOf(q) : '';
  const hits: { p: Product; score: number }[] = [];
  let all = 0;
  for await (const p of scanOrgProducts(tenantId, orgId)) {
    all += 1;
    if (!keep(p)) continue;
    const score = !q ? 1 : tokens.length > 0 ? searchScore(searchProjection(p), tokens, phrase) : (nameKeyOf(p.name).startsWith(prefix) ? 1 : 0);
    if (score > 0) hits.push({ p, score });
  }
  hits.sort((a, b) => b.score - a.score || nameKeyOf(a.p.name).localeCompare(nameKeyOf(b.p.name)) || a.p.productId.localeCompare(b.p.productId));
  const from = query.cursor?.startsWith(CURSOR_FALLBACK) ? Number(query.cursor.slice(CURSOR_FALLBACK.length)) || 0 : 0;
  const page = hits.slice(from, from + limit).map((h) => h.p);
  const unfiltered = !q && !query.category?.trim() && !query.tag?.trim() && !query.listedOnly && !query.activeOnly && !query.archivedOnly && !query.type?.trim();
  return {
    products: page,
    ...(from + limit < hits.length ? { nextCursor: `${CURSOR_FALLBACK}${from + limit}` } : {}),
    ...(unfiltered ? { total: all } : {}),
    ...(tokens.length > 0 ? { ranked: { window: hits.length, past: false } } : {}),
  };
}
/** Test-only: forget which tenants were seen built. */
export function __forgetCatalogIndexReady(): void { catalogIndexReady.clear(); }

/** D2 — the per-org cap from the maintained counter; recounted only at the boundary. */
/** ADR 1110 D5 / P4 — the per-org product cap, a deployment setting. */
export const PRODUCT_CAP_SETTING = 'OPENWOP_COMMERCE_MAX_PRODUCTS_PER_ORG';
export const PRODUCT_CAP_DEFAULT = 5000;
export const PRODUCT_CAP_CEILING = 500_000;
let warnedCap: string | undefined;
/** The cap in force: the setting when it is a whole number from 1 to the ceiling, else
 *  the default. A bad value is logged and NEVER raises the cap: falling back keeps the
 *  catalog where it was, where refusing to boot would crash-loop a deploy over a typo. */
export function maxProductsPerOrg(): number {
  const raw = process.env[PRODUCT_CAP_SETTING];
  if (raw === undefined || raw.trim() === '') return PRODUCT_CAP_DEFAULT;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 1 && n <= PRODUCT_CAP_CEILING) return n;
  if (warnedCap !== raw) {
    warnedCap = raw;
    log.error('commerce_product_cap_invalid', { setting: PRODUCT_CAP_SETTING, value: raw.slice(0, 40), using: PRODUCT_CAP_DEFAULT, allowed: `1..${PRODUCT_CAP_CEILING}` });
  }
  return PRODUCT_CAP_DEFAULT;
}

async function assertProductCap(tenantId: string, orgId: string): Promise<void> {
  const ready = await ensureCatalogIndex(tenantId);
  const cap = maxProductsPerOrg();
  let n = 0;
  if (!ready) { for await (const _p of scanOrgProducts(tenantId, orgId)) n += 1; }
  else {
    n = await indexedCount(tenantId, COMMERCE_PRODUCT_TYPE, orgId);
    if (n >= cap) n = await indexedCount(tenantId, COMMERCE_PRODUCT_TYPE, orgId, { exact: true });
  }
  if (n >= cap) {
    throw new OpenwopError('validation_error', `This org has the maximum ${cap} products. A deployment can raise it with ${PRODUCT_CAP_SETTING} (up to ${PRODUCT_CAP_CEILING}).`, 409, { max: cap, setting: PRODUCT_CAP_SETTING });
  }
}

/** D3 — several products by id, org-guarded, in the order asked; missing ids are dropped. */
export async function getProducts(tenantId: string, orgId: string, productIds: readonly string[]): Promise<Product[]> {
  const ids = [...new Set(productIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (ids.length === 0) return [];
  await ensureProductType(tenantId);
  return (await getSystemEntities(tenantId, COMMERCE_PRODUCT_TYPE, ids))
    .map(kernelToProduct)
    .filter((p): p is Product => Boolean(p) && p.tenantId === tenantId && p.orgId === orgId);
}

export interface ProductPageQuery {
  q?: string | undefined;
  category?: string | undefined;
  tag?: string | undefined;
  /** Only `isPubliclyListed` products (the public and outward-facing lanes). */
  listedOnly?: boolean;
  activeOnly?: boolean;
  /** Only archived (inactive) products — the console's state filter. */
  archivedOnly?: boolean;
  /** Only products of this type (physical, digital, service…). */
  type?: string | undefined;
  limit?: number;
  cursor?: string | undefined;
}
export interface ProductPage {
  products: Product[];
  nextCursor?: string;
  /** The org's whole catalog size; only on an unfiltered read without `q`. */
  total?: number;
  /** Set on a search: pages inside the first `window` matches are ranked, later ones are in name order. */
  ranked?: { window: number; past: boolean };
}

type Facets = Pick<ProductRowProjection, 'active' | 'categories' | 'tags'> & { unlisted?: boolean | true; type?: string };

function facetFilter(query: ProductPageQuery): (p: Facets) => boolean {
  const category = query.category?.trim().toLowerCase() || undefined;
  const tag = query.tag?.trim().toLowerCase() || undefined;
  const type = query.type?.trim() || undefined;
  return (p) => (!query.listedOnly || isPubliclyListed(p))
    && (!query.activeOnly || p.active !== false)
    && (!query.archivedOnly || p.active === false)
    && (!type || p.type === undefined || p.type === type)
    && (!category || (p.categories ?? []).includes(category))
    && (!tag || (p.tags ?? []).includes(tag));
}

/** Walk one family slice from `cursor`, keeping rows `keep` accepts, until `limit` are
 *  kept or the scan budget is spent. The cursor returned resumes after the last row
 *  CONSUMED, so nothing is skipped when a page fills part-way through a read. */
async function scanSlice<P>(
  tenantId: string, orgId: string, family: string,
  opts: { segments?: string[]; openLast?: boolean; cursor?: string | undefined; limit: number; budget: number },
  read: (p: Record<string, unknown>) => P | null,
  keep: (p: P, id: string) => boolean,
): Promise<{ ids: string[]; rows: { id: string; p: P }[]; cursor?: string }> {
  const rows: { id: string; p: P }[] = [];
  let cursor = opts.cursor;
  let seen = 0;
  for (;;) {
    const page = await listIndexPage(tenantId, COMMERCE_PRODUCT_TYPE, family, orgId, {
      ...(opts.segments ? { segments: opts.segments } : {}), ...(opts.openLast ? { openLast: true } : {}),
      ...(cursor ? { cursor } : {}), limit: Math.min(MAX_PAGE, Math.max(opts.limit, 50)),
    });
    for (const [i, row] of page.rows.entries()) {
      seen += 1;
      cursor = row.cursor;
      const p = read(row.p); // a malformed marker is skipped, like a corrupt row
      if (p && keep(p, row.id)) rows.push({ id: row.id, p });
      if (rows.length >= opts.limit || seen >= opts.budget) {
        // The slice's very last row ends it: no cursor, so a caller never pages into nothing.
        const exhausted = i === page.rows.length - 1 && !page.cursor;
        return { ids: rows.map((r) => r.id), rows, ...(exhausted ? {} : { cursor }) };
      }
    }
    if (!page.cursor) return { ids: rows.map((r) => r.id), rows }; // slice exhausted
    cursor = page.cursor;
  }
}

async function hydrate(tenantId: string, orgId: string, ids: string[], keep: (p: Facets) => boolean): Promise<Product[]> {
  return (await getProducts(tenantId, orgId, ids)).filter(keep);
}

const CURSOR_BROWSE = 'b.';
const CURSOR_SEARCH = 's.';

/** ADR 1110 D3 — one page of an org's catalog, browsed in name order or searched. */
export async function listProductsPage(tenantId: string, orgId: string, query: ProductPageQuery = {}): Promise<ProductPage> {
  const ready = await ensureCatalogIndex(tenantId);
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), MAX_PAGE);
  if (!ready) return fallbackProductsPage(tenantId, orgId, query, limit);
  const keep = facetFilter(query);
  const q = (query.q ?? '').trim();
  if (!q) {
    const category = query.category?.trim().toLowerCase() || undefined;
    const tag = query.tag?.trim().toLowerCase() || undefined;
    // The narrowest family the filters allow.
    const [family, segments] = category ? ['c', [category]] as const : tag ? ['t', [tag]] as const : ['n', []] as const;
    const from = query.cursor?.startsWith(CURSOR_BROWSE) ? query.cursor.slice(CURSOR_BROWSE.length) : undefined;
    const got = await scanSlice<ProductRowProjection>(tenantId, orgId, family, { segments: [...segments], cursor: from, limit, budget: limit * SCAN_BUDGET_FACTOR }, readRowProjection, keep);
    const unfiltered = !category && !tag && !query.listedOnly && !query.activeOnly && !query.archivedOnly && !query.type?.trim();
    return {
      products: await hydrate(tenantId, orgId, got.ids, keep),
      ...(got.cursor ? { nextCursor: CURSOR_BROWSE + got.cursor } : {}),
      ...(unfiltered ? { total: await indexedCount(tenantId, COMMERCE_PRODUCT_TYPE, orgId) } : {}),
    };
  }
  return searchPage(tenantId, orgId, q, query, limit, keep);
}

interface SearchCursor { m: 'r'; o: number }
interface UnrankedCursor { m: 'u'; t: string; c: string }

function decodeSearchCursor(raw: string | undefined): SearchCursor | UnrankedCursor | null {
  if (!raw?.startsWith(CURSOR_SEARCH)) return null;
  try {
    const v = JSON.parse(Buffer.from(raw.slice(CURSOR_SEARCH.length), 'base64url').toString('utf8')) as Record<string, unknown>;
    if (v.m === 'r' && typeof v.o === 'number' && Number.isInteger(v.o) && v.o >= 0) return { m: 'r', o: v.o };
    if (v.m === 'u' && typeof v.t === 'string' && typeof v.c === 'string') return { m: 'u', t: v.t, c: v.c };
  } catch { /* an unreadable cursor starts the search over */ }
  return null;
}
const encodeSearchCursor = (c: SearchCursor | UnrankedCursor): string => CURSOR_SEARCH + Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');

/** ADR 0239 DEF-3's ranking over the search projection: a query token found as a prefix
 *  of a name word scores 3, of a tag or category 2, of a variant name 1; every token must
 *  be found (AND); a whole-phrase name match adds 6, a name starting with it 4, a name
 *  containing it 3. The description is not searched (ADR 1110 D3). */
function searchScore(p: ProductSearchProjection, tokens: string[], phrase: string): number {
  const nameWords = tokensOf(p.name);
  const facetWords = [...(p.tags ?? []), ...(p.categories ?? [])].flatMap(tokensOf);
  const variantWords = (p.variantNames ?? []).flatMap(tokensOf);
  let score = 0;
  for (const tok of tokens) {
    const hit = nameWords.some((w) => w.startsWith(tok)) ? 3 : facetWords.some((w) => w.startsWith(tok)) ? 2 : variantWords.some((w) => w.startsWith(tok)) ? 1 : 0;
    if (hit === 0) return 0;
    score += hit;
  }
  const name = foldText(p.name).trim();
  if (name === phrase) score += 6;
  else if (name.startsWith(phrase)) score += 4;
  else if (name.includes(phrase)) score += 3;
  return score;
}

async function searchPage(tenantId: string, orgId: string, q: string, query: ProductPageQuery, limit: number, keep: (p: Facets) => boolean): Promise<ProductPage> {
  const tokens = [...new Set(tokensOf(q).filter((t) => t.length >= 2))].slice(0, MAX_QUERY_TOKENS);
  if (tokens.length === 0) {
    // A one-character query: a name prefix, in name order.
    const prefix = nameKeyOf(q);
    const from = query.cursor?.startsWith(CURSOR_BROWSE) ? query.cursor.slice(CURSOR_BROWSE.length) : undefined;
    const got = await scanSlice<ProductRowProjection>(tenantId, orgId, 'n', { segments: [prefix], openLast: true, cursor: from, limit, budget: limit * SCAN_BUDGET_FACTOR }, readRowProjection, keep);
    return { products: await hydrate(tenantId, orgId, got.ids, keep), ...(got.cursor ? { nextCursor: CURSOR_BROWSE + got.cursor } : {}) };
  }
  const phrase = tokensOf(q).join(' ');
  const matches = (p: ProductSearchProjection): boolean => keep(p) && searchScore(p, tokens, phrase) > 0;
  const cursor = decodeSearchCursor(query.cursor);

  if (cursor?.m === 'u') {
    // Past the ranked window: continue the same token's slice in name order.
    const seen = new Set<string>();
    const got = await scanSlice<ProductSearchProjection>(tenantId, orgId, 'w', { segments: [cursor.t], openLast: true, cursor: cursor.c, limit, budget: limit * SCAN_BUDGET_FACTOR },
      readSearchProjection, (p, id) => !seen.has(id) && matches(p) && (seen.add(id), true));
    return {
      products: await hydrate(tenantId, orgId, got.ids, keep),
      ...(got.cursor ? { nextCursor: encodeSearchCursor({ m: 'u', t: cursor.t, c: got.cursor }) } : {}),
      ranked: { window: SEARCH_WINDOW, past: true },
    };
  }

  // The rarest token, by a bounded read of each slice.
  let rarest = tokens[0]!;
  let rarestSize = Number.POSITIVE_INFINITY;
  for (const tok of tokens) {
    const probe = await listIndexPage(tenantId, COMMERCE_PRODUCT_TYPE, 'w', orgId, { segments: [tok], openLast: true, limit: SEARCH_WINDOW + 1 });
    const size = probe.cursor ? SEARCH_WINDOW + 1 : probe.rows.length;
    if (size < rarestSize) { rarest = tok; rarestSize = size; }
    if (size === 0) return { products: [], ranked: { window: SEARCH_WINDOW, past: false } };
  }
  // The ranked window: the first SEARCH_WINDOW matches of the rarest slice.
  const seen = new Set<string>();
  const window = await scanSlice<ProductSearchProjection>(tenantId, orgId, 'w', { segments: [rarest], openLast: true, limit: SEARCH_WINDOW, budget: SEARCH_WINDOW * SCAN_BUDGET_FACTOR },
    readSearchProjection, (p, id) => !seen.has(id) && matches(p) && (seen.add(id), true));
  const ranked = window.rows
    .map((r) => ({ id: r.id, score: searchScore(r.p, tokens, phrase), name: r.p.name }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const offset = cursor?.m === 'r' ? cursor.o : 0;
  const slice = ranked.slice(offset, offset + limit);
  const next = offset + limit < ranked.length
    ? encodeSearchCursor({ m: 'r', o: offset + limit })
    : window.cursor ? encodeSearchCursor({ m: 'u', t: rarest, c: window.cursor }) : undefined;
  return {
    products: await hydrate(tenantId, orgId, slice.map((r) => r.id), keep),
    ...(next ? { nextCursor: next } : {}),
    ranked: { window: SEARCH_WINDOW, past: false },
  };
}

/** ADR 1110 D1 — commerce's own hourly index step: queue a background build for each
 *  product tenant whose index was never built. The generic upkeep (intent repair, queued
 *  builds, the hourly drift check of every indexed type) is the entities sweep's
 *  (`host/contentKernel/systemIndexSweep.ts`, ADR 1155 P3a); commerce no longer runs its
 *  own copy of it. Run by `catalogIndexSweep.ts`. */
const catalogIndexDay = new DurableCollection<{ k: string; day: number }>('commerce:catalog-index-day', (r) => r.k);
declareCollection('commerce:catalog-index-day', { // ADR 1169 P2
  owner: 'commerce', description: 'A single host-wide marker holding the last hour the unbuilt catalog index sweep ran', tenantKey: 'host-global', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'one row, overwritten each hour' },
});
export async function queueUnbuiltCatalogIndexes(now = Date.now()): Promise<{ queued: number }> {
  const hour = Math.floor(now / 3_600_000);
  const cur = await catalogIndexDay.get('day');
  if (cur && cur.day >= hour) return { queued: 0 };
  if (!(await catalogIndexDay.compareAndSwap(cur, { k: 'day', day: hour }))) return { queued: 0 };
  let queued = 0;
  for (const tenantId of await listSystemTypeTenants(COMMERCE_PRODUCT_TYPE)) {
    await queueSystemIndexBuild(tenantId, COMMERCE_PRODUCT_TYPE);
    queued += 1;
  }
  return { queued };
}

/** ADR 1104 gauge — read-only: tenants whose catalog index drifted from the kernel, and
 *  the write intents still waiting. Both should read 0. */
export async function catalogIndexGauge(): Promise<Record<string, number>> {
  let tenants = 0;
  let driftTenants = 0;
  for (const tenantId of await listSystemTypeTenants(COMMERCE_PRODUCT_TYPE)) {
    tenants += 1;
    if ((await countSystemEntities(tenantId, COMMERCE_PRODUCT_TYPE)) !== (await indexedTenantCount(tenantId, COMMERCE_PRODUCT_TYPE))) driftTenants += 1;
  }
  return { tenants, driftTenants, pendingIntents: await pendingIntentCount(), queuedBuilds: await queuedBuildCount() };
}

/** The most low-stock products the summary lists. */
const LOW_STOCK_LIMIT = 200;

/** ADR 1110 P2 — physical products under their low-stock threshold, read from the `low`
 *  index slice (which holds every product at or under it, a superset) and decided on the
 *  full row, so the exact rule (`inventory < lowStockThreshold`) is unchanged. */
async function lowStockProducts(tenantId: string, orgId: string): Promise<CommerceSummary['lowStock']> {
  const out: CommerceSummary['lowStock'] = [];
  const isLow = (p: Product): boolean => p.type === 'physical' && p.inventory !== undefined && p.lowStockThreshold !== undefined && p.inventory < p.lowStockThreshold;
  if (!(await ensureCatalogIndex(tenantId))) {
    for await (const p of scanOrgProducts(tenantId, orgId)) {
      if (isLow(p) && p.inventory !== undefined && p.lowStockThreshold !== undefined) out.push({ productId: p.productId, name: p.name, inventory: p.inventory, lowStockThreshold: p.lowStockThreshold });
      if (out.length >= LOW_STOCK_LIMIT) break;
    }
    return out;
  }
  let cursor: string | undefined;
  do {
    const page = await listIndexPage(tenantId, COMMERCE_PRODUCT_TYPE, 'low', orgId, { ...(cursor ? { cursor } : {}), limit: 200 });
    for (const p of await getProducts(tenantId, orgId, page.rows.map((r) => r.id))) {
      if (p.type === 'physical' && p.inventory !== undefined && p.lowStockThreshold !== undefined && p.inventory < p.lowStockThreshold) {
        out.push({ productId: p.productId, name: p.name, inventory: p.inventory, lowStockThreshold: p.lowStockThreshold });
      }
    }
    cursor = page.cursor;
  } while (cursor && out.length < LOW_STOCK_LIMIT);
  return out.slice(0, LOW_STOCK_LIMIT);
}

/** ADR 1110 P3 — the org's products that `keep` accepts, read through `iterateCatalog`
 *  (one page in memory at a time; the result holds only what was kept). For seeders and
 *  jobs that select a small subset, e.g. by `createdBy`. */
export async function collectCatalog(tenantId: string, orgId: string, keep: (p: Product) => boolean): Promise<Product[]> {
  const out: Product[] = [];
  for await (const p of iterateCatalog(tenantId, orgId)) if (keep(p)) out.push(p);
  return out;
}

/** ADR 1110 — the org's catalog size, from the maintained counter (one point read). */
export async function catalogSize(tenantId: string, orgId: string): Promise<number> {
  if (!(await ensureCatalogIndex(tenantId))) { let n = 0; for await (const _p of scanOrgProducts(tenantId, orgId)) n += 1; return n; }
  return indexedCount(tenantId, COMMERCE_PRODUCT_TYPE, orgId);
}

/** ADR 1110 D4 — every product of the org, in name order, one page of `batch` at a time.
 *  The ONE whole-catalog read: export, the catalog feed and index builds use it. */
export async function* iterateCatalog(tenantId: string, orgId: string, batch = 500): AsyncGenerator<Product> {
  if (!(await ensureCatalogIndex(tenantId))) { yield* scanOrgProducts(tenantId, orgId); return; }
  let cursor: string | undefined;
  for (;;) {
    const page = await listIndexPage(tenantId, COMMERCE_PRODUCT_TYPE, 'n', orgId, { ...(cursor ? { cursor } : {}), limit: batch });
    for (const p of await getProducts(tenantId, orgId, page.rows.map((r) => r.id))) yield p;
    if (!page.cursor) return;
    cursor = page.cursor;
  }
}

/** ADR 0455 — a TENANT-scoped product read (no org arg). A challenge↔product link
 *  is tenant-scoped and does not carry the org, so surfacing a linked challenge's
 *  price needs to resolve the product (which carries its OWN `orgId`) by tenant+id.
 *  Tenant-isolated — returns null cross-tenant; the caller is already tenant-scoped.
 *
 *  ⚠ Deliberately drops the org check `getProduct` has, so it returns the FULL
 *  `Product` (incl. `cost`/`inventory`/`downloadAssetTokens`/`customFields`) for
 *  ANY org in the tenant. Callers MUST project only storefront-public fields
 *  (`productForChallenge` returns just id/org/price/currency/active). Do NOT return
 *  this object to a client as-is — that would leak another org's product internals
 *  within the tenant. Prefer `getProduct` (org-guarded) whenever the org is known. */
export async function getProductInTenant(tenantId: string, productId: string): Promise<Product | null> {
  const p = await products.get(tenantId, productId);
  return p && p.tenantId === tenantId ? p : null;
}
export async function createProduct(input: { tenantId: string; orgId: string; createdBy: string; type: unknown; name: unknown; description?: unknown; price?: unknown; cost?: unknown; kind?: unknown; components?: unknown; subscription?: unknown; currency?: unknown; imageAssetTokens?: unknown; downloadAssetTokens?: unknown; inventory?: unknown; lowStockThreshold?: unknown; variants?: unknown; categories?: unknown; tags?: unknown; attributes?: unknown; weightGrams?: unknown; dims?: unknown; customFields?: unknown; unlisted?: unknown }): Promise<Product> {
  await assertProductCap(input.tenantId, input.orgId);
  const ts = nowIso();
  const type: ProductType = (PRODUCT_TYPES as readonly string[]).includes(String(input.type)) ? (input.type as ProductType) : 'physical';
  const cleanedAttrs = cleanAttributes(input.attributes);
  const parcel = cleanParcel(input.weightGrams, input.dims);
  // ADR 0257 — validate typed custom fields against the org's ProductFieldDefs (throws on
  // an unknown key / type mismatch / missing required field).
  const customFields = await validateProductCustomFields(input.tenantId, input.orgId, input.customFields, true);
  const unlisted = cleanUnlisted(input.unlisted);
  const p: Product = {
    productId: `prod:${randomUUID()}`, tenantId: input.tenantId, orgId: input.orgId,
    type, name: cleanContent(input.name, MAX.name, 'name', 'Untitled product'),
    ...(optionalCleanContent(input.description, MAX.desc, 'description') ? { description: optionalCleanContent(input.description, MAX.desc, 'description') } : {}),
    price: quantizeMoney(nonNeg(input.price) ?? 0, currencyOf(input.currency)), currency: currencyOf(input.currency), // ADR 0875 D7
    ...(nonNeg(input.cost) !== undefined ? { cost: nonNeg(input.cost) } : {}),
    imageAssetTokens: cleanTokens(input.imageAssetTokens),
    downloadAssetTokens: type === 'digital' ? cleanTokens(input.downloadAssetTokens) : [],
    ...(type === 'physical' && nonNeg(input.inventory) !== undefined ? { inventory: nonNeg(input.inventory) } : {}),
    ...(nonNeg(input.lowStockThreshold) !== undefined ? { lowStockThreshold: nonNeg(input.lowStockThreshold) } : {}),
    variants: cleanVariants(input.variants),
    ...(input.kind === 'bundle' ? { kind: 'bundle' as const, components: cleanComponents(input.components) } : {}),
    ...(cleanSubscription(input.subscription) ? { subscription: cleanSubscription(input.subscription)! } : {}),
    categories: cleanFacets(input.categories), tags: cleanFacets(input.tags),
    ...(cleanedAttrs ? { attributes: cleanedAttrs } : {}),
    ...(parcel.weightGrams !== undefined ? { weightGrams: parcel.weightGrams } : {}),
    ...(parcel.dims ? { dims: parcel.dims } : {}),
    ...(customFields ? { customFields } : {}),
    active: true,
    ...(unlisted ? { unlisted: true as const } : {}),
    createdBy: input.createdBy, createdAt: ts, updatedAt: ts,
  };
  p.priceHistory = nextPriceHistory(null, p, ts); // ADR-1329 D3
  await products.put(p);
  recordCommerceAction('product.created', p, input.createdBy, { productId: p.productId, name: p.name, type: p.type });
  schedulePublicAssetResync('commerce-product', p.tenantId, p.productId); // ADR 1122 P1b
  return p;
}
export interface ProductPatch { name?: string; description?: string | null; price?: number; cost?: number | null; kind?: unknown; components?: unknown; subscription?: unknown; currency?: string; imageAssetTokens?: unknown; downloadAssetTokens?: unknown; inventory?: number | null; lowStockThreshold?: number | null; variants?: unknown; categories?: unknown; tags?: unknown; attributes?: unknown; weightGrams?: number | null; dims?: unknown; customFields?: unknown; active?: boolean; unlisted?: unknown }
export async function updateProduct(tenantId: string, orgId: string, productId: string, patch: ProductPatch, opts: { actor?: string } = {}): Promise<Product | null> {
  const p = await getProduct(tenantId, orgId, productId);
  if (!p) return null;
  const next: Product = { ...p, updatedAt: nowIso() };
  if (patch.name !== undefined) next.name = cleanContent(patch.name, MAX.name, 'name', p.name);
  if (patch.description !== undefined) { if (patch.description === null) delete next.description; else next.description = optionalCleanContent(patch.description, MAX.desc, 'description'); }
  if (nonNeg(patch.price) !== undefined) next.price = quantizeMoney(nonNeg(patch.price)!, patch.currency !== undefined ? currencyOf(patch.currency) : next.currency); // ADR 0875 D7
  if (patch.cost !== undefined) { if (patch.cost === null) delete next.cost; else if (nonNeg(patch.cost) !== undefined) next.cost = nonNeg(patch.cost); }
  if (patch.kind !== undefined) { if (patch.kind === 'bundle') { next.kind = 'bundle'; next.components = cleanComponents(patch.components ?? p.components); } else { delete next.kind; delete next.components; } }
  else if (patch.components !== undefined && next.kind === 'bundle') next.components = cleanComponents(patch.components);
  if (patch.subscription !== undefined) { const s = cleanSubscription(patch.subscription); if (s) next.subscription = s; else delete next.subscription; }
  if (patch.currency !== undefined) next.currency = currencyOf(patch.currency);
  if (patch.imageAssetTokens !== undefined) next.imageAssetTokens = cleanTokens(patch.imageAssetTokens);
  if (patch.downloadAssetTokens !== undefined && next.type === 'digital') next.downloadAssetTokens = cleanTokens(patch.downloadAssetTokens);
  // R2 CM-P2-M7 — an inventory EDIT is a stock movement. This blind put wrote the new
  // count with no ledger row and no CAS, so `/products/:id/movements` — the route whose
  // docblock calls it "the auditable inventory ledger" — showed only reserves and
  // releases: correcting 12→40 after a delivery made 28 units appear from nowhere, and
  // the non-CAS write could clobber a concurrent reservation decrement (oversell).
  // `manual-adjust` was a declared `StockMovementReason` that nothing in the tree emitted.
  let manualInventoryTarget: number | undefined;
  if (patch.inventory !== undefined) {
    if (patch.inventory === null) delete next.inventory;
    else if (nonNeg(patch.inventory) !== undefined) {
      if (p.type === 'physical' && p.inventory !== undefined) manualInventoryTarget = nonNeg(patch.inventory)!; // ledgered below
      else next.inventory = nonNeg(patch.inventory);
    }
  }
  if (patch.lowStockThreshold !== undefined) { if (patch.lowStockThreshold === null) delete next.lowStockThreshold; else if (nonNeg(patch.lowStockThreshold) !== undefined) next.lowStockThreshold = nonNeg(patch.lowStockThreshold); }
  if (patch.variants !== undefined) next.variants = cleanVariants(patch.variants);
  if (patch.categories !== undefined) next.categories = cleanFacets(patch.categories);
  if (patch.tags !== undefined) next.tags = cleanFacets(patch.tags);
  if (patch.attributes !== undefined) { const a = cleanAttributes(patch.attributes); if (a) next.attributes = a; else delete next.attributes; }
  if (patch.weightGrams !== undefined || patch.dims !== undefined) {
    const parcel = cleanParcel(patch.weightGrams === null ? undefined : patch.weightGrams ?? next.weightGrams, patch.dims ?? next.dims);
    if (parcel.weightGrams !== undefined) next.weightGrams = parcel.weightGrams; else delete next.weightGrams;
    if (parcel.dims) next.dims = parcel.dims; else delete next.dims;
  }
  if (patch.customFields !== undefined) {
    // ADR 0257 — a patch REPLACES the typed custom fields (validated, requireAll=false so a
    // partial update needn't resend every required field). Empty/none ⇒ clear them.
    const cf = await validateProductCustomFields(tenantId, orgId, patch.customFields, false);
    if (cf) next.customFields = cf; else delete next.customFields;
  }
  if (typeof patch.active === 'boolean') next.active = patch.active;
  if (patch.unlisted !== undefined) { if (cleanUnlisted(patch.unlisted)) next.unlisted = true; else delete next.unlisted; }
  // R2 CM-P2-M7 (review B-1) — the metadata write must NEVER carry a stock count. `next`
  // is spread from the row we read, so a plain `put` blind-writes that stale `inventory`
  // over anything a concurrent reserve landed in the read→write window — which oversells
  // the reserved units and leaves the movement ledger unable to reconstruct the count.
  // (My first cut did exactly that and its own comment claimed the opposite; the
  // single-threaded test could not see it.) So: CAS the metadata onto the FRESHEST row,
  // carrying that row's inventory, and let the ledgered CAS below own the count entirely.
  const clearsInventory = patch.inventory === null;
  let saved: Product | null = null;
  for (let attempt = 0; attempt < 8 && !saved; attempt++) {
    const cur = await getProduct(tenantId, orgId, productId);
    if (!cur) return null; // deleted under us
    const merged: Product = { ...next, updatedAt: nowIso() };
    if (clearsInventory) delete merged.inventory;
    else if (cur.inventory !== undefined) merged.inventory = cur.inventory;
    else delete merged.inventory;
    merged.priceHistory = nextPriceHistory(cur, merged, merged.updatedAt); // ADR-1329 D3 — from the row this replaces, not the stale read
    if (await products.cas(cur, merged)) saved = merged;
  }
  if (!saved) throw new OpenwopError('internal_error', 'Product update contention — please retry.', 503, { productId });
  // The inventory leg rides the SAME CAS + ledger every other stock change uses, so the
  // count and its movement row cannot disagree. The delta is relative to the count the
  // operator was LOOKING at: correcting "12 → 40" after a delivery means 40 physical
  // units, of which any concurrently reserved ones are still spoken for.
  if (manualInventoryTarget !== undefined) {
    const delta = manualInventoryTarget - (p.inventory ?? 0);
    if (delta !== 0) {
      const outcome = await casAdjustProductInventory(tenantId, orgId, productId, delta, 'manual-adjust', opts.actor ?? 'system');
      if (outcome === 'insufficient') throw new OpenwopError('validation_error', `Setting inventory to ${manualInventoryTarget} would take more stock than exists (a concurrent order reserved some) — reload and try again.`, 409, { productId });
    }
  }
  recordCommerceAction('product.updated', saved, opts.actor ?? 'system', { productId: saved.productId, fields: Object.keys(patch) });
  schedulePublicAssetResync('commerce-product', tenantId, productId); // ADR 1122 P1b — images or listing may have changed
  return manualInventoryTarget !== undefined ? await getProduct(tenantId, orgId, productId) : saved;
}
export async function deleteProduct(tenantId: string, orgId: string, productId: string, opts: { actor?: string } = {}): Promise<boolean> {
  const p = await getProduct(tenantId, orgId, productId);
  if (!p) return false;
  await products.delete(tenantId, productId);
  // Fan out soft-reference cleanup via the dependency-safe seam so a deleted product
  // can't orphan live references (subscriptions cancel their active subs; future
  // registrants invalidate derived indexes). `cleanupHandlers` on the audit row makes
  // the fan-out observable.
  const cleanupHandlers = await fireProductDeleted({ tenantId, orgId, productId });
  recordCommerceAction('product.deleted', p, opts.actor ?? 'system', { productId: p.productId, name: p.name, cleanupHandlers });
  schedulePublicAssetResync('commerce-product', tenantId, productId); // ADR 1122 P1b — a deleted product shows nothing
  return true;
}

// ── Order ────────────────────────────────────────────────────────────────────
// `refunding` is a transient CAS-claim state (grade-code B3) between the paid/fulfilled
// terminal and `refunded` — it exists so a Stripe refund can't be double-issued.
export const ORDER_STATUSES = ['pending', 'paid', 'fulfilled', 'refunding', 'partially_refunded', 'refunded', 'canceled'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export const FULFILLMENT_STATUSES = ['pending', 'processing', 'shipped', 'delivered'] as const;
export type FulfillmentStatus = (typeof FULFILLMENT_STATUSES)[number];

/** MERCH-D (ADR 0276) — one line of a bundle's recipe. */
export interface BundleComponent { productId: string; variantId?: string; quantity: number }
/** MERCH-E (ADR 0279) — subscribe-and-save cadence. */
export const SUBSCRIPTION_INTERVALS = ['weekly', 'monthly', 'quarterly', 'yearly'] as const;
export type SubscriptionInterval = (typeof SUBSCRIPTION_INTERVALS)[number];
export interface OrderItem { productId: string; name: string; unitPrice: number; quantity: number; /** ADR 0296 P1 — how the line entered the order: absent = the shopper's cart; 'bump' = a checkout order-bump accept; 'upsell' = a post-purchase one-click accept (P3). Provenance for funnel analytics + attach-rate reporting; no pricing effect. */ origin?: 'bump' | 'upsell'; /** Explainable pricing (C4): the winning source when not the list price — 'price-list:<id>' | 'variant'. */ priceSource?: string; /** MERCH-D — for a bundle line, the components decremented + their weight-allocated price (refund attribution + replay). */ bundleComponents?: { productId: string; quantity: number; allocatedPrice: number }[] }
export interface Order {
  orderId: string; tenantId: string; orgId: string;
  contactId?: string;                // customer = CRM Contact (ADR 0008), never a net-new Customer
  items: OrderItem[];
  subtotal: number; discount: number; total: number; currency: string;
  couponCode?: string;               // applied coupon (Phase 3)
  /** Issue 7217 — the project this order is for. Checked by the route; kept when the
   *  project is deleted (an order is a financial record). */
  projectId?: string;
  /** MERCH-B (ADR 0274) — the rule-based promotions that fired on this order, snapshot
   *  at create for replay/:fork determinism + refund/basket-margin attribution. The
   *  promoted total is already frozen in `discount`/`total`; this is the explainable
   *  provenance (never recomputed). Absent ⇒ no promotions fired (additive, no migration). */
  appliedPromotions?: AppliedPromotion[];
  affiliateCode?: string;            // attribution for commission accrual (deferred P5)
  /** ADR 0294 P3 (the revenue-join contract, wired by ADR 0296) — which funnel
   *  step produced this order. Additive provenance, snapshot at create; a later
   *  funnel/step deletion tolerates on read (never re-resolved). */
  funnelRef?: { funnelId: string; stepId: string };
  /** Which visit bought this (consented visitor key, campaign tags, referrer), kept so
   *  the paid conversion can be credited. Absent without analytics consent. */
  source?: OrderSource;
  /** ADR 0296 P3 — a one-click upsell child links its parent purchase (the
   *  transaction-graph edge). Children refund independently; a parent refund
   *  never cascades. */
  parentOrderId?: string;
  /** ADR 0296 P2 — the shopper EXPLICITLY consented (unticked-by-default
   *  checkbox) to save their payment method for one-click offers; the webhook
   *  captures the pm/customer ids on payment success. Internal marker. */
  pmSaveRequested?: true;
  status: OrderStatus; fulfillmentStatus: FulfillmentStatus;
  paymentIntentId?: string;          // externally-supplied (demo-mode); no capture fn
  /** ADR 0875 — when the pending→paid CAS landed (the one-click window runs from here; `updatedAt` moves on every later edit). */
  paidAt?: string;
  /** ADR 0877 M5 — the settlement lane this order was opened on (platform account,
   *  the tenant's Connect account, or demo). Read to decide what a later step on
   *  the SAME purchase may do (a one-click child must ride its parent's lane; an
   *  offline payment is accepted only on a demo-lane order). Never a money-routing
   *  input: refunds read the destination from the Stripe intent. Absent ⇒ a
   *  pre-0877 row (every live one of those was the platform lane). */
  settlement?: OrderSettlementStamp;
  refundId?: string;                 // D4 — the Stripe refund id, on the order (grade-code B3)
  /** R2 CM-P2-B3 — WHICH lane refunded. `'none'` = the state was flipped but NO money
   *  was returned (a demo/manual order, or a caller that resolved no Stripe key). This
   *  lived only in the audit row, so an agent-lane state-only refund and a real one were
   *  indistinguishable on every screen. Absent on pre-R2 rows ⇒ unknown, not 'stripe'. */
  refundProvider?: 'stripe' | 'none';
  /** DEF-7 (ADR 0238) — cumulative amount refunded so far, in MAJOR units. Absent ⇒ 0.
   *  A partial refund increments it; `status` flips to 'refunded' only when it reaches
   *  the full charge. A one-shot full `refundOrder` sets it to the charge total. */
  refundedAmount?: number;
  /** DEF-1 (ADR 0238) — tax + shipping, MAJOR units (same convention as subtotal/total).
   *  Absent ⇒ zero tax / flat-zero shipping, exactly the pre-0237 posture (byte-identical
   *  when no provider is configured). Populated best-effort at checkout from the tax/
   *  shipping connection-pack seam (`taxShipping.ts`); the Stripe charge and the paid-
   *  amount verification bill `orderChargeTotal` = total + taxTotal + shippingCost. */
  taxLines?: { name: string; amount: number }[];
  taxTotal?: number;
  shippingCost?: number;
  /** DEF-1 — optional shipping address (flat/manual by default; provider rate/tax packs
   *  are the RFC 0095 seam). Bounded free-text lines. */
  shippingAddress?: { name?: string; line1: string; line2?: string; city?: string; region?: string; postalCode?: string; country?: string };
  /** C5 — a PENDING order IS a stock reservation: its lines were CAS-decremented at
   *  create and are restored on cancel or when this deadline passes (the expiry
   *  sweep auto-cancels). Absent on pre-C5 orders (legacy decrement-at-paid). */
  reservationExpiresAt?: string;
  createdBy: string; createdAt: string; updatedAt: string;
}

// ── Coupon (net-new, Phase 3) ────────────────────────────────────────────────
export const COUPON_TYPES = ['percentage', 'fixed', 'free_shipping'] as const;
export type CouponType = (typeof COUPON_TYPES)[number];
export interface Coupon {
  couponId: string; tenantId: string; orgId: string; code: string; type: CouponType; value: number; active: boolean; createdAt: string;
  /** R2 CM-P2-M2 — the currency a `fixed` coupon's `value` is denominated in, captured
   *  at intake. There was NO currency field: a "10 off" coupon rendered as "$10.00" on a
   *  EUR store and deducted €10. Absent on pre-R2 rows — unknowable after the fact, which
   *  is why capture had to ship before anything that reads it. */
  currency?: string;
}
const coupons = new DurableCollection<Coupon>('commerce:coupon', (c) => c.couponId, undefined, (c) => c.tenantId);
declareCollection('commerce:coupon', { // ADR 1169 P2
  owner: 'commerce', description: 'A discount coupon of a merchant org: code, type, value, currency and active flag', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'kept until an operator deletes it' },
});

export async function listCoupons(tenantId: string, orgId: string): Promise<Coupon[]> {
  return (await coupons.listForTenantIndexed(tenantId)).filter((c) => c.orgId === orgId);
}
const requiredCouponCurrency = (raw: unknown): string => {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    throw new OpenwopError('validation_error', 'A fixed-amount coupon must state the `currency` its value is in.', 400, { field: 'currency', supported: CURRENCIES });
  }
  return currencyOf(raw);
};

export async function createCoupon(input: { tenantId: string; orgId: string; code: unknown; type: unknown; value: unknown; currency?: unknown; actor?: string }): Promise<Coupon> {
  const type: CouponType = (COUPON_TYPES as readonly string[]).includes(String(input.type)) ? (input.type as CouponType) : 'percentage';
  const c: Coupon = {
    couponId: `cpn:${randomUUID()}`, tenantId: input.tenantId, orgId: input.orgId,
    code: cleanStr(input.code, MAX.short).toUpperCase(), type, value: nonNeg(input.value) ?? 0, active: true, createdAt: nowIso(),
    // Only a `fixed` coupon is an amount; a percentage is currency-free by nature.
    // REQUIRED, not defaulted (review B-3): `currencyOf(undefined)` returns 'USD', so an
    // API/agent-created fixed coupon on a EUR store was born stamped USD and inert — and
    // no one can reconstruct afterwards what a stored "25 off" meant. The node pack
    // already tells the model this is required; now the code agrees.
    ...(type === 'fixed' ? { currency: requiredCouponCurrency(input.currency) } : {}),
  };
  if (!c.code) throw new OpenwopError('validation_error', 'A coupon `code` is required.', 400, {});
  // GEN-2e — code uniqueness (among ACTIVE coupons, matching how `couponByCode`
  // resolves): mirror `createAffiliate`'s 409 guard so a duplicate `code` can't be
  // minted and silently shadow the resolver. Active-only intentionally allows
  // re-creating a code after it's been deactivated.
  if (await couponByCode(input.tenantId, input.orgId, c.code)) {
    throw new OpenwopError('validation_error', 'That coupon code already exists.', 409, { code: c.code });
  }
  await coupons.put(c);
  recordCommerceAction('coupon.created', c, input.actor ?? 'system', { couponId: c.couponId, code: c.code, type: c.type, value: c.value });
  return c;
}
/**
 * COM-01 — switch a coupon off or back on. Off means the code stops resolving at
 * once (`couponByCode` reads only active coupons), so no new order can use it;
 * orders already placed keep the discount they were given. Nothing is deleted, so
 * past orders that carry the code still explain themselves.
 *
 * Switching ON is refused (409) while another active coupon holds the same code:
 * the resolver takes the first active match, so two would make one of them dead.
 * `null` when the coupon is not this org's.
 */
export async function setCouponActive(input: { tenantId: string; orgId: string; couponId: string; active: boolean; actor?: string }): Promise<Coupon | null> {
  const c = await coupons.get(input.couponId);
  if (!c || c.tenantId !== input.tenantId || c.orgId !== input.orgId) return null;
  if (c.active === input.active) return c;
  if (input.active) {
    const holder = await couponByCode(input.tenantId, input.orgId, c.code);
    if (holder && holder.couponId !== c.couponId) {
      throw new OpenwopError('validation_error', 'Another active coupon already uses that code. Switch it off first.', 409, { code: c.code, reason: 'code_in_use' });
    }
  }
  const next: Coupon = { ...c, active: input.active };
  await coupons.put(next);
  recordCommerceAction(input.active ? 'coupon.switched_on' : 'coupon.switched_off', next, input.actor ?? 'system', { couponId: next.couponId, code: next.code });
  return next;
}
/** Internal/seeder use (no route exposes coupon deletion) — tenant+org guarded. */
export async function deleteCoupon(tenantId: string, orgId: string, couponId: string): Promise<boolean> {
  const c = await coupons.get(couponId);
  if (!c || c.tenantId !== tenantId || c.orgId !== orgId) return false;
  await coupons.delete(couponId);
  return true;
}
async function couponByCode(tenantId: string, orgId: string, code: string): Promise<Coupon | null> {
  const up = code.trim().toUpperCase();
  return (await listCoupons(tenantId, orgId)).find((c) => c.active && c.code === up) ?? null;
}
/** Compute the discount a coupon applies to a subtotal (free_shipping discounts the
 *  SHIPPING line, not the subtotal — see `createOrderInner`). */
function couponDiscount(coupon: Coupon, subtotal: number, currency: string): number {
  if (coupon.type === 'percentage') return Math.min(subtotal, quantizeMoney(subtotal * (coupon.value / 100), currency));
  if (coupon.type === 'fixed') {
    // R2 CM-P2-M2 — a fixed coupon is an AMOUNT, so it only means anything in a stated
    // currency, and must never be deducted from another one. It is REFUSED rather than
    // silently zeroed (review B-3): returning 0 accepted the code, stamped it on the
    // order and changed no price — trading "applies the wrong money" for "applies nothing,
    // silently", which is the same family. Pre-R2 rows carry no currency and stay
    // first-come (the historical behaviour); nothing can reconstruct what they meant.
    if (coupon.currency && coupon.currency !== currency) {
      throw new OpenwopError('validation_error', `Coupon ${coupon.code} applies to ${coupon.currency} orders only (this order is in ${currency}).`, 400, { field: 'couponCode', couponCurrency: coupon.currency, orderCurrency: currency });
    }
    return Math.min(subtotal, coupon.value);
  }
  return 0;
}
const orderRows = new DurableCollection<Order>('commerce:order', (o) => o.orderId, undefined, (o) => o.tenantId);
declareCollection('commerce:order', { // ADR 1169 P2
  owner: 'commerce', description: 'A commerce order: CRM contact, line snapshots, totals, tax, shipping address, payment and fulfillment status, refunds and the creating user', tenantKey: 'indexed', pii: ['contactId', 'shippingAddress', 'createdBy', 'source'], erasure: 'eraser', eraser: 'eraseCommerce', retention: { kind: 'permanent', reason: 'a financial record kept for tax law and never deleted by a route; erasure and the guest-shipping retention pass anonymize the shipping address, but createdBy is not scrubbed' },
  // ADR 1222 D9 — a contact delete keeps the order (the `commerce-saved-pm` hook only clears pmSaveRequested).
  references: [{ field: 'contactId', target: 'crm:contact', onDelete: 'keep' }, { field: 'projectId', target: 'projects:project', onDelete: 'keep' }],
});

// ── ADR 1110 P5 — the declared order index (systemIndex over commerce's own store) ──
//  at   `<org>:<newestFirst>`          every order, newest first: the paged list
//  st   `<org>:<status>:<newestFirst>` one status, newest first: `?status=`
//  live `<org>`                        every order that is not canceled: the counted family
// No projection: the list hydrates by id and decides on the full row. Every write of an
// order goes through `orders` below, which wraps the store with the index's hooks.
const COMMERCE_ORDER_TYPE = 'commerce.order';
/** Newest first in byte order: 13 digits of (max − createdAt ms). */
const newestFirst = (iso: string): string => String(9_999_999_999_999 - (Date.parse(iso) || 0)).padStart(13, '0');
function isOrder(v: unknown): v is Order {
  return typeof v === 'object' && v !== null && typeof (v as { orderId?: unknown }).orderId === 'string'
    && typeof (v as { tenantId?: unknown }).tenantId === 'string' && typeof (v as { orgId?: unknown }).orgId === 'string';
}
registerStoreIndex<Order>(COMMERCE_ORDER_TYPE, {
  isRow: isOrder,
  idOf: (o) => o.orderId,
  tenantOf: (o) => o.tenantId,
  orgOf: (o) => o.orgId,
  countedFamily: 'live',
  markers: (o) => [
    { family: 'at', segments: [newestFirst(o.createdAt)], p: {} },
    { family: 'st', segments: [o.status, newestFirst(o.createdAt)], p: {} },
    ...(o.status !== 'canceled' ? [{ family: 'live', segments: [], p: {} }] : []),
  ],
  read: async (tenantId, id) => { const o = await orderRows.get(id); return o && o.tenantId === tenantId ? o : null; },
  scan: async function* (tenantId) { for (const o of await orderRows.listForTenantIndexed(tenantId)) yield o; },
  count: (tenantId) => orderRows.countForTenantIndexed(tenantId),
  everyRowFamily: 'at',
});
/** The order store with the index's hooks around every write (ADR 1110 P5): intent
 *  before, sync after, and an index failure never fails the order write. */
const orders = {
  get: (id: string) => orderRows.get(id),
  listForTenantIndexed: (tenantId: string) => orderRows.listForTenantIndexed(tenantId),
  /** Every order of every tenant: the guest-shipping retention sweep only (pre-existing). */
  list: () => orderRows.list(),
  async put(o: Order): Promise<void> {
    await beforeSystemWrite(COMMERCE_ORDER_TYPE, o.tenantId, o.orderId, o);
    await orderRows.put(o);
    await afterSystemWrite(COMMERCE_ORDER_TYPE, o.tenantId, o.orderId, o);
  },
  async compareAndSwap(expected: Order | null, next: Order): Promise<boolean> {
    await beforeSystemWrite(COMMERCE_ORDER_TYPE, next.tenantId, next.orderId, next);
    const ok = await orderRows.compareAndSwap(expected, next);
    await afterSystemWrite(COMMERCE_ORDER_TYPE, next.tenantId, next.orderId, ok ? next : await orderRows.get(next.orderId));
    return ok;
  },
  async delete(id: string): Promise<boolean> {
    const cur = await orderRows.get(id);
    if (cur) await beforeSystemWrite(COMMERCE_ORDER_TYPE, cur.tenantId, id, null);
    const gone = await orderRows.delete(id);
    if (cur) await afterSystemWrite(COMMERCE_ORDER_TYPE, cur.tenantId, id, null);
    return gone;
  },
  __clear: () => orderRows.__clear(),
};

/** Seeder use only: move an order's `createdAt` (the demo backdates its order history),
 *  through the indexed store so the newest-first keys follow. */
export async function __backdateOrderForSeed(tenantId: string, orderId: string, createdAt: string): Promise<void> {
  const o = await orderRows.get(orderId);
  if (!o || o.tenantId !== tenantId) return;
  await orders.put({ ...o, createdAt });
}

// DEF-7 (ADR 0238) — append-only refund ledger. One row per partial refund, keyed by
// the deterministic `commerce:refund:<tenant>:<org>:<order>:<refundKey>` id so a retry
// with the same refundKey is a no-op (the multi-refund idempotency anchor the terminal
// order CAS can't provide). Full refunds stay on the order (`refundId`/`refundedAmount`).
/**
 * ADR 0615 — the row carries an EXPLICIT state.
 *
 * It used to be implicit, and `provider:'none'` did double duty: "a manual/demo
 * order, no money to move" AND "claimed, but we have not finished yet". Those two
 * are indistinguishable on a stored row, which is why a process that died between
 * the provider call and the order fold was undetectable — and why the same-key
 * retry that should have repaired it was swallowed as "already applied" instead.
 *
 *  - `pending`  — claimed, effect not yet folded. Carries `leaseUntil`; once that
 *                 passes with the row still `pending`, the owner is gone and the
 *                 claim is reclaimable by the next same-key call.
 *  - `applied`  — the fold landed. Terminal, and the only state that may answer a
 *                 retry idempotently.
 *  - `manual_intervention_required` — the provider took the money and this host
 *                 could not record it. Terminal for the code: a human decides.
 *                 Named for the operational fact, and deliberately a state no
 *                 projection can map back to a cheerful "refunded".
 *
 * `state` is OPTIONAL for read-compatibility with rows written before this ADR.
 * A stateless legacy row is read as `applied` (see `refundClaimState`) — the
 * conservative choice: it preserves today's idempotent answer and never re-drives
 * a historical refund on the strength of an ambiguity we cannot resolve.
 */
export type RefundClaimState = 'pending' | 'applied' | 'manual_intervention_required';
export interface RefundLedgerEntry {
  refundLedgerId: string; tenantId: string; orgId: string; orderId: string;
  refundKey: string; amount: number; currency: string;
  provider: 'stripe' | 'none'; refundId?: string;
  state?: RefundClaimState; leaseUntil?: string;
  createdBy: string; createdAt: string;
}
/** How long a claim owner has to finish before the claim is reclaimable. Comfortably
 *  longer than a refund request can run (the Stripe call plus 8 CAS attempts), so a
 *  SLOW owner is never mistaken for a dead one. */
const REFUND_CLAIM_LEASE_MS = 120_000;
/** Legacy rows predate `state` and are read as `applied` — never as a reclaimable
 *  `pending`, which would re-drive a refund that most likely completed. */
function refundClaimState(r: RefundLedgerEntry): RefundClaimState { return r.state ?? 'applied'; }
function refundLeaseExpired(r: RefundLedgerEntry, now = Date.now()): boolean {
  return !r.leaseUntil || Date.parse(r.leaseUntil) <= now;
}
const refundLedger = new DurableCollection<RefundLedgerEntry>('commerce:refund', (r) => r.refundLedgerId, undefined, (r) => r.tenantId);
declareCollection('commerce:refund', { // ADR 1169 P2
  owner: 'commerce', description: 'A partial-refund ledger row: order, refund key, amount, provider, Stripe refund id, claim state and the acting user', tenantKey: 'indexed', pii: ['createdBy'], erasure: 'eraser', eraser: 'eraseCommerce', retention: { kind: 'permanent', reason: 'a money record; deleted only when a refund claim moved no money' },
});

// DEF-5 (ADR 0239) — outstanding-reservation due-index. Holds ONE small row per LIVE
// pending reservation (not per historical order), so the expiry sweep scans only orders
// that can actually expire instead of `orders.list()` (the full, unbounded, cross-tenant
// order history). Written at createOrder; deleted when the order leaves 'pending' (pay /
// cancel / expire) and pruned if the sweep finds a row whose order already moved on.
interface ReservationDue { orderId: string; tenantId: string; orgId: string; dueAt: string }
const reservationDue = new DurableCollection<ReservationDue>('commerce:reservation-due', (r) => r.orderId, undefined, (r) => r.tenantId);
declareCollection('commerce:reservation-due', { // ADR 1169 P2
  owner: 'commerce', description: 'The due-index row for one live pending stock reservation: order id, org and expiry time', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'one row per live reservation, deleted when the order leaves pending or the sweep finds it stale' },
});
async function clearReservationDue(orderId: string): Promise<void> {
  await reservationDue.delete(orderId).catch(() => undefined); // best-effort — a missing row is fine
}

/** Every refund recorded against an order (partial-refund ledger), newest first. */
export async function listOrderRefunds(tenantId: string, orgId: string, orderId: string): Promise<RefundLedgerEntry[]> {
  return (await refundLedger.listForTenantIndexed(tenantId))
    .filter((r) => r.orgId === orgId && r.orderId === orderId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Tenants whose order index this process has seen built. */
const orderIndexReady = new Set<string>();
/** Is the tenant's order index usable? False while it builds in the background; the
 *  readers then fall back to the whole-order read they used before ADR 1110 P5. */
async function ensureOrderIndex(tenantId: string): Promise<boolean> {
  if (orderIndexReady.has(tenantId)) return true;
  if ((await ensureSystemIndexBuilt(tenantId, COMMERCE_ORDER_TYPE)) !== 'built') return false;
  orderIndexReady.add(tenantId);
  return true;
}
/** Test-only. */
export function __forgetOrderIndexReady(): void { orderIndexReady.clear(); }

/** ADR 1110 P5 — the live-order cap from the maintained counter, recounted at the cap. */
async function assertOrderCap(tenantId: string, orgId: string): Promise<void> {
  if (!(await ensureOrderIndex(tenantId))) {
    assertCap((await listOrders(tenantId, orgId)).filter((o) => o.status !== 'canceled').length, 'orders');
    return;
  }
  let n = await indexedCount(tenantId, COMMERCE_ORDER_TYPE, orgId);
  if (n >= MAX.perOrg) n = await indexedCount(tenantId, COMMERCE_ORDER_TYPE, orgId, { exact: true });
  assertCap(n, 'orders');
}

/** Several orders by id, org-guarded, in the order asked (16 point reads at a time). */
export async function getOrders(tenantId: string, orgId: string, orderIds: readonly string[]): Promise<Order[]> {
  const out: (Order | null)[] = new Array(orderIds.length).fill(null);
  for (let i = 0; i < orderIds.length; i += 16) {
    const got = await Promise.all(orderIds.slice(i, i + 16).map((id) => orderRows.get(id)));
    got.forEach((o, j) => { if (o && o.tenantId === tenantId && o.orgId === orgId) out[i + j] = o; });
  }
  return out.filter((o): o is Order => o !== null);
}

export interface OrderPage { orders: Order[]; nextCursor?: string }

/** ADR 1110 P5 — one page of the org's orders, newest first, optionally of one status. */
export async function listOrdersPage(tenantId: string, orgId: string, query: { status?: OrderStatus | undefined; limit?: number; cursor?: string | undefined } = {}): Promise<OrderPage> {
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), MAX_PAGE);
  if (!(await ensureOrderIndex(tenantId))) {
    const all = await listOrders(tenantId, orgId, query.status);
    const from = query.cursor?.startsWith(CURSOR_FALLBACK) ? Number(query.cursor.slice(CURSOR_FALLBACK.length)) || 0 : 0;
    return { orders: all.slice(from, from + limit), ...(from + limit < all.length ? { nextCursor: `${CURSOR_FALLBACK}${from + limit}` } : {}) };
  }
  const page = await listIndexPage(tenantId, COMMERCE_ORDER_TYPE, query.status ? 'st' : 'at', orgId, {
    ...(query.status ? { segments: [query.status], openLast: false } : {}), ...(query.cursor ? { cursor: query.cursor } : {}), limit,
  });
  // Decided on the full row: a stale status marker cannot list an order under the wrong status.
  const rows = (await getOrders(tenantId, orgId, page.rows.map((r) => r.id))).filter((o) => !query.status || o.status === query.status);
  return { orders: rows, ...(page.cursor ? { nextCursor: page.cursor } : {}) };
}

/** ADR 1110 P5 — how many orders the org has in all (one indexed count). */
export async function orderCount(tenantId: string, orgId: string): Promise<number> {
  if (!(await ensureOrderIndex(tenantId))) return (await listOrders(tenantId, orgId)).length;
  return indexedFamilyCount(tenantId, COMMERCE_ORDER_TYPE, 'at', orgId);
}

/** ADR 1110 P5 — every order of the org, newest first, one page at a time. */
export async function* iterateOrders(tenantId: string, orgId: string, batch = 500): AsyncGenerator<Order> {
  let cursor: string | undefined;
  for (;;) {
    const page = await listOrdersPage(tenantId, orgId, { limit: Math.min(batch, MAX_PAGE), ...(cursor ? { cursor } : {}) });
    for (const o of page.orders) yield o;
    if (!page.nextCursor) return;
    cursor = page.nextCursor;
  }
}

/** The org's orders, whole. ADR 1110 P5 residue: the aggregate readers (promotion usage,
 *  funnel stats, strategy metrics, CRM lead signals, recommendation affinity, child
 *  orders) still call it; orders grow with sales, not with the catalog. Request paths use
 *  `listOrdersPage`. */
export async function listOrders(tenantId: string, orgId: string, status?: OrderStatus): Promise<Order[]> {
  return (await orders.listForTenantIndexed(tenantId)).filter((o) => o.orgId === orgId && (!status || o.status === status)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
/**
 * KTFULL-B13 — every order in a tenant, across orgs, for a given status.
 * Fulfilment observers run BEST-EFFORT (`notifyObservers` swallows a throw so
 * the money truth never depends on an adapter), which means a transient
 * adapter failure would otherwise strand a paid order without its entitlement
 * forever. A reconciliation sweep needs to see the whole tenant, so this is
 * the org-agnostic read. It reuses the SAME bounded tenant index as
 * `listOrders` — no second store, no cross-tenant scan.
 */
export async function listTenantOrdersByStatus(tenantId: string, status: OrderStatus): Promise<Order[]> {
  return (await orders.listForTenantIndexed(tenantId)).filter((o) => o.status === status);
}

export async function getOrder(tenantId: string, orgId: string, orderId: string): Promise<Order | null> {
  const o = await orders.get(orderId);
  return o && o.tenantId === tenantId && o.orgId === orgId ? o : null;
}

/** Atomically transition an order's status (grade-code B4/B3) — a cross-instance
 *  guard against pay-vs-cancel / double-refund races. Applies `mutate` to the
 *  expected row and CAS-writes it; returns the new row, or null if a concurrent
 *  writer moved it (the caller re-reads / fails). `expect` is the exact row the
 *  caller already read (byte-match required). */
async function casOrder(expect: Order, mutate: (o: Order) => Order): Promise<Order | null> {
  const next = mutate(expect);
  return (await orders.compareAndSwap(expect, next)) ? next : null;
}

const ORDER_WRITE_ATTEMPTS = 8;
/** Change one order without losing a write that lands at the same time (the
 *  `tombstoneContact` shape): a CAS loop on a FRESH read, never a `put` of an earlier
 *  one. A `put` of a listed copy over a payment turned a paid order back to pending and
 *  dropped its payment intent. `change` sees the current row and returns null when there
 *  is nothing to do. Returns the stored row, or null when nothing was written. */
async function rewriteOrder(tenantId: string, orderId: string, change: (o: Order) => Order | null): Promise<Order | null> {
  for (let attempt = 0; attempt < ORDER_WRITE_ATTEMPTS; attempt += 1) {
    const cur = await orders.get(orderId);
    const next = cur && cur.tenantId === tenantId ? change(cur) : null;
    if (!cur || !next) return null;
    if (await orders.compareAndSwap(cur, next)) return next;
  }
  throw new OpenwopError('conflict', 'The order kept changing while it was being updated. Try again.', 409, { orderId });
}

/** DEF-1 (ADR 0238) — the ONE amount a customer is actually charged: goods-after-
 *  discount (`total`) plus tax plus shipping, MAJOR units. Byte-identical to `total`
 *  when no tax/shipping is set (the pre-0237 posture). This is the single source of
 *  truth routed through BOTH the Stripe checkout-session builder AND `markAsPaid`'s
 *  amount verification, so the order, the charge, and the paid check never diverge. */
export function orderChargeTotal(o: Pick<Order, 'total' | 'taxTotal' | 'shippingCost' | 'currency'>): number {
  return quantizeMoney(o.total + (o.taxTotal ?? 0) + (o.shippingCost ?? 0), o.currency);
}
/** The same charge in Stripe minor units (currency-aware). */
export function orderChargeMinor(o: Pick<Order, 'total' | 'taxTotal' | 'shippingCost' | 'currency'>): number {
  return toStripeMinorUnits(orderChargeTotal(o), o.currency);
}

/** Internal/seeder use (no route exposes order deletion — the lifecycle is the product
 *  surface). Tenant+org guarded. Callers that delete PAID demo orders must also remove
 *  the demo products (inventory is NOT restored here — deletion is not a refund). */
export async function deleteOrder(tenantId: string, orgId: string, orderId: string): Promise<boolean> {
  const o = await getOrder(tenantId, orgId, orderId);
  if (!o) return false;
  await orders.delete(orderId);
  // WF-SHARE-4 — cascade the public share links that referenced this order.
  // Dynamic import: sharing imports THIS module for its resolver, so a static
  // edge back would cycle (the crm/signService precedent). Best-effort — a
  // cascade failure must not fail the delete, and the link would 404 anyway;
  // what it must not do is leave a row that reports "in use externally".
  try {
    const { purgeLinksForResource } = await import('../sharing/sharingService.js');
    await purgeLinksForResource(tenantId, 'commerce_order', orderId);
  } catch { /* best-effort cascade — the link resolves 404 regardless */ }
  return true;
}

/** Create an order from a set of {productId, quantity} lines. Prices/names are
 *  SNAPSHOT from the product at create time (an order is immutable to later edits).
 *  `requireApprovalOverThreshold` marks the AGENT paths (workflow surface / UCP):
 *  when the tenant sets `commerce.orderApprovalThresholdMinor`, an at/over-threshold
 *  agent order parks a `commerce-spend` approval instead of creating (B3). Operator
 *  data-entry through the REST routes never sets it. */
/**
 * ADR 1025 D1 — the promotion budget holds taken while pricing this order are COMMITTED
 * (stamped with the orderId) once the order row exists, and RELEASED on every other exit:
 * the approval gate, a stock shortfall, a failed due-index or order write, any throw.
 * One wrapper instead of a release at each of those exits, so a new early return or
 * throw added to the body cannot strand a hold (it would only expire at the TTL).
 */
async function createOrderInner(input: Parameters<typeof createOrderCore>[0]): Promise<Order> {
  const holds: { ids: string[] } = { ids: [] };
  let order: Order;
  try {
    order = await createOrderCore(input, holds);
  } catch (err) {
    if (holds.ids.length) await releaseOrderPromotionHolds(input.tenantId, holds.ids);
    throw err;
  }
  if (holds.ids.length) await commitOrderPromotionHolds(input.tenantId, holds.ids, order.orderId);
  return order;
}

async function createOrderCore(input: { tenantId: string; orgId: string; createdBy: string; contactId?: string; /** Issue 7217 — checked by the route or copied from the quote. */ projectId?: string; /** ADR 0875 D1 — `false` on the PUBLIC lanes: the contact came from a typed email nobody verified, so it is LINKED (CRM, receipt) but never used to price, to unlock an exclusive assortment, or to target a promotion. Default `true` (every authenticated lane). */ buyerVerified?: boolean; /** ADR 0875 D7 — the public storefront sells only ACTIVE, LISTED products (ADR 1098; operator lanes may still order an archived or unlisted one, and a quote converts without it). */ activeOnly?: boolean; couponCode?: string; affiliateCode?: string; funnelRef?: { funnelId?: unknown; stepId?: unknown }; /** ROUTE-derived, consent already decided (`checkoutSourceOf`). */ source?: OrderSource; parentOrderId?: string; pmSaveRequested?: boolean; /** ADR 0877 M5 — ROUTE-derived from `resolveStorefrontSettlement`, never client input. */ settlement?: OrderSettlementStamp; lines: { productId: string; quantity: number; /** INTERNAL (quote conversion, C3): honor a negotiated snapshot price instead of resolving. Route callers never populate this. */ unitPriceOverride?: number; /** ADR 0296 — line provenance; ROUTE-derived (from the separate `bumps` array / the one-click path), never client-marked. */ origin?: 'bump' | 'upsell' }[]; requireApprovalOverThreshold?: boolean; shippingAddress?: { name?: unknown; line1?: unknown; line2?: unknown; city?: unknown; region?: unknown; postalCode?: unknown; country?: unknown } }, holds: { ids: string[] } = { ids: [] }): Promise<Order> {
  // ADR 0875 D7 — the cap counts LIVE orders. Counting canceled rows let ~5000
  // abandoned public checkouts disable a store for good.
  await assertOrderCap(input.tenantId, input.orgId); // ADR 1110 P5 — counted, never a list
  // ADR 0875 D1 — the identity pricing may trust (see `buyerVerified`).
  const pricingContactId = input.buyerVerified === false ? undefined : input.contactId;
  const items: OrderItem[] = [];
  let subtotal = 0;
  let currency = 'USD';
  // ADR 0250 — accumulate the cart parcel for carrier rate-shopping. We rate-shop ONLY when
  // EVERY physical line carries a weight (else the total is understated and a flat rate is
  // safer). Digital/service lines add no weight.
  let parcelWeightGrams = 0;
  let anyPhysical = false; let anyPhysicalUnweighed = false;
  // MERCH-D (ADR 0276) — the ACTUAL stock reservations. A simple line reserves itself;
  // a bundle line reserves its COMPONENTS (all-or-nothing in the CAS block below).
  const reservations: { productId: string; quantity: number; name: string }[] = [];
  for (const line of (input.lines ?? []).slice(0, MAX.items)) {
    // ADR 0875 D7 — a quantity is a whole number of units. `nonNeg` admitted 0.01,
    // which priced a whole digital product at a hundredth and fulfilled it in full;
    // a zero line used to be skipped silently.
    const qty = line?.quantity;
    if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1 || qty > MAX_LINE_QUANTITY) {
      throw new OpenwopError('validation_error', `Each line quantity must be a whole number from 1 to ${MAX_LINE_QUANTITY}.`, 400, { field: 'quantity', productId: line?.productId });
    }
    const product = await getProduct(input.tenantId, input.orgId, String(line.productId));
    if (!product) throw new OpenwopError('validation_error', `Product not found: ${line.productId}`, 400, { productId: line.productId });
    // ADR 1098 — the public lanes also refuse an unlisted (quote-only) product, with
    // the same not-found answer so a public caller learns nothing about it.
    if (input.activeOnly && !isPubliclyListed(product)) throw new OpenwopError('validation_error', `Product not found: ${line.productId}`, 400, { productId: line.productId });
    // Multi-currency polish: an order is single-currency — reject a mixed-currency cart
    // rather than silently coercing (there's no FX in Phase 1; that's an operator concern).
    if (items.length > 0 && product.currency !== currency) {
      throw new OpenwopError('validation_error', 'All items in an order must share one currency.', 400, { expected: currency, got: product.currency });
    }
    // D3 — account-native assortment: a buyer with an exclusive-assortment list may
    // only buy products that list carries (ONE resolver; anonymous buyers unaffected).
    if (pricingContactId) {
      const sellable = await resolveSellable(input.tenantId, input.orgId, product.productId, { contactId: pricingContactId });
      if (!sellable.sellable) {
        throw new OpenwopError('validation_error', `'${product.name}' is not in this account's assortment.`, 409, { code: 'not_sellable', productId: product.productId });
      }
    }
    // C4 — ONE resolver for every seller path: contract entry > variant > list price.
    // C3 — a quote conversion supplies the NEGOTIATED snapshot price instead.
    const override = typeof line.unitPriceOverride === 'number' && Number.isFinite(line.unitPriceOverride) && line.unitPriceOverride >= 0 ? line.unitPriceOverride : undefined;
    const resolved = override !== undefined
      ? { price: override, currency: product.currency, source: 'quote' }
      : await resolvePrice(input.tenantId, input.orgId, product, { buyer: { ...(pricingContactId ? { contactId: pricingContactId } : {}) } });
    const item: OrderItem = { productId: product.productId, name: product.name, unitPrice: resolved.price, quantity: qty, ...(resolved.source !== 'default' ? { priceSource: resolved.source } : {}), ...(line.origin === 'bump' || line.origin === 'upsell' ? { origin: line.origin } : {}) };
    if (product.kind === 'bundle' && product.components && product.components.length > 0) {
      // MERCH-D — a bundle line reserves its COMPONENTS (not itself), and its line total
      // allocates to those components by resolved-price weight (refund attribution + replay).
      const comps: { productId: string; quantity: number; price: number; name: string }[] = [];
      for (const c of product.components) {
        const cp = await getProduct(input.tenantId, input.orgId, c.productId);
        if (!cp) throw new OpenwopError('validation_error', `Bundle '${product.name}' references a missing component.`, 400, { productId: c.productId, code: 'bundle_component_missing' });
        if (cp.kind === 'bundle') throw new OpenwopError('validation_error', 'Nested bundles are not supported.', 400, { productId: c.productId, code: 'nested_bundle' });
        const cprice = (await resolvePrice(input.tenantId, input.orgId, cp, { buyer: { ...(pricingContactId ? { contactId: pricingContactId } : {}) } })).price;
        comps.push({ productId: cp.productId, quantity: c.quantity, price: cprice, name: cp.name });
      }
      const lineTotal = resolved.price * qty;
      const weightSum = comps.reduce((s, c) => s + c.price * c.quantity, 0) || 1;
      item.bundleComponents = comps.map((c) => ({ productId: c.productId, quantity: c.quantity * qty, allocatedPrice: quantizeMoney(lineTotal * (c.price * c.quantity / weightSum), currency) }));
      for (const c of comps) reservations.push({ productId: c.productId, quantity: c.quantity * qty, name: c.name });
    } else {
      reservations.push({ productId: product.productId, quantity: qty, name: product.name });
    }
    items.push(item);
    subtotal += resolved.price * qty;
    currency = product.currency;
    if (product.type === 'physical') {
      anyPhysical = true;
      if (typeof product.weightGrams === 'number' && product.weightGrams > 0) parcelWeightGrams += product.weightGrams * qty;
      else anyPhysicalUnweighed = true;
    }
  }
  if (items.length === 0) throw new OpenwopError('validation_error', 'An order needs at least one line with quantity > 0.', 400, {});
  // Coupon (Phase 3) — an invalid/inactive code is rejected (not silently ignored).
  let discount = 0;
  let couponCode: string | undefined;
  // R2 CM-P2-M1 — a `free_shipping` coupon validated, stamped the order and did NOTHING:
  // `couponDiscount` returned 0 "not modeled in Phase 1" while shipping IS modeled now,
  // and the Stripe session still billed the full shipping line. Both parties believed
  // shipping was waived.
  let freeShipping = false;
  if (input.couponCode && input.couponCode.trim()) {
    const coupon = await couponByCode(input.tenantId, input.orgId, input.couponCode);
    if (!coupon) throw new OpenwopError('validation_error', 'Invalid or inactive coupon code.', 400, { field: 'couponCode' });
    discount = couponDiscount(coupon, subtotal, currency);
    couponCode = coupon.code;
    freeShipping = coupon.type === 'free_shipping';
  }
  // MERCH-B (ADR 0274) — rule-based promotions AFTER resolvePrice + coupon (never a second
  // pricing path, ruling 2). The hook is a no-op when the promotions feature is absent/off,
  // so commerce stays byte-identical. The fired promotions are snapshot onto the order.
  let appliedPromotions: AppliedPromotion[] | undefined;
  try {
    const promo = await computeOrderPromotions({
      tenantId: input.tenantId, orgId: input.orgId, currency,
      subtotalAfterCoupon: Math.max(0, subtotal - discount),
      ...(pricingContactId ? { contactId: pricingContactId } : {}),
      items: items.map((i) => ({ productId: i.productId, unitPrice: i.unitPrice, quantity: i.quantity })),
    });
    if (promo.discount > 0) discount = Math.min(subtotal, quantizeMoney(discount + promo.discount, currency));
    if (promo.appliedPromotions.length > 0) appliedPromotions = promo.appliedPromotions;
    holds.ids = promo.holdIds ?? []; // ADR 1025 D1 — the wrapper commits or releases them
  } catch (e) { log.warn('promotion hook failed — no promo discount', { orderId: 'pending', error: e instanceof Error ? e.message : String(e) }); }
  const total = Math.max(0, quantizeMoney(subtotal - discount, currency));
  let consumeGateKey: string | undefined;
  if (input.requireApprovalOverThreshold) {
    // Deterministic content key (no orderId exists yet): identical retried proposals resume
    // the SAME approval (the ads adHash pattern). Includes the fired-promotion ids + the
    // promoted total (ADR 0274 ruling 5) so a changed promotion never resumes a stale
    // approval at a different real total.
    const gateKey = `commerce-order:${createHash('sha256').update(JSON.stringify([input.tenantId, input.orgId, items.map((i) => [i.productId, i.quantity]), couponCode ?? null, (appliedPromotions ?? []).map((p) => p.promotionId), total, input.contactId ?? null])).digest('hex')}`;
    await assertCommerceGate({
      tenantId: input.tenantId, orgId: input.orgId, kind: 'order', gateKey,
      totalMajor: total, currency,
      proposal: `Agent order: ${items.length} line${items.length === 1 ? '' : 's'} — ${total} ${currency}`,
    });
    consumeGateKey = gateKey;
  }
  const ts = nowIso();
  const orderId = `ord:${randomUUID()}`;
  // C5 — reserve-on-create: CAS-take stock for every tracked line NOW (closing the
  // pending→paid oversell window); a shortfall rolls back the lines already taken
  // and fails the create. The pending order carries the reservation deadline; the
  // expiry sweep auto-cancels (restoring stock) when it passes unpaid.
  const taken: { productId: string; quantity: number }[] = [];
  const rollbackTaken = async (): Promise<void> => {
    for (const t of taken) {
      await casAdjustProductInventory(input.tenantId, input.orgId, t.productId, t.quantity, 'release-cancel', input.createdBy, orderId).catch(() => undefined);
    }
  };
  try {
    // MERCH-D — reserve the EXPANDED list (bundle components, not the bundle itself),
    // all-or-nothing: a component shortfall rolls back every reservation already taken.
    for (const item of reservations) {
      // `casAdjustProductInventory` can THROW (503 after contention retries) as well as
      // return 'insufficient' — both paths must release the lines already taken, else
      // stock leaks with no order row (grade-code B5).
      const took = await casAdjustProductInventory(input.tenantId, input.orgId, item.productId, -item.quantity, 'reserve', input.createdBy, orderId);
      if (took === 'insufficient') {
        await rollbackTaken();
        throw new OpenwopError('validation_error', `Insufficient stock for ${item.name}.`, 409, { productId: item.productId, code: 'out_of_stock' });
      }
      if (took === 'ok') taken.push({ productId: item.productId, quantity: item.quantity });
    }
  } catch (err) {
    if (!(err instanceof OpenwopError && err.details?.code === 'out_of_stock')) await rollbackTaken();
    throw err;
  }
  const ship = input.shippingAddress && typeof input.shippingAddress.line1 === 'string' && input.shippingAddress.line1.trim()
    ? {
        line1: cleanStr(input.shippingAddress.line1, MAX.name),
        ...(optStr(input.shippingAddress.name, MAX.name) ? { name: optStr(input.shippingAddress.name, MAX.name)! } : {}),
        ...(optStr(input.shippingAddress.line2, MAX.name) ? { line2: optStr(input.shippingAddress.line2, MAX.name)! } : {}),
        ...(optStr(input.shippingAddress.city, MAX.short) ? { city: optStr(input.shippingAddress.city, MAX.short)! } : {}),
        ...(optStr(input.shippingAddress.region, MAX.short) ? { region: optStr(input.shippingAddress.region, MAX.short)! } : {}),
        ...(optStr(input.shippingAddress.postalCode, 20) ? { postalCode: optStr(input.shippingAddress.postalCode, 20)! } : {}),
        ...(optStr(input.shippingAddress.country, 60) ? { country: optStr(input.shippingAddress.country, 60)! } : {}),
      }
    : undefined;
  // DEF-1 (ADR 0238) — quote tax + shipping from the seam (provider pack if configured,
  // else flat/manual, else zero). Best-effort: NEVER blocks order creation. The result
  // folds into the order so `orderChargeTotal` (billed by the Stripe session AND verified
  // by markAsPaid) always equals goods + tax + shipping.
  let taxLines: { name: string; amount: number }[] = [];
  let taxTotal = 0;
  let shippingCost = 0;
  try {
    // Rate-shop only with a fully-weighed physical cart (ADR 0250); else pass no parcel ⇒
    // the seam uses the flat shipping rate.
    const parcel = anyPhysical && !anyPhysicalUnweighed && parcelWeightGrams > 0 ? { weightGrams: parcelWeightGrams } : undefined;
    const quote = await quoteTaxAndShipping({
      tenantId: input.tenantId, orgId: input.orgId, currency,
      subtotalAfterDiscount: total,
      ...(ship ? { address: ship } : {}),
      ...(parcel ? { parcel } : {}),
      ...(input.createdBy && !input.createdBy.startsWith('public:') && !input.createdBy.startsWith('system') ? { actingUserId: input.createdBy } : {}),
    });
    taxLines = quote.taxLines; taxTotal = quote.taxTotal; shippingCost = freeShipping ? 0 : quote.shippingCost;
  } catch (e) { log.warn('tax/shipping quote failed — charging goods only', { orderId, error: e instanceof Error ? e.message : String(e) }); }
  const order: Order = {
    orderId, tenantId: input.tenantId, orgId: input.orgId,
    ...(ship ? { shippingAddress: ship } : {}),
    ...(input.contactId ? { contactId: input.contactId } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    items, subtotal, discount, total, currency,
    ...(taxLines.length ? { taxLines } : {}),
    ...(taxTotal > 0 ? { taxTotal } : {}),
    ...(shippingCost > 0 ? { shippingCost } : {}),
    ...(couponCode ? { couponCode } : {}),
    ...(appliedPromotions?.length ? { appliedPromotions } : {}),
    ...(input.affiliateCode?.trim() ? { affiliateCode: input.affiliateCode.trim() } : {}),
    // ADR 0294 P3 — funnel provenance stamp (both ids or nothing; bounded).
    ...(typeof input.funnelRef?.funnelId === 'string' && input.funnelRef.funnelId.trim() && typeof input.funnelRef?.stepId === 'string' && input.funnelRef.stepId.trim()
      ? { funnelRef: { funnelId: input.funnelRef.funnelId.trim().slice(0, 100), stepId: input.funnelRef.stepId.trim().slice(0, 100) } } : {}),
    ...(input.source ? { source: input.source } : {}),
    // ADR 0296 — one-click child linkage + the consent-to-save marker.
    ...(typeof input.parentOrderId === 'string' && input.parentOrderId.trim() ? { parentOrderId: input.parentOrderId.trim().slice(0, 100) } : {}),
    ...(input.pmSaveRequested === true ? { pmSaveRequested: true as const } : {}),
    ...(input.settlement ? { settlement: input.settlement.kind === 'connect' && input.settlement.destinationAccountId ? { kind: 'connect' as const, destinationAccountId: input.settlement.destinationAccountId } : { kind: input.settlement.kind } } : {}),
    status: 'pending', fulfillmentStatus: 'pending',
    reservationExpiresAt: new Date(Date.now() + RESERVATION_TTL_MS).toISOString(),
    createdBy: input.createdBy, createdAt: ts, updatedAt: ts,
  };
  // DEF-5 — register the reservation in the due-index FIRST (before the order row), so an
  // order can NEVER be persisted without its sweep entry (a lost index write would else
  // leak the reservation forever — the sweep no longer scans all orders). If the index
  // write fails we fail the create and release the stock; if the order write then fails we
  // roll back BOTH. A due-row pointing at a never-persisted order is self-healing: the
  // sweep finds no order and prunes it.
  if (order.reservationExpiresAt) {
    try { await reservationDue.put({ orderId, tenantId: input.tenantId, orgId: input.orgId, dueAt: order.reservationExpiresAt }); }
    catch (err) { await rollbackTaken(); throw err; }
  }
  // Persist the order row; if THIS fails, the stock is already reserved with no order —
  // release it (grade-code B5) and drop the now-orphaned due-row.
  try { await orders.put(order); }
  catch (err) { await rollbackTaken(); await clearReservationDue(orderId); throw err; }
  // CONSUME a spent order-gate approval: unlike ads (whose dispatch ledger dedups the
  // side effect), every create makes a NEW order — one sign-off must authorize exactly
  // one order, so the next identical agent order re-parks a fresh approval.
  if (consumeGateKey) {
    await commerceApprovals.delete(consumeGateKey).catch((e) =>
      log.warn('commerce order-gate consume failed', { gateKey: consumeGateKey, error: e instanceof Error ? e.message : String(e) }));
  }
  recordCommerceAction('order.created', order, input.createdBy, { orderId: order.orderId, total: order.total, currency: order.currency, itemCount: order.items.length, status: order.status });
  return dropVisitTheParentLost(order);
}

/** A one-click child copies the visit of its parent order, which its caller read earlier.
 *  The parent is read again AFTER the child is stored: an erasure in between has cleared
 *  the parent, and then the visit comes off the child too. A re-read that fails also
 *  removes it. No charge has been attempted yet, so a removal that fails fails the order. */
async function dropVisitTheParentLost(order: Order): Promise<Order> {
  if (!order.source || !order.parentOrderId) return order;
  const visitorKey = order.source.visitorKey;
  const kept = await getOrder(order.tenantId, order.orgId, order.parentOrderId)
    .then((parent) => parent?.source?.visitorKey === visitorKey, () => false);
  if (kept) return order;
  const { source: _gone, ...rest } = order;
  return (await rewriteOrder(order.tenantId, order.orderId, (cur) => {
    if (!cur.source) return null;
    const { source: _visit, ...keep } = cur;
    return keep;
  })) ?? rest;
}

/**
 * GEN-2d — order creation with OPTIONAL client idempotency. Keyless behaves exactly
 * as before (a fresh order per call). With an `idempotencyKey`, a `commerce:order-idem`
 * claim is taken via insert-if-absent CAS BEFORE `createOrderInner` reserves any stock:
 *  - a completed claim → return the existing order (the retry/double-submit case);
 *  - a live `pending` claim → 409 `order_in_progress` (a concurrent create is mid-flight;
 *    the retry finds the order once it lands) — this is what prevents the double-reserve
 *    that Option-A (deterministic id, no claim) would have leaked;
 *  - a STALE pending claim (creator died mid-flight) → re-claimed;
 *  - any failure after claiming RELEASES the claim so a retry isn't wedged.
 */
export async function createOrder(
  input: Parameters<typeof createOrderInner>[0] & { idempotencyKey?: string },
): Promise<Order> {
  const { idempotencyKey } = input;
  if (!idempotencyKey) return createOrderInner(input);
  const key = `${input.tenantId}:${input.orgId}:${idempotencyKey}`;

  const resolveExisting = async (row: OrderIdemRow | null): Promise<Order | null> => {
    if (!row || row.tenantId !== input.tenantId || !row.orderId) return null;
    const o = await orders.get(row.orderId);
    return o && o.tenantId === input.tenantId ? o : null; // claim's order was deleted → allow a fresh create
  };

  const existing = await orderIdem.get(key).catch(() => null);
  const done = await resolveExisting(existing);
  if (done) return done;
  if (existing && existing.tenantId === input.tenantId && !existing.orderId
      && Date.now() - Date.parse(existing.at) < ORDER_IDEM_STALE_MS) {
    throw new OpenwopError('idempotency_key_conflict', 'An order for this request is already being created — please retry in a moment.', 409, { code: 'order_in_progress' });
  }

  // Atomically claim the slot. CAS against the row we just read: insert-if-absent when
  // none existed, or overwrite a stale/deleted-order claim. A concurrent claimer that
  // wins makes this CAS fail → re-read and return/409.
  const claim: OrderIdemRow = { key, tenantId: input.tenantId, orgId: input.orgId, at: nowIso() };
  if (!(await orderIdem.compareAndSwap(existing ?? null, claim))) {
    const now = await orderIdem.get(key).catch(() => null);
    const raced = await resolveExisting(now);
    if (raced) return raced;
    throw new OpenwopError('idempotency_key_conflict', 'An order for this request is already being created — please retry in a moment.', 409, { code: 'order_in_progress' });
  }

  try {
    const order = await createOrderInner(input);
    await orderIdem.put({ ...claim, orderId: order.orderId }).catch((e) =>
      log.warn('order-idem claim finalize failed', { key, orderId: order.orderId, error: e instanceof Error ? e.message : String(e) }));
    return order;
  } catch (err) {
    // Release the claim so a retry can proceed (never wedge a key on a failed create).
    await orderIdem.delete(key).catch(() => undefined);
    throw err;
  }
}

// ── Stock movements + CAS inventory (gap plan §5C C5) ────────────────────────
export type StockMovementReason = 'reserve' | 'release-cancel' | 'release-expired' | 'refund-restore' | 'legacy-paid-decrement' | 'manual-adjust';
export interface StockMovement {
  movementId: string; tenantId: string; orgId: string;
  productId: string; delta: number; inventoryAfter: number;
  reason: StockMovementReason; orderId?: string; actor: string; at: string;
}
const stockMovements = new DurableCollection<StockMovement>('commerce:stock-movement', (m) => m.movementId, undefined, (m) => m.tenantId);
declareCollection('commerce:stock-movement', { // ADR 1169 P2
  owner: 'commerce', description: 'One inventory movement on a product: delta, resulting stock, reason, order and acting user', tenantKey: 'indexed', pii: ['actor'], erasure: 'eraser', eraser: 'eraseCommerce', retention: { kind: 'permanent', reason: 'the stock audit trail; no delete path' },
});
// Census wave G — `actor` is the member who adjusted stock, or whose order moved it; scrubStockMovementActor re-attributes it.
declarePiiFields('commerce:stock-movement', ['actor'], { maskGloballyByFieldName: false });

export async function listStockMovements(tenantId: string, orgId: string, productId?: string): Promise<StockMovement[]> {
  return (await stockMovements.listForTenantIndexed(tenantId))
    .filter((m) => m.orgId === orgId && (!productId || m.productId === productId))
    .sort((a, b) => b.at.localeCompare(a.at));
}

async function recordMovement(p: Product, delta: number, inventoryAfter: number, reason: StockMovementReason, actor: string, orderId?: string): Promise<void> {
  try {
    await stockMovements.put({
      movementId: `mvt:${randomUUID()}`, tenantId: p.tenantId, orgId: p.orgId,
      productId: p.productId, delta, inventoryAfter, reason,
      ...(orderId ? { orderId } : {}), actor, at: nowIso(),
    });
  } catch (err) { log.warn('stock movement append failed', { productId: p.productId, reason, error: err instanceof Error ? err.message : String(err) }); }
}

/** CAS-adjust ONE product's inventory (cross-instance safe — the #1189 reserveSend
 *  posture): retries on contention; a decrement below zero reports 'insufficient'
 *  instead of clamping (the oversell guard). Untracked products are a no-op. */
async function casAdjustProductInventory(
  tenantId: string, orgId: string, productId: string, delta: number,
  reason: StockMovementReason, actor: string, orderId?: string,
): Promise<'ok' | 'insufficient' | 'untracked'> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const p = await getProduct(tenantId, orgId, productId);
    if (!p || p.type !== 'physical' || p.inventory === undefined) return 'untracked';
    const nextInventory = p.inventory + delta;
    if (nextInventory < 0) return 'insufficient';
    if (await products.cas(p, { ...p, inventory: nextInventory, updatedAt: nowIso() })) {
      await recordMovement(p, delta, nextInventory, reason, actor, orderId);
      if (delta < 0 && p.lowStockThreshold !== undefined && p.inventory >= p.lowStockThreshold && nextInventory < p.lowStockThreshold) {
        recordCommerceAction('inventory.low-stock', p, 'system', { productId: p.productId, productName: p.name, inventory: nextInventory, lowStockThreshold: p.lowStockThreshold });
      }
      return 'ok';
    }
  }
  throw new OpenwopError('internal_error', 'Inventory update contention — please retry.', 503, { productId });
}

/** Adjust inventory for every line of an order (sign = +restore / −take). Used by the
 *  restore paths and the legacy decrement-at-paid fallback. */
async function adjustInventory(order: Order, sign: 1 | -1, reason: StockMovementReason, actor = 'system'): Promise<void> {
  for (const item of order.items) {
    // MERCH-D (ADR 0276) — a bundle line adjusts its COMPONENTS (what was reserved at
    // create), never the bundle product itself; keeps paid/cancel/refund/expiry symmetric.
    if (item.bundleComponents && item.bundleComponents.length > 0) {
      for (const c of item.bundleComponents) {
        await casAdjustProductInventory(order.tenantId, order.orgId, c.productId, sign * c.quantity, reason, actor, order.orderId);
      }
    } else {
      await casAdjustProductInventory(order.tenantId, order.orgId, item.productId, sign * item.quantity, reason, actor, order.orderId);
    }
  }
}

/** Mark an order paid. LEAK-11: when the operator's Stripe key is configured,
 *  the supplied paymentIntentId is VERIFIED against Stripe — the intent must be
 *  `succeeded` and its amount/currency must match the order total exactly
 *  (minor-units aware; a currency mismatch always hard-fails). Keyless mode
 *  keeps the honest demo posture (recorded, unverified — surfaced to the caller
 *  via the route's `paymentVerification` field). Then pending→paid + inventory. */
/**
 * ADR 0420 P1 — order lifecycle observers (the fulfilment inversion seam):
 * adapters (kicktodo-commerce) register here; commerce never imports them.
 * Invoked BEST-EFFORT after the CAS transitions — the money truth never
 * depends on an observer; observers must be idempotent + repairable.
 */
type OrderObserver = (order: Order) => Promise<void>;
const orderPaidObservers: OrderObserver[] = [];
const orderRefundObservers: OrderObserver[] = [];
export function registerOrderPaidObserver(fn: OrderObserver): void { orderPaidObservers.push(fn); }
export function registerOrderRefundObserver(fn: OrderObserver): void { orderRefundObservers.push(fn); }
/** Test-only (ADR 1237 P2): snapshot both observer lists; the returned function puts
 *  them back exactly. A warm worker restores the worker-start snapshot before each
 *  file, so an observer an earlier file (or its boot) added never sees a later file's orders. */
export function __snapshotOrderObservers(): () => void {
  const paid = [...orderPaidObservers];
  const refund = [...orderRefundObservers];
  return () => { orderPaidObservers.splice(0, orderPaidObservers.length, ...paid); orderRefundObservers.splice(0, orderRefundObservers.length, ...refund); };
}
/** Test-only: how many observers each list holds. */
export function __orderObserverCounts(): { paid: number; refund: number } {
  return { paid: orderPaidObservers.length, refund: orderRefundObservers.length };
}
async function notifyObservers(list: OrderObserver[], order: Order, what: string): Promise<void> {
  for (const fn of list) {
    try { await fn(order); } catch (err) {
      log.warn('order_observer_failed', { what, orderId: order.orderId, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

/**
 * ADR 0875 D3 — a PaymentIntent pays (and is refunded against) only the order it was
 * created FOR. Every intent this host mints carries `metadata.{orderId,tenantId,orgId}`
 * (the checkout session's `payment_intent_data[metadata]`, the off-session one-click
 * intent). The status/amount/currency check alone let an editor mark an order paid with
 * ANOTHER tenant's same-amount `pi_` on the shared platform account — then refund it.
 */
function assertIntentBelongsTo(intent: { metadata?: Record<string, string> }, o: Order, paymentIntentId: string): void {
  const m = intent.metadata ?? {};
  if (m.orderId !== o.orderId || m.tenantId !== o.tenantId || m.orgId !== o.orgId) {
    throw new OpenwopError('validation_error', 'That payment was not made for this order.', 409, { code: 'payment_intent_mismatch', paymentIntentId });
  }
}

/** ADR 0875 D3 (architect H3) — the money EXIT re-checks the binding: a stored id may
 *  predate the writer check (a pre-0875 UCP `/pay` or operator `/pay`). An unbound id
 *  is refused BEFORE any claim, so nothing wedges; the operator refunds it in Stripe. */
async function assertRefundableIntent(stripeKey: string, o: Order): Promise<{ reverseTransfer: boolean; refundApplicationFee: boolean }> {
  // ADR 0877 (architect H2) — a subscription cycle order carries the paid INVOICE id
  // (`in_…`, the `invoice.paid` bridge), not an intent; reading it as one 404s at
  // Stripe and surfaced as a raw 502. Refuse it as what it is, before any claim.
  if ((o.paymentIntentId ?? '').startsWith('in_')) {
    throw new OpenwopError('validation_error', 'This order was paid by a subscription invoice — refund it in Stripe directly.', 409, { code: 'refund_in_stripe', orderId: o.orderId });
  }
  const intent = await getStripePaymentIntent(stripeKey, o.paymentIntentId ?? '');
  const m = intent.metadata ?? {};
  if (m.orderId !== o.orderId || m.tenantId !== o.tenantId || m.orgId !== o.orgId) {
    throw new OpenwopError('validation_error', 'The payment on this order was not made for it — refund it in Stripe directly.', 409, { code: 'payment_intent_unbound', orderId: o.orderId });
  }
  // ADR 0877 D3 — a destination charge (a Connect tenant's sale) is refunded from
  // the platform balance unless the transfer is reversed: the seller funds its own
  // refund. Q5 (user decision 2026-10-12): the platform RETURNS its application fee
  // too (Stripe prorates it on a partial refund) — a DELIBERATE divergence from the
  // pack marketplace, whose refunds keep the fee (`commerce-connect/adminOps.ts`).
  const connect = !!intent.transferDestination;
  return { reverseTransfer: connect, refundApplicationFee: connect };
}
const isProviderIntent = (id: string | undefined): id is string => !!id && !id.startsWith('demo:') && !id.startsWith('manual:') && !id.startsWith('evt:');

/** ADR 0875 D7 (architect M3) — the ONE resolver for "may this tenant's storefront take
 *  live money on the platform Stripe account". An `anon:` demo tenant never can: a live
 *  session there would take a stranger's card onto the operator's account for a store
 *  nobody owns (the commerce-connect GEN-CC-1 posture). */
export async function liveStripeKeyFor(tenantId: string): Promise<string | null> {
  if (isAnonTenantId(tenantId)) return null;
  return resolveSecret(STRIPE_KEY_REF);
}

/** Whether two reads of an order charge the same thing for the same lines. */
function sameCharge(a: Order, b: Order): boolean {
  return orderChargeMinor(a) === orderChargeMinor(b) && a.currency === b.currency && JSON.stringify(a.items) === JSON.stringify(b.items);
}

export async function markAsPaid(
  tenantId: string, orgId: string, orderId: string, paymentIntentId: string,
  opts: { stripeKey?: string | null; actor?: string } = {},
): Promise<Order | null> {
  const o = await getOrder(tenantId, orgId, orderId);
  if (!o) return null;
  // ADR 0875 (grade-code COM2CD-1) — Stripe delivers BOTH `checkout.session.completed`
  // and `payment_intent.succeeded` for one live order, each carrying the same intent.
  // The second arrival used to 409 here, which the webhook logged as "operator refund
  // may be needed" on EVERY live order and skipped the saved-card capture. The same
  // intent on an already-paid order is that re-delivery: answer it idempotently.
  if (o.status === 'paid' && o.paymentIntentId === cleanStr(paymentIntentId, MAX.short)) return o;
  if (o.status !== 'pending') throw new OpenwopError('validation_error', `Only a pending order can be marked paid (is '${o.status}').`, 409, { status: o.status });
  if (opts.stripeKey) {
    const intent = await getStripePaymentIntent(opts.stripeKey, paymentIntentId);
    // ADR 0875 D3 — FIRST: the refusals below would otherwise tell the caller another
    // tenant's intent status, currency and exact amount (grade-code COM2CD-3).
    assertIntentBelongsTo(intent, o, paymentIntentId);
    if (intent.status !== 'succeeded') {
      throw new OpenwopError('validation_error', `Payment intent is '${intent.status}', not succeeded — the order stays pending.`, 409, { paymentIntentId, intentStatus: intent.status });
    }
    if (intent.currency.toLowerCase() !== o.currency.toLowerCase()) {
      throw new OpenwopError('validation_error', `Payment currency '${intent.currency}' does not match the order currency '${o.currency}'.`, 409, { paymentIntentId });
    }
    const expected = orderChargeMinor(o); // total + tax + shipping (DEF-1)
    if (intent.amount !== expected) {
      throw new OpenwopError('validation_error', `Payment amount ${intent.amount} does not match the order charge (${expected} minor units).`, 409, { paymentIntentId });
    }
  }
  // CAS pending→paid (grade-code B4): a concurrent cancel/sweep must not be able to
  // cancel an order this call is flipping paid. A lost CAS means someone moved it —
  // re-read and honour the terminal state (idempotent for a re-delivered webhook).
  //
  // A write that leaves the order pending and changes nothing about the charge (an
  // erasure of the visit or the address) must not lose the payment: the webhook
  // acknowledges a `validation_error`, so Stripe would not send it again. Only then is
  // the swap tried again, on the row just read. What was verified above still holds,
  // because the amount, the currency and the lines are the ones it was verified against.
  const paidTs = nowIso();
  let from = o;
  let next: Order | null = null;
  for (let attempt = 0; attempt < ORDER_WRITE_ATTEMPTS && !next; attempt += 1) {
    next = await casOrder(from, (cur) => ({ ...cur, status: 'paid', paymentIntentId: cleanStr(paymentIntentId, MAX.short), paidAt: paidTs, updatedAt: paidTs }));
    if (next) break;
    const fresh = await getOrder(tenantId, orgId, orderId);
    if (fresh?.status === 'paid') return fresh; // idempotent — already paid
    if (fresh?.status !== 'pending' || !sameCharge(fresh, o)) {
      throw new OpenwopError('validation_error', `Order state changed concurrently (is '${fresh?.status ?? 'gone'}').`, 409, { status: fresh?.status });
    }
    from = fresh;
  }
  // Still pending after every attempt. NOT a `validation_error`: the commerce webhook must answer
  // 500 so Stripe delivers the payment again.
  if (!next) throw new OpenwopError('conflict', 'The order kept changing while its payment was being recorded. Try again.', 409, { orderId });
  await notifyObservers(orderPaidObservers, next, 'paid');
  // C5 — a reserved-at-create order's stock was already taken (the reservation is
  // simply consumed); a pre-C5 order (no reservation stamp) keeps the legacy
  // decrement-at-paid so upgrades never double-count.
  if (!from.reservationExpiresAt) await adjustInventory(from, -1, 'legacy-paid-decrement', opts.actor ?? 'system');
  await clearReservationDue(next.orderId); // DEF-5 — paid ⇒ no longer expirable
  recordCommerceAction('order.paid', next, opts.actor ?? 'system', { orderId: next.orderId, total: next.total, currency: next.currency, paymentVerification: opts.stripeKey ? 'stripe' : 'none', status: next.status });
  // Affiliate commission accrual (deferred P5) — best-effort; only fires on this
  // pending→paid transition, so no double-accrual.
  try { await accrueCommission(next); } catch { /* best-effort — never block payment */ }
  // Customer order-confirmation email — best-effort transactional send to the linked
  // CRM contact's address via the brokered default transport (B4); honest no-op when
  // no provider connection / sender address is configured. `context` lets the
  // transport resolve the acting human's connection; idempotencyKey rides the ONE
  // email sent-ledger so a webhook re-delivery never re-sends.
  try {
    if (next.contactId) {
      const contact = await getContact(next.contactId);
      if (contact?.email && contact.tenantId === next.tenantId) {
        // D1 — the customer-identity floor: mint an order-status share link for the
        // confirmation (capability token; expiring; PII-free view). Best-effort —
        // sharing off / link failure never blocks the email, let alone the payment.
        let statusLink = '';
        try {
          const { createLink } = await import('../sharing/sharingService.js');
          const link = await createLink(next.tenantId, next.orgId, 'system:commerce', { resourceType: 'commerce_order', resourceId: next.orderId, expiresInDays: 90 }, { lane: 'visitor', why: 'the buyer receipt link, minted on payment (ADR 0176 money truth)' });
          const base = (process.env.OPENWOP_PUBLIC_BASE_URL ?? '').replace(/\/+$/, '');
          if (base) statusLink = `${base}/shared/${link.token}`;
        } catch { /* sharing unavailable — plain confirmation */ }
        // ADR 0905 D6 — the host registry renders the localized copy (host default locale;
        // an order carries no recipient locale yet).
        await sendTransactional<OrderConfirmedData>(ORDER_CONFIRMED_KIND, {
          to: contact.email,
          data: { orderId: next.orderId, total: next.total, currency: next.currency, ...(statusLink ? { statusUrl: statusLink } : {}) },
          context: { tenantId: next.tenantId, orgId: next.orgId, actingUserId: next.createdBy, idempotencyKey: `commerce:order-confirm:${next.orderId}` },
        });
      }
    }
  } catch { /* best-effort — never block payment */ }
  // C9 — revenue floor: the paid order lands as an analytics `conversion` event so
  // campaign attribution can finally join spend to revenue. FIRST-PARTY operator
  // data (the merchant's own order), not visitor tracking — the beacon's consent
  // gate governs visitor sessions, not the merchant's ledger (ADR notes). Best-effort.
  // The visitor key and campaign come from the order, where checkout put them only under
  // the shopper's consent; an order without them records the same event with no session.
  // Read again here: an erasure since the swap has cleared them from the stored order.
  try {
    const visit = (await getOrder(next.tenantId, next.orgId, next.orderId))?.source;
    await recordEvent({ tenantId: next.tenantId, orgId: next.orgId, raw: { type: 'conversion', name: ORDER_PAID_EVENT, path: '/store', ...eventFieldsOf(visit), props: { orderId: next.orderId, total: next.total, currency: next.currency, itemCount: next.items.length } } });
  } catch { /* best-effort — analytics off/unwired never blocks payment */ }
  // Order ↔ CRM linkage (B6): a deterministic-id Activity on the contact's timeline
  // (the ADR 0162 idempotency pattern — a webhook re-delivery can't duplicate it).
  // Best-effort; validators only ever check the contact link here.
  try {
    if (next.contactId) {
      await createActivity({
        tenantId: next.tenantId, orgId: next.orgId, kind: 'note',
        body: `Order ${next.orderId} paid — ${next.total} ${next.currency} (${next.items.length} item${next.items.length === 1 ? '' : 's'}).`,
        contactId: next.contactId,
        createdBy: 'system:commerce',
        activityId: `act:commerce-order-${next.orderId.replace(/^ord:/, '')}`,
        validators: {
          validateDeal: async () => false,
          validateCompany: async () => false,
          validateContact: async (id) => { const c = await getContact(id); return c !== null && c.tenantId === next.tenantId; },
        },
      });
    }
  } catch (err) { log.warn('commerce order-paid activity append failed', { orderId: next.orderId, error: err instanceof Error ? err.message : String(err) }); }
  // DEF-8 (ADR 0240) — opt-in Deal-on-paid: when the org enables `commerce.dealOnPaid`
  // AND the order links a contact, open a WON Deal for the sale. Deterministic dealId
  // (ADR 0162) ⇒ a webhook re-delivery links the SAME deal, never a duplicate. Best-effort:
  // a Deal failure NEVER blocks payment. The gate is read fail-OPEN here (unlike the spend
  // gate) — a policy hiccup simply skips this convenience linkage, it doesn't hold money.
  try {
    if (next.contactId) {
      const policy = await getGovernancePolicy(next.tenantId).catch(() => null);
      if (policy?.commerce?.dealOnPaid) {
        await createDeal({
          tenantId: next.tenantId, orgId: next.orgId,
          title: `Order ${next.orderId}`,
          amount: next.total, currency: next.currency,
          contactId: next.contactId, status: 'won',
          // ADR 0240 follow-on — honor an operator-configured target pipeline/stage; absent
          // ⇒ createDeal resolves the org default (the shipped behavior).
          ...(policy.commerce.dealOnPaidPipelineId ? { pipelineId: policy.commerce.dealOnPaidPipelineId } : {}),
          ...(policy.commerce.dealOnPaidStageId ? { stageId: policy.commerce.dealOnPaidStageId } : {}),
          createdBy: 'system:commerce', actor: 'system:commerce',
          dealId: orderDealId(next.orderId), // the ONE spelling: campaign revenue tells order deals by it (ADR 1296 D3)
          ...makeLinkValidators(next.tenantId, next.orgId),
        });
      }
    }
  } catch (err) { log.warn('commerce deal-on-paid failed', { orderId: next.orderId, error: err instanceof Error ? err.message : String(err) }); }
  // Order-confirmation (ADR 0177 Phase 2) — best-effort, composes the Notification seam
  // (never forks a sender; the notification system carries the in-app + email delivery).
  // Customer-facing transactional email to the CRM contact is a transactional-email follow-on.
  try {
    // ADR 0710 AUDIENCE DECISION — `commerce.order.paid` STAYS a tenant-wide
    // broadcast, deliberately, and this comment is the decision the ADR asked the
    // implementing PR to make.
    //
    // The appendix flagged it as "a money fact with a customer attached". Read at
    // HEAD, the payload is `orderId`, `total`, `currency` — NO customer identity;
    // the contact lives behind the `actionUrl`, which has its own authz. And
    // unlike a failure notice, this is a FULFILMENT signal: the people who pack
    // and ship are editor-class, so addressing it to `admin` would hide orders
    // from exactly the members whose job they are. It sits with `budget-alert`
    // (ADR 0482 §4), the other deliberate workspace-wide business fact, not with
    // `workflow.failed`.
    //
    // What WOULD change this: putting a contact name, email or address in the
    // title/message, or a role that means "fulfils orders". Neither exists today.
    await getNotificationEmitter().emit({
      tenantId, type: 'commerce.order.paid', priority: 'low',
      title: 'Order confirmed', message: `Order ${next.orderId} paid — ${next.total} ${next.currency}.`,
      // Deep-link spine (Phase 2): land on the specific order, not the Products tab.
      actionUrl: `/commerce/orders/${encodeURIComponent(next.orderId)}?org=${encodeURIComponent(next.orgId)}`,
    });
  } catch (err) {
    // Never block payment on a notification failure, but a systematic outage on
    // the order-confirmation path must be visible (matches the pacing pattern).
    log.warn('order-paid notification emit failed', { orderId: next.orderId, error: err instanceof Error ? err.message : String(err) });
  }
  return next;
}
/** Refund a paid/fulfilled order. Issues a REAL Stripe refund when the caller resolves
 *  a key (D4) and records WHICH lane ran on the order (`refundProvider`, R2 CM-P2-B3);
 *  a keyless caller flips state only and says so. (The docblock previously claimed
 *  "state-only — no Stripe refund is issued" long after D4 shipped — R2 CM-P2-I11.)
 *  When the tenant sets
 *  `commerce.refundApprovalThresholdMinor`, an at/over-threshold refund requires an
 *  approved `commerce-spend` sign-off for EVERY caller (B3). */
export async function refundOrder(tenantId: string, orgId: string, orderId: string, opts: { actor?: string; stripeKey?: string | null } = {}): Promise<Order | null> {
  const o = await getOrder(tenantId, orgId, orderId);
  if (!o) return null;
  // R2 CM-P2-B1 — `refunding` is RESUMABLE. It used to be refused here (and by every
  // sibling transition, and by every UI action gate), so a single Stripe failure wedged
  // a paid order forever with no way to finish or abandon the refund — while the comment
  // below promised a retry could finish it. Accepting it here is also the migration path
  // for rows already wedged by the old code: no backfill exists for them.
  if (o.status !== 'paid' && o.status !== 'fulfilled' && o.status !== 'refunding') throw new OpenwopError('validation_error', `Only a paid/fulfilled order can be refunded (is '${o.status}').`, 409, { status: o.status });
  const chargeTotal = orderChargeTotal(o); // DEF-1 — refund the full charge (goods + tax + shipping)
  await assertCommerceGate({
    tenantId, orgId, kind: 'refund',
    gateKey: `commerce-refund:${orderId}`, // one approval per order — deterministic, fork-stable
    totalMajor: chargeTotal, currency: o.currency, orderId,
    proposal: `Refund order ${orderId} — ${chargeTotal} ${o.currency}`,
  });
  const binding = opts.stripeKey && isProviderIntent(o.paymentIntentId) ? await assertRefundableIntent(opts.stripeKey, o) : { reverseTransfer: false, refundApplicationFee: false };
  // CAS paid/fulfilled→refunding FIRST (grade-code B3): claim the transition before
  // touching Stripe so two concurrent refunds can't both issue a refund. The loser
  // sees `refunding`/`refunded` and stops.
  // A resume already holds the claim — re-claiming would lose the CAS against itself.
  const claimed = o.status === 'refunding' ? o : await casOrder(o, (cur) => ({ ...cur, status: 'refunding' as OrderStatus, updatedAt: nowIso() }));
  if (!claimed) {
    const fresh = await getOrder(tenantId, orgId, orderId);
    if (fresh?.status === 'refunded') return fresh; // idempotent — already refunded
    throw new OpenwopError('validation_error', `Order is being refunded or its state changed (is '${fresh?.status ?? 'gone'}').`, 409, { status: fresh?.status });
  }
  /** Hand the order back to its pre-claim status so the operator can retry or walk away.
   *  Safe because the Stripe call is idempotency-keyed per order: a retry replays the
   *  SAME refund rather than issuing a second one. */
  const releaseClaim = async (): Promise<void> => {
    const cur = await getOrder(tenantId, orgId, orderId);
    // On a RESUME `o.status` is itself 'refunding', so it cannot be the restore target —
    // hard-coding 'paid' downgraded a DELIVERED order (review M-1). Derive it the same way
    // `updateFulfillment` does: delivered ⇒ fulfilled.
    const restore: OrderStatus = o.status !== 'refunding' ? o.status : (cur?.fulfillmentStatus === 'delivered' ? 'fulfilled' : 'paid');
    if (cur?.status === 'refunding') await casOrder(cur, (row) => ({ ...row, status: restore, updatedAt: nowIso() }));
  };
  // D4 — REAL money back when possible. A Stripe failure RELEASES the claim (R2
  // CM-P2-B1) so the order is actionable again, and carries a deterministic idempotency
  // key so the retry replays the same refund instead of issuing a second one — the shape
  // `partialRefundOrder` already had.
  let refundProvider: 'stripe' | 'none' = 'none';
  let refundId: string | undefined;
  const stripeKey = opts.stripeKey ?? null;
  if (stripeKey && o.paymentIntentId && !o.paymentIntentId.startsWith('demo:') && !o.paymentIntentId.startsWith('manual:') && !o.paymentIntentId.startsWith('evt:')) {
    try {
      const r = await createStripeRefund(stripeKey, o.paymentIntentId, { idempotencyKey: `commerce-refund:${orderId}`, ...(binding.reverseTransfer ? { reverseTransfer: true } : {}), ...(binding.refundApplicationFee ? { refundApplicationFee: true } : {}) });
      refundProvider = 'stripe'; refundId = r.id;
    } catch (err) {
      // "Already refunded" at Stripe is success on a retry; anything else releases.
      if (err instanceof OpenwopError && /already.*refund|charge_already_refunded/i.test(err.message)) {
        refundProvider = 'stripe';
      } else {
        // Release ONLY when the failure proves no money moved (Stripe rejected the
        // request outright). A timeout or a 5xx is AMBIGUOUS — Stripe may have processed
        // the refund and lost the response — so the claim is KEPT: `refunding` is now a
        // recoverable state with a retry action, not the dead end it used to be, and
        // telling the operator "it failed, still paid" would be a claim we cannot make.
        // (Review M-2: the idempotency key that makes a retry safe expires, so "retry is
        // always safe" is true inside Stripe's retention window and false outside it.)
        const provablyNoCharge = err instanceof OpenwopError && err.code === 'validation_error';
        recordCommerceAction('order.refund-failed', o, opts.actor ?? 'system', { orderId: o.orderId, error: err instanceof Error ? err.message : String(err), released: provablyNoCharge });
        if (provablyNoCharge) await releaseClaim().catch(() => undefined);
        throw err;
      }
    }
  }
  // Persist the terminal state WITH the refundId + full refundedAmount on the order.
  // On the CURRENT row: an erasure that landed while Stripe answered must not be undone.
  const refunded = (row: Order): Order => ({ ...row, status: 'refunded', refundedAmount: chargeTotal, refundProvider, ...(refundId ? { refundId } : {}), updatedAt: nowIso() });
  const refundedRow = (await rewriteOrder(tenantId, orderId, refunded)) ?? refunded(claimed);
  await notifyObservers(orderRefundObservers, refundedRow, 'refunded'); // ADR 0420 P1
  // ADR 0447 P2 — affiliate clawback (best-effort, idempotent mirror; the old
  // running-balance lane never clawed back a refunded order's commission).
  try { await reverseCommission(refundedRow); } catch { /* best-effort — never block the refund */ }
  await adjustInventory(o, 1, 'refund-restore', opts.actor ?? 'system'); // restore (a full refund is a return)
  recordCommerceAction('order.refunded', o, opts.actor ?? 'system', { orderId: o.orderId, total: chargeTotal, currency: o.currency, status: 'refunded', refundProvider, ...(refundId ? { refundId } : {}) });
  return getOrder(tenantId, orgId, orderId);
}

/** DEF-7 (ADR 0238) — a PARTIAL refund: a price adjustment, NOT a return. Distinct from
 *  the one-shot `refundOrder` so the shipped full-refund CAS/idempotency invariant stays
 *  untouched. Repeat-safe:
 *   - append-only refund ledger keyed by the caller's `refundKey` ⇒ a retry with the same
 *     key returns the existing refund (the multi-refund idempotency the single-order CAS
 *     can't give);
 *   - cumulative `refundedAmount` updated via a CAS-retry loop (over-refund guarded);
 *   - NO inventory restore (goods aren't coming back — it's a discount after the sale);
 *   - status → 'partially_refunded' until the cumulative reaches the full charge, then
 *     'refunded' (no restore even then — a series of price adjustments is not a return);
 *   - gate keyed per-request (`commerce-refund:<orderId>:<refundKey>`) so each partial
 *     gets its own `commerce-spend` sign-off. */
export async function partialRefundOrder(
  tenantId: string, orgId: string, orderId: string, amount: number,
  opts: { refundKey: string; actor?: string; stripeKey?: string | null },
): Promise<Order | null> {
  const refundKey = cleanStr(opts.refundKey, MAX.short);
  if (!refundKey) throw new OpenwopError('validation_error', 'A `refundKey` is required for a partial refund (idempotency).', 400, {});
  const amt = nonNeg(amount) ?? 0;
  if (amt <= 0) throw new OpenwopError('validation_error', 'A partial refund `amount` must be greater than zero.', 400, {});

  const ledgerId = `commerce:refund:${tenantId}:${orgId}:${orderId}:${refundKey}`;
  const existing = await refundLedger.get(ledgerId);
  // ADR 0615 — what a same-key retry means depends on the claim's STATE. The old
  // `if (existing) return` answered "already applied" for every row, including one
  // abandoned mid-flight by a crashed owner: money gone, order unchanged, and the
  // retry that should have repaired it reporting success.
  if (existing) {
    const state = refundClaimState(existing);
    if (state === 'manual_intervention_required') {
      // The provider moved money this host could not record. Re-driving would be
      // guessing with someone's money; a human decides. Fail LOUD.
      throw new OpenwopError(
        'conflict',
        `Refund '${refundKey}' on order ${orderId} needs manual intervention: the provider accepted it but this host could not record it.`,
        409,
        { orderId, refundKey, ...(existing.refundId ? { refundId: existing.refundId } : {}) },
      );
    }
    // `pending` with a live lease is a concurrent caller, not a corpse — answer
    // idempotently exactly as before. Only an EXPIRED lease means the owner is gone.
    if (state === 'applied' || !refundLeaseExpired(existing)) return getOrder(tenantId, orgId, orderId);
  }

  const o = await getOrder(tenantId, orgId, orderId);
  if (!o) return null;
  if (o.status !== 'paid' && o.status !== 'fulfilled' && o.status !== 'partially_refunded') {
    throw new OpenwopError('validation_error', `Only a paid/fulfilled/partially-refunded order can be partially refunded (is '${o.status}').`, 409, { status: o.status });
  }
  const chargeTotal = orderChargeTotal(o);
  const already = o.refundedAmount ?? 0;
  const remaining = quantizeMoney(chargeTotal - already, o.currency);
  if (amt > remaining) {
    throw new OpenwopError('validation_error', `Partial refund ${amt} exceeds the ${remaining} ${o.currency} remaining on order ${orderId}.`, 409, { remaining, currency: o.currency });
  }
  const binding = opts.stripeKey && isProviderIntent(o.paymentIntentId) ? await assertRefundableIntent(opts.stripeKey, o) : { reverseTransfer: false, refundApplicationFee: false };
  // ATOMIC CLAIM (grade-code HIGH-1): insert-if-absent the ledger row via CAS. This is
  // the idempotency anchor — two concurrent calls with the SAME refundKey can't both
  // proceed (the loser returns idempotently), so the cumulative total is folded exactly
  // once. Deleted on any downstream failure so a retry re-drives (self-healing).
  // ADR 0615 — the claim is `pending` under a LEASE. Reaching here with an `existing`
  // row means it was `pending` with an expired lease, so this call is RECLAIMING an
  // abandoned claim: CAS from that exact row, not from null, so two reclaimers racing
  // still leave exactly one owner.
  const ledgerRow: RefundLedgerEntry = {
    refundLedgerId: ledgerId, tenantId, orgId, orderId, refundKey, amount: amt, currency: o.currency,
    provider: 'none', state: 'pending', leaseUntil: new Date(Date.now() + REFUND_CLAIM_LEASE_MS).toISOString(),
    createdBy: opts.actor ?? 'system',
    createdAt: existing?.createdAt ?? nowIso(), // a reclaim keeps the ORIGINAL claim time
  };
  const claimed = await refundLedger.compareAndSwap(existing ?? null, ledgerRow);
  if (!claimed) return getOrder(tenantId, orgId, orderId); // a concurrent same-key call won — idempotent
  // Hoisted out of the try: the catch has to know whether the provider actually took
  // the money, and a `let` inside the try is invisible to it.
  let refundProvider: 'stripe' | 'none' = 'none';
  let refundId: string | undefined;
  try {
    // ADR 0875 D8 (+ architect H1) — the approval gate judges the CUMULATIVE refund,
    // read AFTER this call's claim landed: what is already refunded plus every claim
    // still in flight, this one included. Gating each slice on its own amount let N
    // refunds just under the threshold skip sign-off; reading before the claim let N
    // concurrent ones each see zero. Of any two racing claims the later reader sees
    // both. A refusal throws into the catch below, which releases the claim. The key
    // carries the cumulative figure, so an approval is never reused at a different one.
    // Accepted cost (grade-code COM2CD-6): once the cumulative crosses the threshold,
    // EVERY further slice needs a sign-off, and a crashed claim counts until its lease
    // (REFUND_CLAIM_LEASE_MS) expires — over-asking is the safe direction for money.
    // Every surviving claim — pending, applied, or parked for a human — counts (a
    // failed claim is DELETED, so it does not). `o` was read before the claim, so its
    // `refundedAmount` can be stale; the ledger and a fresh order read cannot both be.
    const claimedTotal = (await listOrderRefunds(tenantId, orgId, orderId)).reduce((sum, r) => sum + r.amount, 0);
    const freshRefunded = (await getOrder(tenantId, orgId, orderId))?.refundedAmount ?? 0;
    const cumulative = quantizeMoney(Math.max(claimedTotal, freshRefunded + amt), o.currency);
    await assertCommerceGate({
      tenantId, orgId, kind: 'refund',
      gateKey: `commerce-refund:${orderId}:${refundKey}:${toStripeMinorUnits(cumulative, o.currency)}`,
      totalMajor: cumulative, currency: o.currency, orderId,
      proposal: `Partial refund order ${orderId} — ${amt} ${o.currency} (${refundKey}; ${cumulative} ${o.currency} refunded in total)`,
    });
    // REAL partial money back when possible. The Stripe refund carries a deterministic
    // idempotency key so a retry after a crash is a no-op, not a second charge-back; a
    // genuine over-refund across concurrent DIFFERENT keys is rejected by Stripe here.
    const stripeKey = opts.stripeKey ?? null;
    if (stripeKey && o.paymentIntentId && !o.paymentIntentId.startsWith('demo:') && !o.paymentIntentId.startsWith('manual:') && !o.paymentIntentId.startsWith('evt:')) {
      const r = await createStripeRefund(stripeKey, o.paymentIntentId, {
        amountMinor: toStripeMinorUnits(amt, o.currency),
        idempotencyKey: `commerce-partial-refund:${orderId}:${refundKey}`,
        ...(binding.reverseTransfer ? { reverseTransfer: true } : {}),
        ...(binding.refundApplicationFee ? { refundApplicationFee: true } : {}),
      });
      refundProvider = 'stripe'; refundId = r.id;
    }
    // Fold the cumulative amount into the order with a CAS-retry loop. The over-refund
    // clamp lives INSIDE the mutator (grade-code MEDIUM-2): concurrent partials on a
    // MANUAL/DEMO order (no Stripe backstop) are serialized by the CAS, so the second one
    // sees the first's total and is rejected — the `refundedAmount + amt ≤ chargeTotal`
    // invariant holds without relying on Stripe.
    for (let attempt = 0; attempt < 8; attempt++) {
      const cur = await getOrder(tenantId, orgId, orderId);
      if (!cur) throw new OpenwopError('not_found', 'Order vanished mid-refund.', 404, { orderId });
      const newTotal = quantizeMoney((cur.refundedAmount ?? 0) + amt, cur.currency);
      if (newTotal > orderChargeTotal(cur) + 0.005) {
        throw new OpenwopError('validation_error', `Partial refund ${amt} would exceed the order charge (a concurrent refund landed first).`, 409, { orderId, currency: o.currency });
      }
      const fullyRefunded = newTotal >= orderChargeTotal(cur) - 0.005;
      const applied = await casOrder(cur, (row) => ({ ...row, refundedAmount: newTotal, status: (fullyRefunded ? 'refunded' : 'partially_refunded') as OrderStatus, refundProvider: row.refundProvider === 'stripe' ? 'stripe' : refundProvider, updatedAt: nowIso() }));
      if (applied && fullyRefunded) {
        await notifyObservers(orderRefundObservers, applied, 'refunded'); // ADR 0420 P1
        try { await reverseCommission(applied); } catch { /* ADR 0447 P2 — best-effort clawback */ }
      }
      if (applied) {
        // Finalize the ledger row with the real provider/refundId (we own the claim).
        // ADR 0615: `applied` is what makes the next same-key call idempotent, and the
        // lease is dropped with it — a terminal row is not reclaimable.
        await refundLedger.put({ ...ledgerRow, provider: refundProvider, state: 'applied', leaseUntil: undefined, ...(refundId ? { refundId } : {}) });
        recordCommerceAction('order.partially-refunded', applied, opts.actor ?? 'system', { orderId, amount: amt, refundedAmount: newTotal, currency: o.currency, status: applied.status, refundProvider, ...(refundId ? { refundId } : {}) });
        return applied;
      }
    }
    throw new OpenwopError('internal_error', 'The order total could not be updated after retries — please retry.', 503, { orderId, refundKey });
  } catch (err) {
    // ADR 0615 — the two failures are NOT the same failure, and treating them alike is
    // what stranded the claim.
    if (refundId) {
      // The provider ALREADY took the money and we could not record it. Deleting the
      // claim here would erase the only durable trace that it happened. Park the row at
      // the state a human has to clear; keep the refundId so they can reconcile it.
      await refundLedger.put({ ...ledgerRow, provider: refundProvider, refundId, state: 'manual_intervention_required', leaseUntil: undefined }).catch(() => undefined);
      recordCommerceAction('order.refund-stranded', o, opts.actor ?? 'system', {
        orderId: o.orderId, partial: true, amount: amt, refundKey, refundId, refundProvider,
        error: err instanceof Error ? err.message : String(err),
      });
    } else {
      // No money moved (the provider rejected it, or there was no provider leg at all),
      // so releasing the claim is correct and a corrected retry re-drives cleanly.
      await refundLedger.delete(ledgerId).catch(() => undefined);
      if (!(err instanceof OpenwopError)) recordCommerceAction('order.refund-failed', o, opts.actor ?? 'system', { orderId: o.orderId, partial: true, amount: amt, error: err instanceof Error ? err.message : String(err) });
    }
    throw err;
  }
}
export async function cancelOrder(tenantId: string, orgId: string, orderId: string, opts: { actor?: string; expired?: boolean } = {}): Promise<Order | null> {
  const o = await getOrder(tenantId, orgId, orderId);
  if (!o) return null;
  if (o.status !== 'pending') throw new OpenwopError('validation_error', `Only a pending order can be canceled (is '${o.status}').`, 409, { status: o.status });
  // CAS pending→canceled (grade-code B4): if a concurrent pay flipped it paid between
  // our read and here, the CAS fails and we DON'T cancel a paid order / restore sold
  // stock. The sweep relies on this: a raced order is simply left for the next tick.
  const next = await casOrder(o, (cur) => ({ ...cur, status: 'canceled', updatedAt: nowIso() }));
  if (!next) return getOrder(tenantId, orgId, orderId); // lost the race — return the current state
  // C5 — canceling a reserved order releases its stock.
  if (o.reservationExpiresAt) await adjustInventory(o, 1, opts.expired ? 'release-expired' : 'release-cancel', opts.actor ?? 'system');
  await clearReservationDue(next.orderId); // DEF-5 — canceled ⇒ off the due-index
  recordCommerceAction('order.canceled', next, opts.actor ?? 'system', { orderId: next.orderId, total: next.total, currency: next.currency, status: next.status, ...(opts.expired ? { reason: 'reservation-expired' } : {}) });
  return next;
}

/** C5 — expiry sweep: auto-cancel pending orders whose reservation deadline passed,
 *  releasing their stock. Bounded per tick (the emailSentLedger sweep posture);
 *  piggybacked on the webhook delivery worker's cadence — no new daemon. */
const RESERVATION_SWEEP_BATCH = 50;
export async function sweepExpiredReservations(now = Date.now()): Promise<number> {
  let released = 0;
  try {
    // DEF-5 — scan the due-index (bounded to LIVE reservations), not the full order
    // history. Due-first so the oldest expirations clear first under a batch cap.
    const due = (await reservationDue.list())
      .filter((r) => Date.parse(r.dueAt) <= now)
      .sort((a, b) => a.dueAt.localeCompare(b.dueAt));
    for (const r of due) {
      if (released >= RESERVATION_SWEEP_BATCH) break;
      try {
        // Prune BEFORE cancel: if the order already left 'pending' (paid/canceled, or gone),
        // drop the stale index row now — otherwise cancelOrder THROWS on a non-pending order
        // and the row would be re-scanned every tick forever (a delete-failure leak).
        const cur = await getOrder(r.tenantId, r.orgId, r.orderId);
        if (!cur || cur.status !== 'pending') { await clearReservationDue(r.orderId); continue; }
        const canceled = await cancelOrder(r.tenantId, r.orgId, r.orderId, { actor: 'system:reservation-sweep', expired: true });
        if (canceled?.status === 'canceled') released += 1; // cancelOrder clears the due-row on success
      } catch { /* raced with a concurrent pay/cancel — left for the next tick */ }
    }
  } catch (err) { log.warn('reservation sweep failed', { error: err instanceof Error ? err.message : String(err) }); }
  return released;
}

/** Issue 7217 — file an order under a project, or null to take it out. The route checks it. */
export async function setOrderProject(tenantId: string, orgId: string, orderId: string, projectId: string | null, actor: string): Promise<Order | null> {
  if (!(await getOrder(tenantId, orgId, orderId))) return null;
  const filed = await rewriteOrder(tenantId, orderId, (o) => {
    if (o.orgId !== orgId || (o.projectId ?? null) === projectId) return null;
    const { projectId: _old, ...rest } = o;
    return { ...rest, ...(projectId ? { projectId } : {}), updatedAt: nowIso() };
  });
  if (filed) recordCommerceAction('order.project-changed', filed, actor, { orderId, projectId });
  return getOrder(tenantId, orgId, orderId);
}

/** Advance fulfillment (paid orders). Reaching `delivered` flips order status→fulfilled. */
export async function updateFulfillment(tenantId: string, orgId: string, orderId: string, fulfillmentStatus: FulfillmentStatus, opts: { actor?: string } = {}): Promise<Order | null> {
  const o = await getOrder(tenantId, orgId, orderId);
  if (!o) return null;
  if (o.status !== 'paid' && o.status !== 'fulfilled') throw new OpenwopError('validation_error', 'Fulfillment applies to a paid order.', 409, { status: o.status });
  // R2 CM-P2-B4 — CAS, like every sibling transition. This was the ONE order write that
  // read-then-blind-put: marking a stale row shipped wrote back the pre-refund snapshot,
  // so a concurrent partial refund's `refundedAmount` vanished, `partially_refunded`
  // reverted to `paid`, and the UI re-offered a FULL refund on money already returned.
  const next = await casOrder(o, (cur) => ({ ...cur, fulfillmentStatus, ...(fulfillmentStatus === 'delivered' ? { status: 'fulfilled' as OrderStatus } : {}), updatedAt: nowIso() }));
  if (!next) throw new OpenwopError('validation_error', 'The order changed while you were updating fulfillment — reload and try again.', 409, { orderId });
  recordCommerceAction('order.fulfillment-updated', next, opts.actor ?? 'system', { orderId: next.orderId, fulfillmentStatus: next.fulfillmentStatus, status: next.status });
  return next;
}

// ── Cart (Phase-1 deferred: server-persisted, one per user+org) ───────────────
export interface CartLine { productId: string; quantity: number }
export interface Cart { cartId: string; tenantId: string; orgId: string; userId: string; lines: CartLine[]; updatedAt: string }
const carts = new DurableCollection<Cart>('commerce:cart', (c) => c.cartId, undefined, (c) => c.tenantId);
declareCollection('commerce:cart', { // ADR 1169 P2
  owner: 'commerce', description: 'The server-side shopping cart of one user in one org: product lines and update time', tenantKey: 'indexed', pii: ['userId'], erasure: 'eraser', eraser: 'eraseCommerce', retention: { kind: 'permanent', reason: 'no TTL; cleared at checkout and deleted on subject erasure' },
});
const cartId = (tenantId: string, orgId: string, userId: string): string => `${tenantId}:${orgId}:${userId}`;

export async function getCart(tenantId: string, orgId: string, userId: string): Promise<Cart> {
  return (await carts.get(cartId(tenantId, orgId, userId))) ?? { cartId: cartId(tenantId, orgId, userId), tenantId, orgId, userId, lines: [], updatedAt: nowIso() };
}
/** Set a product's quantity in the cart (quantity 0 removes it). Validates the product. */
export async function setCartItem(tenantId: string, orgId: string, userId: string, productId: string, quantity: number): Promise<Cart> {
  const qty = Math.max(0, Math.floor(nonNeg(quantity) ?? 0));
  if (qty > 0 && !(await getProduct(tenantId, orgId, productId))) {
    throw new OpenwopError('validation_error', `Product not found: ${productId}`, 400, { productId });
  }
  const cart = await getCart(tenantId, orgId, userId);
  const lines = cart.lines.filter((l) => l.productId !== productId);
  if (qty > 0) lines.push({ productId, quantity: qty });
  const next: Cart = { ...cart, lines: lines.slice(0, MAX.items), updatedAt: nowIso() };
  await carts.put(next);
  return next;
}
export async function clearCart(tenantId: string, orgId: string, userId: string): Promise<void> {
  await carts.delete(cartId(tenantId, orgId, userId));
}
/**
 * EM-4b (review HIGH-2) — GDPR data-subject erasure for `commerce:cart`.
 *
 * `clearCart` above is the OPERATIONAL clear (checkout emptied the basket); it is
 * scoped to one org and is not an erasure path. Before this existed the store had
 * no eraser, no purger and no `registerKvAgeOut`, and — worse — the ADR 0464
 * coverage gate resolves `hasEraser` at FEATURE-DIRECTORY level, so once the
 * de-anchored signal regexes could finally SEE `interface Cart { … userId … }`
 * the gate began reporting the store COVERED because `features/commerce`
 * registers *an* eraser. A false clean bill is worse than the invisibility it
 * replaced, so the cure is the eraser rather than a ledger entry.
 *
 * DELETE, not anonymize: a cart is a transient pre-purchase basket. The
 * legally-retained financial record is the ORDER, which `eraseCommerce`
 * anonymizes-but-keeps — deleting a cart destroys no business record.
 *
 * The subject key here is a USER id (carts are keyed `${tenantId}:${orgId}:${userId}`),
 * which is the space `features/users` DSAR lane supplies. A contactId-shaped key
 * matches nothing — the seam's documented harmless no-op — and correctly so: a CRM
 * contact who was never a user cannot have a cart. Bounded by the tenant index,
 * and idempotent (a second run finds no rows).
 */
export async function deleteCartsForUser(tenantId: string, userId: string): Promise<number> {
  if (!tenantId || !userId) return 0;
  let n = 0;
  for (const row of await carts.listForTenantIndexed(tenantId)) {
    if (row.userId === userId) { await carts.delete(row.cartId); n += 1; }
  }
  return n;
}
/** Check out the cart into an order (composes createOrder), then clear the cart. */
export async function checkoutCart(tenantId: string, orgId: string, userId: string, opts: { contactId?: string; couponCode?: string; requireApprovalOverThreshold?: boolean; idempotencyKey?: string } = {}): Promise<Order> {
  const cart = await getCart(tenantId, orgId, userId);
  if (cart.lines.length === 0) throw new OpenwopError('validation_error', 'The cart is empty.', 400, {});
  const order = await createOrder({
    tenantId, orgId, createdBy: userId,
    ...(opts.contactId ? { contactId: opts.contactId } : {}),
    ...(opts.couponCode ? { couponCode: opts.couponCode } : {}),
    ...(opts.requireApprovalOverThreshold ? { requireApprovalOverThreshold: true } : {}),
    ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
    lines: cart.lines,
  });
  await clearCart(tenantId, orgId, userId);
  return order;
}

/** C9 — the ONE commerce report read (a single fetch for the hub tab; never an
 *  N+1 fan-out — the rate-limit gotcha). GMV counts paid+fulfilled+refunded-net. */
/** DEF-6 (ADR 0239) — money figures for ONE currency. An order is single-currency
 *  (createOrder rejects a mixed cart), but an org may sell in several, so every money
 *  aggregate is bucketed per currency. */
export interface CurrencyFigures {
  currency: string;
  gmv: number; netRevenue: number; aov: number;
  paidOrders: number;
  couponUsage: { code: string; orders: number; discount: number }[];
  /** ADR 0239 follow-on — top products for THIS currency (revenue-desc). Revenue is
   *  single-currency here, so it can be shown with a currency symbol honestly (the flat
   *  `CommerceSummary.topProducts` mirrors the primary currency's list). */
  topProducts: { productId: string; name: string; revenue: number; units: number }[];
}
export interface CommerceSummary {
  /** Headline figures for the PRIMARY currency (highest GMV) — kept flat for the
   *  existing single-currency callers/cards. `currency` names which one. */
  gmv: number; netRevenue: number; currency: string; aov: number;
  /** DEF-6 — one entry per currency the org has sold in (GMV-desc). Length 1 for a
   *  single-currency store; the flat headline mirrors `byCurrency[0]`. */
  byCurrency: CurrencyFigures[];
  orderCounts: Record<OrderStatus, number>;
  topProducts: { productId: string; name: string; revenue: number; units: number }[];
  couponUsage: { code: string; orders: number; discount: number }[];
  lowStock: { productId: string; name: string; inventory: number; lowStockThreshold: number }[];
}
export async function commerceSummary(tenantId: string, orgId: string): Promise<CommerceSummary> {
  // ADR 1110 P2 — products through the low-stock index slice, never the catalog.
  // ADR 1110 P5 — the orders are read a page at a time (the aggregate still visits every order).
  const lowStockRows = await lowStockProducts(tenantId, orgId);
  // Initialize EVERY status (a transient 'refunding' or a persisted 'partially_refunded'
  // must not land as NaN via `undefined + 1`).
  const orderCounts = Object.fromEntries(ORDER_STATUSES.map((s) => [s, 0])) as Record<OrderStatus, number>;
  // DEF-6 — accumulate money PER currency (an org can sell in several; summing across
  // them is meaningless). ADR 0239 follow-on: top-product REVENUE is also per-currency
  // (was a single global sum shown under one symbol — misleading in a multi-currency store).
  interface Acc { gmv: number; refunded: number; revenueOrders: number; coupons: Map<string, { orders: number; discount: number }>; products: Map<string, { name: string; revenue: number; units: number }> }
  const byCcy = new Map<string, Acc>();
  const accFor = (ccy: string): Acc => {
    let a = byCcy.get(ccy);
    if (!a) { a = { gmv: 0, refunded: 0, revenueOrders: 0, coupons: new Map(), products: new Map() }; byCcy.set(ccy, a); }
    return a;
  };
  for await (const o of iterateOrders(tenantId, orgId)) {
    orderCounts[o.status] += 1;
    const acc = accFor(o.currency);
    // A partially_refunded order was a real sale (still counts toward GMV); its refunded
    // slice is netted below.
    if (o.status === 'paid' || o.status === 'fulfilled' || o.status === 'partially_refunded') {
      acc.gmv += o.total; acc.revenueOrders += 1;
      for (const i of o.items) {
        const row = acc.products.get(i.productId) ?? { name: i.name, revenue: 0, units: 0 };
        row.revenue += i.unitPrice * i.quantity; row.units += i.quantity;
        acc.products.set(i.productId, row);
      }
      if (o.couponCode) {
        const c = acc.coupons.get(o.couponCode) ?? { orders: 0, discount: 0 };
        c.orders += 1; c.discount += o.discount;
        acc.coupons.set(o.couponCode, c);
      }
    }
    // DEF-7 — net out refunds. A full refund reverses the whole charge; a partial refund
    // reverses only its cumulative slice.
    if (o.status === 'refunded') acc.refunded += o.refundedAmount ?? o.total;
    else if (o.status === 'partially_refunded') acc.refunded += o.refundedAmount ?? 0;
  }
  const byCurrency: CurrencyFigures[] = [...byCcy.entries()]
    .map(([currency, a]) => ({
      currency,
      // R2 CM-P2-I3 — quantize in the BUCKET's own currency (each bucket is single-
      // currency by construction), not at a fixed two decimals.
      gmv: quantizeMoney(a.gmv, currency), netRevenue: quantizeMoney(a.gmv - a.refunded, currency),
      aov: a.revenueOrders > 0 ? quantizeMoney(a.gmv / a.revenueOrders, currency) : 0,
      paidOrders: a.revenueOrders,
      couponUsage: [...a.coupons.entries()].map(([code, c]) => ({ code, orders: c.orders, discount: quantizeMoney(c.discount, currency) })).sort((x, y) => y.orders - x.orders).slice(0, 10),
      topProducts: [...a.products.entries()].map(([productId, r]) => ({ productId, name: r.name, revenue: quantizeMoney(r.revenue, currency), units: r.units })).sort((x, y) => y.revenue - x.revenue).slice(0, 10),
    }))
    .sort((x, y) => y.gmv - x.gmv || x.currency.localeCompare(y.currency)); // deterministic on a GMV tie
  // The flat headline mirrors the primary (highest-GMV) currency — a stable single value
  // for the existing cards; empty-store default keeps the historical 'USD'/zeros.
  const primary = byCurrency[0] ?? { currency: 'USD', gmv: 0, netRevenue: 0, aov: 0, paidOrders: 0, couponUsage: [], topProducts: [] };
  return {
    gmv: primary.gmv, netRevenue: primary.netRevenue, currency: primary.currency, aov: primary.aov,
    byCurrency,
    orderCounts,
    topProducts: primary.topProducts,
    couponUsage: primary.couponUsage,
    lowStock: lowStockRows,
  };
}

export async function __resetCommerce(): Promise<void> {
  await products.__clear();
  await orders.__clear();
  await coupons.__clear();
  await carts.__clear();
  await reservationDue.__clear();
  await refundLedger.__clear();
  await __clearProductFieldDefs();
  await __resetAffiliates();
}

// ── ADR 0296 P2 — saved payment methods (consent-to-save for one-click) ──────
// Stripe holds the instrument; this row holds ONLY the references + the consent
// timestamp. A contact deletion prunes it via the crmRecordLifecycle seam
// (registered in feature.ts).
//
// ADR 0875 D2 (architect B1) — keyed per SOURCE ORDER, not per contact. A guest's
// contact is whatever their typed email resolves to, so a contact-keyed row let an
// attacker who checked out with the victim's email reach the victim's saved card
// through their OWN valid one-click token. One-click now reads only the row captured
// from the very purchase it follows. Pre-0875 contact-keyed rows are never read
// (fail closed); erasure still finds them by `contactId`.
export interface SavedPaymentMethod {
  id: string; // `${tenantId}:${orgId}:order:${sourceOrderId}` (pre-0875: `${tenantId}:${orgId}:${contactId}`)
  tenantId: string; orgId: string; contactId: string;
  sourceOrderId?: string;
  stripeCustomerId: string;
  paymentMethodId: string;
  consentAt: string;
}
const savedPms = new DurableCollection<SavedPaymentMethod>('commerce:saved-pm', (r) => r.id, undefined, (r) => r.tenantId);
declareCollection('commerce:saved-pm', { // ADR 1169 P2
  owner: 'commerce', description: 'A saved Stripe payment method reference captured with consent from a paid order: contact, Stripe customer and payment method ids', tenantKey: 'indexed', pii: ['contactId', 'stripeCustomerId', 'paymentMethodId'], erasure: 'eraser', eraser: 'eraseCommerce', retention: { kind: 'permanent', reason: 'no TTL; deleted when its CRM contact is deleted or on subject erasure' },
  references: [{ field: 'contactId', target: 'crm:contact', onDelete: 'cascade' }],
});

const savedPmKey = (tenantId: string, orgId: string, orderId: string): string => `${tenantId}:${orgId}:order:${orderId}`;

/**
 * ADR 1170 P2 — the commerce data the commerce eraser reaches, for the access
 * export: orders the person placed (as contact) or created (as user), their
 * carts, and the payment methods saved for them. An order found ONLY by the
 * visitor key gives its id and that visit: a shared browser's key does not prove
 * whose name and address are on the order. Read only. A saved payment
 * method is shown without its provider ids (the person sees that a method was
 * saved and when they consented, not the Stripe references).
 */
export async function exportCommerceSubject(tenantId: string, subjectKey: string): Promise<{ orders?: Array<Order | Pick<Order, 'orderId' | 'source'>>; carts?: Cart[]; savedPaymentMethods?: Array<Omit<SavedPaymentMethod, 'stripeCustomerId' | 'paymentMethodId'>> }> {
  if (!tenantId || !subjectKey) return {};
  const orderRows = (await orders.listForTenantIndexed(tenantId)).flatMap((o): Array<Order | Pick<Order, 'orderId' | 'source'>> => {
    if (o.contactId === subjectKey || o.createdBy === subjectKey) return [o];
    return o.source?.visitorKey === subjectKey ? [{ orderId: o.orderId, source: o.source }] : [];
  });
  const cartRows = (await carts.listForTenantIndexed(tenantId)).filter((c) => c.userId === subjectKey);
  const pmRows = (await savedPms.listForTenantIndexed(tenantId))
    .filter((r) => r.contactId === subjectKey)
    .map(({ stripeCustomerId: _c, paymentMethodId: _p, ...rest }) => rest);
  return {
    ...(orderRows.length ? { orders: orderRows } : {}),
    ...(cartRows.length ? { carts: cartRows } : {}),
    ...(pmRows.length ? { savedPaymentMethods: pmRows } : {}),
  };
}

/** The saved method captured from THIS paid order (ADR 0875 D2), or null. */
export async function getSavedPaymentMethodForOrder(tenantId: string, orgId: string, orderId: string): Promise<SavedPaymentMethod | null> {
  const row = await savedPms.get(savedPmKey(tenantId, orgId, orderId));
  return row && row.tenantId === tenantId && row.orgId === orgId && row.sourceOrderId === orderId ? row : null;
}

/** Delete the person's saved payment methods, and withdraw the request to save one from
 *  their orders (ADR 0296 correction 2026-12-16): Stripe can deliver a payment again for
 *  days, and a request left on the order would save the method again. The requests go
 *  FIRST, then the rows are listed: `captureSavedPmFromPaidIntent` writes its row and then
 *  re-reads the request, so one of the two always removes a row written in between.
 *  Returns how many saved methods were deleted. */
export async function deleteSavedPaymentMethodsForContact(tenantId: string, contactId: string, guard?: SubjectEraserRowGuard): Promise<number> {
  if (!tenantId || !contactId) return 0;
  const own = guard ?? subjectEraserRowGuard('deleteSavedPaymentMethodsForContact');
  await own.row(async () => {
    for (const o of await orders.listForTenantIndexed(tenantId)) {
      if (o.contactId !== contactId || !o.pmSaveRequested) continue;
      await own.row(() => rewriteOrder(tenantId, o.orderId, (cur) => {
        if (cur.contactId !== contactId || !cur.pmSaveRequested) return null;
        const { pmSaveRequested: _withdrawn, ...rest } = cur;
        return rest; // `updatedAt` is left alone, as in `clearOrderSourceForSubject`
      }), o.orderId);
    }
  }, 'withdrawSaveRequests');
  let n = 0;
  for (const row of await savedPms.listForTenantIndexed(tenantId)) {
    if (row.contactId !== contactId) continue;
    await own.row(async () => { await savedPms.delete(row.id); n += 1; }, row.id);
  }
  if (!guard) own.done();
  return n;
}

/**
 * PRIV-1 (GDPR erasure) — ANONYMIZE the shipping snapshot on a subject's orders while
 * KEEPING the order + its financial totals + id + coarse region/country. An order is a
 * legally-retained financial record (tax law overrides erasure, Art. 17(3)(b)); the
 * reconciliation is to strip the personal identity, not delete the record. Clears the
 * directly-identifying fields (name, street, city, postalCode — a full postcode is
 * treated as identifying); keeps region/country (coarse geography for tax/reporting).
 * Idempotent (a re-run finds the fields already cleared). Best-effort, tenant-scoped.
 */
const REDACTED_ADDRESS = '[redacted]'; // `line1` is required on the type, so it also marks an already-anonymized address (idempotency guard).
/** The order with its address down to coarse geography (region/country, kept for tax and
 *  reporting), or null when there is no address or it is already redacted. `line1` is
 *  required on the type, so it carries the redaction marker. */
function withAddressRedacted(o: Order): Order | null {
  const s = o.shippingAddress;
  if (!s || s.line1 === REDACTED_ADDRESS) return null;
  const shippingAddress: NonNullable<Order['shippingAddress']> = {
    line1: REDACTED_ADDRESS,
    ...(s.region !== undefined ? { region: s.region } : {}),
    ...(s.country !== undefined ? { country: s.country } : {}),
  };
  return { ...o, shippingAddress, updatedAt: nowIso() };
}

/** R3 I1 (retention half) — GUEST shipping snapshots have NO subject key: a
 *  contactId-less order (ensureContact failed / anonymous checkout) can never
 *  be reached by `eraseSubject`, so its name+street PII would live forever.
 *  Retention is the backstop the DSAR lane structurally cannot be: past the
 *  window, the snapshot anonymizes REGARDLESS of linkage (same shape as the
 *  contact anonymizer — coarse region/country kept for tax/reporting, direct
 *  identifiers stripped, idempotent via the redaction marker). Contact-LINKED
 *  orders are deliberately excluded: their PII is DSAR-reachable and follows
 *  the contact's lifecycle, not a clock. Bounded per pass. */
export const GUEST_SHIPPING_RETENTION_DAYS = (() => {
  const raw = Number(process.env.OPENWOP_COMMERCE_GUEST_SHIPPING_RETENTION_DAYS);
  return Number.isFinite(raw) && raw >= 30 ? raw : 540; // ~18 months default
})();

export async function purgeStaleGuestShipping(now = Date.now(), maxPerPass = 200): Promise<number> {
  const cutoff = now - GUEST_SHIPPING_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  let purged = 0;
  // Guest-only, and past the window.
  const due = (o: Order): boolean => !o.contactId && !!o.shippingAddress && !(Date.parse(o.updatedAt ?? o.createdAt) > cutoff);
  for (const o of await orders.list()) {
    if (purged >= maxPerPass) break;
    if (due(o) && await rewriteOrder(o.tenantId, o.orderId, (cur) => (due(cur) ? withAddressRedacted(cur) : null))) purged += 1;
  }
  return purged;
}

export async function anonymizeOrderShippingForContacts(tenantId: string, contactIds: ReadonlySet<string>, guard?: SubjectEraserRowGuard): Promise<number> {
  if (!tenantId || contactIds.size === 0) return 0;
  const own = guard ?? subjectEraserRowGuard('anonymizeOrderShippingForContacts');
  let n = 0;
  for (const o of await orders.listForTenantIndexed(tenantId)) {
    if (!o.contactId || !contactIds.has(o.contactId)) continue;
    if (await own.row(() => rewriteOrder(tenantId, o.orderId, (cur) => (cur.contactId && contactIds.has(cur.contactId) ? withAddressRedacted(cur) : null)), o.orderId)) n += 1;
  }
  if (!guard) own.done();
  return n;
}

/** Erasure of `Order.source`: the visitor key and campaign go from every order of the
 *  contact or of the visitor key itself, and from those orders' paid events. The order
 *  stays (a financial record). `updatedAt` is left alone: a guest order's address is
 *  purged a fixed time after it (`purgeStaleGuestShipping`), and an erasure must not
 *  restart that clock. The order is cleared BEFORE its event, and `markAsPaid` re-reads
 *  the visit just before it writes the event, so a payment landing in between almost
 *  always records no visit. A few milliseconds remain: when this lists the events after
 *  that re-read and before that write, the event keeps the visit. Running the erasure
 *  again by the contact's id removes it.
 *  The orders are listed AGAIN once their visits are gone: a one-click child stored since
 *  the first listing copied its parent's, and `dropVisitTheParentLost` re-reads the parent
 *  after storing the child, so one of the two always clears it. */
export async function clearOrderSourceForSubject(tenantId: string, subjectKey: string, guard?: SubjectEraserRowGuard): Promise<number> {
  if (!tenantId || !subjectKey) return 0;
  const own = guard ?? subjectEraserRowGuard('clearOrderSourceForSubject');
  const theirs = (o: Order): boolean => o.contactId === subjectKey || o.source?.visitorKey === subjectKey;
  const orderIds = new Set<string>();
  const clearListed = async (): Promise<number> => {
    let cleared = 0;
    for (const o of await orders.listForTenantIndexed(tenantId)) {
      if (!theirs(o)) continue;
      orderIds.add(o.orderId);
      if (!o.source) continue;
      const written = await own.row(() => rewriteOrder(tenantId, o.orderId, (cur) => {
        if (!cur.source || !theirs(cur)) return null;
        const { source: _gone, ...rest } = cur;
        return rest;
      }), o.orderId);
      if (written) cleared += 1;
    }
    return cleared;
  };
  let n = await clearListed();
  if (n > 0) n += await clearListed();
  await own.row(() => clearOrderEventVisits(tenantId, orderIds), 'clearOrderEventVisits');
  if (!guard) own.done();
  return n;
}

/** Webhook-side capture: when a paid order requested pm-save and the intent
 *  carries the customer + payment_method ids, persist the reference row.
 *  Idempotent (fixed key); never throws (payment success must not depend on it).
 *  The request is read again AFTER the write: an erasure in between has withdrawn it, and
 *  then the row goes too. A re-read that fails also removes it, because a method is kept
 *  only while the request to keep it is known to stand. */
export async function captureSavedPmFromPaidIntent(order: Order, intent: { customer?: unknown; payment_method?: unknown }): Promise<boolean> {
  try {
    if (!order.pmSaveRequested || !order.contactId) return false;
    const customer = typeof intent.customer === 'string' ? intent.customer : '';
    const pm = typeof intent.payment_method === 'string' ? intent.payment_method : '';
    if (!customer || !pm) return false;
    const id = savedPmKey(order.tenantId, order.orgId, order.orderId);
    await savedPms.put({
      id,
      tenantId: order.tenantId, orgId: order.orgId, contactId: order.contactId, sourceOrderId: order.orderId,
      stripeCustomerId: customer, paymentMethodId: pm, consentAt: new Date().toISOString(),
    });
    let kept = false;
    try {
      const now = await getOrder(order.tenantId, order.orgId, order.orderId);
      kept = now?.pmSaveRequested === true && now.contactId === order.contactId;
    } finally {
      if (!kept) await savedPms.delete(id);
    }
    return kept;
  } catch {
    return false;
  }
}

/** GC-OC-2 (ADR 0296 review) — an SCA-challenged one-click child stays PENDING
 *  while the shopper confirms on-session; without this, the reservation-expiry
 *  sweep could cancel it mid-challenge and the late payment would land on a
 *  canceled order (the operator-refund path). Extends the child's reservation
 *  deadline to at least now + the SCA window (never shortens). */
export async function extendReservationForSca(tenantId: string, orgId: string, orderId: string): Promise<string | null> {
  const windowMs = (() => {
    const raw = Number(process.env.OPENWOP_COMMERCE_SCA_RESERVATION_MS);
    return Number.isFinite(raw) && raw >= 60_000 ? raw : 2 * 60 * 60 * 1000; // default 2h
  })();
  const target = new Date(Date.now() + windowMs).toISOString();
  const open = (o: Order | null): o is Order & { reservationExpiresAt: string } => o !== null && o.orgId === orgId && o.status === 'pending' && !!o.reservationExpiresAt;
  // Never over a payment that lands meanwhile (a `put` here could undo one).
  const extended = await rewriteOrder(tenantId, orderId, (o) => (open(o) && o.reservationExpiresAt < target ? { ...o, reservationExpiresAt: target, updatedAt: nowIso() } : null));
  if (!extended) {
    const cur = await getOrder(tenantId, orgId, orderId);
    return open(cur) ? cur.reservationExpiresAt : null; // already long enough, or no longer pending
  }
  try { await reservationDue.put({ orderId, tenantId, orgId, dueAt: target }); } catch { /* sweep falls back to the order row */ }
  return target;
}

/** ADR 0296 P3 — one-click children of a parent order (the chain-depth guard +
 *  the per-product duplicate guard read). */
export async function listChildOrders(tenantId: string, orgId: string, parentOrderId: string): Promise<Order[]> {
  return (await listOrders(tenantId, orgId)).filter((o) => o.parentOrderId === parentOrderId);
}

/** Data A+ assessment — redact an erased person's user id in `createdBy`; the row
 *  stays (the org's commercial record). Called by the commerce subject eraser. */
export async function scrubOrderCreator(tenantId: string, matches: (id: string) => boolean, marker: string, guard?: SubjectEraserRowGuard): Promise<number> {
  const own = guard ?? subjectEraserRowGuard('scrubOrderCreator');
  let n = 0;
  const theirs = (o: Order): boolean => typeof o.createdBy === 'string' && o.createdBy !== marker && matches(o.createdBy);
  for (const row of await orders.listForTenantIndexed(tenantId)) {
    if (theirs(row) && await own.row(() => rewriteOrder(tenantId, row.orderId, (cur) => (theirs(cur) ? { ...cur, createdBy: marker } : null)), row.orderId)) n += 1;
  }
  if (!guard) own.done();
  return n;
}

/** Data A+ assessment — redact an erased person's user id in `createdBy`; the row
 *  stays (the org's commercial record). Called by the commerce subject eraser. */
export async function scrubRefundCreator(tenantId: string, matches: (id: string) => boolean, marker: string): Promise<number> {
  let n = 0;
  for (const row of await refundLedger.listForTenantIndexed(tenantId)) {
    const v = row.createdBy;
    if (typeof v === 'string' && v !== marker && matches(v)) { await refundLedger.put({ ...row, createdBy: marker }); n += 1; }
  }
  return n;
}

/** Data A+ assessment — redact an erased person's user id in `actor`; the row
 *  stays (the org's commercial record). Called by the commerce subject eraser. */
export async function scrubStockMovementActor(tenantId: string, matches: (id: string) => boolean, marker: string): Promise<number> {
  let n = 0;
  for (const row of await stockMovements.listForTenantIndexed(tenantId)) {
    const v = row.actor;
    if (typeof v === 'string' && v !== marker && matches(v)) { await stockMovements.put({ ...row, actor: marker }); n += 1; }
  }
  return n;
}
