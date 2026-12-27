# ADR 1335 — SMS set-up, text conversations, WhatsApp campaigns and visitor push

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: LIF-09 (R2), LIF-10 (R2), LIF-11 (R3).
Owners: `features/crm` (SMS senders, suppression), `features/campaign-journeys` (send policy, SMS
send, journeys), `features/service-desk` (every customer thread), `features/whatsapp`,
`features/consent`. Host-extension only.

## Context

The sending rules are built and strict. The parts a person uses are not. Texts that are not a keyword
are dropped.

### Boundaries audit (`f3d6e28813`, BE = `backend/typescript/src`)

| Concern | Owner today | Gap |
|---|---|---|
| Number to client binding | `crm:sms-sender`, `features/crm/smsSenders.ts`; routes `smsSenderRoutes.ts:27`, `:35`, `:46` | No screen; no registration status |
| STOP, STOPALL, START | `smsInbound.ts` `applyInboundSmsKeyword`; observer registered in `crm/feature.ts` | Done |
| SMS consent per client | `consent:client-channel`, `features/consent/clientChannelConsent.ts` | No screen shows the proof |
| Quiet hours | `campaign-journeys:send-policy`, `sendPolicy.ts:44`; routes `:70`, `:77` | No screen |
| One journey text | `smsSend.ts` through `host/smsAdapter.ts:52` | Done |
| Customer threads | `features/service-desk`: `tickets.ts:142` `createTicket`, `intake.ts` WhatsApp observers, `delivery.ts:108` `deliverOutbound`, `/support` | No SMS lane |
| Human approval of AI replies | `service-desk/replyAction.ts`, `agentTools.ts` | Reused |
| WhatsApp send | `whatsappService.ts:355` `sendWhatsApp`, ledger, 24-hour window, strict consent | No segment send or journey starter |
| Segment fan-out | `segment-members` + `segment-winback-plan` nodes with `core.dispatch` | Reused |
| Staff push | `notifications/webPush.ts`, table `push_subscriptions`, `pushEndpointPolicy.ts:48` | Staff only |
| Push consent category | `marketing.push`, `consentService.ts:156` | Exists, never read by a send |

`features/channels` and `features/channel-ingress` are for team members talking to agents. Customer
texts do not go there.

## Decision

### D1 — One SMS settings card

`/connections` gains an SMS section beside the WhatsApp one, using the routes that exist: numbers,
the client each sends for, quiet hours and time zone, and the opt-in and STOP wording. It says what
blocks sending now: no number, not registered, toggle off, consent off.

`SmsSenderBinding` gains `registration?: { kind: '10dlc' | 'toll-free' | 'short-code' | 'not-required';
status: 'unknown' | 'pending' | 'approved' | 'rejected' | 'not-registered'; checkedAt; source:
'provider' | 'declared'; reference? }`. The status is read from Twilio through the bound connection on
demand and daily. If the account cannot read it, an admin may declare it, and the card says "declared by
you". The registration itself is made with the carrier and is outside the app.

**A deploy never stops texting that works today.** The rule below covers marketing texts to US and
Canadian recipients. It is one function, asked in `smsSendContext` and again at the adapter:

| Binding | Status | Marketing text to US or Canada |
|---|---|---|
| Any | `approved`, or kind `not-required` | Sent |
| Any | `rejected`, `not-registered` | Refused, `sender_not_registered` |
| Existed before the change | `unknown`, `pending` | Sent, with the warning `sender_registration_unknown` |
| Created after the change | `unknown`, `pending` | Refused, `sender_not_registered` |

- `setSmsSender` stamps each new row with `registrationRequired: true`. A row without the stamp existed
  before. No date is compared and no row is rewritten, so a late or repeated migration cannot change the
  answer. An edit of an existing number keeps its lack of a stamp; deleting and adding it again makes it new.
- The warning shows on the numbers screen, in the campaign launch checks and in the send result
  (`warnings: ['sender_registration_unknown']` on a successful send). It stays until a status is recorded.
- **Refusing existing `unknown` numbers is a separate setting:** sub-toggle
  `campaign-journeys.sms-require-registration`, off by default. The user decides when to turn it on. Only
  `off`, read successfully, keeps the exemption; if the setting cannot be read, the send fails as
  retryable, as `email.sender-auth` treats an unreadable restriction.
- STOP, consent and quiet hours are unchanged and still fail closed for every number, old or new.

### D2 — Opt-in proof is readable

`GET /host/openwop-app/consent/orgs/:orgId/subjects/:subjectKey/channel-proof?channel=sms` returns the
grant, source, date and, for a form, the consent version and the wording shown. New grants store
`evidence?: { submissionId, consentVersion, textHash }`, taken from the consent snapshot in
ADR 1323 D2. An older grant says "wording not recorded". The contact
page links to it. Requires `workspace:read` on the client and contact visibility.

### D3 — A text becomes a support ticket

`service-desk/intake.ts` registers an observer for `twilio`, next to the WhatsApp ones:

1. The keyword ladder keeps its own observer. A keyword text never makes a ticket. The intake lane
   classifies the text itself with `classifyKeyword`, so order does not matter.
2. The `To` number finds the binding. The ticket goes to the **binding's client**. With no client, it goes
   to the intake config's default org. An unbound number files nothing.
3. `externalKey` is `sms:<our number>:<their number>`, so one person has one thread per number.
   `messageId` is the provider's message id, so a redelivery adds nothing.
4. `TICKET_CHANNELS` gains `sms`; `TicketReplyChannel` gains `{ kind: 'sms'; number }`, where `number` is ours.

Media is recorded as "1 attachment, not stored" in this version.

`delivery.ts` `attempt` gains an `sms` arm through `makeSmsAdapter`. A reply:

- is refused after a STOP or on an erased person, by the adapter's existing `suppressionCheck`;
- is allowed without marketing consent only within 7 days of that person's last inbound text, read from
  the ticket, as a direct answer. After that it is `outside_reply_window`;
- ignores marketing quiet hours when a person sends it within 60 minutes of the inbound text; otherwise
  the composer warns and asks;
- uses the ticket message id as the idempotency key. A timed-out send is `unknown` and is never retried automatically.

### D4 — Human takeover is a ticket state

`Ticket.handling: 'ai-drafts' | 'human'`, default `human`. In `ai-drafts`, the support agent may draft,
and each draft waits in the existing approval. Assigning a person, or a person replying, sets `human`
in the same write and **withdraws pending drafts for that ticket**. A draft approved after takeover is
refused as `human_has_taken_over`, checked again in `replyAction` at send. No automatic AI text exists.
the ADR 1264 addition D9 adds a third value, `ai-replies`, for website chat only. It is refused for an SMS ticket.

### D5 — WhatsApp to a segment, and a journey starter

Two chains in the `campaign-journeys` pack, no new engine:

- `campaign-journeys.whatsapp-segment`: `segment-members` → approval gate → plan → `core.dispatch` of the child.
- `campaign-journeys.whatsapp-message`: `enroll` → `channel-eligibility` → approval gate → recheck →
  `feature.whatsapp.nodes.send`, template only.

The parent approval names the template, language, audience count and the number left out by reason. The
child skips its own gate only when dispatched by an approved parent, by the run's parent link and
the approved content hash. `checkChannelEligibility` gains `whatsapp`: strict consent for that number,
suppression, client scope. A send is capped at 1,000 people per run.

### D6 — Web push for visitors

Extends the owners that exist: consent in `consent`, sending in `campaign-journeys`, the opt-in prompt in
`publishing`'s site runtime. It is not staff notifications.

Collection `campaign-journeys:push-subscriber`: `{ subscriberId, tenantId, orgId, siteOrigin,
endpoint, keys, visitorKey?, contactId?, consentAt, lastOkAt, state }`. **Why not
`push_subscriptions`:** that table is keyed to a tenant's signed-in users, is listed per tenant by the
staff sender, and has no org, consent or contact. One mistaken read would push a staff alert to a
stranger, or marketing to staff.

- Prompt: only on a published page whose owner turned it on, only after a click on our own explanation,
  and only with `marketing.push` granted by the consent banner. `marketing.push` joins the strict set
  for this lane: a policy default never grants it.
- Public routes: `POST` and `DELETE /host/openwop-app/public-push/:siteToken/subscription`. Tenant and org come
  from the site token, never the body. `pushEndpointRefusal` limits endpoints to known push services. 8 KB
  cap, rate limited, uniform 404. `Origin` must be the site's.
- The visitor service worker is a separate small file for published sites. It cannot reach the app's.
- Sending: node `send-push` in `feature.campaign-journeys.nodes`, one approved message, link on the site's own
  origin only, through a shared low-level sender split from `webPush.ts`. A 404 or 410 deletes the row.
- Every push has an "unsubscribe" action, and the preference page lists push.
- VAPID keys stay the operator's. Without them the option is hidden.

## Evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature package | Existing owners only |
| 2 | Toggle | Existing `campaign-journeys.sms`, `service-desk`, `whatsapp`. New sub-toggles `service-desk.sms` and `campaign-journeys.push`, off: each opens a new lane to the public. `campaign-journeys.sms-require-registration`, off: a restriction (D1) |
| 3 | Workflow surface | `ctx.features['campaign-journeys'].sendPush`; `channel-eligibility` accepts `whatsapp`, `push` |
| 4 | Node pack | `send-push`; two chains |
| 5 | AI chat | Existing ticket tools; no new tool |
| 6 | Agent pack | Existing support agent; prompt gains the SMS length limit, generated from the channel table |
| 7 | Public surface | Twilio webhook exists; two push routes added to `PUBLIC_PATH_PREFIXES` |
| 8 | RBAC | Ticket rules unchanged; numbers and registration need `host:members:manage` |
| 9 | Replay | Sends are served from the record; a fork never texts or pushes again; push keys never enter run events |
| 10 | Frontend | Connections SMS card, `/support` channel filter and badge, contact proof link |

## RFC verdict

None. The inbound webhook, tickets and push routes are host surfaces.

## Consent, erasure and export

- STOP wins over every lane here, including a person's own reply. A START does not reopen a ticket.
- Contact erase: the ticket eraser (`tickets.ts`) redacts the thread and requester in place and covers SMS
  with no change. The thread key is stored only as a hash (`ticketIdFor`, `tickets.ts:138`), so a later text
  from the same number would reopen the erased ticket; P2 starts a new ticket when the found one was
  redacted. Push rows are deleted.
- Export includes push subscriptions (site and dates, not keys) and SMS tickets.
- Logs hold ids and reasons, never numbers, endpoints or text.

## Alternatives weighed

- **An SMS inbox under Contacts.** Rejected: a second thread store, assignment and reply path.
- **Routing texts to the main chat through channel-ingress.** Rejected: that lane trusts approved team members.
- **Automatic AI answers by text.** Rejected for now: no approval rule covers them.

## Phases (one PR each)

| Phase | Scope | Acceptance | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D1, D2. `smsSenders.ts`, `smsSend.ts`, `smsAdapter.ts`, consent route, campaign launch checks, FE `connections/sms/` | An admin binds a number, sets hours, sees status. A number bound before the change with status `unknown` still sends a US marketing text and warns in all three places. A new `unknown` number is refused; so is any `rejected` one. With the setting on, the old `unknown` number is refused too. STOP still blocks the old number | `adr0955-p1-sms-stop.test.ts`, `adr0955-p2-send-window.test.ts`, `adr0955-p2b-client-consent.test.ts`. Drop the adapter check: the direct-node case goes red. Ignore the missing stamp: the "old number still sends" case goes red. Treat every `unknown` as old: the "new number refused" case goes red |
| P2 | D3, D4. `intake.ts`, `delivery.ts`, `ticketTypes.ts`, `replyAction.ts`, `/support` | A text opens a ticket in the right client; a reply goes from the same number; STOP blocks it; takeover withdraws drafts | `service-desk.test.ts`, `adr0878-service-desk-delivery.test.ts`, `adr0878-service-desk-security.test.ts`, FE `SupportPage.test.tsx`. Use the default org for a bound number: the client case goes red |
| P3 | D5 | A segment gets one approved template; a person without a grant is skipped with a reason | `workflow-chain-campaign-journeys-execution.test.ts`, `whatsapp-channel.test.ts`. Let a child skip its gate without a parent: the direct-run case goes red |
| P4 | D6 consent, store, public routes, worker, prompt | Opt in, see it in preferences, opt out; a forged tenant is ignored | `consent-channels.test.ts`, `consent-public-forgery.test.ts`. Read tenant from the body: the forgery case goes red |
| P5 | D6 `send-push`, chain, erasure | One approved push arrives once; a fork sends none; a 410 removes the row | `workflow-chain-campaign-journeys-execution.test.ts`, `consent-erasure-fanout.test.ts` |

## Dependencies and overlaps

- P2 and P3 count in ADR 1334 D4 when it lands.
- P4 touches `publishing/siteRuntime.ts` and the consent banner (pages area).
- P1's proof link needs the contact page. Its wording needs the form consent snapshot; until then: "wording not recorded".
- the ADR 1264 addition P7 and the ADR 0953 addition P7 also change `ticketTypes.ts` and `delivery.ts`; both follow P2.
- Once P1 ships, booking reminders gain an `sms` channel (ADR 1337 D2) as a service
  message: it passes registration, STOP and window checks, and needs the person's request for texts on the booking form.

## What needs an outside party

Carrier registration of each number, WhatsApp template approval by Meta, and a real phone for the live check.

## Open questions, with the default taken

1. Reply window for texts? **7 days**, a product limit stricter than the law asks; legal may change it.
2. Refuse existing numbers whose registration is unknown? **Not by default.** They send with a warning; the
   user turns on `campaign-journeys.sms-require-registration` when ready.
3. Registration for other countries? **Not enforced**; the card links to the provider's guidance.
4. Store MMS media? **No**; it needs scanning and retention rules first.
