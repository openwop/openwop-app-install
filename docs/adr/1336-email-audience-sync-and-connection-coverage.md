# ADR 1336 — Send an audience to an outside email tool, read Google Analytics, and warn before any connection ends

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: PLT-08 (R2), PLT-14 (R2). HubSpot and Salesforce, in both directions, belong to ADR 1333; this ADR does
not repeat them. Extends ADR 0266 and ADR 1268 (destination-sync), ADR 1204 (expiry notices) and ADR 0956 (results).

## Context and boundaries audit

Read on `origin/main` `f3d6e28813`.

| Need | Today | Evidence |
|---|---|---|
| Send mapped people on a cursor | destination-sync; kinds include `esp` | `backend/typescript/src/features/destination-sync/destinationSyncService.ts:251` `prepareSyncBatch` |
| The vendor call for `esp` | none; it is left to the operator's own workflow | no sender in `features/destination-sync` |
| Calls with a stored credential | brokered egress | `backend/typescript/src/host/brokeredEgress.ts:319` |
| Approval before data leaves | `actionPolicyOf`, kind `warehouse-load` | `host/governanceService.ts:239`, `host/approvalService.ts:1542` |
| Consent and suppression | consent service | `features/consent` |
| Contacts per client | `Contact.orgId` | `features/crm/contactsService.ts:89` |
| Notice before a sign-in ends | Meta only | `features/connections/expiryNotice.ts`, the `META_LOGIN_PROVIDERS` filter |
| Notice when a sign-in is revoked | built | `features/connections/revokedConnectionNotice.ts` |
| Google Analytics, Mailchimp, Klaviyo packs | none | no match for `analytics.readonly`, `mailchimp` or `klaviyo` as a connection provider |

## Decision

### D1 — An email-tool sender inside destination-sync

`DestinationSync` of kind `esp` gains
`esp?: { vendor: 'mailchimp' | 'klaviyo'; orgId; listId; audience: { segmentId } | { all: true }; confirmedHash? }`. Each vendor has a
small client: list lists, upsert up to 500 people, remove, read status. It calls through `brokeredFetch` with an API-key connection.

- **Who may be sent:** only contacts of that client with a current email marketing grant and no suppression. This is checked for each
  batch at send time, not when the sync was set up.
- **What is sent:** email, name, and mapped fields from a closed allowlist. Never consent evidence, notes, scores or owner.
- **The first send, and any change of list, audience or fields, needs a person to confirm** the exact counts and ten samples. The
  confirmation is bound to a hash of that setup. After it, scheduled sends follow `actionPolicyOf('audience.sync')`, default
  approval-required, through the existing inbox and its rule that the setter-up does not approve.
- **People leave too.** A contact who withdraws, is suppressed or is erased is removed at the vendor on the next pass. A removal is
  never held for approval. For an erasure the row keeps only the vendor's own member id until removal succeeds, then nothing.
  Failure after three tries appears on the erasure receipt as "ask Mailchimp to delete".
- **Coming back:** an unsubscribe at the vendor is read on each pass and added here as a suppression. Nothing read from the vendor can
  grant consent or end a suppression.
- A partial failure is shown as counts. The cursor moves only past people the vendor accepted.

Adding people to a list can start the vendor's own automatic emails. The confirm screen says this.

### D2 — Google Analytics, read only

A connection pack `google-analytics` with the single scope `analytics.readonly`, and a reader beside the others in campaign-connectors.
It reads sessions, key events and landing page by day and by campaign tag, for one property.

- Rows are stored with source `google-analytics` and shown in their own panel, "What Google Analytics counted".
- **They are never added to our own visits or to ad platform results.** The three count different things. ADR 0956's rule against
  silent merging stands, and the total used for goals does not change.
- Sampled or thresholded data keeps Google's flag, and the panel shows it.
- No user-level report, no client id, and no write.

### D3 — Every sign-in that cannot renew itself gets a warning

The connection row gains `renews: boolean`, written by the token exchange: false when the provider gave an expiry and no refresh token.
`expiryNotice.ts` uses that instead of the Meta list. Providers that need a yearly re-consent despite a refresh token say so in their
pack metadata as `reconsentAfterDays`.

- Same timing, wording and one-notice-per-expiry claim as today. Existing rows without the field keep today's behaviour until their
  next exchange, so nobody gets a burst of notices.
- API keys have no expiry to read. The connection page shows "This key does not tell us when it ends", never "healthy".
- `/connections` gains a "needs attention" filter: revoked, ending within 14 days, last call failed.

### D4 — Which vendors are proven

A table in `docs/CONNECTIONS-STATUS.md`: provider, what it is used for, tested with fixtures, tested with a live account and when. A test
fails when a provider in the packs is missing from it. The connections page shows "Not yet tried with a live account" from the same
data. A row only changes to live with a dated run.

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Package | destination-sync, connections, campaign-connectors |
| 2 | Toggle | existing ones |
| 3 | Workflow surface | `ctx.features['destination-sync']` gains `espPush` |
| 4 | Node pack | `feature.destination-sync.nodes` + `esp-push`, side effect; connection packs for the three providers |
| 5 | Chat | none |
| 6 | Agent pack | none; an agent may not start an audience sync |
| 7 | Public surface | none |
| 8 | Access | set up: `workspace:write` on the client and use of the connection; approve: the existing inbox rule |
| 9 | Replay | a fork must not send again: the node is refused by the run start guard and served from its record on replay |
| 10 | Frontend | `/destination-sync`, `/connections`, the campaign results tab; 4 locales |

## RFC verdict

None. Connection packs use the Accepted pack format (RFC 0095); calls are host-side.

## Tenancy, erasure and export

The sync row holds `orgId`; every read of contacts passes it, and a contact of another client is refused. New field `esp.members`
(vendor member id by contact id) lives in one indexed collection, `cdp:esp-member`, because a cursor cannot say who must be removed
later. It has an eraser (remove at the vendor, then delete), an exporter ("sent to Mailchimp on …") and client-delete cascade.

## Alternatives weighed

- **A new integrations package.** Rejected: destination-sync already owns mapping, cursor, history and screen.
- **Import Google Analytics as visits.** Rejected: it double-counts.
- **OAuth for Mailchimp and Klaviyo.** Later. Keys work today without a vendor app review.

## Phases (one PR each)

| Phase | Scope | Acceptance | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D3 | A non-Meta sign-in with no refresh token warns once; one that renews does not | `adr1204-p2-expiry-notice.test.ts`. Ignore `renews` |
| P2 | D1 with Klaviyo fixtures | No grant, no send; a changed list asks again; a withdrawal removes | `cdp-destination-sync.test.ts`, `cdp-destination-sync-node.test.ts`, `adr1024-destination-sync-egress.test.ts`. Check consent only at set-up |
| P3 | Mailchimp client, unsubscribes coming back | The same cases pass; a vendor "subscribed" grants nothing | same files. Map "subscribed" to a grant |
| P4 | D2 | Rows show in their own panel; goal totals do not move | the campaign-connectors tests. Add its sessions to the total |
| P5 | D4 | The table and the packs agree | the connections pack test. Delete a row |

> **CORRECTION 2026-12-22 (P1 build, #7352), to D3.**
> - `reconsentAfterDays` is dropped. The connection-pack schema is closed, so a new field there
>   is a wire change, and no provider we ship needs it.
> - Only a sign-in that lasts 24 hours or more is marked `renews: false` (with five minutes of
>   slack, because the row is written just after the token exchange). A one-hour token with no
>   refresh token would otherwise warn after every reconnect.
> - Connections other than Meta's that were saved before this change warn only after their next
>   reconnect, so the release sends no burst of notices.
> - Web Push carries the notice to people who turned browser notifications on, as it already
>   does for Meta. Email does not.
> - The "needs attention" filter and the API-key wording are a separate frontend PR.
> - Known limit: the job reads the first 100 due connections before it drops the ones already
>   warned.

## What this ADR cannot finish alone

A live account for each vendor, a Google app review for the Analytics scope, and one real send per vendor. Fixtures prove our side only.

## Dependencies and overlaps

ADR 1333 also edits `destinationSyncService.ts` and the node pack: its P2 lands before P2 here, and P2 reuses its first-run
confirmation. P4 touches the results tab owned by the analytics area.

## Open questions, with the default taken

1. Default policy for scheduled audience sends? **Approval each time**; a workspace may loosen it in the existing policy screen.
2. Which vendor first? **Klaviyo**; its API takes consent status per person.
