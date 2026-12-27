# ADR 1330 — Abandoned checkout recovery: consent, resume and results (Campaign Studio COM-08)

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirement: **COM-08** (R2) recover abandoned checkouts, with consent. This ADR owns the
**commerce half**. The journey itself, its events and its stop rules belong to
ADR 1334 (D1, D3, D5) and the ADR 1254 addition
(`goal-check`). Nothing here duplicates them.

## Context

Checked on `origin/main` at `f3d6e28813`. Paths are under `backend/typescript/src/`.

A pending order holds stock for 24 hours by default (`features/commerce/commerceService.ts:51`),
then the sweep cancels it with `reason: 'reservation-expired'` (`:2422`, `:2430`). The buyer
hears nothing and the store shows no count.

The lifecycle ADR ships the `abandoned-checkout` chain: order created, a grace wait, a check
whether the order was paid, approval, and reminders with a fresh check before each send. For
that chain to be lawful and useful, commerce still lacks:

1. **Consent.** Checkout never asks for it (searched `optIn` in commerce, the storefront and
   the funnel viewer: none), so eligibility correctly refuses every buyer.
2. **A way back.** There is no link that restores what the buyer had chosen.
3. **A safe way back.** The first Stripe page may still be open when a reminder arrives, so a
   second order could be paid as well.
4. **A way to tell orders apart.** `order.created` also fires for upsells, seller-entered
   orders, quotes and renewals. None of those is an abandoned checkout.
5. **Results.** Nothing links a later order to the one left behind.

### Boundaries audit

| Need | Owner reused |
|---|---|
| Journey, enrollment, eligibility, approval | the lifecycle chain; `enroll` (`campaign-journeys/journeyService.ts:116`), `checkJourneyChannelEligibility` (`:271`), `core.chat.approvalGate` |
| Event | `recordCommerceAction('order.created')` (`commerceService.ts:1757`, `commerce/telemetry.ts`) |
| Consent write | `mergeConsentCategories` (`consent/consentService.ts:662`), as in `email/formsConsentSink.ts` |
| Resume proof | the HMAC pattern in `commerce/oneClickToken.ts` |
| Order read for a chain | the existing `feature.commerce.nodes.get-order` |
| Closing an open Stripe page | `expireStripeCheckoutSession`, added by ADR 1331 P1 |

## Decision

### D1 — consent at checkout

The storefront and funnel checkout gain one box, **unticked**: "Email me offers, and a
reminder if I don't finish." It is never required. Ticking it sends
`marketingEmailOptIn: true` and the version of the wording shown. Once the contact is found or
created, commerce merges `{ 'marketing.email': true }` with `legalBasis: 'consent'` and
`source: 'checkout-optin:<orderId>:<wordingVersion>'`.

The form sink's rules apply: an erased person is skipped, a newer refusal wins, unticked is
not a refusal, and only email is granted. A failed consent write never fails the purchase.

### D2 — the event says where the order came from

`host.commerce.order.created` gains `origin: 'storefront' | 'funnel' | 'one_click' | 'quote' |
'subscription' | 'reorder' | 'operator' | 'agent'`, set by the server at the call site. It is
an id-like label, not personal data. The chain's binding filters on `storefront` or `funnel`
with the lifecycle ADR's `match`. `contactId` and the org list come from that ADR's P1.

### D3 — resume link

`get-order` gains an optional input, `includeResumeUrl`. For a public checkout order that is
pending or expired it returns `resumeUrl`; otherwise nothing. **No new node** is needed, and
the link is made at send time, so it is never in an event or webhook payload.

`/store/:orgId#resume=<token>` (or the funnel's checkout step). The token binds tenant, org
and order under its own HMAC domain and lives 14 days. `POST /public-store/:orgId/resume`:

- **Order paid:** says it is already bought. No new page.
- **Order still pending:** expires the old Stripe page, then opens a new one for the **same**
  order at its held price. If Stripe says the old page was paid, it answers
  `payment_processing`. If Stripe's answer is unknown, it opens nothing.
- **Order expired:** returns the lines at **today's** prices, with changes and missing items
  marked. The buyer continues through normal checkout; the new order records
  `recoveredFrom: orderId`.

It never returns an email, name or address, because emails get forwarded.

### D4 — once per checkout, not once for life

`enroll` allows one enrollment per journey and contact, for ever. That is right for a welcome
series and wrong here. The chain passes `abandoned-checkout:<orderId>` as its journey key,
which `get-order` returns as `recoveryKey`. A repeated event for one order cannot enroll
twice; a later abandoned order can. The person-level send limit (lifecycle D4) caps volume.

### D5 — setup and results

The Store page offers "Set up reminders". It opens the lifecycle gallery card for the client;
turning entry on stays that ADR's separate click. **Off until someone does that.**

The Reports tab shows checkouts left, reminded, came back and paid, and recovered revenue net
of refunds. "Recovered" means the same order paid after a resume, or a paid order with
`recoveredFrom`. Other later purchases are not claimed. Reminders carry no discount by
default; if the owner adds a coupon it is a real one, so its end date is real.

## Feature matrix

| # | Row | Verdict |
|---|---|---|
| 1 | Package | Extends `features/commerce` |
| 2 | Toggle and admin UI | Existing `commerce`; setup button and report tiles |
| 3 | Workflow surface | `getOrder` gains the optional resume fields |
| 4 | Node pack | `get-order` minor change; pack version and pin bumped |
| 5 | AI chat | None. The assistant's order read does **not** return the resume link |
| 6 | Agent pack | None |
| 7 | Public surface | `resume` under `public-store`; one checkout field |
| 8 | RBAC and isolation | Token binds tenant, org and order; a client's journey starts only for that client's events |
| 9 | Replay and fork | Order reads are recorded node output. A fork meets the approval, enrollment and send guards again |
| 10 | Frontend | Checkout box, resume states, tiles; four locales |

## RFC verdict

None. One extra field on this host's own event, and host routes.

## Consent, privacy, erasure and money

Contacting real people stays behind the approval gate. Erasing a contact clears consent,
enrollment and the order's contact link through the existing erasers; the next check refuses.
A resume token works after erasure but shows no person. `resumeUrl` is a capability, so run
output that holds it is redacted in exports and shared run views.

**P2 needs the payments review** (review lane payments area with a sabotage witness, plus
Stripe's current session-expiry docs): one purchase must be payable once. No live charge
without the user's go.

## Alternatives

- **A commerce timer that emails, or an "abandoned" event from the sweep.** Rejected: a second
  timer beside the journey's own wait, blind to its stop rules.
- **Always start a new order on resume.** Rejected: the old page may still be paid.
- **Treat a started checkout as permission.** Rejected: rules differ by country; explicit
  consent works in all of them.

## Phases

| Phase | One PR | Done when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D1 and D2: box, consent, origin | Ticked grants email only; every order path has the right origin | `commerce-route.test.ts`, `commerce-one-click.test.ts`, `storefrontRefusals.test.tsx`. Sabotage: grant the `marketing` umbrella; the text-message case goes red |
| P2 | D3 and D4: token, resume, node output | One purchase payable once; no personal data; a wrong token is 404 | `adr0875-commerce-trust-live.test.ts`, `commerce-agent-tools.test.ts`, `workflow-chain-commerce-execution.test.ts`. Sabotage: skip the expire call; the open-page case goes red |
| P3 | D5, and the chain uses `resumeUrl` and `recoveryKey` | Buying during the wait stops it; two orders give two series; a refund lowers recovered revenue | `workflow-chain-campaign-journeys-execution.test.ts`, `commerce-phase-c.test.ts`. Sabotage: use a constant journey key; the second-order case goes red |

## Dependencies and overlaps

- Lifecycle area: ADR 1334 P1, P2 and P4, and the ADR 1254
  addition P2, land before P3. P1 and P2 here do not wait for them.
- P2 waits for ADR 1331 P1 (session expiry).
- Checkout screens overlap with ADR 1327 P2 and PR
  7277; land after them.

## Open questions (default chosen)

- Approve every buyer, or the series once? **Every buyer**, as journeys do today. A standing
  approval is a journeys decision.
- Consent wording per country? **Outside legal review.** Until then the box is separate,
  unticked and optional everywhere.
