# ADR 1310 — Ad accounts: picker, import, structure from the brief, policy check

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: ADS-01, ADS-02, ADS-07, ADS-13 (R2), ADS-14 (R1). Owner: `campaign-connectors` and the
one adapter, `host/adsAdapter.ts`. Spend control stays with ADR 0952. No new package or toggle.

## Context

ADS-03 needs no code: every ad is created paused, and a person launches it through
`setDeliveryStatus` and the `ads.launch` gate (`host/adsAdapter.ts:1864`, `:592`). The platform switch
waits for sandbox proof, which only the user can give.

### Boundaries audit

| Need | Existing owner | Verdict |
|---|---|---|
| Platform calls | `makeAdsAdapter` (`host/adsAdapter.ts:2373`), brokered fetch, versions in `host/adsWire.ts:37` | Extend. No second client |
| Client's account ids | `campaign-connectors:connector-settings`, typed by hand in `SyncSettingsCard.tsx` | Fill from a list |
| What the app created | `ads:dispatch` ledger, one row per ad (`:281`) | Keep: idempotency and proof |
| Delivery and review state with reasons | `campaign-connectors:delivery-state`, `deliveryState.ts`; flags the campaign on rejection | Keep. ADS-13's "show the reason" is built, ADR 0571 |
| One sync, one cooldown | `runMetricsSync` (`syncService.ts:505`) | Import rides it |
| Changes made by the app | `campaign.ads.*` audit rows, `adChangeHistory.ts` | Compared with, not copied |
| Audience ideas from the brief | `campaign-brief:targeting-pack`, `targetingService.ts:22` | Source of drafts |
| Ad policy rules | `host/contentRules/adPolicyRules.ts` `AD_POLICY_RULES`: no caller in the app | Give it one |
| Manual files | `campaign-orchestration/adUploadFiles.ts` | Extend. `vendor.myndhyve.ads-export` stays a pack for other hosts |

**Why one new collection.** `delivery-state` holds one app-dispatched ad's state and `ads:dispatch`
is an idempotency record. Neither can hold a campaign the app did not create without breaking its
meaning: a ledger row proves this app made the ad. So `campaign-connectors:account-entity` is added
inside the existing package.

## Decision

### D1 — Pick the account

`AdsAdapter.listAdAccounts({ platform })` returns `{ id, name, currency, timezone, status }` for the
client's own connection (org-scoped only, ADR 0921 D4), at most 200. Route
`GET /host/openwop-app/campaign-connectors/orgs/:orgId/ad-accounts?platform=`, `workspace:write`,
read live and not stored. `SyncSettingsCard`, the channel start form and the launch step show a
picker. Typing an id remains when the list cannot be read, with the reason.

Each platform's status sits in a table beside the readers in `adsWire.ts`. Google needs no developer token: Google
retired them on 2026-09-09, and access belongs to the Google Cloud project that owns the OAuth client.
A project Google has not approved answers `google_project_not_approved` (#7376); on the other platforms,
an app still in review answers `app_not_approved`. The screen names the outside step instead of failing. When approval arrives, no
code changes.

### D2 — Import what is already there

`AdsAdapter.readAccountStructure({ platform, adAccountId, cursor })` pages campaigns, ad groups and ads
with name, status, budget, bid type, landing URL and copy. Read-only.

```ts
interface AccountEntity {
  key: string;                 // tenant::org::platform::kind::platformId
  tenantId: string; orgId: string; platform: LiveSyncPlatform; adAccountId: string;
  kind: 'campaign' | 'adgroup' | 'ad'; platformId: string; parentId?: string;
  facts: { name: string; status: string; dailyBudgetMinor?: number; currency?: string; landingUrl?: string; copy?: Record<string, string> };
  factsHash: string; campaignId?: string;       // our campaign, when a person linked it
  changes: Array<{ field: string; from: string | null; to: string | null; seenAt: string; cause: 'outside' | 'app' }>;
  firstSeenAt: string; lastSeenAt: string; missingSince?: string;
}
```

At most 20 changes a row and 5,000 rows an account; past that the result says `truncated`. It runs
inside the existing sync, under its cooldown, only when the client's sync scope is `account`. Only the
accounts in that client's settings are read. An account claimed by two clients is refused, by the
existing ownership rule.

A person can link an imported campaign to a campaign here. Linking enables pause, budget and caps for
it: `setAdsCampaignOwnershipChecker` answers from the ledger **or** a linked entity. The link needs
`workspace:write` on the client and is audited. It creates no ledger row.

### D3 — Show what changed elsewhere

On each read the new facts are compared with the stored ones. A difference is `app` when an audit row
for that platform id and field has the same new value since the last read; otherwise `outside`. An
entity absent from a **complete** read gets `missingSince`; a truncated read marks nothing missing.

The Ads page lists outside changes with old and new value and the time first seen. **Undo** proposes a
bulk change that sets the old value back (ADR 0952 addition, D12), so it meets the same approval.
Raising a budget back is a raise and is gated like one.

### D4 — A campaign with several ad groups and ads

`PublishAdArgs` gains `attachTo?: { platformCampaignId: string; platformAdSetId?: string }` and
`adGroupName?`. When the campaign has an approved variant set (ADR 0946), its concepts are the ad
groups, its members the ads, and each `adRef` is `setId@version#memberId`. Otherwise the groups are the
angles of the approved draft's variants, less the rejected ones. The publish node walks them:

1. the first creates the campaign, as today;
2. the next ones attach to it, in a new ad group per concept or angle, at most 5 groups and 20 ads;
3. each ad keeps its own ledger row and fork-stable key, which includes the parent.

`attachTo` is accepted only when the ledger holds that campaign for this tenant, client, brief and
account. The budget is approved once. With more than one group it sits on the campaign (Meta's
campaign budget, which `updateBudget` already reads), so splitting never multiplies spend. A failure
part way leaves everything paused, and a re-run continues from the ledger. Everything is created
paused.

Structure comes from code, not from a model. The dry run shows the whole tree.

### D5 — Audience drafts from the brief

`targetingDraft(pack, platform)` (pure, `campaign-connectors/targetingDraft.ts`) turns a targeting pack
into the platform's shape:

- **Google:** keywords with match types and negatives, attached to the ad group.
- **Meta, TikTok, LinkedIn:** each interest is a **name**. `AdsAdapter.searchTargeting` looks up the
  platform's own ids, and a person picks. A name with no match stays listed as unresolved.
- Location and age are never guessed. A draft without a location is refused live.

The chosen draft is saved on the targeting pack as `platformSpec`, with who confirmed it, and passed
as `targeting`, which is already part of the idempotency key. Changing the pack clears it. The screen
warns when a platform's special category (housing, jobs, credit) may apply; the person declares it, as
with the EU political declaration.

### D6 — Live video

Live video leaves `video_dispatch_live_pending` through the same operator gate as other writers:
`OPENWOP_ADS_VERIFIED_VIDEO`, unset by default. The build covers upload in chunks, waiting for the
platform to finish processing (at most 10 minutes, then a typed failure and clean-up), and the
thumbnail. Fixture-server tests prove the calls; the sandbox check proves the platform.

### D7 — A policy check before submission

`checkAdPolicy(ads, platform)` (pure, `host/contentRules/adPolicy.ts`) runs `AD_POLICY_RULES` over the
copy and the landing page's headline and returns `ContentFinding`s. `critical` is `block`; `high` and
`medium` are `needs_review`; `low` is `info`. It runs in two places from the one function:

- in `generate`, so findings show in the review panel;
- in `publishAd` before the spend gate, for every caller. A block refuses with `ad_policy_blocked`. A
  review finding raises the existing compliance approval (`setAdsComplianceChecker`'s lane), naming
  the findings. If the check throws, the publish is refused.

It is our list, dated by `AD_POLICY_RULES_VERSION`. The screen says a pass does not mean the platform
will approve.

**After a rejection** the campaign page already shows the platform's reason. It gains "Rewrite this
ad": `more-like-this` retry on that ad with the reason as fenced text
(ADR 1347 D10). The new ad goes through review and publish like
any other.

### D8 — Manual files, completed

`adUploadFiles.ts` gains TikTok and LinkedIn, several ad groups, and a zip holding the images with the
file names the sheet refers to. Images come from the ad's approved creative. The zip streams, at most
50 images and 200 MB. `verified` stays false per platform until someone reports a real import; that
report is a person's act on the panel and is recorded.

## Feature evaluation matrix

| Row | Answer |
|---|---|
| Package | `campaign-connectors`; host adapter methods |
| Toggle | `campaign-connectors`; publishing also `campaign-channels` |
| Workflow | Existing `campaign-sync.daily-metrics` and the ad channel chain |
| Node packs | `publish-ad-variants` and the sync node change; version and pin bumps |
| Chat and agents | Existing campaign tools; drafts and outside changes appear in the existing campaign read. No new tool |
| RBAC and tenancy | `workspace:write` on the client org; cross-client ids answer 404; ISO-10 route rows added |
| Replay | Reads are recorded node outputs; writes use ledger keys without a run id |
| Data | One collection with schema, eraser for the linking person, retention 13 months after `missingSince` |
| Frontend | `/campaign-performance` and `/campaign-intelligence` panels; four locales |
| Governance | Paused creation, spend gate, caps, ownership, compliance: all unchanged and all still in the adapter |

**RFC verdict:** host-extension only. Platform calls ride the accepted RFC 0045, 0046, 0047, 0079 and
0095, as in ADR 0167.

## Consent, erasure, export

Account entities hold no contact data. The linking person's id is tombstoned on erasure. Off-boarding
a client deletes its entities by key prefix.

## Alternatives

- **Write imported campaigns into the ledger.** Rejected: a replay would read them as already
  published by this app.
- **One adapter call that creates a whole tree.** Rejected: one failure would need one large undo, and
  one key could not resume part way.
- **A model that picks interest ids.** Rejected: ids must come from the platform.
- **Blocking on `high` policy findings.** Rejected: the list is ours and errs wide. A person decides.

## Phases

| Phase | Files | Accept when | Tests to extend; sabotage |
|---|---|---|---|
| P1 Policy check (D7) | `host/contentRules/adPolicy.ts`, `scripts/gen-content-rules.mjs`, `adsAdapter.ts`, `generate` | A critical finding makes no platform call, from any caller | `ads-spend-gate-fail-closed`, `campaign-generation-qa`; return ok when the check throws → red |
| P2 Picker (D1) | `adsAdapter.ts`, `adsWire.ts`, connectors `routes.ts`, `SyncSettingsCard.tsx` | Only the client's own connection is listed; each outside step is named | `campaign-connectors`, `adr1185-iso10-cross-tenant-routes`; fall back to the workspace connection → red |
| P3 Structure (D4) | `adsAdapter.ts`, `index.mjs`, ad chain | Five groups, one budget, all paused; a re-run adds only what is missing | `ads-adapter-meta`, `-google`, `-tiktok`, `-linkedin`; put the budget on each group → red |
| P4 Audience drafts (D5) | `targetingDraft.ts`, `targetingService.ts`, `adsAdapter.ts`, `IntelWorkspace.tsx` | An unresolved interest is never sent; no location, no live create | `ads-adapter-meta`, `campaign-brief-angles`; send the name as an id → red |
| P5 Import and drift (D2, D3) | `accountEntities.ts`, `syncService.ts`, `adOwnership.ts`, Ads page | An outside budget change shows old and new; a truncated read marks nothing missing | `ads-account-metrics`, `adr1022-ads-ownership-seam`; ignore `truncated` → red |
| P6 Files (D8) | `adUploadFiles.ts`, `AdUploadPanel.tsx` | Each image named in the sheet is in the zip | `campaign-orchestration`; drop an image → red |
| P7 Live video (D6) | `adsAdapter.ts`, `adsWire.ts`, `scripts/ads-sandbox-verify.mjs` | Unset gate makes no call; a slow video ends in a typed failure | `ads-adapter-meta`, `ads-sandbox-verify-script`; default the gate on → red |

P1 and P2 are independent. P3 needs P2 of the copy-review ADR for labels, or falls back to one group.

## Not ours

Google Ads API access for the Google Cloud project (enable the API, then apply for Explorer access or higher), Meta and LinkedIn app review, TikTok approval, sandbox runs that turn
each verified list on, and a first real import of each manual file.

## Dependencies and overlaps

- Copy review ADR: rejected items are skipped before D4 walks the variants.
- ADR 0952 additions edit `adsAdapter.ts` too. Land its audit phase (P8) before P3.
- ADR 0946 addition: this ADR reads the set and never keeps a second structure. CRV-09 (area media)
  checks a video before it reaches D6. The media rights ADR passes `regions` through `publishAd`; land its
  adapter phase before P3.
- PR #7270 edits `campaign-connectors` routes; rebase P2 on it.

## Open questions, with the default taken

1. Import all accounts of a connection? **No,** only those in the client's settings.
2. May linking an imported campaign start it? **No.** Linking changes nothing on the platform.
