/**
 * E-Commerce (ADR 0177) — a new feature-package reversing the roadmap's commerce cut
 * ADDITIVELY (Phase 1 = product catalog + order lifecycle, payment demo-mode). Composes
 * CRM (customer = contactId) + Media (images/downloads = tokens); depends on them, never
 * the reverse — preserving the cut's "CRM ships without commerce" invariant. Toggle OFF ⇒
 * zero behavior change. Host-extension — no wire, no RFC.
 *
 * @see docs/adr/0177-e-commerce.md
 */
import { subjectKeyForms } from '../../host/subjectErasureRedaction.js';
import { scrubOrderCreator, scrubRefundCreator, scrubStockMovementActor } from './commerceService.js';
import { scrubQuoteCreator, scrubQuoteRevisionActor } from './quotes.js';
import { scrubPriceListCreator } from './pricing.js';

import { registerProductSourceVerifier } from '../media/mediaService.js';
import { isProductSource } from './productMedia.js';
import type { BackendFeature } from '../types.js';
import { registerCommerceRoutes } from './routes.js';
import { registerCommerceUcpRoutes } from './ucp/routes.js';
import { registerUcpBuyerRoutes } from './ucpBuyer/routes.js';
import { registerCommerceAgentTools } from './agentTools.js';
import { registerCommerceBuyerAgentTools } from './ucpBuyer/agentTools.js';
import { registerToggleDefault } from '../../host/featureToggles/registry.js';
import { buildCommerceSurface, COMMERCE_SURFACE_POLICY } from './surface.js';
import { registerCommerceTransactionalTemplates } from './transactionalTemplates.js';
import { startCommerceReservationSweep } from './reservationSweep.js';
import { startCatalogIndexSweep } from './catalogIndexSweep.js';
import { backfillAffiliateLedger } from './affiliate.js';
import { stopChargesUnderHold, eraseSubscriptionsForContact, exportCommerceSubscriptions, registerSubscriptionRecurrence, registerProductDeletionCleanup, scrubProductSubCreator } from './subscriptions.js';
import { onCrmRecordDeleted } from '../../host/crmRecordLifecycle.js';
import { registerHeldErasureChargeStop, registerSubjectEraser, subjectEraserRowGuard, SubjectEraserNeedsOperatorError } from '../../host/subjectErasure.js';
import { registerSubjectExporter } from '../../host/subjectExport.js';
import { exportCommerceSubject } from './commerceService.js';
import { deleteSavedPaymentMethodsForContact, anonymizeOrderShippingForContacts, clearOrderSourceForSubject, deleteCartsForUser, catalogIndexGauge } from './commerceService.js';
import { registerIntegrityGauge } from '../../host/integrityGauges.js';
import { registerCommerceAssetGrantProvider } from './assetGrantProvider.js';
import { productGridResolver } from './productGrid.js';
import { registerContentSectionResolver } from '../../host/contentDataSources.js';
import { registerFeatureDataPagedExporter } from '../../host/featureDataExport.js';
import { exportCommerceDataPage } from './dataExport.js';
import { commerceAppMigrations } from './appMigrations.js';
import { registerCommerceShareResolvers } from './shareResolver.js';
import { commerceDemo } from './demoSeeders.js';

/** The marker an erased person's acting-user id becomes (same as CRM's ERASED_VALUE). */
const ERASED_ACTOR = 'erased:subject';

export const commerceFeature: BackendFeature = {
  id: 'commerce',
  demo: commerceDemo, // ADR 1241 S4 — this feature's example-data seeders
  registerRoutes: (deps) => {
    registerCommerceShareResolvers(); // core-shrink S2 — this feature owns its share-link resolver(s)
    registerProductSourceVerifier(isProductSource); // ADR 0945 P2 — media's product-hint check asks the catalog
    registerFeatureDataPagedExporter('commerce', exportCommerceDataPage); // ADR 0820 §7 + ADR 1110 P3 — read-only, paged export, served after a plan lapse
    registerIntegrityGauge('commerce-catalog-index', catalogIndexGauge); // ADR 1110 D1 — drift + pending intents, daily
    registerContentSectionResolver('productGrid', productGridResolver); // a page's product grid, drawn on the server
    registerCommerceAssetGrantProvider(); // ADR 1122 P1b — listed products grant their images
    registerCommerceRoutes(deps);
    // ADR 0447 D3 — opening-balance backfill: frozen `balanceOwed` values become
    // deterministic ledger rows. Idempotent by row key (never a sentinel), so
    // running every boot is safe until the field is deleted in P3. Best-effort:
    // a backfill hiccup must never block boot (reads fall back to zero-net
    // ledger + the export cross-check catches a miss).
    void backfillAffiliateLedger().catch(() => undefined);
    // MERCH-E (ADR 0279) — register the billing invoice.paid → recurring-order bridge
    // (billing fires the seam; commerce never imports back the other way).
    registerSubscriptionRecurrence();
    // grade-data — cancel active subscriptions when their product is deleted, so no
    // live recurring subscription outlives its product (product-lifecycle seam).
    registerProductDeletionCleanup();
    // C5 — the reservation-expiry sweep (publishSweep pattern: feature-owned,
    // bounded, unref'd; releases stock held by unpaid expired orders).
    startCommerceReservationSweep();
    startCatalogIndexSweep(); // ADR 1110 — index repair, background builds, hourly drift check
    // ADR 0296 P2 — a deleted CRM contact must not leave a charge-capable saved
    // payment reference behind (PRUNE: live capability, not historical data).
    onCrmRecordDeleted('commerce-saved-pm', async (e) => {
      if (e.entity === 'contact') await deleteSavedPaymentMethodsForContact(e.tenantId, e.recordId);
    });
    // PRIV-1 (GDPR right-to-erasure) — commerce's subject data reachable by `eraseSubject`.
    // ANONYMIZE the order shipping snapshot (keep the financial record — legal tax
    // retention) and DELETE saved payment methods for the subject's contactId. Best-effort
    // per the seam contract. The subjectKey is matched as a contactId DIRECTLY: an erasure
    // keyed by a CDP sessionKey would need the `analytics:identity-link` to resolve it, but
    // the analytics eraser DELETES that link in the same fan-out (erasers run in registration
    // order), so a read here would race — resolving a session-keyed subject to its orders
    // needs `eraseSubject` to expand the identity graph UPFRONT (a host-seam follow-up;
    // recorded as PRIV-2). A contactId-keyed erasure — the CRM-contact-erasure case — is
    // fully covered here.
    // EM-4b (review HIGH-2) — and DELETE the subject's carts. `commerce:cart` had
    // no eraser at all; it was invisible to the ADR 0464 gate only because
    // `interface Cart` is declared on ONE LINE, and the moment the gate's signal
    // regexes were de-anchored it started reporting the store COVERED (that check
    // resolves at feature-DIRECTORY level, and this very function is the eraser it
    // was crediting). The subjectKey is a USER id on this lane — see
    // `deleteCartsForUser` for why a contactId-shaped key correctly matches nothing.
    // ADR 1170 P2 — the access-export mirror of the eraser below.
    registerSubjectExporter(exportCommerceSubject, { mirrors: ['eraseCommerce'] });
    registerSubjectExporter(exportCommerceSubscriptions, { mirrors: ['eraseCommerce'] });
    registerSubjectEraser(async function eraseCommerce(tenantId, subjectKey) {
      const contactIds = new Set<string>([subjectKey]);
      // ADR 1237 P5 — one order that cannot be rewritten must not keep the person's
      // other orders, cards and carts. Every leg runs; `done()` then reports the failure.
      const guard = subjectEraserRowGuard('eraseCommerce');
      await guard.row(() => anonymizeOrderShippingForContacts(tenantId, contactIds, guard), 'anonymizeOrderShippingForContacts');
      await guard.row(() => clearOrderSourceForSubject(tenantId, subjectKey, guard), 'clearOrderSourceForSubject');
      await guard.row(() => deleteSavedPaymentMethodsForContact(tenantId, subjectKey, guard), 'deleteSavedPaymentMethodsForContact');
      await guard.row(() => deleteCartsForUser(tenantId, subjectKey), 'deleteCartsForUser');
      // Data A+ assessment — the person's user id as the acting user on orders,
      // refunds, stock movements, quotes, quote revisions, subscriptions and price
      // lists. Rows stay (commercial and accounting records); the id is redacted.
      const { forms } = subjectKeyForms(subjectKey);
      const isThem = (id: string): boolean => forms.has(id);
      await guard.row(() => scrubOrderCreator(tenantId, isThem, ERASED_ACTOR, guard), 'scrubOrderCreator');
      for (const scrub of [scrubRefundCreator, scrubStockMovementActor, scrubQuoteCreator, scrubQuoteRevisionActor, scrubProductSubCreator, scrubPriceListCreator]) {
        await guard.row(() => scrub(tenantId, isThem, ERASED_ACTOR), scrub.name);
      }
      // ADR-1328 D7 — LAST, because it waits on Stripe and an eraser has a time limit: a
      // slow Stripe must not keep the legs above. It stops the buyer's charges before it
      // clears their id; a refusal fails the row, so the erasure reports itself incomplete.
      const subscriptions = await guard.row(() => eraseSubscriptionsForContact(tenantId, subjectKey, guard), 'eraseSubscriptionsForContact');
      try { guard.done(); } catch (err) {
        throw subscriptions?.needsOperator ? new SubjectEraserNeedsOperatorError('stripe', err) : err;
      }
      return subscriptions?.atStripe ? { keptOutside: 'stripe' } : undefined;
    });
    // ADR 1328 D7 — when a legal hold refuses that erasure, the charges stop all the same.
    registerHeldErasureChargeStop('commerce', stopChargesUnderHold);
    // ADR 0905 D6 — the transactional transport (the brokered spine) is registered by
    // the `email` feature now, which owns it; commerce only sends through the host seam,
    // and registers its own kinds on the host registry.
    registerCommerceTransactionalTemplates();
    // ADR 0178 — UCP server adapter (agentic commerce). A DISTINCT toggle (`commerce-ucp`,
    // OFF) gates the UCP surface; `commerce` itself is unchanged and runs without it. The
    // UCP routes PROJECT commerce (no new order/cart store) — see docs/adr/0178.
    registerCommerceUcpRoutes(deps);
    // ADR 0188 — the UCP BUYER half (outbound agentic shopping). Distinct toggle;
    // the checkout money gate (org cap + ALWAYS approval) lives in the service.
    registerUcpBuyerRoutes(deps);
    // CFP-1 (CHAT-FIRST-PORT-AUDIT #1) — project the honest, money-safe subset of
    // the Store Assistant + Procurement Concierge allowlists into REAL conversational
    // agent tools (ADR 0308 seam). Toggle honesty + org RBAC live inside each run();
    // NO tool moves money or completes a purchase (the service keeps the money gate).
    registerCommerceAgentTools();
    registerCommerceBuyerAgentTools();
    registerToggleDefault({
      id: 'commerce-ucp-buyer',
      label: 'UCP buyer (agent purchasing)',
      description:
        'Let this host\'s agents/workflows shop EXTERNAL UCP merchants: discover, search, cart, and — only after a human sign-off AND under the org spend cap (OPENWOP_UCP_BUYER_ORG_CAP_MINOR, fail-closed at zero) — place demo-mode AP2 purchases and track them. The host is the payer; the merchant stays Merchant of Record.',
      category: 'Commerce',
      status: 'off',
      bucketUnit: 'tenant',
      salt: 'commerce-ucp-buyer',
    });
    registerToggleDefault({
      id: 'commerce-ucp',
      label: 'Universal Commerce Protocol (UCP)',
      description:
        'Expose the commerce catalog/cart/checkout/orders as a UCP-conformant Shopping surface so external AI agents can transact against this merchant (ucp.dev). Projects commerce (no new store); OAuth-2.0 client-credentials identity; the merchant stays Merchant of Record; AP2 payments are demo-mode. Third-party protocol — advertised at UCP’s own discovery, never on the OpenWOP wire.',
      category: 'Commerce',
      status: 'off',
      bucketUnit: 'tenant',
      salt: 'commerce-ucp',
    });
  },
  // ADR 0177 Phase 2 — `ctx.features.commerce` (products/orders reads + create-order).
  // ADR 0875 D5 — the writers ask what their HTTP doors ask (COMMERCE_SURFACE_POLICY).
  surface: { id: 'commerce', build: buildCommerceSurface, orgPolicy: COMMERCE_SURFACE_POLICY },
  requiredPacks: [
    'feature.commerce.nodes',
    'vendor.openwop-app.commerce.agents',
    'feature.commerce.buyer.nodes',
    'vendor.openwop-app.commerce.buyer.agents',
  ],
  hostContributions: { appMigrations: commerceAppMigrations }, // ADR 1241 S4 — this feature's app-migration bodies
  toggleDefault: {
    id: 'commerce',
    label: 'E-Commerce',
    description:
      'Product catalog (physical/digital/service + variants) and orders with a fulfillment lifecycle. Product images & digital downloads ride Media tokens; the customer links to a CRM contact. Payment is demo-mode (records an external payment intent — no live capture yet).',
    category: 'Commerce',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'commerce',
  },
  // Hard dep: orders link to CRM contacts and the service imports the CRM store
  // (`../crm`), so E-Commerce cannot function without the CRM core (ADR 0194
  // disable-lock).
  dependsOn: ['crm'],
  // Core-shrink Wave 2 (ADR 1241 P5, W2d2; user decision U3) — billing left core.
  // This package reads billing's Stripe secret ref and signature check and registers
  // on its subscription-invoice hook, and its Stripe events arrive only on billing's ONE webhook. So every
  // build that ships it must ship billing: without it the charge path compiles while
  // nothing applies the events. Build scope only: no disable-lock on billing's toggle.
  buildRequires: ['billing'],
  // ADR 0877 — SOFT: live storefront checkout for a non-operator tenant settles
  // through its Commerce Connect account. With commerce-connect OFF the store is
  // demo (no charge), never broken — so this is a recommendation, not a lock.
  recommends: ['commerce-connect'],
};
