# ADR 1327 — Checkout address, honest paid status, tax settings and reorder (Campaign Studio COM-01, COM-02, COM-11)

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: **COM-01** (R2) products, prices, tax, coupons and refunds; **COM-02** (R2)
hosted checkout; **COM-11** (R3) reorder. Extends ADR 0177, 0221, 0238, 0250, 0875, 0877.

## Context

Checked on `origin/main` at `f3d6e28813`. Paths are under `backend/typescript/src/` unless
they start with `frontend/`.

Already shipped and not touched here: the catalog and orders, coupon on/off
(`features/commerce/routes.ts:501`), coupon delete (`commerceService.ts:1184`), full and
partial refunds, the hosted Stripe page, and the funnel's idempotency key
(`frontend/react/src/features/funnels/viewer/FunnelOfferPanel.tsx:65`).

| Open gap | Evidence |
|---|---|
| No buyer address | The checkout route accepts `shippingAddress` (`commerce/routes.ts:601`) and `createOrder` passes it to `quoteTaxAndShipping` (`commerceService.ts:1704`). Neither `StorefrontPage.tsx` nor `FunnelOfferPanel.tsx` asks for one, so carrier rates and address-based tax never run for a real buyer. |
| Tax and shipping cannot be set | `taxShipping.ts:87` reads `commerce.flatTaxRatePercent`, `flatShippingMinor` and `shipFrom` from the governance policy. `PUT /governance/policy` accepts only the two approval thresholds (`routes/governance.ts:387-402`). No route writes the tax fields and no screen shows them. The policy is also per workspace and superadmin-only, so an agency cannot give each client its own rate. |
| The buyer sees the total late | Tax and shipping are known only after the order exists. |
| The buyer needs a real paid page | The order page reads the order itself, not the address in the browser |
| No reorder | No reorder path in `features/commerce` or the storefront (searched `reorder`, `buy again`; the only match is the seller's low-stock chain). |

### Boundaries audit

| Need | Owner reused |
|---|---|
| Price, stock, coupon, tax for an order | `createOrder` (`commerceService.ts:1790`), `quoteTaxAndShipping` (`taxShipping.ts:72`) |
| Charge gate | `resolveStorefrontSettlement` (`commerce-connect/storefrontSettlement.ts:114`) |
| Hosted payment | `createStripeOrderCheckoutSession` (`host/stripe/stripeApi.ts:318`) |
| Proof the browser owns an order | `mintOneClickToken` / `verifyOneClickToken` (`commerce/oneClickToken.ts:27`), 24 hours |
| Long-lived buyer view | the `commerce_order` share link minted in `markAsPaid` (`commerceService.ts:2059`) and proved by `assertLiveLinkFor` (`sharing/sharingService.ts:1149`) |
| Buyer view of a shared resource | `SharedSharePage.tsx:284` renders `SharedQuoteView`; the order view follows it |
| Address privacy | `purgeStaleGuestShipping` (`commerceService.ts:2770`), `anonymizeOrderShippingForContacts` (`:2782`) |

## Decision

### D1 — one new store, `commerce:settings`

A row per `(tenantId, orgId)`: `{ taxRatePercent?, taxLabel?, flatShippingMinor?, shipFrom?,
collectAddress: 'physical' | 'always' | 'never', invoiceSeq?, updatedBy, updatedAt }`.

**Why a new store.** The governance policy is one row per workspace, written only by a
superadmin; a client's tax rate belongs to the client and its editor. No collection in
`features/commerce` or `commerce-connect` holds per-org settings
(`commerce-connect:fee-config` is the platform's fee). The brand and org records are not
money settings.

Read order: org settings, then the governance policy, then zero. A store with no row prices
exactly as today. `GET` and `PUT ${BASE}/settings` join the existing route family:
`workspace:read` and `workspace:write` in the org, audited with `recordCommerceAction`.
Rates are 0 to 100 with at most three decimals. Money is whole minor units.

### D2 — the address step

The storefront and the funnel checkout ask for country, address, city, region and postal
code when the cart needs it. The public product read carries `needsAddress`, computed by the
server from the settings and the product type. A new helper, `checkoutNeedsAddress`, is used
by the public read, the preview and the checkout.

The server refuses a missing address with `400 address_required` **only when a settings row
exists**, so the backend can deploy before the screens without breaking live stores. Saving
settings is what turns enforcement on.

### D3 — the total before payment

`POST /public-store/:orgId/checkout` accepts `preview: true`. It runs the same validation and
pricing and returns `{ subtotal, discount, taxLines, taxTotal, shippingCost, charge, currency }`.
It creates no order, contact, stock hold or Stripe object. To make drift impossible, the
pricing block inside `createOrder` is extracted to `priceOrderDraft` and both callers use it.
A failed provider quote falls back to the flat rate and says `estimated: true`; the paid
amount is still the order's own.

### D4 — paid status comes from the server

`POST /public-store/:orgId/orders/:orderId/status` takes the `oc` token (or the funnel `ft`
token) in the body and returns `{ status, charge, currency }`, nothing else. A wrong token is
the same `404` as a missing order. The storefront shows "Confirming your payment" until the
answer is `paid`, polls at most 10 times in 30 seconds, then says the receipt will come by
email. `?paid=1` alone never shows success. The quote success URL starts carrying `oc` too.

### D5 — the buyer's order page and reorder

The `commerce_order` share view gains structured fields (lines, totals, status) next to its
markdown, still with no name, address, email or payment id, and a `SharedOrderView`.

"Buy these again" posts the share token to `POST /public-store/:orgId/orders/:orderId/reorder`:

1. `assertLiveLinkFor(token, 'commerce_order', orderId, orgId)`.
2. Build lines from the old order. Drop anything inactive, unlisted or out of stock and list
   it as `unavailable`. If nothing is left, `409 nothing_to_reorder`.
3. `createOrder` with `buyerVerified: false`, `activeOnly: true`, today's prices, no old
   coupon, no saved address, `reorderOf: orderId`.
4. Open a hosted Checkout page through the charge gate.

It **never charges a saved card**: the link is in an email and may be forwarded. The view
shows today's prices and marks each change before the buyer continues. The new order keeps
the contact link, because the seller's record needs it, and the view never reveals it.

`reorderOf` is an additive field on `Order`; it is provenance only.

## Feature matrix

| # | Row | Verdict |
|---|---|---|
| 1 | Package | Extends `features/commerce`; `funnels` viewer and `sharing` view reuse it |
| 2 | Toggle and admin UI | Existing `commerce` toggle. New **Settings** tab on `/commerce` |
| 3 | Workflow surface | No new method |
| 4 | Node pack | None |
| 5 | AI chat | None. The assistant does not edit tax |
| 6 | Agent pack | None |
| 7 | Public surface | Three `public-store` calls, on the already public prefix (`middleware/auth.ts:504`) |
| 8 | RBAC and isolation | Editors write settings; buyers prove an order with a token; tenant always comes from the org row |
| 9 | Replay and fork | A forked run never reaches these routes; `stripeRequest` keeps its effect guard |
| 10 | Frontend | `ui/` components, four locales, keyboard and screen reader labels on every field |

## RFC verdict

None. Host-extension routes under `/host/openwop-app/*` and host records.

## Security, privacy and money

- **Money review (P1, P2, P4):** the review lane's payments area must pass, plus a check
  against Stripe's current docs. The reviewer confirms the charge equals
  `orderChargeTotal`, the Connect fee stays on goods only (`feeBaseMinor`), and
  `adr0877-charge-gate-ratchet` still lists only `features/commerce/routes.ts`.
- Address data follows today's rules: anonymised on erasure and purged for stale guest
  orders. Preview stores nothing. Addresses never enter audit rows, host events or logs.
- `commerce:settings` is declared with `declareCollection`, holds no buyer data, joins the
  tenant export, and `updatedBy` is scrubbed with the other actor fields.
- Public calls use the existing per-IP write budget.

## Alternatives

- **Let Stripe collect the address and compute tax** (`automatic_tax`). Rejected for now: the
  order total is frozen and checked against the payment before fulfilment, so Stripe adding
  tax later would fail that check on every order.
- **Widen the governance route.** Rejected: superadmin-only and one rate per workspace.
- **A buyer account.** Rejected: the share link already proves the order.

## Phases

| Phase | One PR | Files | Done when | Tests to extend, and the sabotage |
|---|---|---|---|---|
| P1 | Settings store, routes, tab; `taxShipping` reads it | `commerce/settings.ts`, `taxShipping.ts`, `routes.ts`, `dataExport.ts`, `CommercePage.tsx`, 4 locales | An editor sets 8.25 % and the next order carries it; another client's order does not; no row means today's result | `commerce-followon-b.test.ts`, `adr1185-iso10-cross-tenant-routes.test.ts`. Sabotage: read the policy before the org row; the two-client case goes red |
| P2 | `priceOrderDraft`, preview, address step on storefront and funnel | `commerceService.ts`, `routes.ts`, `StorefrontPage.tsx`, `FunnelOfferPanel.tsx` | Preview equals the order's charge to the cent; preview writes nothing; the address is asked only when needed | `commerce-route.test.ts`, `commerce-money-truth.test.ts`, `storefrontRefusals.test.tsx`, `funnelMoneySteps.test.tsx`. Sabotage: drop shipping from preview; the equality case goes red |
| P3 | Server-confirmed status | `routes.ts`, `StorefrontPage.tsx`, `FunnelViewerPage.tsx` | A forged `?paid=1` never shows success | `adr0875-commerce-trust-live.test.ts`, `storefrontRefusals.test.tsx`. Sabotage: skip the token check; the wrong-token case goes red |
| P4 | Order view and reorder | `shareResolver.ts`, `routes.ts`, `sharing/SharedOrderView.tsx`, `SharedSharePage.tsx` | Reorder re-prices, reports missing items, opens hosted payment, never uses a saved card | `commerce-phase-d.test.ts`, `commerce-one-click.test.ts`, `sharedViewerUpgrade.test.tsx`. Sabotage: pass the old unit prices; the price-change case goes red |

No live charge is made in any phase without the user's go. Tests use the Stripe stub.

## Dependencies and overlaps

- P1 comes first; ADR 1331 uses `invoiceSeq`.
- `StorefrontPage.tsx` and `FunnelViewerPage.tsx` are also changed by the click-map branch
  (PR 7277). Land after it.
- `commerceService.ts` is also changed by ADR-1296 P2 (COM-13).

## Open questions (default chosen)

- Tax-inclusive prices? **No** in this ADR; prices exclude tax and the page says so.
- Several rates per region? **No.** A connected tax provider covers it.
- Reorder link lifetime? **The share link's own 90 days.**
