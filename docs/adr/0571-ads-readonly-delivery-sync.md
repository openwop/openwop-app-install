# ADR 0571 — Read-only ads delivery sync: live status, spend-to-date, last-synced honesty

Status: implemented (P0–P3), 2026-12-20: delivery and review status only, read inside the existing connectors sync. #7067, #7080, #7090, #7108 (live); the Meta and Google readers remain `pending_sandbox`.

> **UPDATED 2026-12-20 (user):** the phase table already records P0–P3 implemented; this
> line now says so. Prior Status line, kept for the record: "Accepted (revised 2026-12-19):
> delivery and review status only, read inside the existing connectors sync".

> **DECIDED 2026-12-19 (user, release manager session 76):** revise per the architect, then build P0–P3. Spend-to-date and last-synced are already covered (ADR 0907 D3, ADR 1022 D7, ADR 1246 P1). **The revision:**
>
> - The status read runs inside the existing `campaign-connectors` sync loop. No second sync, sensor node or example chain (this ADR's D2 is dropped).
> - Platform states go in a delivery-state store owned by the sync owner, not a `live?` field on `ads:dispatch`.
> - The app records the status it requested itself (Go Live, spend caps, operator pause), so the chip is right even with no reader.
> - Everything is scoped to the client org.
>
> Phases: P0 own-write stamp; P1 Meta and Google mappers plus the store; P2 the delivery read section and ledger UI with staleness; P3 attention on rejected.
>
> Prior Status line, kept for the record: Proposed

Status: Accepted (revised 2026-12) — P0–P3 implemented on this branch; Meta/Google delivery readers stay `pending_sandbox` until a test-account run
> **CORRECTED 2026-12-19:** this line said `Status: Proposed`. The revision below
> narrows the ADR to delivery and review STATUS, rehosts it on the existing sync,
> and records it as built.
Date: 2026-08-14
Feature: campaign-orchestration (+ the ads connector seam) — no new toggle
Origin: UX_UPGRADE-campaign-orchestration R2 — CO-R2-1/3/4, "market's top
asks … share ONE read-only connector investment: deferred-named"; ORCH-G3
(the "Paused" chip is a construction-time claim) has been blocked on this
since round 1.

> **DECIDED 2026-12-19 (user, release manager session 76):** REVISE per the
> architect triage (`.git/probes/adr-triage/0570-0571-architect.md`, the 0571
> half): the status read runs in the EXISTING sync loop, observations go to a
> delivery-state store owned by the sync owner, the app records its own status
> writes, everything is client-org scoped; then BUILD P0–P3. The revised decision
> is § "Revision 2026-12 — decision" below. The original text is kept as written.
>
> **CORRECTED 2026-12-19 — two of the three asks this ADR named are already
> shipped elsewhere:** spend-to-date is ADR 0907 D3 (`campaign-connectors/
> syncService.ts`, per-day rows with a 7-day re-pull) shown against budget by ADR
> 1246 P1 (`host/campaignResults.ts`); last-synced honesty is ADR 1022 D7
> (`getSyncStatus`: `lastSuccessAt`, `lastAttempt`). Only live delivery/review
> STATUS was still missing, and the gap had grown: Go Live, spend caps and the
> operator pause now WRITE status (ADR 0952 D1, ADR 1154 D8) while nothing read
> it back, and the ledger chip was hard-coded "Created paused".

## Context

The dispatch ledger records what WE sent at dispatch time; the platform then
moves (budgets spend, campaigns pause, ads get rejected) and our UI keeps
asserting the construction-time state. R2's cheap slice made the chip say
"at dispatch — not live" — honest, but the market's floor is live: delivery
status, spend-to-date, and a last-synced stamp.

## Boundaries audit

- **Connector seam**: the ads adapter (dispatch side) already owns platform
  credentials + the idempotency ledger (CO-SP-6's tombstone preserves
  `platformCampaignId` forever — the JOIN key a reader needs). A read lane
  extends the SAME adapter interface; no second credential store.
- **Money truth**: spend-to-date is a PLATFORM-reported number in the ad
  account's currency — rendered labeled as such, never merged into our
  planned-budget field (the CO-SP-7 rule), never used for billing math.
- **Read budget**: a sync is a scheduled/triggered pull persisted to rows —
  the UI reads OUR rows; it never fans out to the platform per page view.
- **Staleness honesty**: every synced fact renders WITH its `lastSyncedAt`;
  a failed sync leaves the previous facts VISIBLY stale (stamp + warning),
  never silently fresh-looking — the SSE-staleness lesson applied to ads.

## Decision (proposed)

1. **Adapter read interface (additive)**: `fetchDeliveryStatus(refs[]) →
   { platformCampaignId, status, spendToDateMinor, currency, at }[]` —
   optional per adapter; an adapter without it simply reports no live lane
   (the capability-honesty rule: the UI shows "live status not available
   for this connector", never a fabricated fresh state).
2. **Sync mechanism**: a sensor/trigger node in the existing ads node pack
   (chains doctrine — scheduling rides the executor, not feature cron),
   default OFF example chain ("Sync ad delivery every N hours") the operator
   instantiates; plus a manual "Sync now" button on the ledger (rate-capped).
3. **Storage**: synced facts land beside the dispatch ledger rows (additive
   fields: `live?: { status, spendToDateMinor, currency, at }`) — the
   tombstone trim preserves them like the idempotency core.
4. **UI**: the ledger row chip becomes two-valued — "at dispatch: X" and,
   when synced, "live: Y (as of <relative>)"; spend renders labeled in the
   AD ACCOUNT's currency (formatCurrencyMinor); ORCH-G3's chip finally
   unblocks. A stale sync (> 2× the chain's cadence) renders the stamp in
   the warning tone.

## Alternatives weighed

- **Per-view platform reads** — rejected: read-budget fan-out + credential
  exposure per request; sync-to-rows is the field's converged shape.
- **A separate "insights" feature** — rejected: the ledger is the money
  surface; splitting the reader from the tombstone/idempotency owner forks
  the truth.
- **Webhooks from platforms** — additive later; polling-by-chain is the
  lowest-commitment honest start and several platforms lack usable webhooks.

## Open questions

1. Which adapter grows the read lane first? (Assume the one live connector;
   the interface is optional so others degrade honestly.)
2. Spend alerts (budget overrun) — part of this ADR or the CO-R2-6/7/8
   capability lane? (Assume the capability lane; this ADR is READ-ONLY.)

## RFC verdict

Host work only (adapter interface + pack + host-extension fields). No wire.

## Revision 2026-12 — decision

Added 2026-12-19. Supersedes Decision 1–4 above where they differ; spend and
last-synced are out of scope (see the correction note at the top).

- **D1 One sync.** No second sync, sensor node or example chain (original D2 is
  dropped). The status read runs inside the existing sync: `runMetricsSync` (the
  route) and the sync node's `recordAccountRows` surface call, under the same
  `claimSync` cooldown and plan, recording into the same `noteSyncAttempt`. When
  the metrics half lands and the delivery half fails, `attemptOf` reports
  `partial`.
- **D2 Adapter (additive, optional per platform).**
  `readDeliveryStates({platform, adAccountId, platformCampaignIds}) →
  {platformCampaignId, platformAdId?, state, rawStatus, reasons[], observedAt}[]`.
  `state` is the closed enum `active|paused|pending_review|rejected|limited|
  learning|ended|unknown`; pure mappers sit in `adsWire` beside the status
  literals. A platform without a reader is `unavailable`, never a guessed state.
  Platform text is untrusted display text: control and bidi characters stripped,
  at most 5 reasons of 200 characters.
- **D3 Storage owned by the sync owner.** `campaign-connectors:delivery-state`,
  keyed `tenant::org::platform::platformCampaignId[::adId]`, declared, no PII.
  NOT a `live?` field on `ads:dispatch`: that ledger is the write-once
  idempotency and money record with a tombstone trim. Joined to dispatches on
  `platformCampaignId`, which survives tombstones.
- **D4 Our own writes are facts too.** The ads adapter (the single writer)
  stamps each confirmed `setDeliveryStatus` (`updated` or `unchanged`) as
  `{status, by: launch|cap|pacing|operator|promotion, at}` in a small host row,
  `ads:delivery-request`. The chip shows "Turned on by Go live, 14:02" even where
  no reader exists. This alone retires the hard-coded "Created paused".
- **D5 One read seam.** campaign-connectors registers a `delivery` section in
  `host/campaignResults.ts` (orchestration cannot import connectors), with the
  seam's ok/unavailable/failed contract and 5-second bound. The ledger row shows
  "requested" and "platform: Y (as of <relative>)", stale in the warning tone
  when older than 2× the recommended daily cadence (48 h) or when a sync of that
  platform failed since. A failed read is `failed`, never "paused".
- **D6 Rejected ⇒ attention.** A TRANSITION into `rejected` or `limited` adds
  one `ad_delivery_issue` flag to the campaign's existing `attention` list;
  a re-sync with the same state adds nothing. Budget alerts stay out of scope.
- **Scoping.** The section is read under the campaign route's
  `workspace:read` + feature checks; the plan is already this org's ledger
  (`dispatchBelongsToOrg`); keys carry tenant and org and reads re-check both.
- **Replay.** The sync node is a read whose recorded output replays; a fork
  never re-fetches. Delivery rows are observations, never run inputs.
- **No RFC.** A host adapter plus `/host/openwop-app/*` reads; no wire change.

> **As-built deviations (2026-12-19), each smaller than the plan, not larger:**
> 1. **Its own sandbox gate, not `adsReaderEnabled`.** The architect said "the
>    same `adsReaderEnabled` sandbox-verified gate". The delivery read is a
>    DIFFERENT query (Meta `/{act}/ads` with `effective_status`,
>    `ad_review_feedback`, `issues_info`; Google `campaign.primary_status`) that
>    no test account has exercised, so riding the metrics reader's `live` flag
>    would present it as verified (ADR 0907 D2). It is `pending_sandbox`
>    (`ADS_DELIVERY_READER_STATUS`, `OPENWOP_ADS_VERIFIED_DELIVERY_READERS`)
>    until an operator runs it. Until then every row shows D4's stamp and
>    "Live status is not available for this platform yet."
> 2. **The node lane reads host-side.** The sync node's pack is unchanged: its
>    `recordAccountRows` surface call runs the delivery read through the run
>    owner's connections (the `deliverConversions` identity rule; no owner ⇒ no
>    read). This avoids a pack version bump for a call the host can own.
> 3. **D6 calls the campaign owner directly, not through a new host hook.** The
>    connectors → orchestration import edge already exists (`syncService` reads
>    campaigns), so the flag is one small orchestration module
>    (`campaign-orchestration/deliveryAttention.ts`) rather than a hook seam.
> 4. **ADR 0925 P1 is not built**, so "wire 0925 P1 to the reader" is a
>    dependency note in ADR 0925, not code.

> **CORRECTED 2026-12-19 (review of PR 7067, two defects in the first build):**
>
> 1. **D4's stamp was keyed by tenant only** (`tenant::platform::campaign`). Two
>    client orgs of one agency can hold the same platform campaign id on
>    different ad accounts, so client B's ledger showed client A's "Turned on by
>    Go live". The key is now `tenant::org::platform::campaign`, and every read
>    re-checks tenant and org. The adapter stamps under the acting org when a
>    ledger row names it, else the one org the ledger names (the chain lane builds
>    the adapter with the tenant as its org), else the acting org for an
>    unledgered campaign; an ambiguous ledger skips the stamp rather than guess.
>    **Rows written under the old key are not read** (no fallback): an old row
>    carries no org, so reading it back would be the same leak. It is a display
>    stamp only, so such a campaign shows its dispatch-time fact ("Created
>    paused", the pre-0571 behaviour) until its next confirmed write re-stamps it
>    under the org. The old rows stay tenant-prefixed, so tenant teardown still
>    reaches them; nothing reads them.
>
>    **Follow-up (review of PR 7080):** the org lookup matched ledger rows on
>    platform and campaign id only. A platform campaign id is unique per ad
>    account, not per tenant, so with client B's legacy org-less row and client
>    A's row for the same id on another account, B's stamp landed under A. It
>    now counts only rows on the written ad account (normalised the way
>    `orgOwnsAdCampaign` matches; a row with no account id never matches).
> 2. **D5's staleness missed a failed delivery read.** The sync's attempt is
>    `partial` when the metrics half lands and the delivery half fails, and the
>    page only treated `failed` as stale, so "Delivering, as of 3 h ago" showed
>    with no warning for up to 48 h. The delivery half's outcome is now recorded
>    on its own (`lastDeliveryAttempt` on the sync-state row, `failed` when any
>    account's read failed, untouched when no reader ran) and the section carries
>    it; a delivery failure after `observedAt` reads as possibly out of date.

## Phased implementation record (revision 2026-12)

| Phase | Scope | Status | Tests |
|---|---|---|---|
| P0 | D4 own-write stamp (`host/adsDeliveryRequests.ts`, stamped in `setDeliveryStatus`); dispatches route carries `requested`; chip drops the hard-coded "Created paused" | implemented | `ads-delivery-status.test.ts` (stamp; refused write stamps nothing; tenant-checked); `adr0571-delivery-state.test.ts` (route); `dispatchDelivery.test.tsx` |
| P1 | D2 Meta + Google readers and mappers; D3 collection; D1 in the sync (route + node lane) | implemented; readers `pending_sandbox` | `adr0571-delivery-state.test.ts` (mapper tables incl. DISAPPROVED / WITH_ISSUES / LEARNING; gate off ⇒ no call; reader off ⇒ `unavailable`, no row; failure ⇒ `delivery:` failure) |
| P2 | D5 `delivery` results section + ledger chips + staleness tone | implemented | `adr0571-delivery-state.test.ts` (client B never sees client A's state or request stamp for the same platform id; metrics ok + delivery failed ⇒ `partial` sync, `failed` delivery attempt in the section); `dispatchDelivery.test.tsx` (failed read ≠ paused; stale tone, incl. a delivery failure under a `partial` sync) |
| P3 | D6 attention on rejected/limited; ORCH-G3 closed; 0925 P1 dependency noted | implemented | `adr0571-delivery-state.test.ts` (transition flags once; re-sync adds nothing) |

> **CORRECTED 2026-12-19 (review follow-up, cap check):** ADR 1022's
> `capTargetOrg` had the flaw this ADR's D4 stamp had: it matched ledger rows on
> platform and campaign id only, so another client's row for the same id on
> another ad account named the cap check's org and earned `orgVerified`. It now
> counts only a row on the written ad account, normalised the way
> `orgOwnsAdCampaign` matches (a row with no account id never matches).
> Witness: `ads-campaign-budget.test.ts`.

Open: the sandbox run of both delivery readers (needs the operator's Meta and
Google test accounts and `OPENWOP_ADS_VERIFIED_DELIVERY_READERS`), and a
`delivery-state` mode in `scripts/ads-sandbox-verify.mjs` to record it.

## Phased implementation record (original, 2026-08)

| Phase | Scope | Status |
|---|---|---|
| 1 | adapter read interface + ledger fields + manual Sync now + UI chips/stamps | not started |
| 2 | sensor node + example sync chain (registry publish) | not started |
| 3 | staleness warning tone + ORCH-G3 chip unblock | not started |
