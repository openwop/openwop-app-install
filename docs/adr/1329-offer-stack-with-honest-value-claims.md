# ADR 1329 — Offer stacks with honest value claims (Campaign Studio COM-07)

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirement: **COM-07** (R2) offer stacks whose value claims are honest. Extends ADR 1273
(the campaign offer), 0276 (bundles) and 0948 (funnel money steps).

## Context

Checked on `origin/main` at `f3d6e28813`. Paths are under `backend/typescript/src/`.

- The campaign brief holds an offer: promise, price, bonuses with `valueMinor`, guarantee,
  urgency and risk reversal (`features/campaign-brief/offer.ts:62`). It is a planning record.
  Nothing connects a bonus's stated value to a real price.
- A funnel step sells products by id (`FunnelOffer`, `features/funnels/funnelsService.ts:91`)
  at catalog prices. It has no "also included", "worth" or "was" line.
- There is no earlier-price record. Searches for `compareAt` and `previousPrice` in
  commerce, funnels and cms found nothing, and an edit overwrites `Product.price`.
- A bundle is a product with components (`Product.kind`, `components`), so what is
  *delivered* already has an owner.

A page today can only claim value in free text, and nothing checks it.

### Boundaries audit

| Need | Owner reused |
|---|---|
| Offer terms | `BriefOffer` and `sanitizeOffer`, `presentOffer` (`campaign-brief/offer.ts:62,122`) |
| What is sold and delivered | product and bundle rows, `getProduct`, `createOrder` |
| Where it is shown | funnel offer panel and storefront product page |
| Exact money text | `majorString` (`campaign-brief/offer.ts:114`) |
| Publish checks | the funnel structure check, tested by `funnel-structure-check.test.ts` |

## Decision

### D1 — the stack is on the funnel offer, and holds references

`FunnelOffer` gains:

```ts
stack?: {
  items: Array<{ productId: string }>;          // max 10; components of the sold bundle
  showSavings?: boolean;                        // default false
  guarantee?: string;                           // max 1000, plain text
  cancellationTerms?: string;                   // max 1000
  deadline?: { endsAt: string; then: 'closes' | 'price_rises'; laterPriceMinor?: number };
}
```

There is **no field for a value or a "was" price**. An editor cannot type one. Every number
is derived on the server when the page is read. Items must be components of the product being
sold, so the stack cannot promise something the order does not deliver. A bonus that is not a
product is listed by name with no value.

"Import from campaign" fills the wording from the brief offer once and shows a diff. The
brief stays the plan and the funnel stays what is live; neither silently rewrites the other.

### D2 — what counts as a true value

- **Item value** = the item's own catalog price, only if that product is active, publicly
  listed and has been on sale by itself at that price for 30 of the last 90 days. Otherwise
  the item shows no value.
- **Total value** = the sum of the shown values, only when every item has one. Otherwise no
  total and no saving is shown.
- **"Was" price** = the lowest price of the last 30 days before the reduction, only with 30
  days of history.

These rules live in one pure function, `deriveValueClaims(offer, products, now)`, used by the
public read, the editor check and the agent tool.

### D3 — price history on the product row

`Product` gains `priceHistory?: Array<{ priceMinor, currency, from, to?, listed }>`, at most
60 entries, appended inside the product write when price, currency or listing changes. It is
on the row, not in a new store, so it moves, exports and deletes with the product. Existing
products start with **no** history and so can show no "was" price for 30 days. We do not
backfill from memory. If more than 60 changes occur, the oldest go and claims that need them
stop.

### D4 — a real deadline

`endsAt` is enforced by the **server**: after it, checkout refuses with `409 offer_ended`
(`closes`), or charges `laterPriceMinor` (`price_rises`), through the existing server-side
price override. The page shows a date, not a per-visitor countdown. There is no field for
"only 3 left"; stock text comes from real inventory or is absent.

### D5 — the honest offer check

The editor and publish run the same check. It **blocks publish** for: an item not in the
bundle; a past deadline; a deadline moved later more than once in 30 days; a subscription or
plan without cancellation terms. It **warns** for: an item with no provable value; no
guarantee; body copy with a money value not produced by D2 (shown with the line, for a person
to judge). Each result names the fix. An editor cannot override a block; changing the offer
clears it.

## Feature matrix

| # | Row | Verdict |
|---|---|---|
| 1 | Package | Extends `features/funnels` and `features/commerce` |
| 2 | Toggle and admin UI | Existing `funnels` and `commerce`; section in the funnel step editor |
| 3 | Workflow surface | The funnel draft write accepts `stack` through the same validator |
| 4 | Node pack | Existing funnel draft node schema gains the field |
| 5 | AI chat | Existing funnel offer tool (`funnels/agentTools.ts:238`); its text is test-pinned to the validator. It has no value field, so a model cannot invent one |
| 6 | Agent pack | None new |
| 7 | Public surface | The existing published funnel read returns derived claims |
| 8 | RBAC and isolation | Funnel write rules as today; products resolved in the same org |
| 9 | Replay and fork | Orders keep price snapshots. Claims are computed at read and never enter a run |
| 10 | Frontend | Stack list and check panel from `ui/`, four locales |

## RFC verdict

None.

## Security, privacy and money review

No personal data. D4 changes what is charged, so **P3 needs the payments review**: the price
must come from the server's clock and the published funnel, never the page. Erasure and
subject export: no new subject fields. Tenant export carries the history with the product.

Legal wording review is an outside step. Until then the rules above are deliberately
stricter than the common ones, and `showSavings` is off.

## Alternatives

- **Let editors type a value and attach evidence.** Rejected: nobody would check it, and the
  design asks for values from the price list.
- **A new Offer entity.** Rejected: it would rival `BriefOffer` and `FunnelOffer`.
- **A page section.** Deferred: a page can link to the funnel. Two renderers of a money claim
  would drift.

## Phases

| Phase | One PR | Done when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | Price history and `deriveValueClaims` | Price edits append once; no history means no claim | `commerce-product-kernel.test.ts`, `commerce-product-public-leak-guard.test.ts`. Sabotage: use the highest price of the window; the "was" case goes red |
| P2 | `stack`, editor, public view, honest check | A foreign item blocks publish; an unproven item shows no value | `funnel-structure-check.test.ts`, `funnels-agent-tools.test.ts`, `funnelMoneySteps.test.tsx`. Sabotage: sum partial values; the total case goes red |
| P3 | Enforced deadline | A checkout one second late is refused or priced later | `adr0948-p2c-money-steps.test.ts`. Sabotage: read the deadline from the request; the late case goes red |
| P4 | Import from the campaign offer | The diff is shown; nothing changes until accepted | `funnels-phase2.test.ts`, `campaign-brief-brief.test.ts`. Sabotage: import `valueMinor` as a claim; the no-typed-value case goes red |

## Dependencies and overlaps

- Shares `commerceService.ts` with ADR-1296 P2 and
  ADR 1327.
- Funnel area: the step editor and structure check. Copy area: claims in wording (including the guarantee)
  come from ADR 1308 through `listUsableClaims`; this ADR covers prices and
  values only and stores no claim.

## Open questions (default chosen)

- May an operator relax the 30-day rules? **No.**
- Show a crossed-out price in ads? **No.** Ads take the brief's terms; the claim is made only
  where it can be derived live.

## Corrections from building P1 (2026-12-22, PR #7319)

- An existing product's price record starts at its next save of any kind. If it started only on a price change, a product
  whose price never changes could never prove its value.
- A price counts as on sale only if no variant has a different price of its own.
- Hiding a product at any point in the 30 days before a reduction removes that "was" claim.
- If an older build changes a price without recording it, the record starts again at the next save.
- **A "was" price stops showing 30 days after the reduction** (P2). Decided by the owner on 2026-12-28 (question 9): at most
  30 days, and the shop is told the end date in advance.

### "Was" prices and coupon codes (owner decisions, 2026-12-28)

Not built. P2 must do both.

- **End date (question 9).** A "was" price shows for at most 30 days after the reduction. The editor shows the shop the
  date it will stop, from the day it starts.
- **Coupon codes (question 12).** A code open to everyone counts as a lower price, like a sale. A private or personal code
  does not. Shops mark each code public or private, and an unmarked code counts as public. So existing codes count until
  someone marks them.
- **What the record needs.** A coupon has only an `active` switch: no start or end, and no note of when it was switched.
  P2 must record when a public code is switched on and off, and count creating, deleting and re-marking a code as such a
  change. A period in which a public code was active is treated like a promotion period in the rules below, for every
  product, because a coupon applies to the whole order.
- **Defaults this ADR chooses.** Marking a code private works from that moment; earlier periods still count. For a code
  that existed before recording began, the past is unknown, so there is no claim until the record covers the days needed.
- **Outside step.** Shops that sell to consumers in the EU or the UK need a lawyer to check both rules.

### Promotions and stock (pre-review of PR #7319, 2026-12-22)

The price history records catalog prices. Automatic promotions apply at checkout, after `resolvePrice`, and never
reach it, so on its own the history can overstate a "was" price or an item's value. `deriveValueClaims` therefore also
needs a promotion record for each product: the instant from which it is complete, and each period in which a promotion
could apply.

- A "was" price needs a complete record for the 30 days before the reduction, with no promotion in them.
- An item's value counts only listed days with no promotion.
- A missing, late or unreadable record means no claim.

P2 must write this record as promotions are created, edited, paused and deleted, because the promotion rows are mutable
and cannot prove the past. Until then no claim can show.

**Replaced 2026-12-28:** the coupon sentence in the limits below no longer holds. A public code does count as a lower
price; see "Was" prices and coupon codes above.

Known limits: "on sale" means publicly listed at that price, not in stock, so days sold out count. A coupon code is not
treated as a lower price (owner question 12).
