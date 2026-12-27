# ADR 1334 — Events that name the person, starter journeys, one send limit, and drafted sequences

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: LIF-04 (R2), LIF-05 (R2), LIF-12 (R2), LIF-14 (R1).
Owner: `features/campaign-journeys`, with emit changes in each event's own feature. Host-extension only.

Journeys stay workflow chains in the existing builder (ADR 1254). Nothing here adds an engine, a
trigger store or a canvas.

## Context

Any host event can start a journey, but most events do not say which person or client they are about,
so the journey cannot run.

### Boundaries audit (`f3d6e28813`, BE = `backend/typescript/src`)

| Concern | Owner today | Gap |
|---|---|---|
| Event to workflow binding | `host/hostEventDispatcher.ts:133` `createHostEventBinding`, `:347` `emitHostEvent` | A binding has no filter |
| Client guard | `eventMatchesBoundOrg`; `eventTriggerOrg.ts`; `ORG_CARRYING_EVENT_TYPES` `:269` | An event without an org never starts a client's journey (correct); too few events carry one |
| Event catalog | `host/hostEventTypes.ts` `EMITTED`, pinned by a test | Reused |
| Who the run is about | `contactIdOf`, `packs/feature.campaign-journeys.nodes/index.mjs:58` | Reads `payload.contactId`, or `entityId` on a contact event |
| Form event | `forms/emit.ts`, called at `formsService.ts:1186` after the sinks | `submission.contactId` is known there and not sent |
| Order events | `commerce/telemetry.ts` | Has `orgId`, `orderId`; no `contactId`; not on the org list |
| Contact events | `crm/emit.ts` | Contact may have `orgId`; not sent |
| Segment entry | `cdp/segmentEntryDaemon.ts` | No org |
| Funnel step, page view, booking, grade | `funnels/routes.ts:92` `emitStepEvent` and analytics record them; `crm/bookingService.ts`; `leadStore.ts:410` `recordLeadGrade` | No host event |
| Visitor to person | `analytics/identityLinkService.ts:97` `contactForSession` | Reused |
| Starter chains | `examples/workflow-chain-packs/campaign-journeys` 1.4.2 (6 chains), `customer-onboarding` | No nurture, demo or cart chain; welcome waits on an event with no org |
| Frequency | `emailService.ts:1084` `contactSendCount`, env cap `:1092`; `journeyService.ts:303` `checkFrequency` | Counts broadcasts only |
| Send ledgers | `email:sent`, `egress:sent`, `whatsapp` dispatch | Idempotency rows; none names a contact in a readable field |
| Drafted sequence | `email/sequencePlan.ts` `CampaignSequenceStep` (order, delay, subjects) | A record; no journey is made |

## Decision

### D1 — Every person event names the person and the client

Payloads stay ids only. An event is emitted with `contactId` and `orgId` only when both are known.

| Trigger | Event | Change |
|---|---|---|
| Form | `host.forms.submission.created` | adds `contactId` when a sink set it |
| Contact created, converted | `host.crm.contact.*` | adds `orgId` when the contact is assigned |
| Purchase, refund, order opened | `host.commerce.order.*` | adds `contactId`; joins the org list |
| Segment entered | `crm.segment.entered` | adds the contact's `orgId` when assigned |
| Step completed | new `host.funnels.step.completed` | from `emitStepEvent`, after its consent gate |
| Page view | new `host.analytics.page.viewed` | see D2 |
| Booking made, canceled | new `host.crm.booking.created`, `.canceled` | from `bookingService.ts` |
| Score | new `host.crm.contact.grade-changed` | from `recordLeadGrade`, only when the band changes; carries both bands |
| Inactivity | `crm.segment.entered` | a watched segment on days since last activity; no new event |
| Funnel abandoned | none | D3: a step event, a wait and a goal check |
| Checkout abandoned | `host.commerce.checkout.abandoned` | defined and built by ADR 1330 |
| Booking attended or missed | `host.crm.booking.outcome` | defined and built by ADR 1337 |

`ORG_CARRYING_EVENT_TYPES` comes to mean "can name the org". The route message for a client journey
says which contacts will not start it: those not assigned to that client. The dispatcher's refusal of
an event without an org is unchanged.

A visitor event names a contact only through the deterministic link (`contactForSession`). An unlinked
visitor starts nothing. A trigger is not permission: each send still asks `checkChannelEligibility`, so a
form filled with someone else's address mails nobody who did not consent.

### D2 — Bindings can filter, and page views are emitted only when wanted

`HostEventBinding.match?: Array<{ key; op: 'eq' | 'prefix'; value }>`, at most 5, checked against the
event payload before a run starts. An unknown key never matches. The keys each event offers come from
one table beside `EMITTED`, served by the existing binding route and used by the Entry panel
(`JourneyEntryPanel.tsx`) for its pickers (form, funnel step, page path, band).

A page view is emitted only when an enabled binding in the workspace asks for that path, the session is
linked, and analytics consent held when it was stored. It is emitted once per contact, path rule and
day. Without this, every page view would enter the durable webhook queue. Paths are sent without the query
string, which can hold personal data.

### D3 — Funnel abandonment is a journey shape

`step.completed` → grace wait → `goal-check` ("a later step completed") → exit or continue. This needs `goal-check` (ADR 1254 P2). A daemon that decides "abandoned" would be a
second timer beside the journey's own wait and would fire without seeing the goal. Checkout is different: the order's own expiry already decides it, so
commerce emits that event and this ADR adds nothing.

### D4 — One send limit, counted for a person across channels

Collection `crm:contact-send-window`, one row per `(tenantId, orgId, contactId)`:
`{ sends: [{ key, channel, at, state: 'reserved' | 'sent' | 'unknown' }] }`, at most 200 entries, 90 days.

**Why a store:** the two sent ledgers are keyed for idempotency with no contact field, and expire on
their own schedule. CRM activities are best effort and capped per org. The broadcast log covers one
channel. A limit needs an atomic check, which one row per person gives by compare-and-swap. CRM owns
it since it owns contacts and `checkChannelEligibility`, which each lane already calls.

`reserveContactSend(tenantId, orgId, contactId, channel, key)` answers `ok` or `frequency_limited`
with the time the next send is allowed. It runs just before the provider call in the campaign send,
the chain email node, `send-sms`, WhatsApp template sends and push. The same `key` as the send's
idempotency key makes a retry or replay count once. A definite failure releases it; `unknown` keeps it.
A store error refuses a marketing send. Transactional messages, ticket replies and test sends are neither
counted nor limited.

The limit is a field on the existing send policy (`campaign-journeys:send-policy`):
`frequency?: { all?: Limit; email?: Limit; sms?: Limit; whatsapp?: Limit; push?: Limit }`, with
`Limit = { max, days }`. CRM reads it through a registered host reader, since journeys already import
CRM. The env cap keeps working as a ceiling: the lower of the two applies. No policy and no env means
no limit, as today, but sends are still counted, so the screen can show what a limit would do.

Limits are per client. Another client's sends are not counted, since a count would tell one client
about another. `checkFrequency` and the `frequency-gate` node read this row. Until 90 days pass, the count
also includes the broadcast log, de-duplicated by key.

Screen: a "Message limits" card on `/email` settings, with the count of people at the limit this week.

### D5 — Starter journeys

All in the `campaign-journeys` chain pack, with approval gate, recheck after each wait and send limit:

- `nurture`: form or segment entry; three emails; stops when a booking is made.
- `demo-follow-up`: booking created; one preparation email; a follow-up by outcome; stops on cancel.
  Confirmations and reminders are service messages and stay with the booking ADR.
- `abandoned-checkout` is **not** here: ADR 1330 D3 owns that chain in this same pack.
- `abandoned-signup` moves to D3 on a funnel step.
- `welcome-series`: default event stays contact created, which now carries the client.

A gallery card says what starts it. "Use this" creates the workflow and, after the person confirms, its
binding, in a disabled state. Turning entry on is a separate click.

### D6 — A drafted sequence becomes a journey draft

`POST /host/openwop-app/campaign-journeys/orgs/:orgId/from-sequence { marketingCampaignId }` reads the
draft campaigns that carry `sequence`, and instantiates `campaign-journeys.email-sequence` through the
existing chain path (`expandChain`, `registerWorkflowDurable`, `recordOwnership`). The chain has five
email steps; a step with no subject is skipped by an edge condition. Each delay becomes a `wait` in days.
A sequence of more than five emails, or with a missing delay, is refused with the reason: nothing is
guessed. It copies the subject and body, records each template id and version, and links the journey
and the drafts. The journey starts as a draft with no binding. Calling it twice returns the first one.
Designed (block) emails are refused as `designed_email_not_supported` until ADR-1293 P2.

## Evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature package | `campaign-journeys`; small emit changes in forms, crm, commerce, funnels, analytics, cdp |
| 2 | Toggle | Existing. No new toggle |
| 3 | Workflow surface | `checkFrequency` keeps its shape and gains `channel?` |
| 4 | Node pack | Minor bump of `feature.campaign-journeys.nodes`; two starter chains and one sequence chain added, two changed |
| 5 | AI chat | Existing workflow-author tools see the new chains and events from the catalog |
| 6 | Agent pack | None |
| 7 | Public surface | None new |
| 8 | RBAC | Bindings keep the ADR 1236 write rule; policy and from-sequence need `workspace:write` on the client |
| 9 | Replay | A run starts with the event it was given; a fork re-reads nothing. Limit answers are recorded node output |
| 10 | Frontend | Entry panel pickers, limits card, "Make a journey" on the sequence plan |

## RFC verdict

None. New host event types are this host's own names under the `openwop-app` org, which RFC 0236
(`Accepted`) allows when they are advertised; adding them to `EMITTED` advertises them. The filter, limit
and routes are host extensions.

## Consent, erasure and export

- `crm:contact-send-window` is deleted on contact erase, exported as dates and channels, and combined on merge.
- Erased people start nothing: the link is gone, and `enroll` refuses an erased contact.
- Event payloads never hold an address, a name, a query string or an amount beyond what orders send now.

## Alternatives weighed

- **Counting ledger rows by hashed address.** Rejected: SMS and email addresses do not match to one person.
- **A trigger service with its own rules.** Rejected: a second dispatcher.
- **An event per page view.** Rejected in D2.

## Phases (one PR each)

| Phase | Scope | Acceptance | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D1 changes to existing events; org list; welcome fix | A form lead of client A starts A's welcome, never B's | `journey-event-trigger-org.test.ts`, `crm-events.test.ts`, `host-event-pii-strip.test.ts`. Send another client's org: the cross-client case goes red |
| P2 | D1 new events, D2 filter, page view rule, Entry panel | "Viewed /pricing" starts one run per person a day; nothing is emitted with no binding | `adr0825-rfc0236-host-events.test.ts`, `host-event-bindings-ui.test.ts`, FE `EventBindingsPage.test.tsx`. Treat an unknown key as a match: the filter case goes red |
| P3 | D4 store, all lanes, policy field, card | Two channels at once with a limit of 1 give one send; a retry counts once; a store error sends nothing | `email-campaign-send.test.ts`, `campaign-journeys.test.ts`, `adr0955-p2-send-window.test.ts`, `whatsapp-channel.test.ts`. Replace the swap with a read and put: the race case goes red |
| P4 | D5 chains, gallery text, disabled binding | Each chain runs to its end in the real executor; the sign-up journey stops when a later step completes | `workflow-chain-campaign-journeys-execution.test.ts`, `adr0955-p5-blueprints.test.ts`. Remove the goal edge: the completed case sends and goes red |
| P5 | D6 | A drafted 3-email plan opens in the builder with its waits; a repeat makes no copy | `campaign-channels-publish.test.ts`, FE `sequencePlan.test.tsx`. Round a missing delay to 0: the refusal case goes red |

> **CORRECTION 2026-12-22 (P1 build).**
> - **As planned, P1 could have started real sends that nobody approved.** The four shipped
>   journeys wait at an approval gate for each new person. An edited or hand-built journey may
>   have no gate, and today it fails only because the event names no contact.
> - **So an event binding carries `personEventsConfirmedAt`.** A binding without it behaves as
>   it does today: the new contact and client values are withheld from its runs. Only a person
>   with workflow-write permission sets it, by switching the binding on again; an import, a
>   template or a tool never does. Earlier events are not replayed.
> - Segment events are a later PR. They skip client contacts today, so the first tick must
>   reseed silently or existing members would count as new.
> - Every binding starts unconfirmed, new ones included. An edit, a copy or a fork clears the
>   confirmation, and so does losing the approval step. API keys cannot confirm.
> - Among contact events only `created` changes. The welcome chain needs no edit. A contact
>   given to a client after it was created starts nothing, because that change emits no event.

## Dependencies and overlaps

- P4 needs `goal-check` from the ADR 1254 addition. P5 can ship without it.
- ADR 1330 edits the same chain pack and `ORG_CARRYING_EVENT_TYPES`; whichever lands
  first adds the order events, the other rebases. Its 30-day series rule is separate from D4's limit.
- P2 touches `funnels/routes.ts` (funnels area) and analytics ingest (analytics area).
- P3 touches `emailService.ts`, also edited by ADR-1293 (LIF-01) and the ADR 0955 addition; land LIF-01 first.
- Purchase `contactId` touches `commerce/telemetry.ts` callers (commerce area, COM-13 in ADR-1296 P2).

## Open questions, with the default taken

1. Should a default limit be on? **No.** The card suggests 3 per 7 days; turning it on silently would stop live sends.
2. What happens to a limited journey step? **It is skipped with its reason and the journey goes on.** A
   chain may choose to wait instead.
