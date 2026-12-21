# ADR 1266 — A timed-out email is settled from the provider's record, not retried blind

Status: implemented (user decision 2026-12-19; P1–P4)

Campaign Studio LIF-06. Host-extension only: no wire change, no RFC.

## Context

When an HTTP email provider does not answer in time, `host/emailAdapter.ts`
releases the send's ledger reservation (`releaseSend`) and returns
`email_timeout`. The campaign send log records the person as `failed`, and the
next send pass (the Send button, "Continue sending", or a scheduled send's
Resume, ADR 1257) sends to them again.

A timeout is not a failure. The request may have reached the provider and the
email may have been accepted. Only the answer got lost. Sending again can then
deliver the email twice. Duplicate marketing email drives unsubscribes and spam
complaints, which hurt the sender's reputation for every client on it.

None of the three providers in use can drop a duplicate on its side.
(Researched 2026-12-19 in their API docs; an earlier claim in this session that
they could was wrong.)

- **SendGrid** v3 mail send has no idempotency key. It does echo `custom_args`
  on every event it posts to the event webhook (`processed`, `delivered`,
  `bounce`, …).
- **Postmark** has no idempotency key. It stores `Metadata` on each message.
  Its Messages API can search outbound messages by metadata
  (`metadata_<key>=<value>`), and its webhooks carry the metadata.
- **Amazon SES** is used here over SMTP. With a configuration set, the
  `X-SES-MESSAGE-TAGS` header becomes message tags that SES event publishing
  echoes on Send, Delivery and Bounce events.
- **Plain SMTP** (ADR 0199) has nothing to ask.

What exists today: the webhooks for all three (`features/email/bounceWebhooks.ts`)
already receive and verify events, including delivery events. They use them only
for per-address bounce streaks, and nothing ties an event back to a send. No
send carries a tag.

## Decision

The user chose "check the provider's record, then decide" (2026-12-19):

> Each send carries its own id that the provider echoes back. A timed-out send is
> marked 'unknown', not failed. The app then looks for that id in the provider's
> events. Found means it is marked sent and never resent. Nothing after 15
> minutes means it is retried once. Plain SMTP, or a workspace without delivery
> webhooks, holds the send for a person instead.

### D1. Every send carries its ledger id

The adapter already makes a tenant-prefixed ledger key per send (`ledgerKey`).
Its SHA-256, truncated to 32 hex characters, is the **send tag**:
`owp_send=<tag>`. No tenant id or address goes to the provider.

- SendGrid: `custom_args: { owp_send: tag }` in the mail body.
- Postmark: `Metadata: { owp_send: tag }`.
- SMTP: an `X-OpenWOP-Send: <tag>` header always. When the SMTP host is SES and
  the connection names a configuration set, it also gets
  `X-SES-MESSAGE-TAGS: owp_send=<tag>`.

### D2. A timeout leaves the reservation in place, as `unknown`

On `request_failed` with `timedOut`, the adapter no longer calls `releaseSend`.
The ledger row becomes `{ state: 'unknown', unknownAt, tag, provider }` and the
adapter returns `email_unconfirmed`.

- **Campaign sends** log the person as a new send-log status, **`unknown`**. It
  is counted apart from sent and failed (`stats.unconfirmed`). A send pass skips
  people whose latest row is `unknown`, the same way it skips `sent`.
- **The chain lane** (`ctx.email`, the `email-send` node) returns a typed
  failure, `email_unconfirmed`, never success. Its reservation stays, so a
  retry, a replay or a `:fork` of that node cannot send again until the send is
  settled (the ledger already dedups on the fork-stable key).
- A connection or TLS failure *before* the request was written still releases,
  as today. Only a timeout after the request went out is `unknown`.

> **CORRECTED 2026-12-20 (post-merge review of #7105, release manager session 76):**
> "only a timeout is `unknown`" was too narrow, and the code was looser still: it
> released on EVERY non-timeout `request_failed`. A connection reset after the
> request was written may follow an accepted send, so it is `unknown` too. The
> adapter now releases only when `brokeredEgress` reports `connectFailed` (the dial
> failed, ADR 1053 D1). SMTP follows the same rule: `ESOCKET`, `ECONNECTION` and a
> raw `ECONNRESET` are `connect` only over a failed dial (`originalCode`), otherwise
> `other`, and `smtpFailureMayHaveDelivered` sends `other` to `email_unconfirmed`.
> A group send (`marketingGroupSend`) skips an unconfirmed person on a retry
> instead of stopping at them, and reports `email_unconfirmed` while any remain.
> Separately, a row a provider event settled as **bounced** used to read as
> `sent:true` on the next pass's ledger hit. The adapter now answers
> `email_bounced` without releasing, and the campaign pass treats a
> `failed`/`email_bounced` row as final (never retried, never holding `sending`).

### D3. A provider event settles it

When a verified webhook event carries an `owp_send` tag that matches an
`unknown` ledger row in that tenant, the row becomes `sent` (or `failed` for a
bounce, which then follows the existing bounce rules). The send log gains a
`sent` row for that person, with `basis: 'provider_event'`.

- SendGrid: `processed` or `delivered` settles it as sent.
- Postmark: `Delivery`, or a `Bounce`, settles it.
- SES: `Send` or `Delivery` settles it as sent, `Bounce` as failed.

An event whose tag matches nothing is ignored (logged, not an error). The tag is
compared only within the tenant whose webhook secret verified the event.

> **Corrections from P2 (2026-12-19).**
> - **A SendGrid `bounce` also settles it, as bounced.** D3 listed only `processed`
>   and `delivered`. A bounce proves the message left SendGrid, and retrying it would
>   resend to the same address.
> - **How the tag is found.** A tag index (`email:unconfirmed-tag`, keyed
>   `<tenant>:<tag>`) is written beside the `unknown` row and deleted when the row
>   settles. The lookup key includes the verifying webhook's tenant, so another
>   workspace's event cannot reach the row.
> - **How the campaign row is found.** No pointer store is used. The settled
>   ledger key already names it (`<tenant>:cmp:<campaign>:g<gen>:<contact>`).
>   Nothing is written unless that campaign exists in the tenant and its latest
>   row for that person is still `unknown`. A key that is not a campaign send's,
>   such as a chain-lane send, is a no-op.
> - **Liveness** (`email:webhook-liveness`, for D5) is stamped on every verified
>   delivery, at most once every 10 minutes per (tenant, provider). This includes
>   a delivery with no bounce in it.

### D4. Postmark is asked directly

For Postmark, the reconcile sweep (D5) first searches
`GET /messages/outbound?metadata_owp_send=<tag>&count=1` on the same brokered
connection. A hit settles the row as `sent`. This works without any webhook.

### D5. The reconcile sweep: wait, then decide once

A sweep runs every minute, on the same pattern as the scheduled-send sweep
(`claimOnce` per row per slot). Each `unknown` row:

1. **Under 15 minutes old: wait.** An accepted email shows up in the provider's
   events within seconds to a few minutes.
2. **Over 15 minutes, settled by D3 or D4:** already done.
3. **Over 15 minutes, nothing seen, and the provider can answer:** release the
   reservation and **retry once** (`retried: true` on the row; the next send
   pass, or the scheduled sweep, sends it). A second timeout on a retried row
   is never retried again: it is held (step 4).
   - "Can answer" means Postmark (D4), or a provider whose webhook for this
     workspace has delivered at least one verified event in the last 7 days.
     Missing events are then strong evidence that the email was not accepted.
     They are not proof, so a rare duplicate remains possible. The user
     accepted that.
4. **Otherwise hold it for a person.** That covers plain SMTP, SES without a
   configuration set, a SendGrid or SES workspace with no live webhook, and a
   retried row. The row becomes `held`. The campaign log lists it under "Not
   confirmed", with **Send again** and **Drop** (both audited, both need
   `workspace:write` on the client). Drop records the person as not sent.
   Nobody else is affected.

> **CORRECTED in P3 (2026-12-20):**
> - **No `claimOnce`.** Every transition is a CAS on the ledger row
>   (`releaseUnconfirmedForRetry`, `holdUnconfirmed`), so two instances sweeping
>   the same row cannot both act, and only the winner writes the campaign log.
>   That is the lesson of #7109 (a slot a long tick outlives), without a lease.
> - **Released is a state, `retry`, not a deleted row.** Deleting the row would
>   lose `retried`. The adapter releases a `retry` row on the next send and
>   re-reserves it with `retried: true`, so a second timeout reaches the sweep
>   already retried, and is held. The TTL sweep keeps `retry` and `held` rows,
>   like `unknown`. A late provider event still settles either.
> - **The send pass had to learn that a release reopens a person.** It treated
>   any `unknown` row as final, so a released person was never sent (the new
>   tests found it). The pass and the pending count now share
>   `terminalContacts`: an `unknown` row is final unless a later
>   `email_unconfirmed_retry` row released it. A `sent` row stays final whatever
>   follows, so two racing passes still cannot resend.
> - **Who sends the retry.** The release reopens the campaign (`sent` →
>   `sending`). A scheduled campaign still running sends it on its next batch. A
>   finished or manual one waits for "Continue sending". The sweep does not send
>   by itself: it has no acting user whose connection and access it could use.
>   P4's screen says the person is ready to retry.
> - **The work list is read a page at a time** (`listByPrefixPage`, ADR 1180
>   DOC-5); the full-scan ratchet refuses a new `list()`.
> - **Scheduled sends:** an unconfirmed batch still does not stop a scheduled
>   send (the P1 open point). The sweep decides each person within about 16
>   minutes.

### D6. What the screen says

The campaign's stats line adds "N not confirmed" when there are any. The send
log names the state per person: waiting for the provider, retried, or held,
with the two buttons for held. The org's admins get one notification per
campaign when the first row is held, not one per person.

> **CORRECTED in P4 (2026-12-20):**
> - **States on the screen:** "checking with the provider" (`unknown`, the sweep
>   has not decided), "ready to send again" (released), and "held". Only held
>   people have buttons.
> - **Send again does not send by itself.** It releases the person like the sweep
>   does (`retry`, still `retried`, so a timeout on this send is held again),
>   and the campaign goes back to `sending`. The next "Continue sending", or the
>   next batch of a running schedule, sends it. The panel says so. Sending from
>   the button would need a second, single-person send path beside the pass.
> - **Drop** writes a final `failed` row (`email_unconfirmed_dropped`, never
>   retried) and marks the ledger row `dropped`. It stays `held`, so nothing can
>   send it, and the 30-day cleanup may remove it.
> - **Who is told:** the campaign's author and the org's admins and owners who
>   can still read the org, once per campaign send, on its first hold.
> - **Routes:** `GET …/campaigns/:id/unconfirmed` (`workspace:read`),
>   `POST …/unconfirmed/:contactId/send-again` and `…/drop` (`workspace:write`,
>   audited as `email.unconfirmed.send-again` / `.drop`). Names and addresses
>   come from the CRM row, only for this tenant's contacts.
> - **The open questions are closed with their proposals.** Drop tells only the
>   audit chain and the person who pressed it. A held send on the chain lane has
>   no campaign log: the run already fails `email_unconfirmed`, and the row
>   stays held. P4 builds no settings-page control for it; that is follow-up.

## Alternatives weighed

- **Hold every timed-out send** (the user's second option). Simplest, and no
  duplicate ever. But one bad minute at the provider during a large send leaves
  hundreds of rows to clear by hand, and those people get nothing until someone
  does.
- **Keep retrying as now.** Rejected: duplicates.
- **Treat any timeout as sent.** Loses email silently whenever the request never
  arrived. No better than duplicates, and invisible.
- **Wait longer than 15 minutes.** SendGrid `processed`, SES `Send` and the
  Postmark search are near-immediate when the provider accepted the message. A
  longer wait mostly delays the honest retry. The window is a constant
  (`OPENWOP_EMAIL_UNCONFIRMED_WAIT_MS`, default 15 min, floor 5).

## Phases

| Phase | What | Gate |
|---|---|---|
| P1 | D1 tags on all three lanes; D2 `unknown` instead of release; send-log status and stats; send pass skips `unknown`; chain lane returns `email_unconfirmed` | review lane (email egress, idempotency); sabotage witnesses |
| P2 | D3 settle from SendGrid, Postmark and SES events; webhook liveness record per (tenant, provider) | webhook fixture tests per provider |
| P3 | D4 Postmark search; D5 sweep with the 15-minute wait and the single retry; hold | sweep tests with a frozen clock |
| P4 | D6 screen: stats, the "Not confirmed" list, Send again and Drop, the admin notification; four languages | screen tests |

P1 alone is already safer than today: an `unknown` row is never resent
automatically, so until P3 lands every timed-out send is effectively held.

> **CORRECTED in P1 (2026-12-19):**
> - **SMTP:** nodemailer reports every SMTP timeout as `ETIMEDOUT`, and names
>   which one in `err.timeoutType`. `CONNECT_TIMEOUT`, `GREETING_TIMEOUT` and
>   `UPGRADE_TIMEOUT` fire before the message is handed over, so they stay an
>   ordinary failure. A `SOCKET_TIMEOUT`, or a timeout with no type, is
>   `email_unconfirmed`.
> - **SES tag:** the `X-SES-MESSAGE-TAGS` header goes only to an
>   `*.amazonaws.com` SMTP host. Every SMTP message carries `X-OpenWOP-Send`.
> - **Retention:** the ledger's retention sweep keeps `unknown` rows past the
>   30-day TTL. Deleting one would make it sendable again.
> - **Precedence:** an `unknown` row is never released as a stale reservation
>   (ADR 0655 D8). That check runs first.
> - **Scheduled sends (ADR 1257):** they count only `failed` rows as a provider
>   failure, so an `unconfirmed` batch does not stop a scheduled send. Whether
>   it should is a P3 question.

## Open questions

- ~~Should Drop also tell the client?~~ Closed in P4: only the audit chain and
  the person.
- ~~A `held` row on the chain lane.~~ Closed in P4 as a follow-up: the run fails
  `email_unconfirmed` and the row stays held. A settings-page control is not
  built.

## Implementation record

| Phase | What landed | Witness |
|---|---|---|
| P1 | `sendTag` and `markSendUnconfirmed` in `host/emailSentLedger.ts`. The adapter tags SendGrid (`custom_args`) and Postmark (`Metadata`) sends; `smtpSend.ts` tags SMTP (`X-OpenWOP-Send`, plus the SES header). An HTTP timeout and an SMTP socket timeout are `email_unconfirmed` and keep the reservation as `unknown`. A retry answers `email_unconfirmed` without calling the provider. The campaign log has an `unknown` status and `stats.unconfirmed`, later passes skip those people, and they do not hold a campaign in `sending`. The Email page shows "N not confirmed" in four languages. | `email-egress-guard.test.ts` §4, `smtp-failure-class.test.ts`, `adr0848-email-integrity.test.ts` (ADR 1266 case), `sendConfirm.test.tsx` |
| P2 | `settleUnconfirmedByTag` and the `email:unconfirmed-tag` index in `host/emailSentLedger.ts`. `sendgridSettlements` / `postmarkSettlements` / `sesSettlements`, `noteWebhookLive` / `webhookLastEventAt` and the settle step in `ingestBounceWebhook` (`features/email/bounceWebhooks.ts`). `settleCampaignSendFromProvider` and the shared `deriveCampaignStats` (`emailService.ts`). `SendLog.basis`. Both stores have row schemas; the tag index has a privacy seed and a host exemption beside `email:sent`. | `email-bounce-webhooks.test.ts`: tag parsing per provider, settle once, redelivery, bounce, unverified event, another workspace's webhook, an accepted send untouched. `adr0848-email-integrity.test.ts`: a Postmark Delivery settles the campaign row and its stats. |
| P3 | `features/email/unconfirmedSendSweep.ts` (`askPostmark`, `reconcileUnconfirmed`, `processUnconfirmedSends`; started at boot in `feature.ts`). Ledger: `retry` and `held` states, `listUnconfirmedTagsPage`, `releaseUnconfirmedForRetry`, `holdUnconfirmed`. Adapter: a `retry` row is released and re-reserved with `retried`; a `held` row answers `email_unconfirmed`. Campaign log: `reopenCampaignSendForRetry`, `markCampaignSendHeld`, `terminalContacts`. | `adr0848-email-integrity.test.ts` "the reconcile sweep" (boot, the wait, a Postmark hit, a release and the next pass, a live webhook, four held cases, a retried row held, the Postmark request and its replies); `marketing-unsubscribe-every-send.test.ts` (the adapter sends a released row once, never twice). 16 breaks, listed in the PR. |
| P4 | `features/email/unconfirmedSends.ts` (`sendHeldAgain`, `dropHeld`, `tellFirstHold`); the three routes in `routes.ts`; `listUnconfirmedPeople`, `markCampaignSendDropped` and the first-hold signal in `emailService.ts`; `releaseHeldForResend`, `dropHeldSend` in the ledger. Frontend: `UnconfirmedPeople.tsx` + `unconfirmedClient.ts` on the campaign row, four languages. | `adr0848-email-integrity.test.ts` "ADR 1266 P4" (through the routes: the notice once to the author and an admin and not a viewer; the list; 403, 404, 409; Send again then the next pass; Drop never sent; both audited); `sequencePlan.test.tsx` "Not confirmed" (read only when opened, buttons only for held, both actions, refusals, a failed read); `sendConfirm.test.tsx` (the button on that row only). |
