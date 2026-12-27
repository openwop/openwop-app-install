# ADR 1338 — Webinar attendee path and recorded sessions

Status: Accepted (2026-12-22, user direction: build all planned work)
Requirements: ENG-04 (R2), ENG-05 (R3)
Extends: ADR 0404 (webinar provider), ADR 1054 (organisation truth)
Paths are under `backend/typescript/src/` unless they start with another top folder.

## Context

`features/webinars` tracks a Zoom webinar, registers people from a bound form and records
attendance. A public form has no acting user, so the Zoom connection is withheld and
`formsSubmissionSink.ts` queues the person (`enqueuePendingPush`, `pendingPush.ts`). They get
a join link only after staff press a button. No reminder, replay or recorded session exists.

| Need | Existing owner | Use |
|---|---|---|
| Event and form binding | `webinars:event`, `webinars:form-binding` (`entities/marketingEvent.ts`) | Add fields |
| Register with Zoom | `makeWebinarAdapter().registerRegistrant` (`host/webinarAdapter.ts`), returns `joinUrl` | Reuse |
| Queue | `pendingPush.ts` | Drain it by sweep |
| Email | `sendTransactional` (`host/transactionalEmail.ts:185`) | Three new kinds |
| Follow-up | `host.webinar.*` events and the journey bound by `journeyId` | Reuse |
| Video | CMS `video` section and media assets | Recorded session player |
| Watch events | `recordEvent` (`features/analytics/analyticsService.ts:165`) | Progress events |

## Decision

### D1. A named person authorises automatic registration

The form binding gains `authorizedBy?: { userId; at; connectionId }`. A member who holds
`workspace:write` and may use the connection turns on "Register people automatically". The
sink then calls the adapter with that person as the acting user and with the event's
connection pinned. Access is checked **on every push**: if the person left, lost the right,
or the connection was revoked, the push goes to the queue and the owner is told. Existing
bindings stay manual until someone turns this on.

The queue is drained by a sweep every minute for authorised bindings, with the existing
attempt count and a growing delay. The staff button stays.

### D2. The join link is sent, and never kept in the clear

On confirmation the host sends the kind `webinars.registered` with the join link, start time
and calendar file. The link lets anyone join as that person, so it is not written to logs,
events or run outputs. `webinars:registrant-link` is **not** created: the row in
`webinars:pending-push` that already represents this person becomes a registration row with
`state: 'queued' | 'registered'`, `registrantId`, and `joinUrlSealed`, sealed with
`sealHostSecret` (`byok/secretResolver.ts:411`). It is deleted seven days after the event. The current eraser
and exporter cover it; the exporter says a link existed and omits it.

`feature.webinars.nodes.register` stops returning `joinUrl` in its output in its next major
version, because run outputs are readable to members and stored for replay. It returns
`joinLinkSent` instead.

### D3. Reminders and replay

> **DECISION 2026-12-23.** Reminders are not part of P1 (#7320). They need their own decision on consent before they
> are built: agreeing to one confirmation is not agreeing to reminders. Sign-ups for an event without a confirmed
> date are kept for 30 days, and rows still waiting to be sent end after 30 days. No-shows are counted only for
> people on Zoom's registrant list.

- `MarketingEvent.reminders?: number[]`, minutes before the start, at most three. New events
  default to 1,440 and 60. Existing events get none until turned on.
- The sweep sends `webinars.reminder` to registered people who have not cancelled, one
  `claimOnce` key per person, event, start time and offset. A moved start time re-arms the
  reminders. A cancelled event sends nothing. A reminder more than 30 minutes late is skipped.
- `replay?: { url | mediaAssetId; availableUntil }`. Publishing a replay does not email
  anyone by itself. It emits `host.webinar.replay_ready`, and the event's journey sends the
  follow-up through the consent and approval checks journeys already have.
- Confirmation and reminders are service messages. Follow-up and replay emails are
  marketing and need consent.

### D4. Recorded sessions are always labelled

`MarketingEvent.format: 'live' | 'recorded'`, absent meaning live, fixed at creation. A
recorded session has `recording: { mediaAssetId | url; recordedOn: string }`, and sessions
either on demand or at fixed times in the visitor's zone.

- The public view is the CMS `video` section with `webinarEventId`. The server adds
  `recordedLabel` when it renders the section, on the page, in the no-script page and in every
  email. The words are "Recorded on" plus the date. No setting, translation or theme can
  empty it, and `publishBlockers` refuses a page whose recorded session has no date.
- Webinar page rules report through the one existing `publish_blocked` list in
  `features/cms/cmsService.ts` (`publishBlockers`, `assertNoPublishBlockers`). They add no list
  or refusal of their own, and a brand override does not lift them.
- **Refused by design:** a live attendee count, simulated chat, "starting now" for a
  recording, invented seats left. The fields do not exist. Copy that says "live" beside a
  recorded session is a publish blocker with rule `recorded_called_live`.
- Progress is recorded at 25, 50, 75 and 100 per cent through the visitor events route, only
  with analytics consent. A registered visitor who opened the page from their own link also
  gets a CRM activity `watched`, with a percentage.

### D5. A second provider

`provider` is already on the row. `WebinarAdapter` is the port. A second provider ships when
the user names one and has an account. Until then "Other" lets staff enter a title, time and
join link by hand: registration, emails, reminders and replay all work, and attendance is
imported from a file or entered.

## Matrix

| Row | Answer |
|---|---|
| Feature-package | `features/webinars`, extended |
| Toggle + admin UI | Existing `webinars` toggle (off). Settings on `WebinarsPage.tsx` |
| Workflow surface | Existing journeys. One new event name for triggers |
| Node pack | `feature.webinars.nodes`: `register` 2.0.0 (no join link in output) |
| AI-chat / envelopes | None |
| Agent pack | None |
| Public surface | Existing form and page routes. No new public route |
| RBAC + isolation | Authorising needs `workspace:write` and use of the connection. Rows are per client |
| Replay / fork | Sweeps are not runs. `register` stays side-effect, so a fork serves its recorded output, now free of a join link |
| Frontend | `WebinarsPage`, `QueuedRegistrants`, CMS video section |

**RFC verdict:** host-only. No wire change.

**Privacy and consent.** Registering for an event never grants marketing consent. Erasure
removes the person's row and link, and asks the provider to remove the registrant when the
connection still works; a failure is reported in the erasure result.

## Alternatives rejected

- **A stored service credential for the workspace.** It would act for no one and survive the
  person leaving.
- **Reminders as journeys only.** Every client would have to build one before the basic
  reminder worked, and journeys require marketing consent.
- **A new evergreen feature.** It is the same event with a recording.

## Phases

| Phase | One PR | Files | Done when | Extend | Sabotage |
|---|---|---|---|---|---|
| P1 | D1, D2: automatic push and join email | `formsSubmissionSink.ts`, `pendingPush.ts`, `webinarSweep.ts`, `surface.ts`, `WebinarsPage.tsx`, `packs/feature.webinars.nodes` | A form submit on an authorised binding sends one email. After the person loses access it queues | `webinars.test.ts`, `webinars-sync-honesty.test.ts` | Skip the access check on push |
| P2 | D3: reminders and replay | `webinarSweep.ts`, `webinarTemplates.ts`, `entities/marketingEvent.ts` | A moved event sends one reminder at the new time. A replay sends nothing by itself | `webinars.test.ts` | Leave the start time out of the claim key |
| P3 | D5: hand-entered provider | `host/webinarAdapter.ts`, page | Zoom calls are never made for a hand-entered event | `adr1054-webinars-org-truth.test.ts` | Fall through to Zoom |
| P4 | D4: recorded sessions | `marketingEvent.ts`, `cms/cmsService.ts`, `publishing/sectionHtml.ts`, `SectionRenderer.tsx` | The label is in the page, the no-script page and the email, and cannot be cleared | `webinars.test.ts`, `faq-quotes-sections.test.ts` | Take the label from section data |

**Dependencies and overlaps.** P1 needs the attachment support in P1 of
ADR 1337; if that has not merged, P1 sends the time without a
file. P4 edits `publishBlockers`, also edited by ADR 1339.

## Outside steps (not ours)

A Zoom plan with webinars, Zoom app review for the registration scope, and any second
provider's account. Counsel should confirm the recorded label wording for the user's markets.

## Open questions, with the default taken

1. Reminder times? Default: one day and one hour before.
2. How long is a replay available? Default: 30 days, editable.
3. Second provider? Default: none until named; hand entry covers the gap.

## Corrections from building P1 (2026-12-22, PR #7320)

- A form nobody authorised already registers people when the workspace has a workspace-wide Zoom connection. That is
  unchanged. Those people get no join email by themselves, because no member is acting; the page counts them and offers it.
- The calendar file waits for PR #7291. The email gives the start time when it is known.
- Zoom can send its own confirmation. The dialog that turns this on says how to avoid two emails.
- **Erasure had no phase.** The last phase of this ADR now asks Zoom to remove the registrant when a person is erased. A
  refusal makes the erasure report incomplete and is retried, as ADR 1328 P1 does for Stripe. It needs the erasure review.
