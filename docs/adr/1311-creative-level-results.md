# ADR 1311 — Results per creative: one ad-level store, fatigue with a sample size, and what the winners share

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: MED-08 (R3), CRV-12 (R2), CRV-13 (R3). Extends ADR 0159 (performance records), ADR 0160
(campaign intelligence), ADR 0907 (metrics sync), ADR 0956 D6 (AdMap). Supplies ADS-05's per-ad spend and
clicks and ADS-09's fatigue verdict (copy-ads area).

## Context

Read on `origin/main` `f3d6e28813`; paths are under `backend/typescript/src/`.

- A performance record is one day of one platform, campaign and ad set
  (`features/campaign-connectors/types.ts:24`). No creative can be ranked.
- `forecastCampaigns` flags fatigue per campaign by comparing the click rate of the first and second half of
  the data (`features/campaign-intel/intelligence.ts:115`, `:158`). Four days are enough to trigger it, with
  no minimum sample and no frequency.
- Readers ask at `level: 'campaign' | 'adset'` (`host/adsAdapter.ts:1416`), and the sync always asks for
  `campaign` (`features/campaign-connectors/syncService.ts:486`).
- `publishAd` receives `mediaAssetId` (`host/adsAdapter.ts:146`), but the dispatch ledger does not keep it
  (`DispatchLedgerRow`, `:340`). It keeps `platformAdId`, `adRef` and `landingUrl`.
- AdMap says honestly that per-ad spend and clicks are `null` (`features/campaign-intel/adMap.ts`).
- **Defect found.** The natural key of a record has no ad (`performanceService.ts:39`). A CSV with one row per
  ad gives several rows the same key, and each replaces the one before it. The import then under-reports
  spend and says "deduped".

### Boundaries audit

| Need | Reused | New |
|---|---|---|
| Read ad-level metrics | the four account readers, brokered egress, cooldown, chain `campaign-sync.daily-metrics` | `level: 'ad'` |
| Which picture an ad used | `ads:dispatch` ledger | `mediaAssetId`, `mediaContentHash` on the row |
| Traits | variant concept axes through `adRef`; else `MediaMarketing` | none |
| Statistics | `normalCdf`, `benjaminiHochberg` (`host/experiments/stats.ts:95`, `:222`) | a two-proportion test beside them |
| Alerts | `emitToOrg`, `alertActions` | an alert kind, wired by ADS-09 |
| Refresh | the creative-briefs create route | a prefilled call |

## Decision

### D1 — Read and keep ad-level rows, in their own collection

`GetAccountMetricsArgs.level` gains `'ad'`. `AccountMetricsRow` gains `adId`, `adName`, `reach`,
`frequency`, each `null` when a platform does not report it.

| Platform | How | Frequency |
|---|---|---|
| Meta | insights at `level=ad` with `ad_id`, `ad_name`, `reach`, `frequency` | yes |
| Google | `FROM ad_group_ad` | null |
| TikTok | the report at ad level with `ad_id` | yes when returned |
| LinkedIn | the creative pivot | null |

Field names are checked against each platform's current documents when built. A reader that is not
sandbox-verified keeps answering `not_sandbox_verified` (`adsReaderEnabled`). Nothing is faked.

New collection `campaign-connectors:ad-perf`, key `tenant::org::platform::adId::date`, written by
deterministic key, so a re-pull replaces the same day.

**Why a new store.** `summarizePerformance` (`performanceService.ts:187`) adds every record of a campaign, and
eight readers use it. An ad-level row in the same collection would count the same spend twice. Marking rows
with a grain would make every present and future reader responsible for a filter. The package, feature,
toggle and routes stay the same.

It has no personal data. It is declared in the data catalog, deleted with its campaign
(`onCampaignDeleted`) and its org, and pruned after 400 days.

### D2 — A CSV with ads in it is read correctly

> As built in PR #7298: the row id includes the ad set, because a file without ad ids has only names, and two ad sets can
> hold ads with the same name. The rows are deleted after their declared 400 days.

`csvImport` learns `adId` and `adName` headers. When a file has an ad column, rows are **summed** to ad-set
grain for the performance collection and stored as they are in `ad-perf`. This fixes the defect above and is
how results per creative work **without any connected platform**. The preview states how many ads were found.
A row with an ad name and no id gets `name:<normalised name>` and is labelled "matched by name".

### D3 — Join an ad to its picture

The ledger row gains `mediaAssetId` and `mediaContentHash` (first dispatch wins, like `landingUrl`). Neither
is in the idempotency key beyond what is there. Tombstoned rows keep both. For an ad not launched here, a
person picks the picture once: `PUT …/campaign-intel/orgs/:orgId/ads/:platform/:adId/asset`, stored in
`campaign-connectors:ad-link`. An ad with neither stays "not linked" and is counted on screen, never guessed.
`ad-link` is a second small collection because a human answer must survive a re-pull of metric rows.

### D4 — Results by asset (MED-08)

`GET …/campaign-intel/orgs/:orgId/creative-results?assetId=&campaignId=&platform=&from=&to=` returns, per
asset and platform: ads, campaigns, spend, impressions, clicks, click rate, conversions and cost per
conversion. Conversions stay `null` where not reported. Currencies are never added together. Crops and edits
of a picture (`lineage.derivedFrom`) can be shown together or apart.

The library's detail view shows this panel when `campaign-intel` is on. For pages it lists where the picture
is used with that page's visits, titled "Pages that use this picture". It does not call them results of the
picture.

### D5 — Fatigue per creative (CRV-12)

`creativeFatigue(rows, asOf)` is pure, per asset × platform × campaign:

- **baseline:** the first 7 days with delivery; **recent:** the last 7; they may not overlap;
- **minimum sample:** 1,000 impressions and 20 clicks in the baseline, 1,000 impressions in the recent window;
  else `not_enough_data` with what is missing;
- **`fatigued`:** click rate down ≥ 20% and one-sided p < 0.05; or down ≥ 10% at the same p with
  frequency ≥ 3;
- **`watch`:** down ≥ 10% without that support; else **`healthy`**.

The response always holds both rates, both sample sizes and the frequency or "not reported". The campaign
flag in `forecastCampaigns` stays, but becomes "any creative is fatigued" when ad rows exist. The old
calculation is labelled "campaign-level estimate" and gains the same minimum sample.

**One-click refresh brief.** "Write a refresh brief" posts to the existing creative-briefs create route with
the old brief's content (found through the asset's used-by rows), `refreshOf: {assetId, platform, asOf}`, the
measured drop, and the instruction to keep the concept and change hook and visual. The new brief is a
**draft**. Nothing is generated or spent. The same `refreshOf` returns the same draft.

### D6 — What the winners share (CRV-13)

`GET …/orgs/:orgId/winner-traits?platform=&metric=ctr|cvr` compares ads on **one platform at a time**.

- Traits: angle, hook, visual, format and persona from the variant concept; else the asset's angle, shot
  role, background and use case; plus orientation and AI-made or not. No model labels a trait here.
- An ad counts after 1,000 impressions (100 clicks for `cvr`). A trait value needs 5 ads with it and 5
  without; below that it is listed as "too few to say" with its count.
- For each value: number of ads, impressions, pooled rate, rate of the rest, difference with a 95% interval,
  and a p-value corrected across all traits tested (Benjamini-Hochberg, q 0.1).
- Because impressions inside an ad are not independent, the interval comes from resampling **ads**, with a
  seeded generator (`seededRandom`), so the same data gives the same answer.
- Words: `supported`, `hint`, `too_few`. Under 12 ads in total nothing is above `hint`. The page states
  that this is a pattern in past ads, not proof of cause, and links to "Test it" (an experiment).

The Creative Director's context may include `supported` and `hint` traits with their counts. No budget or
publishing action reads this report.

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature package | `campaign-connectors` (rows, import, links), `campaign-intel` (reports), `host/adsAdapter.ts` |
| 2 | Toggle | The two existing ones. None new |
| 3 | Workflow surface | `ctx.features['campaign-intel'].creativeResults`, read only, org required |
| 4 | Node pack | `feature.campaign-connectors.nodes.sync` also pulls ads (minor bump) |
| 5 | Chat / envelopes | One read tool in `campaign-intel/agentTools.ts`, sharing the route's predicate, empty without an acting user |
| 6 | Agent pack | That tool joins the campaign-intel agent's allowlist |
| 7 | Public surface | None |
| 8 | RBAC | Read `workspace:read`, link an ad `workspace:write`, on the org; cross-org is a uniform 404; ADR 1211 asset filter applies to names and thumbnails |
| 9 | Replay / fork | Sync is a side-effect node; reports are pure over stored rows and take `asOf` |
| 10 | Frontend | A Creatives section on Campaign Intelligence, a panel in the library, a "What the best ads share" card on the brief; 4 locales |

## RFC verdict

**Host extension, no RFC.** `/host/openwop-app/*` routes and `ctx.features` only.

## Authorization, tenancy, consent, erasure, replay

Rows are aggregates with no visitor data. `ad-link` holds who linked it; the connectors eraser tombstones
that id, as it does for connector settings. A sync reads only ad accounts of the org's own dispatches or
settings (ADR 1022 D1). Reading metrics spends nothing.

## Alternatives

- **Split a campaign's spend across its ads.** Refused: an invented number (ADR 0956 D6 refused it too).
- **Let a model tag winning traits.** Refused for v1: it would mix a guess into a statistic.
- **One pool across platforms.** Refused: click rates differ by placement more than by creative.

## Phases (one PR each)

| P | Scope | Acceptance | Tests to extend | Sabotage |
|---|---|---|---|---|
| P1 | D2, D1 store, ledger fields in D3 | A file with 3 ads in one ad set keeps all spend; campaign totals equal the sum of ad rows; a dispatch records its picture | `campaign-connectors.test.ts`, `ads-adapter-meta.test.ts`, `campaign-connectors-platform-parity.test.ts` | Remove the ad-set sum: spend is short |
| P2 | D1 readers and sync | Paging and host pinning hold for `ad`; an unverified platform makes no call; LinkedIn frequency is `null` | `ads-adapter-metrics-budget.test.ts`, `campaign-connectors.test.ts` | Return 0 for frequency: the null case reddens |
| P3 | D3 link route, D4 report, library panel; AdMap uses ad rows | One asset in two campaigns shows both; another org's asset is a 404; mixed currency is not summed | `campaign-intel.test.ts`, `adr0956-reconciliation-admap.test.ts` | Drop the org filter |
| P4 | D5 and the refresh brief | Below the sample it says so; pressing twice gives one draft; no provider call is made | `campaign-intel.test.ts`, `creative-briefs-route.test.ts` | Remove the minimum: the small-sample case reads `fatigued` |
| P5 | D6 and the brief card | 4 ads give `too_few`; shuffled labels give no `supported` trait at the seeded fixture; same input, same interval | `campaign-intel.test.ts` | Resample impressions, not ads: the shuffled fixture finds a false winner |

P1 → P2, P3 → P4, P5. P1, P3, P4 and P5 work from CSV alone. P2 against live accounts waits for each
platform's verification, which is an outside step; no other phase waits for it.

## Dependencies and overlaps

- **copy-ads:** ADS-05 fills AdMap from P3. ADS-09 calls `creativeFatigue` and owns the alert and its schedule.
- **core:** the campaign plan ADR reads the fatigue verdict; it must keep `not_enough_data` distinct from no.
- **analytics:** open PR #7285 edits `campaign-intel/resultsSections.ts`; P3 lands after it.
- **experiments:** winners of a controlled test stay in ADR 0950; D6 never promotes anything.

## Open questions (defaults chosen)

1. Thresholds in D5 and D6: **the constants above,** with a rule-set version in every response.
2. Keep ad rows longer than 400 days? **No.** Campaign totals are kept as today.

## Found while building the import mapping (2026-12-22, PR #7313)

A results file with no spend, impressions or clicks column saves **0** for that figure, because the stored record has no
"not reported" value for those three. That breaks the rule that an unknown figure is never shown as zero. It needs an optional
field on the record and every reader checked, so it is **its own phase after #7298 and #7313**, before any later phase here.
Rows already stored as 0 cannot be told apart; they stay, and the import says so.
