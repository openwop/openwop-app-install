# ADR 1342 — Tracking proof, internal traffic, and freshness on every figure (Campaign Studio ANL-06, ANL-16, ANL-17)

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: ANL-06 (R1), ANL-16 (R1), ANL-17 (R1). Owner: `features/analytics`.
Page: Tracking (`Tracking.dc.html`, direction only). It is a view that composes parts that
already exist. It adds no second event list, link builder or conversion queue.

## Context

Measured on `origin/main` at `f3d6e28813`.

| Need | What exists (reused) | Missing |
|---|---|---|
| Prove signals arrive | `trackingCheck` / `foldTrackingCheck` (`features/analytics/analyticsService.ts:930`, `:916`), route `…/tracking-check` (`features/analytics/routes.ts:509`), `TrackingCheck.tsx` | Ad events; a "waiting for it now" test |
| Ad conversions delivered | `conversionHealth` (`features/campaign-connectors/conversionDelivery.ts:100`), route `…/orgs/:orgId/conversions/health` (`features/campaign-connectors/routes.ts:215`) | Not shown on the tracking check |
| Event list | ADR 1282, `features/analytics/eventDefinitions.ts` | Nothing; linked |
| Link builder | `campaign-intel/tagged-links/TaggedLinksPanel.tsx` (ANL-05) | Nothing; linked |
| Bots left out and counted | `isAutomatedTraffic` (`botTraffic.ts:23`), `countExcludedAutomated` (`excludedTraffic.ts:66`) | Own-team traffic |
| Visitor address | `clientIp` (`host/clientIp.ts:107`), private `addCidr` over `BlockList` (`:44`) | A caller-supplied range list |
| Per-client analytics settings | `analytics:event-definition-settings`, one row per org, CAS and audited (`eventDefinitions.ts:146`), cached for intake by `checkView` (`:321`) | Internal-traffic fields |
| Freshness | `computedAt` on attribution (`campaign-intel/attribution.ts:155`, `:393`), `rebuiltAt` on funnel stats, `lineage` on client reports, `retainedSince` on the tracking check, `analyticsEventsRetainedSince` (`analyticsService.ts:885`) | The Analytics summary, trend, page breakdown, pages list and heat reads carry none |

The gap note says attribution turns unreported revenue into 0. That is stale: revenue and
platform conversions are `null` when no row reports them (`attribution.ts:267`, `:269`).

## Decision

### D1 — four signals, each proved by its own owner

The tracking check keeps `pageview`, `form` and `purchase` and gains `ad_click`: a page view
that carries an ad click id (`AnalyticsEvent.clickIds`) or a paid medium. `foldTrackingCheck`
counts it from rows it already reads.

"Ad platforms received it" is a different fact and stays with its owner. The page calls the
existing health route and shows one line per platform: configured, live, delivered, pending,
last error. Analytics does not import `campaign-connectors`; the page composes two reads.
When the connectors feature is off, the line says "not connected", never "failing".

### D2 — a guided test that waits for the real thing

`GET …/tracking-check?since=<ISO>` adds `sinceCount` per signal (events at or after `since`).
"Run a check" records the time, opens the client's site in a new tab, and polls every 3 s for
up to 3 minutes. Each line moves from waiting to arrived, or to "nothing arrived" with the
likely cause: consent not given, wrong site id, or visit left out as internal (D3).

The test sends nothing. The person makes a real page view, submits a real form and, if they
choose, pays for a real or demo order. No test conversion goes to an ad platform. `since` must
be within the last hour (typed 400 otherwise), so the route is not a second reporting read.

### D3 — internal traffic: two rules, counted, never stored

1. **Address ranges.** The per-org settings row gains `internal: { ranges: string[] }`: at
   most 20 IPv4 or IPv6 CIDR ranges, none wider than /16 (IPv4) or /32 (IPv6). A range is the
   client's own network, entered by a member. At intake the visitor's address is compared in
   memory with `clientIp(req)` and discarded, exactly as `visitorHashFor` does.
2. **This browser is ours.** The settings screen gives a link to the client's site with
   `?owp_team=1` (`=0` undoes it). The visitor runtime stores a flag in that browser and sends
   `internal: true`. Anyone can set it; the only effect is to leave out their own visits.

`host/clientIp.ts` exports `cidrMatcher(ranges)` over its existing `addCidr`, so the app keeps
one address parser. The check runs after consent, like the bot check, and applies to the
collect, heat and friction lanes and to the replay chunk lane (its uniform refusal). Only the
collect lane counts, so one visit is counted once.

`analytics:excluded-daily` gains `internal: integer` beside `automated`, default 0 on old rows.
The Analytics page says "N automated and M team visits left out". Old figures are not
recomputed: the notice names the day the rule started.

A failed settings read does not block the visit; it is recorded as before and logged. Losing
real visitors is worse than counting a colleague.

### D4 — one basis on every figure

A shared shape, `FigureBasis`, in `features/analytics/figureBasis.ts`:

```
{ computedAt: string; dataThrough: string | null; retainedSince: string | null;
  excluded?: { automated: number; internal: number }; state: 'ok' | 'no_data' | 'partial' }
```

- `dataThrough` is the newest event the read used. `partial` means the window starts before
  `retainedSince`. `no_data` means nothing was ever recorded for that signal.
- Added to: summary (`routes.ts:288`), trend (`:584`), page breakdown (`:345`), heat pages and
  heat map (`:366`, `:373`). Additive; no existing field changes.
- Frontend: one `FigureBasisNote` component under each block. A metric whose state is
  `no_data` shows "Not recorded yet", not 0. A measured 0 still shows 0.
- `campaign-connectors` KPI figures already carry sync status (`routes.ts:455`). The page uses
  it: a spend figure older than 36 hours is marked stale.

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature package | Extends `features/analytics`. No new package, store or route family |
| 2 | Toggle | Rides `analytics`. None added |
| 3 | Workflow surface | `ctx.features.analytics` summary gains `basis`, so a run can refuse stale data |
| 4 | Node pack | `feature.analytics.nodes` `query` output gains `basis` (additive minor) |
| 5 | AI chat | `openwop:analytics.query` returns `basis`; the prompt says to name the data date |
| 6 | Agent pack | `vendor.openwop-app.analytics.agents` prompt and version only |
| 7 | Public surface | Same lanes and same responses. `/collect` adds the reason `internal` beside `automated` |
| 8 | RBAC | Reads `workspace:read`; ranges `workspace:write`. Wrong org is a uniform 404 |
| 9 | Replay / fork | Node reads are recorded outputs; no clock reaches a decision |
| 10 | Frontend | Tracking page composes check, delivery, event list, link builder, exclusions |

## RFC verdict

None. Host-extension routes and host storage only.

## Tenancy, consent, erasure

- Ranges are organisation settings, not visitor data. They are declared `tenant-only`, removed
  with the org, and never written to a log. The audit entry records the count, not the values.
- No address, user agent or flag is stored on an event. Excluded rows stay counts with
  `additionalProperties: false`.
- Consent runs first: a visitor who refused leaves no trace, not even in the excluded count.

## Alternatives weighed

- **Store the address and filter on read.** Rejected: it would put raw addresses at rest.
- **Exclude signed-in members by session cookie.** Works only on the app's own domain; client
  sites are on other hosts. The browser flag works everywhere.
- **Send a synthetic test event.** It proves the endpoint, not the site. Rejected.
- **A new settings store.** Not needed; the existing row has the same key, writer and audit.

## Phases (each one PR)

| Phase | Scope | Files | Accept when | Tests extended | Sabotage |
|---|---|---|---|---|---|
| P1 | D3 | `eventDefinitions.ts`, `excludedTraffic.ts`, `host/clientIp.ts`, `routes.ts`, `site/visitorBeacon.ts`, `site-runtime/main.ts`, settings card | A visit from a listed range is not recorded on any lane and adds one to `internal`; the row holds no address | backend `analytics-route`, `adr0951-p1-heatmaps`; frontend `automatedExcluded`, `visitorSignal` | Skip the check on the heat lane: the heat case goes red |
| P2 | D1, D2 | `analyticsService.ts`, `routes.ts`, `TrackingCheck.tsx` | A click-id view turns `ad_click` on; polling stops at 3 minutes; an internal visit explains itself | backend `analytics-tracking-check`; frontend `trackingCheck` | Drop the `since` filter: an old event passes the test, red |
| P3 | D4 | `figureBasis.ts`, `routes.ts`, `surface.ts`, `agentTools.ts`, both packs, `AnalyticsPage.tsx`, `PageBreakdownPanel.tsx`, `HeatmapPanel.tsx` | Each read carries a basis; `no_data` never renders 0 | backend `analytics-route`; frontend `analyticsRound2`, `eventsReadHonesty` | Return `ok` for an empty org: the "Not recorded yet" case goes red |

P1 must land before P2, because P2 explains internal visits. P3 is independent.

## Dependencies and overlaps

- PR #7277 and #7287 edit `routes.ts`, `HeatmapPanel.tsx` and the friction lane. Start after both.
- `adr-copy-ads` ADS-10 and ADS-11 own the browser and server senders. This ADR only shows
  their health. A new sender appears here because it is in `CONVERSION_PLATFORMS`.
- INT-07 (alerts on tracking breaks) should read `trackingCheck`, not a second detector.

## Open questions (default chosen)

1. Should team visits be shown separately rather than left out? Default: left out and counted.
2. Is 36 hours the right staleness bound for ad spend? Default: yes, the sync is daily.
