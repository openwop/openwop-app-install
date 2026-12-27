# ADR 1257 — Scheduled email broadcasts

Status: implemented (P1, P2 and P3); the copywriter's schedule chat tool in review (P4)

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

> **CORRECTED in P1 (2026-12-19): the schedule is its own row, not a campaign
> field.** It lives in `email:schedule`, one row per campaign, with its own
> states (`scheduled → sending → done`, `held`, `cancelled`), `sendAs` (whose
> connection sends) and the reason it stopped. A field on the campaign would
> have put a state machine inside a row that `sendCampaign` rewrites at the end
> of every batch. The campaign list carries a summary of it (`schedule`, and
> `canSchedule` when the sub-toggle is on and the campaign is approved). The
> summary never carries the pin or a member id. P1 builds only `kind: 'at'`.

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

> **CORRECTED in P1:** `stale_review` is not a separate refusal. Any edit that
> moves the pin already returns an approved campaign to draft
> (`returnToDraft`), so it reads as `not_approved`. A hook on that return cancels
> an unstarted schedule with `campaign_changed` and tells the scheduler. Two
> rules were added: a campaign whose approval came from an already-sent campaign
> cannot be scheduled (its review covered a re-send, not a first send), and the
> test send may go to any address. Only the person scheduling must have sent it,
> of this pin, in the last 24 hours.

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

  > **CORRECTED 2026-12-20 (post-merge review of #7109, release manager session 76):**
  > a tick can send up to 10 batches of 50, which outlives a one-minute slot, so a
  > second instance ran the same campaign; the loser hit `email_send_in_flight` and
  > HELD the schedule as a provider failure. The slot is replaced by a CAS lease on
  > the schedule row (`leaseUntil`/`leaseId`, 5 minutes, renewed before every batch,
  > released when the run ends). `email_send_in_flight` now means "retry next
  > tick", and the failure check counts only rows THIS pass wrote (`onSendLog`).
  > Three more fixes from the same review: "only bad addresses left" finishes the
  > schedule only when every still-pending person has a bad-address failure row
  > (otherwise it holds, `recipients_unsent`), and the notice says how many could
  > not be sent; the schedule's approved pin is passed to `sendCampaign`
  > (`approvedPin`), so a first batch with the approval gate OFF sends the approved
  > version; and a toggle or access read that FAILS skips the tick instead of
  > cancelling the schedule.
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

  > **CORRECTED in P1 (found by a sabotage case):** a bad-address failure is
  > counted and the send goes on, but the campaign keeps a failed row
  > `sending` so the next pass retries it, and for a bad address that retry
  > never succeeds. The schedule then never finished and re-tried the same
  > address every minute. Now a batch that sends nothing new and fails only on
  > bad addresses finishes the schedule (`done`); the failures stay counted on
  > the campaign and in the "sent" notice.
- `recipient-local`: each tick sends only the recipients whose local time has
  come. A recipient with no known zone is sent at the client default zone's
  time; if there is none, at `at`. The basis is recorded per recipient on the
  send log.

  > **DECIDED in P2 (2026-12-20, builder session, under the user's 2026-12-20 decision to
  > build P2):** what the bullet above leaves open, filled in the most conservative way.
  > Each is a code comment too, and any can be overturned.
  > - **The zone order** is ADR 0955's `zonesFor`: the contact's zone, the client's default,
  >   then the phone country. A phone country counts as a known zone only when it has ONE
  >   zone (+44, +81). One with several (+1, +61, +55, +52) is not a known zone, so the
  >   person is sent at `at`, as the bullet says for no zone. An invalid zone name is the same.
  > - **DST.** A local time that does not exist (the spring-forward gap) is moved forward
  >   by the gap: 02:30 in New York on the change day goes at 03:30 EDT. A time that happens
  >   twice (the fall-back repeat) goes at the FIRST of the two; the ledger already makes a
  >   second send impossible. This is the usual "compatible" rule (`zonedWallTimeToInstant`
  >   in `host/localClock.ts`).
  > - **`at`** is computed when it is scheduled: the earliest instant at which any current
  >   recipient's local time (or the client zone's) comes round. The 10-minute and 30-day
  >   bounds apply to it, so a date whose time has already passed somewhere in the
  >   audience is `schedule_too_soon`. Someone added later, in a zone already past, is sent
  >   at the first tick: late, never early.
  > - **No zone anywhere.** If no recipient's zone is known and the client has no default
  >   zone, `at` has no definition. Scheduling is refused with `timezone_unknown`; the
  >   person sets the client's zone or picks a set time.
  > - **Between zones the sweep sleeps.** The due index carries `nextAt`, the next person's
  >   moment, so a schedule spanning a day does not run every minute. A person whose
  >   latest row is a bad-address failure is not tried again on every tick. The send is
  >   done when the campaign is `sent`, or when only bad addresses are left and nobody is
  >   still waiting for their time.
  > - **Where the zones come from.** `zonesFor` and its country table moved from
  >   `campaign-journeys/sendPolicy.ts` (which re-exports it) to `host/localClock.ts`. The
  >   client's default zone is read through a host seam, `host/clientDefaultZone.ts`,
  >   which `campaign-journeys` fills when it loads. The email feature must not import
  >   that feature, because a distribution (`no-sales`) excludes it (ADR 1106 D4 import
  >   closure). In a build without it, no client has a default zone, and the rules above
  >   still hold.

  > **DECIDED (2026-12-20, the user, relayed by the coordinator):** the two P2 rules above
  > that were the builder's conservative choice are now the user's decision.
  > 1. **A phone country with several zones stays "no zone".** +1, +61, +55, +52 and the
  >    like send at `at`, as for a person with no zone. Guessing one of a country's zones is
  >    not done.
  > 2. **The `timezone_unknown` refusal stays.** With no recipient zone and no client
  >    default zone, a recipient-local schedule is refused, and the person sets the
  >    client's zone or picks a set time.

> **CORRECTED in P1:** a schedule that is held before its first batch (for
> example the sender address was removed) can still be cancelled. A refusal
> before the first batch cancels the schedule outright, with its reason; a
> refusal after it holds the schedule. The warm-up cap is not a failure: the
> sweep stops for the tick and continues on the next. **Resume makes the person
> who resumed it the sender** (`sendAs`): they pressed the button, so their
> connection and their write access are what the rest of the send runs on. The
> original scheduler stays on the row.

### D5. What the screen says

The Email page shows the schedule, its kind, the time in the viewer's zone and
the client's zone, who scheduled it, and a **Cancel** button until the first
batch. A held schedule shows why and offers **Resume**. The schedule dialog
shows what D2 still needs: approval, a test send, and the postal address.

> **P2 (2026-12-20):** the panel offers "At a local time for each recipient" (a date and a
> time). A recipient-local schedule's row reads "Scheduled for 09:00 on 2027-01-05 in each
> recipient's time zone (first batch …)", and says which zone people with no known zone
> get it in (the client's), or that they get it with the first batch.

> **CORRECTED in P1:** the screen shows the time in the viewer's zone only.
> The client's zone comes with P2 (`recipient-local`), where it matters. Who
> scheduled it is not on the row: the summary carries no member ids. It is in
> the notification the scheduler and the org's admins get, and in the audit
> chain (`email.schedule.created|cancelled|stopped|resumed`). The **Send**
> button is disabled while a schedule is live, matching the server's 409
> `campaign_scheduled`.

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

> **P3 as built (2026-12-20, builder session, under the user's 2026-12-20 decision to build
> P3):** `ctx.features.email.schedule({ orgId, campaignId, at })`, or with `kind:
> "recipient-local", localDate, localTime`, and the node `feature.email.nodes.schedule`
> (pack 1.4.0, `side-effect`, served on a replay fork). It calls the same
> `scheduleCampaign` as the route, so every D2 refusal and the P2 rules hold unchanged.
> Three run-specific rules:
> - **The person is the run's `actingUserId`, never anyone else.** The sweep sends on the
>   scheduler's own connection (D4). A run that acts for nobody (a webhook or a job with no
>   actor) is refused with `acting_user_required`. A run never borrows a person: the
>   causing member (`orgScopeSubject`) only narrows, it never grants.
> - **The org write floor** (`methodScopes.schedule: 'workspace:write'`) applies to that
>   person before the service runs, as the route's `workspace:write` does.
> - **Idempotent for the same person and the same time.** A second identical call returns
>   the schedule with `existing: true`, so a `branch` fork that re-runs the node
>   converges. A different time is `already_scheduled`.
>
> A run still cannot approve a campaign, and a person must have sent themselves the test.
> So a schedule from a chain is always one a person approved and tested. Not built: a chat
> tool for the email copywriter agent. Its pack says it "can never approve or send", and
> giving it schedule is a product decision (see Open questions).

> **DECIDED (2026-12-20, the user, relayed by the coordinator): YES, the copywriter gets a
> chat tool to schedule.** Built as P4, `openwop:email.schedule`
> (`features/email/agentTools.ts`):
> - **The same surface.** The tool calls `ctx.features.email.schedule` (`buildEmailSurface`),
>   so every D2 refusal, the P2 rules and the P3 rules hold unchanged: the scheduler is the
>   acting person, and a turn without one is refused with `acting_user_required` before
>   anything is scheduled.
> - **The route's access predicate.** Org resolution and `workspace:write` come from
>   `resolveActionOrgScope`, the shared toolkit the email routes' `authz` mirrors, plus the
>   route's entitlement and toggle checks.
> - **An approval card on every call.** The tool declares `safeModeApproval`, so the chat
>   lane holds each call for the person (ADR 0834 D4), and the grant is bound to the exact
>   arguments (FW2-D1). Its `describeApproval` (ADR 1156 D3) shows the campaign and the time
>   in plain words. As with every baseline ask, a person who has put their own chat in
>   `bypass` mode has pre-authorized it (ADR 0834 D2); a tenant or platform policy ask is
>   never bypassed.
> - **The copywriter only.** It is on `vendor.openwop-app.email.agents`' allowlist (pack
>   1.2.0) and on no other agent's, and it is not in the ADR 0315 default-on baseline.
> - **The promise changed, narrowly.** The pack and prompt still say it can never approve
>   or send now; they now say it can schedule an approved campaign after the person
>   confirms. The prompt says "scheduled for …", never "sent".

| Phase | What | Gate |
|---|---|---|
| P1 | Sub-toggle; test-send record; schedule and cancel routes with every D2 refusal; the index; the sweep for `at`, with stop on provider failure; Email page | review lane (unattended send); sabotage witnesses |
| P2 | `recipient-local` sends | tests across zones and the DST change |
| P3 | `ctx.features.email.schedule` for chains and agents, with the same guards | pack tests |
| P4 | The copywriter's `openwop:email.schedule` chat tool, behind an approval card (user decision 2026-12-20) | sabotage witnesses: approval card removed; a turn with no person |

## Rollout

The sub-toggle stays off. Before turning it on for any production workspace,
the user is shown a sample of the email the sweep would send (guard 6), and says
yes in the session that flips it. Production toggles need the user's yes in any
case.

## Open questions

- Should a held schedule resume automatically after a set time? This ADR says no.
- A per-workspace daily ceiling on scheduled volume, on top of warm-up.
- ~~(P3) Should the email copywriter chat agent get an `openwop:email.schedule` tool? Its
  pack promises it can never send. P3 ships the run surface and the node only.~~
  **DECIDED 2026-12-20 (the user): yes, behind an approval card.** Built in P4; see Phases.

## Implementation record

| Phase | What landed | Witness |
|---|---|---|
| P1 | `email.scheduled-sends` sub-toggle (off); `features/email/scheduledSends.ts` (rows, guards, cancel / stop / resume, the draft-return hook, erasure and export); `scheduledSendSweep.ts` (the minute sweep, `claimOnce` per slot, stop on provider failure); five routes under `…/campaigns/:id/schedule`; the campaign list's `schedule` summary; `CampaignSchedule.tsx` on the Email page in four languages | `test/adr1154-d8-email-send-on-approval.test.ts` (ADR 1257 cases); the five routes in `adr1185-iso10-cross-tenant-routes`; `sendConfirm.test.tsx` (screen cases) |
| P2 | `recipient-local` schedules: `POST …/schedule` takes `{ kind: "recipient-local", localDate, localTime }`; `zonedWallTimeToInstant` (`host/localClock.ts`: DST gap forward, repeat first); `recipientDueAt` and the `at` / `timezone_unknown` rule (`scheduledSends.ts`); `sendCampaign`'s `recipientTiming` (only the people due; basis and zone stamped on the send log as `localBasis` / `localZone`); the sweep's `runRecipientLocal` with `nextAt` on the due index; the panel's mode, date and time in four languages | `test/adr1154-d8-email-send-on-approval.test.ts` (the `recipient-local` cases: zones, the client default, the spring-forward gap and the fall-back repeat on an injected clock, bad addresses, provider failure); `sendConfirm.test.tsx` (two P2 cases) |
| P3 | `ctx.features.email.schedule` (`surface.ts`, write floor in `feature.ts`); node `feature.email.nodes.schedule` (pack 1.4.0, side-effect; the side-effect floor and served-set baseline regenerated; pin in `packPins.ts`) | `test/adr1154-d8-email-send-on-approval.test.ts` (P3 cases: no person, another person's test send, toggle off, too soon, another workspace, a viewer, success on the person's connection, converging repeat, recipient-local); `test/email-node-replay.test.ts` (the node is a served side effect and passes its inputs through) |
| P4 | `openwop:email.schedule` chat tool (`agentTools.ts`: `safeModeApproval`, `describeApproval`, the route's `resolveActionOrgScope`, then the run surface's `schedule`); `vendor.openwop-app.email.agents` 1.2.0 (allowlist, description, prompt); pin in `packPins.ts`; steward manifest regenerated; `LLM-EXCHANGE-AUDIT` row | `test/adr1154-d8-email-send-on-approval.test.ts` (chat tool case: no person, a viewer, the surface's guards, success on the person's connection, converging repeat); `test/adr0905-p2b-agent-submit.test.ts` (allowlisted, not default-on, held by the chat lane's firewall, the card's lines, the prompt); `safe-mode-baseline-census` and `schema-read-exemption-completeness` rows |
