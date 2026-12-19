# ADR 1257 — Scheduled email broadcasts

Status: Proposed

Date: 2026-12-19

Related: ADR 0193 (email send ledger), ADR 0905 (send review), ADR 0955 (send
policy, time zones, warm-up), ADR 1154 D8 (send on approval), ADR 1249 (postal
address on marketing email), Campaign Studio LIF-02.

## Context

A broadcast goes out only when a person clicks **Send**, and each click sends at
most 50 recipients (`sendCampaign`, `opts.limit`). There is no send at a set
time and no send in each recipient's time zone. A list of 5,000 people needs 100
clicks.

Most of the parts exist:

- **Review and a pinned version** (ADR 0905). An `approved` campaign carries the
  pin it was approved at, and `assertSendAllowed` refuses a send whose content
  moved.
- **A send that resumes** (ADR 0193). The per-recipient ledger skips anyone
  already sent, so a crash or a repeat never re-delivers.
- **Sending without a person at the button** (ADR 1154 D8). Send-on-approval
  goes through the same path, on the approver's brokered connection, and tells
  people when it could not send.
- **Each recipient's zone** (ADR 0955). `zonesFor` uses the contact's zone, else
  the client default, else the phone country, else none.

**User decision, 2026-12-19:** build scheduled and time-zone sends, with guards:

1. the content must be approved and locked before it can be scheduled;
2. the person scheduling must send themselves a test email first;
3. a schedule can be cancelled until the first batch leaves;
4. the whole list goes out in batches by itself, and stops on a provider failure
   instead of retrying blindly;
5. off by default per workspace;
6. before any real send on production, the user sees a sample email.

Guard 6 is a release step, not code (see Rollout).

## Decision

### D1. A schedule is a field on an approved campaign

`Campaign.schedule?: { kind: 'at' | 'recipient-local'; at: string; localTime?:
'HH:MM'; localDate?: 'YYYY-MM-DD'; scheduledBy: string; scheduledAt: string;
pin: CampaignApprovalPin; testSendAt: string }`

- `at` is UTC. For `recipient-local` it is the earliest moment any recipient's
  local `localDate localTime` comes round; each recipient is sent at their own.
- `POST …/campaigns/:id/schedule` and `DELETE …/campaigns/:id/schedule`, with the
  org's write floor.

### D2. What scheduling requires (guards 1, 2 and 5)

A schedule is refused unless all of these hold. Each refusal has its own reason:

- the workspace's `email.scheduled-sends` sub-toggle is on. It is off by
  default (`schedule_off`);
- the campaign is `approved`, and its live pin equals the pin it was approved at
  (`not_approved`, `stale_review`). With review off for the org, the campaign
  must still go through review once to be scheduled. There is no schedule
  without an approved pin;
- the scheduler sent themselves a test of **this pin** within the last 24 hours
  (`test_send_required`). A test send records `{ by, at, pinHash }` in a small
  collection, never on the campaign (stats derive from the ledger);
- `at` is at least 10 minutes and at most 30 days ahead (`schedule_too_soon`,
  `schedule_too_far`);
- the sender address is configured, and the postal address that ADR 1249
  requires on marketing email is set (`postal_address_missing`).

Any edit to the campaign that moves its pin cancels the schedule and tells the
scheduler. Re-approval does not restore it: a person schedules again.

### D3. Cancelling (guard 3)

`DELETE …/schedule` works until the first batch has claimed its slot. After
that it answers 409 `schedule_started`, and the screen offers **Stop the rest**
instead (`POST …/schedule/hold`). That moves the schedule to `held`, so the sweep
sends no further batch; people already sent stay sent. Both are audited.

### D4. The sweep (guard 4)

`features/email/scheduledSendSweep.ts`, the cms publish sweep pattern:

- it ticks every minute. The schedules due are read from a small index
  collection (`email:scheduled`, keyed by due minute, tenant and campaign), never
  from a scan of every campaign;
- each due campaign is claimed once per slot (`claimOnce`) across instances;
- at fire time it re-checks everything in D2 except the test-send age. A
  campaign that no longer passes is not sent; the schedule is cleared and the
  scheduler told why;
- it sends on the **scheduler's** brokered connection. A scheduler who has left
  the org or lost write is a refusal (`scheduler_lost_access`), never a
  fallback to someone else's connection;
- batches of 50 go out through `sendCampaign`, one after another within the
  tick, up to a per-tick ceiling, and the next tick continues. The warm-up cap
  (ADR 0955 D7), the sender pause and a stopped marketing campaign hold the
  rest exactly as they do for the button;
- **it stops on a provider failure.** If a batch has any failure that is not a
  bad address (a provider error, a timeout, an auth error), the schedule moves
  to `held` and the scheduler and the org's admins are told. A person resumes
  it from the Email page (`POST …/schedule/resume`, which re-checks D2). It never retries on its own (see LIF-06: no supported
  provider can drop a duplicate);
- `recipient-local`: each tick sends only the recipients whose local time has
  come. A recipient with no known zone is sent at the client default zone's
  time; if there is none, at `at`. The basis is recorded per recipient on the
  send log.

### D5. What the screen says

The Email page shows the schedule, its kind, the time in the viewer's zone and
the client's zone, who scheduled it, and a **Cancel** button until the first
batch. A held schedule shows why and offers **Resume**. The schedule dialog
shows what D2 still needs: approval, a test send, and the postal address.

## Alternatives weighed

- **A chain run with a wait node.** Fits "workflows are chains", but a run parked
  for 30 days holds a run slot, and replaying a run that sent email is the case
  ADR 0193 exists to avoid. The sweep calls the same service the button does. A
  chain can still schedule through `ctx.features.email` later.
- **Retry a failed batch automatically.** Rejected (guard 4, and LIF-06):
  SendGrid, Postmark and SES document no dedup key, so a retry after a timeout
  can deliver twice.
- **Let the schedule survive an edit and re-pin.** Rejected: the approval would
  then cover content nobody approved.

## Phases

| Phase | What | Gate |
|---|---|---|
| P1 | Sub-toggle; test-send record; schedule and cancel routes with every D2 refusal; the index; the sweep for `at`, with stop on provider failure; Email page | review lane (unattended send); sabotage witnesses |
| P2 | `recipient-local` sends | tests across zones and the DST change |
| P3 | `ctx.features.email.schedule` for chains and agents, with the same guards | pack tests |

## Rollout

The sub-toggle stays off. Before turning it on for any production workspace,
the user is shown a sample of the email the sweep would send (guard 6), and says
yes in the session that flips it. Production toggles need the user's yes in any
case.

## Open questions

- Should a held schedule resume automatically after a set time? This ADR says no.
- A per-workspace daily ceiling on scheduled volume, on top of warm-up.

## Implementation record

Not started.
