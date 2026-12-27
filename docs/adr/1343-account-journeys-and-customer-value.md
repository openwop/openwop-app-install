# ADR 1343 — Account journeys, customer cohorts and lifetime value (Campaign Studio ANL-09, ANL-12)

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: ANL-09 (R2), ANL-12 (R3). Owner: `features/campaign-intel` (the reads that join
touches to money), with a seam on `crm`. Page: Attribution (design is direction only).

## Context

Measured on `origin/main` at `f3d6e28813`.

| Need | What exists (reused) |
|---|---|
| A contact's touches | `readContactTouches` (`host/contactTouches.ts:47`), read at request time, `null` when the feature is absent (ADR 1275) |
| Contact ↔ sessions | `sessionsForContact` (`analytics/identityLinkService.ts:254`), deterministic links only |
| Company and deals | `getCompany` (`crm/entities/companies.ts:137`), `listDeals` with `companyId` and a viewer (`crm/entities/deals.ts:296`), `Deal.companyId`, `Deal.contactId` |
| Merged contacts | `resolveContactSurvivor` (`crm/contactsService.ts:378`) |
| Deal credit to campaigns | ADR-1296, `readCampaignRevenue` (branch `feat/cs-crm13-com13-revenue-credit`), contact level only. It defers account roll-up to ANL-09 |
| Orders | `listOrders` (`commerce/commerceService.ts:1424`): `contactId`, `status`, `total`, `refundedAmount`, `currency`, `paidAt`, `source` |
| Models | `creditPath` (`campaign-intel/attributionModels.ts:92`), `resolveReadModel` (`attributionSettings.ts:124`) |
| Money units | `currencyExponent` (`host/currencyUnits.ts:16`) |

`Contact.company` is a free-text name (`contactsService.ts:92`), not a link to a company row.
No cohort, retention or lifetime-value read exists: grepped `cohort`, `retention curve`, `ltv`
and `lifetimeValue` under `campaign-intel`, `commerce`, `crm` and `analytics`.

## Decision

### D1 — which contacts belong to an account

An account is a CRM company. Its people are the contacts named by **its deals**
(`Deal.contactId` where `Deal.companyId` is the company), after following merges.

Matching the free-text company name or an email domain is not used for credit. Two companies
can share a name, and a personal mail domain joins strangers. Contacts whose company text
equals the company's name are counted as `possiblePeople` with a link to the CRM, so a member
can add them to the deal. Nothing is joined on a guess.

### D2 — the journey is a read, never a store

`readAccountJourney` in `campaign-intel/accountJourney.ts` returns, for one company:

- **touches** of those contacts, oldest first: when, channel, campaign, page, and which contact;
- **CRM facts**: deal created, stage changes, won, lost, from CRM's own history
  (`crm:stagehistory`, `crm/entities/deals.ts:175`);
- **credit** for each won deal by the client's attribution model, over the merged path of the
  account's contacts, with ADR-1296's window (lookback before the deal was created);
- **coverage**: contacts with no linked visit, touches older than retention, deals with no
  contact, deals with no amount.

Routes: `GET /host/openwop-app/campaign-intel/orgs/:orgId/accounts/:companyId/journey`, and
`GET …/orgs/:orgId/accounts` for the list (companies with a deal in the window, first touch,
last touch, people reached, open and won value per currency; paged at 50).

**No double credit.** The account view and the contact view are two readings of the same deal.
Campaign totals (`readCampaignRevenue`) keep contact credit. The account view is labelled
"by account" and is never added to it.

### D3 — cohorts

`readCustomerCohorts` in `campaign-intel/customerCohorts.ts`, from orders at read time.

- A **customer** is a contact with a paid order. Guest orders with no contact are counted in
  `coverage.ordersWithoutContact` and are in no cohort.
- The **cohort** is the month of the first paid order, in the client's report time zone.
- **Retention**: the share of a cohort with another paid order in each later month (0–12).
  A month that has not ended is marked `open` and drawn as such, never as a drop.
- **Value**: order charge minus refunds, in minor units, **per currency**, as total and per
  customer. Nothing is converted.
- `GET …/orgs/:orgId/cohorts?basis=purchase|signup&source=`. The `signup` basis uses contacts
  by creation month and shows the share that later bought.

> **Correction (2026-12-23, P2 build).** No per-client report time zone is stored anywhere,
> so "the client's report time zone" had nothing to read. The route takes the zone from the
> request instead: `tz=` (an IANA name, at most 64 characters, checked with `Intl`; default
> `UTC`), which the page fills from the browser. The answer names the zone it used
> (`timeZone`), and the coverage line under the table says it, so a reader can tell whose
> months they are looking at. Two consequences:
> - Two people in different zones can see an order near midnight on the 1st in different
>   cohorts. The page says which zone it used; it does not hide the difference.
> - A shared link or an export of this table must carry `tz`, or it will be read in another
>   zone. Neither exists yet; whichever is built first carries it.
>
> A stored per-client zone is a possible follow-up. When it exists it becomes the default
> and `tz=` stays as the override.

### D4 — value by source

The source of a customer is the first touch before their first order (`readContactTouches`),
else `Order.source`, else `unknown`. `unknown` is always a row with its count, so the known
share is visible.

**Lifetime value is observed, not predicted.** It is the average net value per customer after
3, 6 and 12 months, using only customers old enough to have reached that age. There is no
forecast. A cell with fewer than 20 customers shows its count and no average.

### D5 — who may read it

Both reads need `workspace:read` in the org. Companies and deals are read as the caller
(`viewerSubject`), so CRM territory rules hold even inside totals. Contact names in the journey
appear only if CRM would show that contact to the caller; otherwise the row says "a contact".
CRM off, or commerce off, answers `unavailable` for that part.

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature package | Extends `campaign-intel`. No new package or store |
| 2 | Toggle | `campaign-intel`; the model choice needs `campaign-intel.multi-touch`, as today |
| 3 | Workflow surface | `ctx.features.campaignIntel` gains `accountJourney` and `cohorts` |
| 4 | Node pack | `feature.campaign-intel.nodes`: two read nodes |
| 5 | AI chat | `openwop:campaign-intel.attribution` gains `view: 'accounts' \| 'cohorts'`. No new tool id. Contact names are not returned to the model |
| 6 | Agent pack | Prompt and version of `vendor.openwop-app.campaign-intel.agents` |
| 7 | Public surface | None |
| 8 | RBAC | D5. Uniform 404 for another org's company |
| 9 | Replay / fork | Node outputs are recorded; the read's `asOf` comes from the run |
| 10 | Frontend | "Accounts" and "Customers over time" sections on Campaign Intelligence; "Marketing journey" on the CRM company page |

## RFC verdict

None.

## Tenancy, erasure, export

Nothing is stored, so there is no new row to erase or export. An erased contact's touches and
orders leave the next read. A cohort can shrink after an erasure; the page says figures are
computed from the data held today.

## Alternatives weighed

- **A stored account timeline.** Needs its own eraser, rebuild and merge handling. ADR 0956 D1
  and ADR-1296 D1 already rejected derived touch and credit stores.
- **Join by email domain.** Rejected in D1.
- **Predicted lifetime value.** Needs a trained and validated model. The requirement is met by
  the observed value; a prediction without validation would mislead budget decisions.
- **`features/commerce` as owner of cohorts.** Commerce has no touches; it would have to import
  campaign code. `campaign-intel` already sits above both.

## Phases (each one PR)

| Phase | Scope | Files | Accept when | Tests extended | Sabotage |
|---|---|---|---|---|---|
| P1 | D1, D2, D5 | `accountJourney.ts`, `routes.ts`, `surface.ts`, `AccountJourneySection.tsx`, CRM company page | Two contacts of one deal give one path; a third with only a matching name is in `possiblePeople` and earns no credit; a territory-limited rep sees no hidden deal, even in a total | backend `adr0956-attribution-models`, `adr1185-iso10-cross-tenant-routes`; frontend `measurementSections` | Join on `Contact.company`: the same-name case goes red |
| P2 | D3, D4 | `customerCohorts.ts`, `routes.ts`, `CustomerCohortsSection.tsx` | Refunds lower value; currencies stay apart; the current month is `open`; 19 customers show no average | backend `order-visit-source`, `subject-erasure-feature-stores`; frontend `mixedCurrency` | Ignore `refundedAmount`: red. Treat the open month as closed: red |
| P3 | AI and nodes | `agentTools.ts`, both packs | The tool output holds no contact name or address | backend `adr0943-team-pack-suites` | Return the raw journey: red |

## Dependencies and overlaps

- P1 waits for ADR-1296 P1 to merge: it reuses its merge-following and deal-reading helpers.
- `crm-lifecycle` edits the CRM company page. INT-13 (long B2B cycles) should take delay and
  stage timing from `readAccountJourney`.
- `commerce` COM-13 supplies refunds made in Stripe; until then P2 shows only refunds recorded
  on the order.

## Open questions (default chosen)

1. May the journey name individual contacts? Default: yes, only those CRM already shows.
2. Do subscription renewals count? Default: yes. Commerce places an order for each paid period
   (`setSubscriptionInvoiceHook`, `commerce/subscriptions.ts:24`), so they are ordinary orders.
