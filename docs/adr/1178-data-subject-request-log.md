# ADR 1178 — Data-subject request log and deadline watch

Status: Accepted (2026-11-27). Implemented in the PR that carries this ADR. Data
A+ plan Wave 2, WS8 task PRV-6.

Every access request (the ADR 1170 export) and erasure request (the consent
console's erase door) is recorded per workspace, with the date it was received
and its due date, 30 days later. A request that arrives by email is logged by a
workspace admin, and the export or erasure that answers it completes it. An
hourly watch warns about every request still open after 20 days. Host-only: no
wire change, no RFC.

## Context

GDPR Art. 12(3) gives a controller one month to answer a data-subject request.
ADR 1170 added the access export, and the erase door already existed, but
nothing recorded that a request was received, when it was due, or that it was
answered. A request received by email could be forgotten without any signal.

## Decision

### D1 — One row per request

The row lives in `dsar:request`, a tenant-indexed `DurableCollection`. Its
fields: kind (`access` | `erasure`), channel (`self` | `admin` | `email`),
`receivedAt`, `dueAt` (+30 days), status (`open` | `completed` | `partial`),
`completedAt`, and an outcome with row and failure counts only.

### D2 — Answers complete logged requests

`completeDsarRequest` completes the oldest open request of the same kind for the
same subject in the same workspace. When nobody logged the request first (a
self-serve export, or an erasure run straight from the console), it writes a new
row that is already complete. These callers record:

- the admin export;
- the self-serve export, once per workspace;
- the erase door.

A log failure is logged and never fails the answer.

### D3 — Logging an emailed request

`POST …/consent/orgs/:orgId/dsar-requests { kind, subjectKey, receivedAt? }`
logs the request; `receivedAt` may be in the past but not in the future.
`GET …/dsar-requests` lists the workspace's requests, newest first, each with an
urgency: `ok`, `due-soon` (open past day 20), `overdue` (past the due date) or
`closed`.

Both routes use the same lane and authority as the export and erase doors
(`host:members:manage`).

### D4 — The watch

`startDsarDeadlineWatch` runs hourly under the worker contract (ADR 0650). For
each workspace with requests that are `due-soon` or `overdue`, it logs
`dsar_request_due` with the counts and the oldest due date. That log line is
what an alert is built on.

### D5 — Personal data in the log

| When | What the row keeps |
|---|---|
| While the request is open | the subject key, because the admin needs it to answer |
| After completion | only the tenant-salted hash (`dsarSubjectHash`, the same derivation as the consent feature's `hashSubjectKey`) |

So the log can prove a request was answered without naming the person
afterwards.

> **CORRECTED 2026-11-30 (review of #6455, after DSAR-7).** DSAR-7 made a
> `partial` answer keep the subject key and stay owed by its due date, so the
> admin can answer it again. Applied to every partial row, that had two
> problems, and the user decided both:
>
> 1. **A partial row kept the key indefinitely.** Nothing ever dropped it from
>    a request nobody finished. Now the D4 watch drops the key from a
>    `partial` row once it is 30 days past its `dueAt`
>    (`DSAR_PARTIAL_KEY_GRACE_DAYS`, `dropExpiredPartialDsarKeys`). The row
>    stays `partial` and owed. A later answer still finds it by hash and
>    completes it.
> 2. **A self-serve partial export created an owed admin request.** Only a
>    request an admin logged (D3) or answered (the admin export, the erase
>    door) is tracked as owed after a partial answer. A self-serve partial
>    export (`routes/account.ts`, channel `self`, with no logged request to
>    complete) keeps the behaviour from before DSAR-7: it is recorded
>    `partial` with the hash only, its urgency is `closed`, the watch never
>    counts it, and a later answer does not complete it. A self-serve export
>    that answers a request an admin logged is still owed, because the admin
>    logged it.
>
> The table above therefore reads: the key stays while the request is open, or
> partly answered and owed, for at most 30 days past the due date.
> Tests: cases 3c and 3d of `adr1178-dsar-request-log.test.ts`.

- **Eraser:** `eraseSubjectDsarRequests` drops the key from the person's rows
  and keeps the rows, because the record of an answered request is the
  controller's proof. It is listed in the expected-erasers manifest and
  registered by the host-erasers boot step.
- **Exporter:** a person's own request history is part of their export
  (`exportSubjectDsarRequests`). It matches by key while a request is open, and
  by the hash under every key form once it is complete. The ADR 1170 coverage
  ceiling therefore stays at 134.

  > **CORRECTED 2026-12-03 (ADR 1227):** the ceiling is 0 now; see the note on ADR 1170
  > D6. Also: because this log answers by hash after erasure, a subject's export is not
  > empty after their erasure. ADR 1227 D2 lists it as the one allowed non-empty section.

## What this does not do yet

- ~~A console view for the log in the consent page.~~

  > **Done 2026-11-28 (follow-up PR).** The consent page now has a
  > **Data-Subject Requests** card for admins: the log, newest first, with the
  > due date and an urgency chip (open, due soon, overdue, answered, partly
  > answered), and a form to log a request that arrived by email or post, with
  > an optional received date. The data-subject card gains **Export Data**,
  > the admin door of ADR 1170; a partial export says it is incomplete. An
  > export or erasure re-reads the log, since answering completes the request.
  > A member sees neither. Test: `frontend/react/src/features/consent/__tests__/DsarConsole.test.tsx`
  > (4 cases).
- Ask the requester to verify their identity before an emailed request is
  answered. That is a process step today.
- ~~An in-app alert. The watch only logs `dsar_request_due`; nobody in the app
  is told.~~

  > **Done 2026-12-19 (ADR 1170 P4, user decision).** The same hourly watch now
  > also sends a workspace's admins an in-app notification
  > (`openwop-app.dsar.request-due`, `host/dsarDueNotify.ts`) when a request
  > reaches `due-soon` (day 20) and again when it is `overdue` (day 30): once per
  > request per threshold, fleet-wide, through `storage.claimOnce`
  > (`dsar-due-notice:<tenant>:<request>:<threshold>`, claims pruned after 400
  > days). No new daemon and no egress: it rides the existing notification
  > emitter, so ADR 0566 retention and erasure apply to the rows. The
  > `dsar_request_due` log line is unchanged.
  > - **Who.** `recipientRole: 'admin'` in a shared workspace (owners see it too);
  >   a personal workspace's notice is its owner's broadcast. A custom role that
  >   holds `host:members:manage` without the `admin` role is not addressed.
  > - **Gate.** The watch itself stays ungated (an obligation runs on every
  >   install, above). The notice is sent only while the workspace's `consent`
  >   toggle is on, because its link opens the consent page, which that toggle
  >   hides. With consent off there is no notice; the log line still fires.
  > - **What it says.** The kind and the due date, in English (notifications are
  >   rendered server-side). Never the subject's key or hash; the console shows
  >   the request.
  > - **Test:** case 6 of the test file below.

## White-label and existing installs

No migration. The log starts empty, and the watch runs on every install.
Operators can alert on `dsar_request_due`.

## Tests

`backend/typescript/test/adr1178-dsar-request-log.test.ts` (cases 1–6):

| Case | What it pins |
|---|---|
| 1 | due date and urgency thresholds |
| 2 | the watch counts due requests and never closed ones |
| 3 | completion of a logged request, key dropped; an unlogged answer recorded |
| 4 | the eraser keeps the row |
| 5 | the console routes: email request logged, answered by export, listed complete; future dates, bad kinds and strangers refused |
| 6 | ADR 1170 P4: a due request notifies admins once per threshold (due-soon, then overdue at high priority), only while `consent` is on, a personal workspace by broadcast, never with the subject's key or hash, and not once answered |

The store-classification test, the host eraser count (now 39) and the
expected-erasers manifest are updated.
