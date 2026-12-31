# ADR 1296 — Won and lost deals, orders, refunds and disputes return to the campaign (Campaign Studio CRM-13, COM-13)

Status: Accepted (P1 CRM-13 implemented; P2 COM-13 open, separate PR)

## Context

Campaign Studio needs a campaign's outcome, not only its conversions:

- **CRM-13** (R2, Must): "Closed-won and lost results return to the campaign." On
  `f3d6e28813` a deal can be won or lost, but no campaign read ever opens the deals.
- **COM-13** (R2, Must): "Orders, refunds and disputes update campaign revenue." The gap
  page is partly stale here. An order **already** carries the shopper's visitor key and
  campaign tags, kept only with analytics consent (`commerce/orderSource.ts`), and
  `markAsPaid` copies them to the `commerce.order.paid` conversion. Still open: a refund
  never lowers the credited value, a refund made in Stripe is ignored, and a storefront
  dispute is only logged.

Two constraints are already settled. ADR 0956 D1: touch paths are computed when read, and
no derived touch store exists, so the analytics eraser stays the only copy to clean. ADR
0226/0857: a session joins a contact only through the deterministic link.

## Decision

### D1 — a credit is computed, never stored

`readCampaignRevenue` (`features/campaign-intel/campaignRevenue.ts`) projects the deals'
**current** state onto campaigns each time it is read. There is no credit row.

That is what makes the hard properties hold by construction. A repeated or out-of-order
event cannot credit twice, because no event creates a credit. A deal that reopens leaves
"won" at once, because its status says so. A deleted deal, an erased contact or an erased
visit takes its credit with it.

Alternative weighed: a ledger written on `host.crm.deal.won` and reversed on reopen. It
needs a claim per event, a compensating row, a rebuild for every settings change, an
eraser and a purger, and `emitHostEvent` is best effort, so a lost event would be lost
revenue. Rejected.

### D2 — which touches earn the credit

The path is the linked contact's marketing touches in this org, from `lookbackDays` before
the deal was **created** up to its creation. It is credited by the org's attribution model
(the ADR 0956 models and allocator, unchanged), so this is *sourced* revenue: the
campaigns that brought the contact. A nurture click during the sales cycle does not take
the credit from the ad that started it, and the same deal credits the same campaigns when
it is won, lost, reopened and won again.

Every report names the model. Multi-touch models need the existing sub-toggle
(`resolveReadModel`); otherwise it is last click.

A contact merged into another keeps its visits: the read follows the recorded merge
events, skipping merges that were undone.

### D3 — money

- Amounts are integers in ISO minor units, **per currency**. Nothing is converted and
  currencies are never summed.
- A deal with no amount, or none with a valid three-letter currency, counts as a deal and
  is reported in `withoutAmount`. It is never 0.
- A deal the storefront opened for a paid order (ADR 0240, `dealOnPaid`) is **excluded**
  from deal revenue and counted in `coverage.fromOrders`. The order carries that money.
- Deal revenue, order revenue and platform-reported revenue are separate figures. One sale
  can appear in more than one, so no read adds them.

### D4 — loss reason

`Deal.lossReason` is one of a closed list: `price`, `timing`, `competitor`, `no_budget`,
`no_response`, `not_a_fit`, `other`. A closed list can be counted per campaign and
translated, and holds no free text about a person. It is accepted only when the deal lands
on `lost` (400 otherwise) and is cleared when the deal leaves `lost`. A lost deal without
one reports as reason `null` ("not recorded").

### D5 — who may read it

`GET /host/openwop-app/campaign-intel/orgs/:orgId/revenue` asks `workspace:read` in the
org, like its siblings. Deals are read **as the caller**, so ADR 0272 territory rules
apply: a scoped rep never sees, even inside a total, a deal the CRM list hides. The
campaign results seam gains `viewerSubject` for the same reason. With nobody identified
the read answers `no_viewer` and gives no figure or count: `listDeals` treats a missing viewer
as the system, so the read refuses before it. There is no system read of this report. The
screen says that only deals the reader may see are counted. With CRM off the answer
is `unavailable`, never an empty result.

### D6 — coverage is stated

Deals that could not be credited are counted by reason: no contact, no touch in the
window, from an order. Touches whose tag matches no campaign go to `unmapped`.

## Phases

| Phase | Scope | State |
|---|---|---|
| P1 | CRM-13: `lossReason`, the read, the route, the `revenue` results section, the Campaign Intelligence table, the loss reason field on the deal page | implemented |
| P2 | COM-13: orders credited net of refunds and disputes; refunds made in Stripe applied from the signed event; storefront disputes recorded on the order | open |

P2 keeps ADR 0176/0385/0877: one Stripe client, no new webhook URL, the current routing
order, and an order is credited only from its paid state, never from an API response.

## Trade-offs and limits

- Credit follows the analytics retention window. When a purge removes the visits, the deal
  moves to "no touch". Storing touches longer is not this ADR's decision to make.
- Lookback is capped at 90 days (ADR 0956), counted back from the deal's creation.
- Only visits before the deal's `createdAt` in this app count, so a deal typed in or
  imported later can credit campaigns that came after the real sale.
- Agents and workflows cannot SET a loss reason: the `move-deal-stage` node passes only the
  org, deal and stage, so that needs a `feature.crm.nodes` release (follow-up). A stage move
  out of lost already clears it, whoever makes the move.
- A deal linked only to a company is not credited. Account roll-up is ANL-09.
- Job Search keeps applications as deals with no contact, so they are never credited but do
  count in `coverage.noContact` in an org that uses both.

## RFC gate

None. Host-extension route and a host record field; nothing on the OpenWOP wire.
