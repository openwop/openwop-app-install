# ADR 0297 — Funnel D: adjacent monetization surfaces — explicit in/out rulings

**Status:** implemented (2026-07-06) — the three IN builds shipped: **D1** pixel configs (campaign-connectors growth) with a marketing-consent-gated public read (unconsented = empty list, indistinguishable from none-configured) + the conversions relay (server-side SHA-256 of the email identifier — the raw address never persists; eventId dedup; rows stay honestly QUEUED — platform delivery is an injectable transport, none wired v1: the connector-transport wiring is the recorded follow-on, so no fake 'sent' state exists); **D2** affiliate ref capture at the public checkout (only a REAL code attributes — junk silently dropped, no validation oracle) + accrual-at-paid (existing ledger) + the payout CSV export (advisory — no money movement); **D3** explainable compute-on-read lead scoring (identity-linked funnel events + paid orders; fixed visible weights view=1/completion=5/order=20; no stored score, no hidden model). The six OUT rows stand as recorded non-goals with their revisit triggers. Follow-ons closed 2026-07-06 eve: the retention purger (FM-D1-RET, #1433) AND the delivery transport — `AdsAdapter.sendConversion` (Meta CAPI + TikTok Events through the Connections broker, hardcoded hosts, hashed identifiers only, provenance-stamped; no approval gate BY DESIGN: the visitor consented at collection, unlike syncAudience's operator-pushed lists) + the user-triggered `POST …/conversions/dispatch` route with the platform filter (google pixels stay client-side-only and can never wedge the queue). Remaining platform residue: google/linkedin conversions APIs (documented `unsupported`). · **Addition 2026-12-22: accepted, phases open** (partner programme)
**Date:** 2026-07-06 · **Program:** [ADR 0293](0293-funnel-program.md) · **Closes:**
FM-6, FM-7, FM-8, FM-9, FM-10 (each as a build or a recorded non-goal)

## Context

Around the funnel spine, MyndHyve ships a ring of "Complete"-marked monetization
surfaces: tracking pixels + a server-side conversions API, affiliate attribution with
payouts, evergreen webinar funnels, membership/content gating, booking, realtime
social proof, a video studio, lead scoring/lifecycle stages, and 7 email-provider
adapters. Porting all of it uncritically would balloon the program; ignoring it
silently would leave the migration boundary ambient. This ADR forces one explicit
ruling per surface, with the default posture: **IN only if it feeds the funnel spine's
revenue loop and composes an existing owner; otherwise a recorded non-goal with a
revisit trigger.**

## Rulings (draft — each row is individually contestable at review)

| # | Surface | Ruling | Rationale / shape |
|---|---|---|---|
| FM-6 | **Pixels + server-side conversions API** | **IN** | Ads dispatch (0167) + attribution (0219/0248) already exist; closing the loop needs conversion signals back to Meta/Google/TikTok. Shape: consent-gated (0020/0268) pixel emitters injected at the public page read (the 0236 injection point), + a CAPI relay (hash/dedup server-side) as `campaign-connectors` growth — NOT a new package. Effort M. |
| FM-7 | **Affiliate attribution + payouts** | **IN (grow in place)** | `commerce/affiliate.ts` already holds the advisory ledger. Add: ref-code capture on public funnel/page/storefront reads (cookie-less: signed ref param persisted on the sessionKey, consent-gated), attribution window on order creation, payout-export CSV. No money movement — payouts stay an export (the no-new-rails rule). Effort M. |
| FM-10 | **Lead scoring / lifecycle stages** | **IN (CRM-owned)** | CRM owns contacts/segments; CDP traits (0265) already compute behavioral signals. Shape: a scoring model on the CRM side reading CDP traits + funnel events — no new store of truth. Effort M. |
| FM-9 | **Email provider breadth (7 adapters)** | **OUT — recorded non-goal** | The brokered BYOK SendGrid/SES posture (0193) is a deliberate doctrine, not a gap; MyndHyve itself backend-routed only SendGrid+Mautic. Revisit trigger: a real tenant blocked on a specific provider. |
| FM-8a | **Webinar funnels** | **OUT for day-1 — revisit after 0294 ships** | High build cost (session scheduling, replay gating, reminder sequences); nothing else depends on it. When revisited: a funnel-step kind + scheduler jobs + journey chains — no new engine. |
| FM-8b | **Membership / content gating** | **OUT — non-goal** | Adjacent product, not funnel spine. Publishing already has an editorial gate; paid gating would need an entitlement model better designed alongside subscriptions (0279) when demanded. |
| FM-8c | **Booking / calendar** | **OUT — composes existing surfaces when needed** | Scheduled-agent-chats + connections (Google Calendar) cover the assistant use case; a public booking page is a separate product decision. |
| FM-8d | **Realtime social proof widgets** | **OUT — non-goal** | Conversion cosmetics with a privacy cost (broadcasting recent purchases); revisit only on explicit product pull. |
| FM-8e | **Video studio** | **OUT — non-goal here** | Media/creative generation belongs to the campaign-studio creative lane (0229) and packs, not the funnel program. |

## Consequences

- The program's outer boundary becomes explicit: **three builds** (FM-6, FM-7, FM-10)
  join the roadmap behind 0294; six surfaces are recorded non-goals with named revisit
  triggers, so future "why don't we have X?" questions land on a decision, not a gap.
- MyndHyve feature-freeze scope: the OUT rows stay on the legacy app until their
  revisit triggers fire — the freeze exception list should quote this table.

## Phases (IN rows only; each behind 0294)

| Phase | Ships | Gate |
|---|---|---|
| D1 | FM-6 pixels + CAPI relay (consent-gated, connectors growth) | consent-off path verified; ad-platform sandbox |
| D2 | FM-7 ref capture + attribution window + payout export | attribution tests incl. window expiry |
| D3 | FM-10 scoring model + CRM surfacing | score explainability (which signals, which weights) |

---

## Addition (2026-12-22) — partners who refer: screen, tiers, fairness (D2 continued)

Status: Accepted (2026-12-22, user direction: build all planned work). Campaign Studio
**COM-10**: affiliates.

### What exists

D2 and ADR 0447 shipped the ledger: codes, percentage or fixed commission at paid, payout
records, a CSV and redaction (`features/commerce/affiliate.ts`; routes in
`commerce/routes.ts:812-843`). Money never moves; a payout is a record of what the owner paid
elsewhere. **That stays the rule.**

Open on `origin/main` at `f3d6e28813`:

| Gap | Evidence |
|---|---|
| No screen | `CommercePage.tsx:50` has five tabs, none for partners; the client has no affiliate calls |
| Funnel sales credit nobody | The storefront sends `ref` (`StorefrontPage.tsx:240`); `FunnelOfferPanel.tsx` does not |
| Self-referral | D2-P2 sets the rule |
| Partial refunds | The commission follows the refunded share; see the decision below |
| No tiers | One flat rate per affiliate |

### Decision

**D2a — Partners tab.** A sixth tab on `/commerce`: partners, link, sales, owed, paid, the
payout record and CSV. Existing routes; `workspace:write` for changes. `PATCH` for an
affiliate (name, active, tiers) joins the family. An inactive code attributes nothing new and
keeps what it earned.

**D2b — the funnel carries the code.** The viewer keeps `?ref=` for the visit in memory, as
the storefront does, and sends it at checkout. The server's check of a real code is
unchanged. No cookie. An upsell child inherits the parent's code. The buyer sees "Referred by
a partner" only if the owner turns it on.

**D2c — fraud guards, in core.** Commerce registers one guard at boot. It refuses a commission
when the buyer is the partner. `Affiliate` gains an optional `contactId`, and the guard follows
merged contacts. It also **holds** a commission for review when one partner's code produces
more than 5 paid orders for one contact in 30 days, or when more than 30 % of at least 10
orders in 30 days were refunded. For these
guards an error means **held**, never paid and never lost.

A held commission is a normal ledger row with `meta.hold`, left out of payout runs. The owner
releases or rejects it with a reason; both are audited. Rejecting writes the usual reversal.

**D2d — partial refunds claw back their share.** The ledger gains
`reversePart(tenantId, sourceId, refundKey, basisMinor)`. It writes one reversal per refund
key, in proportion to the original basis with integer rounding, and never more than the
accrual in total. The full reversal then writes only what is left. The row key for a part is
`…::reversal::<refundKey>`; existing rows keep their keys. A fixed commission is reversed in
proportion too. If the commission was already paid out, the balance goes negative and comes
off the next payout. We never ask the partner for money.

A **won** dispute restores nothing here, because the commission was not removed. A **lost**
one counts as a full refund. Both arrive through ADR-1296 P2's order state.

**D2e — tiers.** `tiers?: Array<{ fromPaidOrders, ratePercent }>`, at most 5, rising. The rate
is chosen when the order is paid, from the partner's paid, unrefunded orders in that calendar
quarter, and is stamped on the row. It never changes later, matching the ledger's
forward-only rule. No bonus for recruiting other partners: one level only.

### Boundaries, privacy and RFC

Extends `features/commerce` and the shared ledger in `host/obligationLedger.ts`; the ledger's
other users see no change. No new package, store, toggle, webhook or agent tool. Reads for
the assistant: the existing report tools. A partner's name and contact link are personal
data: redaction clears both, and they join the subject export through the contact. A partner
never sees buyers. Matrix rows that change: admin UI, public surface (one field), RBAC (one
route), frontend (four locales). A fork cannot pay or accrue. RFC verdict: none.

**Payments review required** for D2c, D2d and D2e. No money moves, but these numbers tell an
owner what to pay.

### Phases

| Phase | One PR | Done when | Tests to extend, and the sabotage |
|---|---|---|---|
| D2-P1 | Partial-refund reversal | Half refunded leaves half; three thirds leave zero; replay changes nothing | `obligation-ledger.test.ts`, `commerce-affiliate-ledger.test.ts`. Sabotage: key parts without the refund key; the two-refund case goes red |
| D2-P2 | Guards, holds, funnel code | A self-referral earns nothing; a guard error holds | `commerce-affiliate-ledger.test.ts`, `src/features/commerce/__tests__/affiliatePayoutRace.test.ts`, `funnelMoneySteps.test.tsx`. Sabotage: let the error through; the guard-error case goes red |
| D2-P3 | Partners tab | Owed equals the ledger; two payout clicks make one record | `chan-f19-commerce-affiliate-redact.test.ts`, `commerce-route.test.ts`, `reloadHonesty.test.tsx`. Sabotage: include held rows; the owed case goes red |
| D2-P4 | Tiers | The order that reaches a tier and older orders keep their stamped rate | `commerce-affiliate-ledger.test.ts`. Sabotage: recompute old rows; the forward-only case goes red |

Do D2-P1 first: it corrects what owners are told today. It shares `commerceService.ts` with
ADR-1296 P2; land after it.

Open questions, with defaults: partner sign-in? **No**; the owner shares the CSV. Pay through
Stripe? **No**, by this ADR's no-new-rails rule. Tax forms? **Outside this work.** Must
partners disclose they are paid? **Yes**, in the terms text the owner sends; wording needs
outside legal review.
