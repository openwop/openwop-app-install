# ADR 1304 — Campaign data that keeps itself current, warns when it breaks, and cites itself

Status: Accepted (2026-12-22, user direction: build all planned work)

Date: 2026-12-22

Program: Campaign Studio. Requirements: INT-01 (rest, stage R1), INT-02 (host part, R2),
INT-07 (R2), INT-10 (R2).

Extends: ADR 0159 and ADR 0907 (connectors and sync), ADR 0357 P2 (anomalies), ADR 0952 D4
(alert actions), ADR 1022 D8 (alerts go to the client's people).
Siblings: ADR 1305; the ADR 0957 addition (weekly summary);
the ADR 0952 addition D13 (daily jobs and spend anomalies); ADR 1342.

## Context

### Boundaries audit (`origin/main` at `f3d6e28813`, paths under `backend/typescript/src/`)

| Need | Existing seam | Gap |
|---|---|---|
| CSV import | `POST …/campaign-connectors/import` takes `mapping`, `preset`, `dryRun` (`features/campaign-connectors/routes.ts:397-412`); `ImportModal.tsx` has file, preset, preview and issues | a person cannot correct a wrong column match |
| Sync | `runMetricsSync` (`features/campaign-connectors/syncService.ts:505`), chain `campaign-sync.daily-metrics` | each workspace must schedule the chain by hand |
| Freshness | `getSyncStatus` (`syncService.ts:89`) with `lastSuccessAt` and the last attempt | nobody is told when it goes stale |
| Scheduler | `registerJob` (`host/schedulingService.ts:610`), fire gates (`host/scheduledJobFireGates.ts:39`); precedent `syncReportSchedule` (`features/campaign-ops/reports/schedule.ts:38`) | not used here |
| Alerts | `runPacingCheck` with a compare-and-swap memo (`features/campaign-intel/pacing.ts:110`), `emitToOrg` (`orgAlerts.ts:34`), `alertActions` (`alertActions.ts:26`) | pacing and caps only |
| Anomalies | `detectAnomalies` (`budgetPlanner.ts:242`) for spend, click rate, cost | shown only when the page is open; no volume metric |
| Tracking | `trackingCheck` (`features/analytics/analyticsService.ts:930`): last page view, form, purchase | read only in client setup |
| Answers | seven tools in `features/campaign-intel/agentTools.ts`; `analytics.query`; `bi.run-metric` | no date filter, no query, dates or source in the result |

## Decision

### D1 — Correct the column match (INT-01)

`ImportModal.tsx` shows each detected field with a select of the file's headers. A change
runs the same `dryRun` call with `mapping`. Saving sends the mapping the preview used. One
header cannot serve two fields. The server already accepts the mapping, so it does not change.

### D2 — The daily jobs belong to the ADR 0952 addition; this adds the switch and the skips (INT-02)

the ADR 0952 addition (limits audit bulk edits alerts) D13 registers a client's two daily jobs (metrics
sync at 06:00 local, then the pacing check) when a person saves the sync settings, with a
fire gate. This ADR makes no other job. It adds:

- a "Daily updates" switch on `SyncSettingsCard.tsx`, over one route,
  `PUT …/campaign-connectors/orgs/:orgId/monitoring {enabled}`, which arms or removes those
  two jobs. It shows the next run, the last run and the last skip reason in plain words;
- `campaign-sync.daily-metrics` accepts all four platforms in `LIVE_SYNC_PLATFORMS`
  (`syncService.ts:206`). Its parameter lists only Meta and Google today. One platform's
  failure does not stop the next;
- skips with existing reasons: `client-access-lost` when the person who armed it lost
  `workspace:write`, `client-inactive`, `feature-disabled`;
- for existing clients, a prompt. Nothing is armed silently, because the job uses a
  person's connection. A job the workspace made by hand for the same client is listed with
  an offer to remove it. The cooldown (`SYNC_COOLDOWN_MS`) already makes a double run
  harmless.

### D3 — One health check after the pacing check (INT-07)

the ADR 0952 addition D13 corrects `detectAnomalies`, alerts on spend, click rate, cost and fatigue, and
adds the alert kind to the `campaign-intel:pacing` memo key. This ADR adds the kinds it does
not have, in `runHealthCheck(tenantId, orgId, now)`, called by a new node at the end of the
existing `campaign-sync.pacing-check` chain:

| Kind | Rule |
|---|---|
| `volume-drop` | impressions or conversions added to `detectAnomalies`, same rule, with an average of at least 20 a day |
| `data-stale` | a connected platform with no success for 36 hours while it has active campaigns |
| `tracking-break` | page views or forms on at least 5 of the 7 days before and none for 24 hours, while an ad for the client had clicks |
| `outcome-ready` | a budget change's review period ended (sibling ADR D6) |

- Same memo, same compare-and-swap claim, and the same rollback when nobody was told.
  An alert repeats only after it cleared, or after 7 days.
- `data-stale` mutes that platform's anomaly alerts. Old data must not look like a collapse.
- Because a dead sync job cannot report itself, `data-stale` is also computed when the page
  is read and shown there.
- `tracking-break` reads `trackingCheck`, as ADR 1342
  asks. It is not a second detector. The text says only people who accept analytics count.
- Each alert has one action: reconnect, open tracking, or see the outcome.

### D4 — Every answer carries its evidence (INT-10)

All campaign-intel read tools return one extra block, built by one helper `withEvidence`:

```ts
evidence: {
  query: { tool: string; filters: Record<string, string> };
  from: string | null; to: string | null;       // dates actually present in the data
  requested: { from?: string; to?: string };
  sources: Array<{ platform: string; rows: number; lastSuccessAt: string | null; stale: boolean }>;
  missing: Array<{ code: 'no_data' | 'range_partly_empty' | 'platform_does_not_report'; platform?: string; metric?: string }>;
}
```

- `from` and `to` (`YYYY-MM-DD`, up to 400 days) become optional inputs on
  `budget-optimize`, `forecast`, `plan-budget` and `attribution`. `listRecords` gains an
  optional date window; callers without one are unchanged. Pacing and caps are "now" reads
  and say so.
- An empty window answers `missing: [{code:'no_data'}]`. It is not a table of zeros.
- `analytics.query` gets its `basis` from ADR 1342
  D4, and is not given a second block. `bi.run-metric` uses this helper, from
  `host/agentToolKit.ts`. The chat reads either shape.
- The chat shows it. `ToolCallCard` (`frontend/react/src/chat/AgentEventCards.tsx`) renders `evidence` as a "Where this comes from"
  disclosure under the answer: the filters, dates, sources and gaps. It comes from the tool
  result, not from the model's text, so the model cannot misstate it.
- The analyst prompts say: name the dates, name the source, and answer "I do not have data
  for that" when `missing` says so. The eval suites get a case for each.
- `openwop:campaign-intel.*` joins `SCHEMA_READ_EXEMPT_TOOLS` only if compaction can drop
  `evidence`; the block is placed first in the JSON and a test pins that it survives.

### D5 — What is not ours

An aggregator such as Funnel needs an account and a contract. LinkedIn and TikTok checks
need real ad accounts. Both stay on the outside-party list. A CSV export from an aggregator
already imports through D1.

## Evaluation matrix

| Row | Answer |
|---|---|
| Feature package | `campaign-connectors` (D1, D2) and `campaign-intel` (D3, D4), extended |
| Toggle and admin UI | existing toggles; the switch is on the sync card |
| Workflow | one node added to `campaign-sync.pacing-check`, two platforms to `daily-metrics`; version bump |
| Node pack | `feature.campaign-intel.nodes.health-check`, version bump |
| Chat and agent pack | no new tool; inputs and outputs of existing ones; prompts and evals bumped |
| Public surface | none |
| RBAC and isolation | arming needs `workspace:write` on the client; alerts go to that org only |
| Replay and fork | the health check node has role `side-effect`; a replay serves its record and notifies nobody |
| UI, i18n, a11y | select with labels, a `details` disclosure; four locales |
| RFC gate | none |

## RFC verdict

Host only. The evidence block is inside a host tool's own result. RFC 0064 permits a
tool-return with no `outcome`, and this ADR does not add one. Scheduling is RFC 0052 as built.

## Authorization, consent, erasure, replay

- No new store. The job row is covered by `eraseSubjectSchedules`: erasing the person
  who armed it stops the job, and the client page then shows monitoring as off.
- Alerts carry campaign names and totals, no contact data.
- Nothing here spends money. Cap enforcement in the chain only pauses.

## Alternatives weighed

- **A host daemon that syncs every client.** Rejected: a full scan per tenant is the load
  problem recorded as EVID-4, and it would have no person to act for.
- **A new alert store.** Rejected: the pacing memo has the needed claim.
- **Ask the model to cite its source.** Rejected: that is a promise, not evidence.

## Phases (each is one PR)

| Phase | Scope and files | Done when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D1: `ImportModal.tsx`, client, locales (INT-01) | a mis-matched column is corrected, previewed and saved with the same mapping | `importModal.test.tsx`. Save without the mapping: red |
| P2 | D3: `healthCheck.ts`, `budgetPlanner.ts`, `alertActions.ts`, node, chain step (INT-07). After the ADR 0952 addition P10 | each kind fires once, clears and can fire again; stale data mutes anomalies | `campaign-intel-goal-anomaly.test.ts`, `campaign-intel-attribution-pacing.test.ts`. Skip the memo claim: two checks alert twice, red |
| P3 | D2: monitoring route, sync card, chain platforms (INT-02). After the ADR 0952 addition P10 | one switch arms and removes both jobs; losing access skips; one platform's failure keeps the others | `workflow-chain-campaign-sync-execution.test.ts`, `campaign-sync.test.ts`, `syncSettings.test.tsx`. Remove the access check: red |
| P4 | D4 server: `agentTools.ts`, `performanceService.ts`, `agentToolKit.ts`, the bi tool, prompts, evals, tracker rows (INT-10) | every read tool returns the block; an empty window says so | `campaign-intel-agent-tools.test.ts`. Return zeros for an empty window: red |
| P5 | D4 chat disclosure in the shared tool result card (INT-10) | the dates and sources show under an answer in the one chat | `toolCallCardError.test.tsx`. Render from the message text: red |

P4 before P5. P1 is independent. P2 and P3 follow the ADR 0952 addition P10.

## Overlaps

- the ADR 0952 addition P10 edits `budgetPlanner.ts`, `pacing.ts`, `syncService.ts` and the `campaign-sync`
  pack. It owns those changes; P2 and P3 here build on them.
- `analyticsService.ts` is edited by #7277, #7285 and #7287. P2 only calls it.
- `chat/` tool cards are shared with every feature. P5 adds an optional field and no new card.
- `CampaignConnectorsPage.tsx` is edited by the ads branch `feat/cs-ads10-click-ids`.

## Open questions, with the default used

1. Stale after 36 hours: yes, one missed day plus margin.
2. Quiet days: no weekend rule at first. Volume compares with the campaign's own recent
   days; add a weekday rule only if alerts prove noisy.
