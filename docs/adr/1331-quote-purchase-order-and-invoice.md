# ADR 1331 — Quotes with purchase orders, payment terms and invoices (Campaign Studio COM-09)

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirement: **COM-09** (R2) a quote and purchase order path. Extends the commerce quotes
shipped under the ecommerce gap plan (C3) and ADR 0877.

## Context

Checked on `origin/main` at `f3d6e28813`. Paths are under `backend/typescript/src/`.

Quotes work from draft to sent to accepted to converted (`features/commerce/quotes.ts:38`),
with revisions and a public accept page. Open:

| Gap | Evidence |
|---|---|
| No purchase order, terms or invoice | No such field in commerce (searched `purchaseOrder`, `poNumber`, `netTerms`, `paymentTerms`) |
| **A failed payment page strands the buyer** | Accept converts the quote first. If Stripe then fails, the route cancels the order (`commerce/routes.ts:453` onward). The quote stays `converted`, and `acceptQuote` refuses anything not `sent` (`quotes.ts:251`), so the buyer can never pay |
| Closing the Stripe page has the same end | The order expires after 24 hours and the quote cannot be accepted again |
| A live store cannot record a bank transfer | `POST ${BASE}/orders/:orderId/pay` answers `409 live_payment_required` (`routes.ts:266`) |

### Boundaries audit

| Need | Owner reused |
|---|---|
| Quote state and CAS | `acceptQuote` (`quotes.ts:251`), `projectQuotePublic` (`:290`) |
| Buyer proof | `assertLiveLinkFor` (`features/sharing/sharingService.ts:1149`) on `commerce_quote` and `commerce_order` |
| Buyer page | `frontend/react/src/features/sharing/SharedQuoteView.tsx` |
| Payment | `resolveStorefrontSettlement`, `createStripeOrderCheckoutSession` |
| Stock hold | `reservationExpiresAt` and its due index |
| Paid transition | `markAsPaid` (`commerceService.ts:1981`) |
| Per-org number | `commerce:settings.invoiceSeq` from ADR 1327 |

## Decision

### D1 — a payable order can be paid again

New public call: `POST /public-store/:orgId/orders/:orderId/pay-link`, proved by the live
`commerce_quote` or `commerce_order` share token. It works only for a `pending` order that
came from a quote or invoice.

Two open Stripe pages could both be paid. So every order that opens a hosted page, from any
route, records `checkoutSession: { id, attempt }`. Before opening a new page the host **expires the old one** at Stripe (new helper
`expireStripeCheckoutSession` in the one client). If Stripe says the old one completed, the
host opens nothing and answers `payment_processing`. The idempotency key gains the attempt
number, because today's Connect key is per order and would return the dead page.

On a Stripe failure after accept, the order stays `pending` with its stock hold, and the page
says "Accepted. Payment page unavailable, try again." If the hold expires, the quote returns
to `sent` when it is still in date and `convertedOrderId` still names that expired order, by
compare-and-swap. Otherwise the buyer is told to ask for a new quote.

### D2 — purchase order and terms

`Quote` gains `terms: 'due_now' | 'net_15' | 'net_30' | 'net_60'` (default `due_now`) and
`requirePo?: boolean`. **Only the seller sets terms**, in the quote editor, and changing them
makes a revision like any other edit. `Order` gains `terms`, `paymentDueAt` and
`purchaseOrder: { number, company?, receivedAt }`.

The buyer enters a PO number (1 to 64 printable characters) and company on the accept page.
A PO with `due_now` is only a reference and payment follows at once. With net terms, accept
places the order `pending` with no payment page; its stock hold runs to the due date plus 7
days. It is **not paid**: no entitlement, commission, conversion or revenue. The seller may
start fulfilment; that is their credit decision and is audited.

Quotes at or above the order approval threshold with net terms need an approved
`commerce-spend` approval before `sendQuote`, using the existing gate, because sending offers
credit.

PO files are not accepted from the public in this ADR.

### D3 — invoice

Issued when a net-terms order is placed, or by the seller for any quote order:
`Order.invoice = { number, issuedAt, dueAt, currency, sellerSnapshot }`. The number comes from
a compare-and-swap on `commerce:settings.invoiceSeq`, for example `2026-000123`. Numbers are
never reused; a cancelled one stays, marked void. A refund never edits the invoice; the view
shows the amount refunded.

The invoice is a view of the order through its share link, with a print style and **Pay now**
(D1). The buyer's company and PO show; the address shows only if the seller turns it on for
that invoice, since links get forwarded.

### D4 — recording a bank transfer

For an order with an issued invoice and net terms, `POST ${BASE}/orders/:orderId/pay` accepts
`{ offline: { method: 'bank_transfer' | 'check' | 'other', reference, receivedAt, amountMinor } }`
on a live lane. All of these must hold: the caller has `workspace:write`; the amount equals
the charge; any open Stripe page has been expired; and an approved `commerce-spend` approval
exists for the order. The payment id becomes `manual:<hash>`, which the refund code already
treats as "no Stripe leg", so a refund says no money was returned by us. Every other live
order keeps `409 live_payment_required`.

### D5 — reminders to pay

Sent by a person: "Send reminder" on the order uses a transactional template, once per day at
most. There is no automatic chasing. Overdue invoices appear on the Store page and in the
exceptions feed.

## Feature matrix

| # | Row | Verdict |
|---|---|---|
| 1 | Package | Extends `features/commerce` and the sharing view |
| 2 | Toggle and admin UI | Existing `commerce`; Quotes tab and order page |
| 3 | Workflow surface | `createQuote` accepts `terms`; no accept or record-payment method |
| 4 | Node pack | `create-quote` schema gains `terms` and `requirePo` |
| 5 | AI chat | Existing quote tools; sending net terms still meets the approval |
| 6 | Agent pack | None new |
| 7 | Public surface | `pay-link`, PO fields on accept |
| 8 | RBAC and isolation | Buyer: live share token. Seller: `workspace:write` plus approval for D4 |
| 9 | Replay and fork | Invoice number and quote state change by CAS outside runs; Stripe calls keep the effect guard |
| 10 | Frontend | Accept form, invoice print view, seller fields; four locales |

## RFC verdict

None.

## Privacy and money review

**P1 and P3 need the payments review** (review lane payments area, a sabotage witness, a
check of Stripe's session-expiry docs). The reviewer confirms: one order can be paid once;
the fee base stays goods only; offline recording cannot reach an order with a live intent;
the charge-gate ratchet still lists one caller file. No live charge without the user's go.

A PO number and company can point to a person in a sole trade. They are declared as personal
data on the order, exported for the linked contact, and cleared by the contact eraser. The
invoice number, dates and amounts stay as a financial record.

## Alternatives

- **Stripe Invoicing.** Rejected: a second paid state and webhook path beside the order, its
  own numbering, and refunds that commerce refuses for invoice payments.
- **Accept first, charge later on a saved card.** Rejected: nobody agreed to that.
- **Un-convert the quote on any failure.** Rejected: a lost response may hide an open page.

## Phases

| Phase | One PR | Done when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D1: pay link, session expiry, quote reopening | A Stripe outage at accept leaves a payable order; two pages cannot both be open | `commerce-phase-c.test.ts`, `adr0877-live-checkout-eligibility.test.ts`. Sabotage: skip the expire call; the two-page case goes red |
| P2 | D2: PO and terms | A buyer cannot set terms; net terms never mark paid; the hold lasts past the due date | `commerce-phase-c.test.ts`, `commerce-governance.test.ts`, `commerce-agent-tools.test.ts`. Sabotage: read terms from the accept body; the buyer-terms case goes red |
| P3 | D3 and D4: invoice, offline payment | Parallel issues get different numbers; a wrong amount is refused | `commerce-money-truth.test.ts`, `adr0875-commerce-trust-live.test.ts`, `commerce-erase-actors.test.ts`. Sabotage: drop the terms check; the card-order case goes red |
| P4 | D5 and overdue list | One reminder a day; overdue shows and clears when paid | `commerce-order-confirmed-email.test.ts`, `OrderDetailPage.test.tsx`. Sabotage: remove the daily key; the repeat case goes red |

## Dependencies and overlaps

- P3 needs `commerce:settings` (ADR 1327 P1). P1
  does not, and fixes a live defect: do it first.
- ADR 1330 P2 and the ADR 0948 addition reuse
  `expireStripeCheckoutSession`; whichever lands first adds it.
- The CRM area's deal-from-order bridge sees the order only when paid, as today.

## Open questions (default chosen)

- Late fees or interest? **No.**
- Is the invoice a legal tax invoice everywhere? **No claim is made.** The page is titled
  "Invoice" and shows the seller's own tax details. Country rules need an outside adviser.
- Credit limits per company? **Not now**; the approval on large quotes is the control.

## Found while building P1 (2026-12-22, PR #7294)

- **A seller cancelling an order.** P1 (#7294) closes its open Stripe page with it: it expires the page before it cancels, and refuses to cancel while Stripe reports a payment completing.
- **Buyers already stranded** by the old behaviour need a new quote. The quote list shows accepted quotes whose order was
  cancelled unpaid, so the seller can find them.
- **P5 — a payment that lands on a cancelled order** (for example, a bank confirmation that finishes late). Today it is only in
  the audit log. The order shows "Paid after it was cancelled" with the amount, the seller gets a notification, and the
  screen offers the existing refund. No automatic refund, no fulfilment, no campaign credit. A later refund or dispute
  changes that record instead of only being logged. Starts after ADR-1296 P2 (#7290), which owns the refund states.
  Extend `commerce-order-confirmed-email.test.ts`'s neighbours for the webhook path. Sabotage: drop the notification, red.
  Needs the payments review.
