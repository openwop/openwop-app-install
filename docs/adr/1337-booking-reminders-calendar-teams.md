# ADR 1337 — Booking reminders, calendar sync, deposits and team pages

Status: Accepted (2026-12-22, user direction: build all planned work)
Requirements: ENG-01 (R2), ENG-02 (R2), ENG-03 (R2)
Extends: ADR 0402 (public booking), ADR 0837, ADR 0905, ADR 0877, ADR 0954 (lead routing)
Paths are under `backend/typescript/src/` unless they start with another top folder.

## Context

Booking pages, time zones, reschedule and cancel are built in `features/crm`. The plan's
grade is out of date in two places. Overlapping bookings are closed: a claim holds the
host's calendar across all of that host's links (`onCalendar` and `claimOnCalendar` in
`features/crm/bookingService.ts`, proved by `crm-booking-overlap.test.ts`). Buffers can be
set on screen (`frontend/react/src/features/crm/BookingTab.tsx`).

Still missing: reminders, attended and no-show status, a busy check against a real calendar,
a deposit, and pages served by a team.

**A defect found while grounding this ADR.** Confirmation and cancellation emails never
leave the host. `sendConfirmationEmail` (`bookingService.ts:508`) calls
`activeProvider().send`, and `activeProvider()` always returns the console stub
(`features/email/emailService.ts:605`). The visitor is told honestly that no email was sent,
but reminders on the same path would also go nowhere. P1 fixes this first.

### Boundaries audit

| Need | Existing owner | Use |
|---|---|---|
| Booking rows and states | `crm:booking` (`entities/bookings.ts`) | Add fields. No new store |
| Page settings | `crm:booking-link` (`entities/bookingLinks.ts`) | Add fields |
| Email with sender, ledger and connection | `sendTransactional` (`host/transactionalEmail.ts:185`) | Replace the stub path |
| Email wording | `bookingTemplates.ts` kinds, 4 languages | Add two kinds |
| Timed work | sweep pattern in `features/cms/publishSweep.ts` and `features/kanban-due-reminders` | One sweep in crm |
| Calendar credential | `google` provider scopes `calendar.readonly` and `calendar.events` (`features/connections/providerRegistry.ts:164`) | Reuse |
| Outbound calls | `brokeredFetch`, `brokeredPost` (`host/brokeredEgress.ts`) | Reuse |
| Money | `resolveStorefrontSettlement` (`features/commerce-connect/storefrontSettlement.ts:114`) and commerce orders | Deposit is an order |
| Team rules | `latestRoutingPolicy` (`features/crm/leadIntel/routingPolicy.ts:108`), `routeLead`, `takeTurn` and `eligible` (`leadIntel/routing.ts`) | Reuse pools and pointers |
| Territory teams | `resolveLeadTerritory` | Reuse |

## Decision

### D1. Emails go through the one transactional sender

Confirmation, cancellation and reminder use `sendTransactional` with
`context: { tenantId, orgId, actingUserId: link.ownerUserId, idempotencyKey }`. The key is
`crm-booking:<claimId>:<kind>`. `claimId` is a digest of the fields `isSameClaim` compares: booking
id, created time, the request's idempotency key and the visitor's email. The booking id alone is
not enough, because it **is** the slot: the next visitor to book a cancelled slot would never
get an email. (Corrected 2026-12-22 from the P1 build, PR #7291.) `TransactionalEmail` gains an optional
`attachments` list so the calendar file still travels. The transport refuses more than one
attachment, more than 64 KB, or any type except `text/calendar`. In the claim response,
`confirmationEmailed` is true only when the provider accepted the message, not when a transport
is merely ready. A retry of an email that already went out also answers true.

### D2. Reminders

`BookingLink.reminders?: Array<{ minutesBefore: number; channel: 'email' }>`, at most three,
default one at 1,440 minutes. Existing links get none until the owner turns them on. Texts
are added by area crm-lifecycle after its SMS consent work, as another `channel` value.

A sweep in the crm feature's `onStart` runs each minute. It uses `toggleCandidateTenants`
and then reads confirmed bookings in the next window through a new `listBookingsStarting`,
which reads the tenant index. It takes `claimOnce('booking-reminder:<claimId>:<minutes>')`,
with the same `claimId` as D1, before sending. A cancelled or moved booking is re-read immediately
before the send. A reminder more than 30 minutes late is skipped and recorded as missed,
because a late reminder misleads. A reminder is a service message about a meeting the person
booked, so it needs no marketing consent. It carries the manage link and no promotion.

**Calendar file sequence (open item, fixed in P2).** Moving a booking away and back reuses the
first slot's booking id, so the calendar event id returns with a lower `SEQUENCE`, and some
calendars may ignore the new invite. `Booking.calendarSequence` fixes this. Each claim, move and
cancel writes one more than the highest value on the booking being moved and on the old row in
the target slot. It never goes down.

### D3. Attended and no-show

`BookingStatus` is unchanged, because slot logic depends on it. A separate
`outcome?: { value: 'attended' | 'no_show'; markedBy; at }` may be set only after the start
time, by a member with `workspace:write`. It writes one CRM activity and emits
`host.crm.booking.outcome`, so a journey can follow up a no-show. Nothing sets it by itself:
silence never becomes a no-show.

### D4. Calendar busy check and event write

- Each host connects their own calendar. `BookingLink.calendarSync?: { provider: 'google' |
  'microsoft-graph'; busy: boolean; write: boolean }`. The connection belongs to the host
  and is used with the host as the acting user.
- `features/crm/calendarSync.ts` offers `busyIntervals(link, from, to)` and
  `writeEvent(booking)`. Google uses the free/busy endpoint, which returns times and never
  event titles. Titles are never requested or stored.
- `microsoft-graph` needs a `Calendars.Read` and a `Calendars.ReadWrite` scope group and
  the calendar hosts already pinned for it. Existing grants gain nothing until the host
  consents.
- Busy times are cached for 60 seconds in memory and **read again inside `claimOnCalendar`**.
- **When the calendar cannot be read**, the page offers no times and says that times cannot
  be shown now. The owner is notified once a day. An open calendar is never assumed. The
  owner can switch the check off.
- The event id is derived from the `claimId` of D1, not from the booking id, so a retry updates the same event. A cancel
  or a move removes the old event. A failed write never undoes a booking; it is retried by
  the sweep and shown on the booking.

### D5. Deposit

`BookingLink.deposit?: { productId: string; holdMinutes: number }`. The deposit is a normal
commerce product and order, so refunds, tax, receipts and disputes keep one owner.

1. The claim writes the booking with `hold: { orderId, expiresAt }`. A held booking blocks
   the slot. It is not announced as confirmed.
2. The visitor pays on the hosted checkout. `resolveStorefrontSettlement` decides who
   receives the money. When it answers `demo`, a page with a deposit cannot be published.
3. `registerOrderPaidObserver` clears the hold and sends the confirmation. The observer is
   idempotent, and the reminder sweep repairs a paid order whose hold remains.
4. An unpaid hold is released after `holdMinutes` (15 to 60, default 30). A payment that
   arrives after release is flagged to staff for a refund. It never takes another
   visitor's slot.

A refund on cancellation is started by a person through the existing order refund. Nothing
refunds or keeps a deposit automatically. The cancellation terms are required text on the
page before payment.

### D6. Team pages

`BookingLink.team?: { mode: 'pooled' | 'round-robin' | 'routing'; hosts: string[] }`, 2 to
20 hosts. `ownerUserId` stays as the administrator of the page.

- A time is offered when at least one eligible host is free. Host eligibility is the same
  test lead routing uses (`eligible`: not erased and holding `workspace:write`).
- `assignHost` picks the host inside the claim. `round-robin` uses `takeTurn` with pool id
  `booking:<bookingLinkId>`. `routing` applies the client's current lead policy to the
  contact and uses its pool, territory or named owner. If the contact already has an owner
  who is one of the hosts and is free, that person is chosen.
- `routeLead` is not called, because it needs a graded lead and an assigning run. P5 exports
  a read-only `routingPoolFor(policy, facts)` from `leadIntel/routing.ts`, and `routeLead`
  uses it too, so there is one rule reader.
- The claim locks the chosen host's calendar. If that host became busy, the next free host
  is tried. The row stores `hostUserId`. `bookingCalendarKey` and `linksOnSameCalendar`
  key on the host, so a team page and a personal page cannot double-book one person.
- The public page never lists hosts. The confirmation names the assigned person.
- Joint meetings, where several hosts must all attend, use `mode: 'pooled'` with
  `requireAll: true` and intersect availability.

## Matrix

| Row | Answer |
|---|---|
| Feature-package | `features/crm`, extended |
| Toggle + admin UI | Existing `crm` toggle and `OPENWOP_CRM_BOOKING_ENABLED`. Settings in `BookingTab.tsx` |
| Workflow surface | None new. Events feed existing journey triggers |
| Node pack | `feature.crm.nodes` `booking-create-link` accepts the new fields; `booking-list` returns `outcome` and `hostUserId` |
| AI-chat / envelopes | None new. Visitor availability tool belongs to ADR 1264 P2 |
| Agent pack | None |
| Public surface | Existing `/book/:slug` and its manage page. Same rate limits |
| RBAC + isolation | Settings `workspace:write` in the client. A host may connect only their own calendar |
| Replay / fork | Sweeps are not runs. The node keeps its deterministic id |
| Frontend | `BookingTab`, `PublicBookingPage`, `PublicBookingManagePage` |

**RFC verdict:** host-only. No wire change.

**Privacy.** New personal fields (`hostUserId`, `team.hosts`, `outcome.markedBy`) join the
declared fields and the existing booking eraser and exporter. Erasing a visitor deletes the
calendar event where the connection still works, and reports it when it does not. Erasing a
host removes them from teams; a page with no host left is disabled.

## Alternatives rejected

- **One scheduler job per reminder.** Moves and cancels would have to chase jobs. A sweep
  over live rows cannot be stale.
- **Free text busy rules typed by staff.** They go out of date at once.
- **A separate deposit charge.** That would be a second money path.
- **A new team store.** A pool is a short list on the page, and rules already live in CRM.

## Phases

| Phase | One PR | Files | Done when | Extend | Sabotage |
|---|---|---|---|---|---|
| P1 | D1: real emails | `bookingService.ts`, `host/transactionalEmail.ts`, `features/email/{feature,brokeredProvider}.ts` | A wired transport receives one confirmation with the calendar file. A retry sends none. A second visitor in a cancelled slot gets their own email. A refused send answers `confirmationEmailed: false` | `crm-booking-email.test.ts` | Call `activeProvider()` again. Key by booking id |
| P2 | D2, D3: reminders and outcome | `bookingReminders.ts`, `bookingTemplates.ts`, `entities/*`, `BookingTab.tsx` | A moved booking gets one reminder at the new time. No-show before start is refused. A move away and back raises `SEQUENCE` each time | `crm-booking-email.test.ts`, `crm-booking.test.ts` | Skip the re-read before sending. Restart the sequence at 0 |
| P3 | D4: Google, then Microsoft | `calendarSync.ts`, `providerRegistry.ts`, `BookingTab.tsx` | A busy time added after the page loaded is refused at claim. An unreadable calendar offers nothing | `crm-booking-overlap.test.ts` | Treat an error as free |
| P4 | D5: deposit | `bookingDeposit.ts`, `bookingRoutes.ts`, public pages | A late payment never takes a resold slot. A demo account cannot publish a deposit | `crm-booking.test.ts`, `order-concurrent-writes.test.ts` | Clear the hold without checking expiry |
| P5 | D6: teams | `leadIntel/routing.ts`, `bookingService.ts`, entities, screens | Two visitors at one time get two hosts. A host's own page blocks the team page | `crm-booking-overlap.test.ts`, `adr0954-p3-speed-to-lead.test.ts` | Lock on the page, not the host |

ENG-01 is met by P1 and P2, ENG-02 by P2, P3 and P4, ENG-03 by P5.

**Dependencies and overlaps.** Text reminders wait for P1 of
ADR 1335. They need the visitor's request for texts on the
booking form and that lane's registration, STOP and window checks. P5 lands after P6 and P7
of the ADR 0954 addition (lead screens decay arrival), which edit the same routing file.
P5 shares `leadIntel/routing.ts` with CRM-08 (area
crm-lifecycle). P4 needs the client's settlement account to be set up. the ADR 0948 addition (booking verdict domain and brief package)
adds a funnel booking step on the same claim path; after P4 a held booking is not an accepted
funnel outcome until the deposit is paid. The Bookings page of
the redesign composes `BookingTab` and the webinars page; it adds no store.

## Outside steps (not ours)

Google's verification of the calendar scopes for a public app, and the Microsoft app
registration. Until then the operator's own workspace can connect.

## Open questions, with the default taken

1. Reminder timing? Default: one email, the day before.
2. Is a deposit returned when a visitor cancels? Default: staff decide each time, and the
   page must state the terms.
3. Which host is chosen when the contact has an owner? Default: that owner, if free.
