# ADR 1384 — Snoozing an inbox request

**Status:** Accepted, 2026-12-27 · implemented with this ADR
**Issue:** openwop-app#5922 (CasaVoga), the snooze half of what ADR 1125 D3 left to its own decision
**Surfaces:** `notifications/NotificationsPage.tsx`, `snooze.ts`, `notificationStore.ts`; `features/notifications/preferencesRoutes.ts`
**Depends on:** 0010 (preferences) · 0192 D7 (merge on absent) · 1125 (the inbox)
**Wire:** none. One optional field on a host-extension preferences record.

## Context

An open request cannot be archived or deleted (ADR 1125 D3), so a person who can't decide it
today has it in the way until they can.

## Decision

**D1. Snooze is personal.** It hides the request from one person's Needs you list, its count and
their unread badge. The request stays open for everyone else, and its deadline, reminders and
escalation run on. Nobody is told.

**D2. It lives in the person's notification preferences** (`snoozed`: notification id → time),
not on the notification. A shared notification has one row for many people, so a time on the row
would hide it from all of them. Preferences already follow a person across devices and leave with
them on erasure. Like muted conversations, a save without the field keeps what is stored.

**D3. Three choices:** 3 hours, tomorrow at 08:00, Monday at 08:00, in the reader's own time zone.
It comes back by itself. The server refuses more than 90 days or 500 entries and drops any that
are due.

**D4. Nothing disappears.** "Snoozed (2)" sits above the list and shows them, each with the time it
comes back and "Bring it back now". A link to a snoozed request opens it.

## Found on the way

The app dropped `mutedConversations` when it read preferences from the server. A second device then
showed no mutes, and muting one more conversation there erased the others. The read keeps both
fields now.

## Not covered

- **Approval-queue and board cards** in Needs you come from other stores and have no "…" menu.
- **"Not mine"** (hand back or reassign) needs a rule for who may take a request over, and what
  happens when nobody does. It stays open on #5922.

## Alternatives weighed

- **A snoozed status on the notification row.** Rejected: see D2.
- **A free date picker.** Three choices cover putting something off; add one when someone asks.
