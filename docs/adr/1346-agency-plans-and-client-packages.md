# ADR 1346 — Plan limits an agency can feel, and packages an agency can sell to its clients

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirement: PLT-06 (R2). Extends ADR 0176 and ADR 0821 (plans, limits), ADR 0279 (commerce subscriptions) and ADR 0877 (who may take
money).

## Context and boundaries audit

Read on `origin/main` `f3d6e28813`.

| Need | Today | Evidence |
|---|---|---|
| Plans and checkout | billing, one Stripe client | `backend/typescript/src/features/billing/stripeApi.ts` |
| Limits | `workflowRuns` and `aiCreditsMonthly` only | `host/planLimitsSeam.ts:32` |
| A limit is shown only if enforced | ratchet | `test/adr0821-displayed-limits-ratchet.test.ts` |
| A feature can add an enforced limit | `hostContributions.enforcedPlanLimitKeys` | `host/featureContributions.ts:50` |
| No plan data means no limit | `resolvePlanLimit` answers null | `host/planLimitsSeam.ts:60` |
| Clients, contacts, campaigns | no limit | `campaign-ops/clientService.ts:79`, `crm/contactsService.ts:631`, `campaign-orchestration/campaignService.ts:349` |
| Selling a subscription | commerce product with `subscription`, and `subscribeToProduct` | `features/commerce/subscriptions.ts:90` |
| Who may charge live | one resolver | `features/commerce-connect/storefrontSettlement.ts` `resolveStorefrontSettlement` |

Resale means two different payments. The agency pays the operator for its plan (billing). The client pays the agency (commerce). They
must stay separate: joining them would let one workspace's money settle on another's account.

## Decision

### D1 — Three more limits

`clients` (campaign-ops), `contacts` (crm) and `activeCampaigns` (campaign-orchestration), each declared by its owner as an enforced key
and checked where that owner creates the row. Active means not completed, cancelled or archived. Sample data does not count.

| Action | At the limit |
|---|---|
| A member adds a client, contact or campaign | 403 `plan_limit_reached` with the limit, the count and a link to the plan |
| A contact import | refused before the first row, with how many would fit |
| **A visitor's form answer, chat or booking** | **always kept.** The contact is made and the page shows "over your plan" |
| A sync or a merge | the pull stops with its cursor saved; a merge is always allowed |
| Existing rows, after a downgrade | stay readable, editable and exportable; only new ones stop |

Losing a lead would harm the visitor and the customer over a bill. Counts use the tenant index (`countForTenantIndexed`), are cached for
60 seconds, and are not exact under many writes at once. A few over is accepted; a lock on every contact is not.

### D2 — See it before it bites

The billing page shows each enforced limit with the count. One notice to admins at 80% and one at 100%, once a month each, through the
existing notification service.

### D3 — A client package is a commerce product

`ClientAccount` gains
`package?: { productId, subscriptionId?, name, features: string[], status: 'offered' | 'active' | 'past_due' | 'ended' }`.

- The agency makes the package as a normal commerce product, in **its own root org**, with its own price. Its markup is its price; the app
  neither knows nor shows the agency's cost.
- "Offer to client" makes a payment link for that product's existing checkout. The client pays there. The charge is whatever
  `resolveStorefrontSettlement` gives: the agency's own Connect account, or demo. **No new Stripe call, webhook or secret.**
- `subscriptionId` is set only when the subscription reports paid through the existing order flow. A demo payment shows as "Demo, no
  money moved".
- `features` is a description the agency writes for its client: what is included. It is shown on the client page.

### D4 — A late payment never switches a client off

`past_due` shows on the client page and in "Needs you". It pauses nothing. The client's pages, ads and data belong to live campaigns, and
stopping them is the agency's decision, made with the existing pause controls. The app sends the client no payment demands beyond the
receipts commerce already sends.

### D5 — What the operator must set

New limit numbers live in the existing plan settings. Until the operator sets a number, a plan has no such limit, and the pricing page
shows none. The upgrade does not change what any current customer can do.

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Package | billing for display; each owner enforces its own key; campaign-ops for packages |
| 2 | Toggle | existing: `campaign-ops`, `crm`, `commerce`, `commerce-connect` |
| 3 | Workflow surface | the creating node meets the same check, inside the service |
| 4 | Node pack | none |
| 5 | Chat | none; no agent can offer a package or change a plan |
| 6 | Agent pack | none |
| 7 | Public surface | the existing checkout page |
| 8 | Access | limits: anyone who may create; packages: `host:members:manage` at the root |
| 9 | Replay | a replay is served from the record; a fork that creates meets the limit like a new run |
| 10 | Frontend | `BillingPage.tsx`, the client page in Operations; 4 locales |

## RFC verdict

None.

## Tenancy, erasure and export

`package` sits on the client row and follows its delete and export. Payment data stays in commerce, under its own retention. The payment
link is made for the client org's named contact; no card data touches this app.

## Alternatives weighed

- **Give each client its own workspace and plan.** Rejected: it breaks shared agency work and doubles the operator's billing.
- **The operator bills clients on the agency's behalf.** Rejected: it makes the operator the seller, against ADR 0877.
- **Limit by captured leads.** Rejected in D1.

## Phases (one PR each)

| Phase | Scope | Acceptance | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D1 clients and campaigns, D5 | The next one is refused at the limit; no number means no limit; sample data is free | `adr0821-displayed-limits-ratchet.test.ts`, `billing-plan-ladder.test.ts`. Show a limit with no check behind it |
| P2 | D1 contacts, D2 | A form answer over the limit still makes a contact; an import is refused before row one | `crm-feature.test.ts`, `crm-org-route.test.ts`, `BillingPage.aiCredits.test.tsx`. Apply the limit inside `createContact` for every caller |
| P3 | D3, D4 | A package turns active only on a paid order; an agency with no Connect account gets demo; late payment pauses nothing | `adr0877-charge-gate-ratchet.test.ts`, `clientRegistration.test.tsx`. Mark it active when the link is made |

## Dependencies and overlaps

P2 edits CRM import and create, which ADR 1332 and ADR 1333 also edit. The pull in the latter
must call the same limit check.

## Open questions, with the default taken

1. What are the numbers and prices? The user decides. **Default: no new limit on any plan.**
2. Does the operator take a share of agency packages? **The existing storefront fee setting applies, unchanged.**
3. Resale terms between the agency and its client? A legal text, outside the app.

## Corrections from building P1 (2026-12-22, PR #7317)

- "New campaign" and follow-ups write the brief first, so the limit is checked before that. A refusal leaves no orphan brief.
- Counts read the workspace's rows, with no cache, because the index count cannot leave out sample or finished ones.
- A workflow node could mark its campaign as sample data to avoid the limit. That is closed.
- **An archived client or campaign does not count**, because nothing else frees a slot. Making one active again is checked like
  a new one. This is the default until the owner answers question 8.

## Corrections from building P2, contacts (2026-12-27)

D1 for contacts is built. **D2 (counts on the billing page, notices at 80% and 100%) is not**, and stays open in P2.

- The check is asked at the doors: the member's create route, the workflow surface and the import. `createContact` never asks, because
  forms, chat, bookings and checkout use it too. A new way for a member to add contacts, such as the pull in ADR 1333, must call
  `assertContactRoom` itself.
- Every workflow run meets the limit, including one that no person started (matrix row 3). A step repeated at the same id gets its
  contact back and is not refused.
- An import counts what it would **create**: skipped duplicates and rows with errors take no room. To know that before the first write it
  goes through the preview pass first, only when the plan has a limit. A dry run is not refused; it answers `planLimit` with `fits`.
- All of a workspace's contacts count, across its clients. Merged and sample contacts do not. Sample contacts are known by their id
  prefix, and the workflow surface refuses to make a contact at such an id.
- A contact whose person was erased still counts: erasure keeps the row, without personal data. Deleting the row makes room.
- "Over your plan" shows on the Contacts page, only to someone who sees every contact. A refusal gives the workspace's count to anyone
  who may create, also an editor of one client: D1 asks for the count there, and the limit is the workspace's.
- An import sent in several requests is checked per request. A caller that splits a file (ADR 1333) must check the whole file's room
  before its first part, or "refused before the first row" is not true for it.
- Counts read the workspace's rows with no cache, as in P1.
- No number is set for contacts on any plan. The key is declared like the other two, so the super-admin plan settings screen (planned beside
  PR #7748, not on `main` yet) can offer it.
