# ADR 1328 — Buyer subscriptions, payment plans and easy cancel (Campaign Studio COM-06, COM-12)

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: **COM-06** (R2) subscription, instalment and pay-what-you-want pricing;
**COM-12** (R2) easy cancel and renewal notice. Extends ADR 0279 and 0450.

## Context

Checked on `origin/main` at `f3d6e28813`. Paths are under `backend/typescript/src/`.

**Can shoppers cancel a subscription themselves today? No.** The only cancel is
`DELETE ${BASE}/subscriptions/:subscriptionId`, which needs `workspace:write`
(`features/commerce/routes.ts:556`). The Stripe portal in `features/billing` is for the
workspace's own plan. ADR 0279 planned a portal for shoppers; it was never built.

Other gaps found:

| Gap | Evidence |
|---|---|
| Shoppers cannot subscribe | `POST ${BASE}/subscriptions` is editor-only (`routes.ts:520`); no public route exists |
| The live path collects no card | `createStripeSubscription` (`host/stripe/stripeApi.ts:380`) creates a customer and a subscription with no payment method |
| Stripe-side changes are ignored | A product subscription's `customer.subscription.*` event stops at "not this tenant's plan" (`features/billing/billingService.ts:1850`), so past due or cancelled-at-Stripe never reaches our row |
| No renewal notice and no record of the agreed terms | `ProductSubscription` (`commerce/subscriptions.ts:41`) has neither |
| Erasing a buyer and their subscription | An erasure must end the subscription first. Set out in PR #7295 |

### Boundaries audit

| Need | Owner reused |
|---|---|
| Subscription record and cycles | `subscribeToProduct`, `runSubscriptionCycle`, `cancelSubscription` (`subscriptions.ts:90,169,214`) |
| Renewal clock | Stripe `invoice.paid` through `setSubscriptionInvoiceHook` (`billing/subscriptionInvoiceHook.ts:29`) |
| Charge gate | `resolveStorefrontSettlement` (`commerce-connect/storefrontSettlement.ts:114`) |
| Money client | the one client, `host/stripe/stripeApi.ts` |
| Email | `registerTransactionalTemplate`, `sendTransactional`, `transactionalEmailReady` (`host/transactionalEmail.ts:121,185,62`) |
| Buyer capability link | the HMAC pattern in `commerce/oneClickToken.ts` |
| Daily work | the existing tick in `commerce/reservationSweep.ts` |

## Decision

### D1 — price models on the product

`Product.subscription` gains `terms?: string` (buyer-readable cancellation terms). Two
additive fields join it:

- `paymentPlan?: { payments: 2..24, interval, amountMinorEach }`. The product page always
  shows the plan's total beside the pay-once price.
- `payWhatYouWant?: { minMinor, suggestedMinor? }`. The server checks the buyer's amount
  against `minMinor` and a fixed ceiling, and passes it as `unitPriceOverride`. Below the
  minimum is `400 price_below_minimum`. Zero is allowed only as a free order that never
  opens Stripe. Coupons and promotions do not apply to a buyer-chosen price.

A product has at most one of `subscription`, `paymentPlan` and `payWhatYouWant`.

### D2 — hosted subscribe

`POST /public-store/:orgId/subscribe` takes `{ productId, interval | plan, email, name?,
termsAccepted: true, idempotencyKey }`.

1. Resolve the settlement. `demo` records a demo subscription, as today.
2. If `transactionalEmailReady` is false, refuse with `409 renewal_notice_unavailable`. We do
   not sell a renewal we cannot warn about.
3. Write the row as `pending`, with the first order `pending`, and store
   `consent: { termsHash, termsText, price, interval, at }`.
4. Open a hosted page with a new helper, `createStripeSubscriptionCheckoutSession`, in the one
   client. It takes only a `StorefrontCharge`, uses `mode=subscription`, and on the Connect
   lane sets the destination, `on_behalf_of` and `application_fee_percent` inside
   `subscription_data`, matching `createStripeSubscription` today.

Session and subscription metadata carry `productSubscriptionId`, `tenantId` and `orgId`.
They **do not** carry `orderId`: the storefront webhook would try to mark that order paid
with no payment intent.

**Binding.** The invoice hook gains `productSubscriptionId`, read from the subscription
metadata Stripe puts on the invoice. On the first `invoice.paid`, commerce reads the
subscription back with `getStripeSubscription`, checks tenant, org, product subscription id,
amount and currency, and then compare-and-swaps `stripeSubscriptionId` onto the `pending`
row. Only then does `runSubscriptionCycle` run. A mismatch is logged, applied to nothing and
shown as an exception. The browser's return is never proof of payment.

`createStripeSubscription` stays for the editor route but is refused on live lanes with
`409 use_hosted_subscribe`, because it cannot collect a card.

### D3 — Stripe is believed about status

A second hook in `subscriptionInvoiceHook.ts` hands `customer.subscription.updated` and
`.deleted` to commerce at the `!isPlan` branch, before it returns. The webhook URL, both
secrets and the routing order do not change. `status` becomes `pending | active | past_due |
canceled`, plus `cancelAtPeriodEnd` and `currentPeriodEnd` copied from Stripe. A late event
cannot revive a `canceled` row. Failed-card retries remain Stripe's job.

### D4 — a payment plan ends itself

When a plan's subscription is bound, the host sets its end at Stripe right after the last
payment's period, with no proration. If that call fails, the hook throws, so Stripe delivers
again; the daily pass also re-checks any bound plan with no end date. A cycle past
`payments` is refused and raised as an exception. The end is set at the **start**, so a
missed webhook later can never cause an extra charge.

A buyer can stop future plan payments with the same cancel link. The seller sees the unpaid
balance; the product does not chase it.

### D5 — cancel in two clicks

Every subscription email has a manage link to `/store/:orgId/subscription#s=<id>&t=<token>`.
The token is an HMAC with its own domain over tenant, org, subscription id and the row's
`manageEpoch`. It lives as long as the subscription and dies when the epoch changes. It sits
in the URL fragment, so it reaches no server log.

The page shows product, price and next charge, with **Cancel subscription** and one
confirmation. No survey, offer, phone call or sign-in comes first. An optional reason can be
given afterwards. `POST …/subscriptions/:id/cancel` cancels at the period end through a new
helper, `setStripeSubscriptionCancelAtPeriodEnd`: the buyer keeps what they paid for. "Undo"
works until that date. Stripe is told first; if Stripe fails the page says so and never shows
"cancelled". A confirmation email follows.

A lost link: the page has "Email me my link". It always gives the same answer, and it sends
only to the address on the linked contact.

This page works when the `commerce` toggle is off or a plan has lapsed. Stopping a charge is
never paywalled.

### D6 — renewal notice

A daily pass on the existing sweep reads live, active rows and sends
`commerce.subscription-renewal` before `currentPeriodEnd`: 2 days (weekly), 7 (monthly and
quarterly), 30 (yearly). It states product, amount, date and the cancel link. `noticeFor:
<periodEnd>` is set by compare-and-swap after the send is accepted, and the send's
idempotency key is the subscription plus period, so restarts do not send twice. A send that
still fails one day before renewal becomes an exception for the owner. These are service
messages, so they ignore marketing opt-out but still respect hard bounces.

### D7 — erasure stops the charge

`eraseCommerce` cancels the contact's live subscriptions at Stripe **now**, not at period
end, then clears `contactId` and the consent text's personal parts. If Stripe refuses, the
erasure reports incomplete and is retried; it never reports success while a charge
continues. The subject export lists subscriptions, consent and notices.

When the subscription is in a Stripe account the host no longer has a key for, the host's
operator, and only the operator, may confirm that it has ended. Stripe must answer 404 at
that moment, a reason is required, and the audit entry is written first. A legal hold still
keeps the link.

**A legal hold never keeps a charge running (owner decision, 2026-12-25).** When someone asks
to be deleted and a hold is on, the app stops charging them and keeps their records, whichever
came first. A request the hold refuses stays refused and erases nothing. It cancels the
person's subscriptions at Stripe now and keeps every row and the link to them.

- Only the hold's refusal does this, after the erasure's own permission checks.
- The person is matched as the erasure matches them, but read only, so a merged contact stays
  merged. If the match is not certain, nothing is cancelled and the answer says so. An email
  that two unmerged contacts of one client list is not certain, and neither is a phone number
  that two unmerged contacts anywhere in the workspace list. (The erasure itself still follows
  the contact saved last in each client.) A request by contact id or by the person's own email
  then stops only that person. *Cost:* someone who is in two clients with the same phone but
  different emails is stopped only in the client named; the other needs its own request.
- "Stop their charges" on the Consent page is a request of its own (`POST
  …/subjects/:subjectKey/stop-charges`). It checks the hold when it runs. With no hold it
  answers 409 and does nothing. It can never erase, whatever happens to the hold meanwhile.
- The audit entry (who asked, held since when) and the owed cancellation are written before
  Stripe is called. The erasure sweep retries it. It never finishes the erasure: that needs a
  new request after the hold.
- The answer says both things: the deletion waits for the hold, and the charge has stopped or
  has not.
- No refund. That is a separate decision.

Not covered: deleting your own account under a hold is refused before its billing step, so the
workspace's own plan keeps renewing.

## Feature matrix

| # | Row | Verdict |
|---|---|---|
| 1 | Package | Extends `features/commerce`, two hooks in `features/billing` |
| 2 | Toggle and admin UI | Existing `commerce`; new **Subscriptions** tab on `/commerce` |
| 3 | Workflow surface | Read-only `listSubscriptions`, `getSubscription`, classified in `COMMERCE_SURFACE_READS` |
| 4 | Node pack | `list-subscriptions` in `feature.commerce.nodes`. No cancel or subscribe node |
| 5 | AI chat | Same read as a chat tool sharing the route's access check |
| 6 | Agent pack | Existing Store Assistant gains the read |
| 7 | Public surface | Subscribe, manage read, cancel, undo and send-link under `public-store` |
| 8 | RBAC and isolation | Buyer token binds tenant, org and subscription; editors keep the current cancel |
| 9 | Replay and fork | New Stripe helpers go through `stripeRequest` and its effect guard; a fork cannot subscribe, cancel or email |
| 10 | Frontend | Product page, manage page, tab; four locales; plain wording |

## RFC verdict

None. Stripe webhooks and host routes are not OpenWOP wire.

## Authorization, consent, replay and money review

**P1 to P4 need the payments review**: the review lane's payments area with a sabotage
witness, a check of Stripe's current docs for hosted subscriptions, fees and end dates, and
the invariants of ADR 0176, 0385 and 0877. `adr0877-charge-gate-ratchet` gains the new
creator, allowed only in `features/commerce/routes.ts`. **No live subscription is opened, on
any account, without the user's go.**

The terms box is unticked. Refusal costs nothing. Consent stores the exact words shown.

## Alternatives

- **Stripe's customer portal.** Rejected as the only path: opening it needs a signed-in
  person or our own link anyway, on Connect it shows the platform, and its settings are
  global to the account. Card updates may use it later behind the same token.
- **`invoice.upcoming` as the notice clock.** Rejected: one lead time for the whole account
  and an extra operator step that fails silently.
- **Our own recurring charges on saved cards.** Rejected: Stripe already owns the clock.

## Phases

| Phase | One PR | Done when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D3 and D7: status hook, new states, erasure cancels at Stripe | A Stripe-side cancel reaches the row; erasing a buyer calls Stripe before clearing the link | `subscription-bridge-integration.test.ts`, `commerce-erase-actors.test.ts`, `adr1170-commerce-exporter.test.ts`. Sabotage: clear the contact before Stripe answers; the refused-cancel case goes red |
| P2 | D5: manage page, cancel, undo, send-link; confirmation email | Two clicks cancel at period end; a wrong token is 404; works with the toggle off | `subscription-recurrence.test.ts`, `commerce-route.test.ts`, `storefrontRefusals.test.tsx`. Sabotage: write `canceled` before calling Stripe; the Stripe-failure case goes red |
| P3 | D6: renewal notice and Subscriptions tab | One notice per period, none after cancel | `commerce-order-confirmed-email.test.ts`, `src/features/commerce/__tests__/subscriptions.test.ts`. Sabotage: drop the period from the idempotency key; the second-period case goes red |
| P4 | D2: hosted subscribe and binding | First invoice pays the first order once; forged metadata binds nothing | `adr0877-live-checkout-eligibility.test.ts`, `adr0877-charge-gate-ratchet.test.ts`, `subscription-bridge-integration.test.ts`. Sabotage: skip the read-back; the wrong-tenant case goes red |
| P5 | D1 and D4: payment plans and pay-what-you-want | A 4-part plan ends after 4; a price under the minimum is refused | `subscription-recurrence.test.ts`, `commerce-money-truth.test.ts`, `ProductForm.test.tsx`. Sabotage: accept the client's amount unchecked; the minimum case goes red |

Order matters: cancel, erasure and notices ship **before** anyone can subscribe.

## Dependencies and overlaps

- Uses the settings and preview from ADR 1327.
- Refunding an invoice-paid order stays `409 refund_in_stripe`; ADR-1296 P2 applies the
  Stripe-made refund.
- Lifecycle email area: the templates here are transactional, not journeys.

## Open questions (default chosen)

- Cancel now or at period end? **Period end**, with "Undo". Erasure cancels now.
- Trials? **Not offered.** A free trial that turns into a charge needs its own notice rules.
- Do the renewal terms and lead times meet each market's law? **Outside legal review.** The
  defaults are cautious; an operator can lengthen a lead time, never shorten it.

## Found while building P1 (2026-12-22, PR #7295)

Not in P1. Each belongs to P2 unless noted, and P2 is not done without them.

- **Deleting a CRM contact** and erasing the person follow one rule for a live subscription. The delete must
  name the live subscription and ask: cancel it, or keep the contact. It never leaves a charge with no owner.
- **A paid invoice for a cancelled subscription** places no order and is only logged. The seller must see it, with a
  refund offered through the existing refund lane. No automatic refund.
