# ADR 0217 — Campaign Studio: suppression list + segment→ad-platform audience sync

| Field | Value |
|---|---|
| **Status** | implemented (2026-07-03) · **Addition 2026-12-22: accepted, phases open** (persistent audiences with removal) |
| **Date** | 2026-07-03 |
| **Feature(s)** | `crm` (`suppressionService` + routes), `email` (send-path subtraction), `campaign-connectors` (`audienceService`, surface, route, node), `host/adsAdapter.ts` (`syncAudience` + gate) |
| **Plan** | `docs/research/campaign-gap-analysis.md` §5C **C3** (E2: no suppression lists, no audience sync). The segments half of C3 landed with the CRM branch (**ADR 0211** — saved segments + email `segmentId` audiences); this ADR ships the remainder. |
| **RFC gate** | **None** — host-ext routes/fields; the ad-platform legs ride the ADR 0167 broker seam. |

## Context

The gap analysis graded audiences **D**: segments now exist (ADR 0211), but nothing subtracts a do-not-contact overlay from marketing sends, and audiences can't reach paid channels. The research doc's E2 acceptance criteria are explicit: consent-lacking profiles are excluded from sync and send; suppression changes propagate to connected platforms.

## Decision

1. **`crm:suppression` — ONE do-not-contact overlay** (`crm/suppressionService.ts`): email-keyed (lower-cased), reason-coded (`unsubscribed|bounced|complaint|manual`), tenant-wide. Distinct from consent (the subject's recorded *choice*): suppression is the *operational* overlay that stays enforced even with the consent toggle off — fail-closed for known-bad addresses. Only `manual` rows are operator-removable; system reasons lift only via a subject re-opt-in (the honesty rule). Routes: `GET/POST /crm/suppressions`, `DELETE /crm/suppressions/:email`.

   > **CORRECTED 2026-12-22 — one row held one reason, so a hold and an opt-out erased each other.** A manual hold on someone who had unsubscribed replaced the unsubscribe, and lifting the hold deleted the row; an unsubscribe on a held address was not recorded at all. The row now keeps the person's own opt-out beside the other reason (`unsubscribedAt`, `unsubscribedBy`, `unsubscribedNote`), and lifting a manual hold turns the row back into `unsubscribed`. A manual hold never replaces a bounce or a complaint. `?force=true` stays the operator's attestation, for the reason they were shown: a forced release of a bounce, complaint or hold also leaves the opt-out, and removing that takes a second forced release, of the `unsubscribed` row. The request names the reason it was shown (`reason`, required with `force`); when the row no longer says that, the answer is 409 `suppression_changed` and nothing is released, so a repeated or late request cannot take the opt-out the first one left. The route takes `channel` and `senderOrgId`, so a release lifts the row it names.
   >
   > **Also 2026-12-22 — deleting a contact keeps its "no".** Consent is keyed by contact id, so deleting a contact and importing the address again lost a refusal kept only there. `deleteContact` (staff and retention) now first writes an `unsubscribed` row for each address the contact had refused on, with actor `contact-deleted` and nothing else about the person. A client's contact stops that client only (ADR 1256 D7). If the row cannot be written, the contact is not deleted. A merged-away contact writes nothing: its refusal moved to the survivor. The same copy is made (actor `contact-changed`) for an address that is changed or removed on a contact, and for the client a contact is moved out of (ADR 1256 D5). `marketing: false` counts as a refusal only when somebody sent it, because it is also the stored default (the rule, and the one for older rows, is in ADR 0905's correction of the same date); a channel's own `false` always counts. The client's row is written after the move has claimed the address there, so a move refused as `conflict` leaves nothing; on a full list that contact answers `refusal_not_kept` and the rest of the batch goes on. An erasure by address redacts these rows whether or not a contact still holds the address.
2. **Every marketing egress subtracts it:** `emailService.sendCampaign` skips suppressed recipients (`skipped:'suppressed'` in the send ledger, beside the consent skip) and `buildAudienceUpload` excludes them from ad uploads.
3. **Audience sync = build + gated dispatch:**
   - `campaign-connectors/audienceService.buildAudienceUpload(tenantId, segmentId)`: segment members (ADR 0211 read) → no-email / consent (`isAllowed(…, 'marketing')` per contact) / suppression exclusions → normalize + **SHA-256** (the Meta Custom Audiences / Google Customer Match shared shape). **Raw addresses never leave the builder** — the adapter receives hashes only. `membersKey` = sha256 of the sorted hash list — the stable content anchor.
   - `adsAdapter.syncAudience`: PII-adjacent, so the gate **defaults to require-approval** (`actionPolicy['ads.audience']` unset ⇒ a `campaign-spend` PendingApproval, `spendKind:'audience'`, keyed by the membersKey-derived spend key — approve → re-run proceeds, fork-stable; `disabled` refuses). Platform legs are **seam-level** (the ADR 0167 posture): Meta `customaudiences` create + `users` upload (`EMAIL_SHA256`); Google `userLists:mutate` (the `offlineUserDataJobs` member upload is C1's production-completion follow-on). Provenance stamped; `campaign.ads.audience-synced` audit row + `host.campaign.ads.audience-synced` event via `emitHostEvent`.
   - Callers: `POST /campaign-connectors/audience-sync` (workspace:write; 202 on approval-pending) and the `feature.campaign-connectors.nodes.audience-sync` node (pack v1.2.0) for chains/agents.

## Alternatives rejected

- Suppression inside consentService — conflates the subject's choice with operational state; the two gates compose (both checked at send).
- Raw-email uploads with platform-side hashing — hashes-only leaves the host smaller attack surface and matches both platforms' preferred shape.
- A per-tenant toggle to skip the audience approval — the default stays approval-required; a tenant can only *tighten* (`disabled`), not loosen below approval.

## Verification

`campaign-audience-suppression.test.ts`: suppression CRUD + honesty rules; send-path skip; build exclusion accounting; adapter gate default (approval → approve → proceeds-to-connection-check) + `disabled`.

---

## Addition 2026-12-22 — one lasting audience, with removal (Campaign Studio ADS-12, R3)

Accepted (user direction: build all planned work).

**Read on `f3d6e28813`:** `syncAudience` (`host/adsAdapter.ts`) syncs an audience to an ad
platform. The source PRD asks that suppression also reach connected platforms. P1 brings that, before any screen makes
syncing easier.

### D1 — An audience is a record

`campaign-connectors:audience`, keyed `tenant::org::audienceId`:

```ts
interface SyncedAudience {
  audienceId: string; tenantId: string; orgId: string; segmentId: string; name: string;
  platform: 'meta' | 'google'; adAccountId: string; platformAudienceId?: string;
  members: string[];                 // hashes the platform holds, as far as we know
  pending?: { op: 'add' | 'remove'; hashes: string[]; attempt: number };
  approvalId?: string; status: 'draft' | 'awaiting_approval' | 'active' | 'paused' | 'deleting';
  lastSyncAt?: string; lastResult?: { added: number; removed: number; error?: string };
  createdBy: string; version: number;
}
```

**Why a new collection.** Removal needs to know who was sent. No store records that: the upload builder
is stateless, the audit row holds counts, and `connector-settings` is one row per platform. It stays in
the same package. Members are chunked by 10,000 per row (`…::part-n`), at most 500,000.

The hashes are personal data. They are declared as PII like the relay's `emailHash`, never returned by a route, never logged, and deleted with the audience.

### D2 — Each sync is a difference

The builder's result is compared with `members`. The adapter gains
`updateAudience({ platformAudienceId, add, remove })` and `deleteAudience`. Meta: the audience's
`users` edge, `POST` to add and `DELETE` to remove. Google: an offline user data job with `create` and
`remove` operations. Hashes only.

- **Removals go first and are never gated.** They need no approval, ignore a disabled policy and an
  open circuit, and retry until the platform confirms.
- **Adding stays gated** by `ads.audience`, approval by default. The approval names the segment, the
  platform, the account and the rules, and covers later refreshes of the **same** audience. It is
  needed again if the segment's filter, the account or the platform changes, or if a refresh would add
  more than 20% or 1,000 people, whichever is larger.
- `pending` is written before the call and cleared after, so a crash repeats a safe operation.
- **An unreadable consent or suppression store removes nobody and adds nobody.** That contact is held,
  counted as `unreadable`, and a client alert fires after two runs.
- An audience that falls under the platform's minimum is shown as too small, not deleted.

### D3 — Consent

An upload needs a recorded yes to `advertising` for the person, **and** the existing `marketing` check
and suppression checks. `advertising` is strict and only the visitor can grant it (ADR 1289 D1), so the
contact is matched to a consent subject the way the ADR 0956 addition D11 does, through the client's consented lead
row. This makes audiences smaller than today, by design. The screen shows how many were left out and
why. Google also receives its two consent signals as granted, because only such people are sent.

> **Correction to Decision 3 above:** the `marketing` umbrella alone no longer permits an upload.
> Agreeing to marketing email is not agreeing to be matched on an ad platform.

### D4 — Leaving

| Event | Effect |
|---|---|
| Withdrawal of `advertising` or `marketing` (`registerConsentWithdrawalHook`) | Removal queued at once |
| Unsubscribe or suppression, for that client or everywhere | Removal queued at once |
| Contact deleted or merged away (`onCrmRecordDeleted`) | Removal queued at once |
| Contact leaves the segment | Removed at the next refresh |
| Erasure request | Removed from the platform. The eraser reports a failure until the platform confirms, so the request is retried and never shown as complete too early |
| Client off-boarded, or audience deleted | `deleteAudience`, then our rows |
| Connection revoked first | Our rows go; the person is told to delete the audience on the platform, by name |

A queued removal is an entry on the audience row. It is sent at once where the event has an acting
person, and otherwise by the hourly pass of the refresh chain (D5), which runs as the person who
approved the audience.

### D5 — Screen and schedule

An "Audiences" section on `/campaign-performance`: name, segment, platform, size, left out by reason,
last sync, and Sync now, Pause and Delete. Creating one picks a segment and an account (the picker of
ADR 1310 D1) and shows the counts **before** the approval is requested.
The chain runs hourly: every pass sends queued removals, and one pass a day also adds. It is a new chain `campaign-sync.audience-refresh`, with the existing node, registered as in
the ADR 0952 addition D13 when the first audience is approved. Paused stops adding, never removing.

Routes: `GET|POST /campaign-connectors/orgs/:orgId/audiences`, `GET|PATCH|DELETE …/:audienceId`,
`POST …/:audienceId/sync`, `workspace:write`, another client's id is 404. The old `POST /audience-sync`
and the node call the same service and keep one audience per segment, account and name.

Earlier audiences cannot be cleaned by us with certainty: we have only their ids, in the audit log. The
section lists them once with "Delete on the platform", which needs a click.

### Matrix and RFC verdict

One collection and one chain, in the existing package and pack, under `campaign-connectors`. No new
toggle or agent tool: agents can read counts through the existing surface, never members. Replay: keys
hold the audience id and a hash of the change, no run id. Host-extension only: **no RFC.** The export
tells a person which audiences they are in.

### Phases

| Phase | Files | Accept when | Tests to extend; sabotage |
|---|---|---|---|
| P1 Record, difference, removal (D1, D2, D4) | `audienceService.ts`, connectors `erasure.ts`, `adsAdapter.ts`, surface and node | A withdrawal removes that hash from the one platform audience with approvals off; an unreadable store changes nothing | `campaign-audience-suppression`; gate removals like adds → red |
| P2 Advertising consent (D3) | `audienceService.ts`, `adTags.ts` | Marketing-only consent is left out and counted | `campaign-audience-suppression`; accept `marketing` alone → red |
| P3 Screen and refresh (D5) | connectors `routes.ts`, `campaign-sync` pack, `CampaignConnectorsPage.tsx` | Counts show before approval; a large jump asks again | `campaign-connectors`, `workflow-chain-campaign-sync-execution`, `adr1185-iso10-cross-tenant-routes`; drop the growth rule → red |

P2 needs PR #7270. `OPENWOP_ADS_VERIFIED_AUDIENCES` gates live calls until `ads-sandbox-verify.mjs`
passes for add and remove. **Removal of people already uploaded is not held by that gate.**

**Not ours:** legal approval of customer matching, Google's Customer Match eligibility, Meta's custom
audience terms. TikTok and LinkedIn audiences stay `unsupported`.

### Open questions, with the default taken

1. Look-alike audiences? **No.** They use the uploaded people for a further purpose.
2. Refresh more often than daily? **No.** Removals are already hourly.
