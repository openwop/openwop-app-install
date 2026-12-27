# ADR 1305 — Budget plans with limits, saved forecasts, and what actually happened

Status: Accepted (2026-12-22, user direction: build all planned work)

Date: 2026-12-22

Program: Campaign Studio. Requirements: INT-03, INT-04 (rest), INT-05 (rest), INT-06,
INT-08, INT-09 (rest), INT-13 (stage R2); INT-12 (stage R3).

Extends: ADR 0357 (goal planner), ADR 0160 (optimizer, forecast), ADR 0952 D3
(reallocation plans), ADR 0956 (attribution). Depends on: ADR-1296 (deal credit) for P5.
Siblings: ADR 1304, ADR 1300.

## Context

`features/campaign-intel` already owns all budget maths. This ADR adds what it lacks,
and no second planner, forecast or recommendation engine.

### Boundaries audit (`origin/main` at `f3d6e28813`, paths under `backend/typescript/src/`)

| Need | Existing seam | Gap |
|---|---|---|
| Budget plan | `planBudget` (`features/campaign-intel/budgetPlanner.ts:113`): verdict, 1/CPA split, range, weekly pacing | no limits per platform, no falling returns, conversions is the only goal, the plan is lost on reload |
| What-if | `scenarioShift` (`budgetPlanner.ts:212`), `WhatIfPanel.tsx` (four single shifts) | one figure per shift, no range, no limits, no chat tool |
| Forecast | `forecastCampaigns` (`intelligence.ts:115`): straight line and ad fatigue | no range, no assumptions, nothing saved |
| Recommendation | `optimizeBudget` (`intelligence.ts:41`): one platform pair | no advice per campaign |
| Apply | `proposeReallocation` / `applyReallocation` (`reallocation.ts:218`, `:429`), caps re-checked by `capBlocksIncrease` (`spendCaps.ts:581`) | `OpResult` (`reallocation.ts:92`) has no platform request id; no later result |
| History | `listRecords` (`features/campaign-connectors/performanceService.ts:45`) | none |
| Goal | `CampaignGoal` on `MarketingCampaign` (`features/campaign-orchestration/types.ts:120`) | the planner does not read it |
| Pipeline | stage history (`features/crm/entities/deals.ts:175`), pipeline report (`features/crm/reportService.ts:127`), `readCampaignRevenue` (ADR-1296, branch `feat/cs-crm13-com13-revenue-credit`, not on main) | not joined to spend |

Already done: the range and weighted confidence (INT-04), the side-by-side panel (INT-05).

## Decision

### D1 — Limits are inputs to the one planner

`BudgetGoal` gains:

```ts
limits?: Array<{ platform: string; minMinor?: number; maxMinor?: number }>;
```

- Minimums are filled first. The rest is split by the existing 1/CPA weights. A platform
  that reaches its maximum is fixed there and the remainder is split again.
- The result still sums exactly. Money the maximums leave over is returned as
  `unallocatedMinor`. It is never pushed past a limit.
- Minimums above the total, a minimum above its maximum, or a limit for a platform with no
  history is a typed 400 (`budget_limits_invalid`, with the platform).
- A spend cap (ADR 0952) is shown beside the plan as a maximum it may not exceed. The
  planner reads caps. It never writes one.

### D2 — Falling returns are measured, or said to be unmeasured

For each platform the planner groups full weeks by spend into a lower and an upper half.
With at least 8 full weeks, and an upper-half median spend at least 1.3 times the lower,
the cost of the extra conversions is
`(spendUpper - spendLower) / (conversionsUpper - conversionsLower)`.

- Above the highest weekly spend on record, conversions use that marginal cost, never a
  cheaper one than the average.
- With less history the plan says `returns: 'not_measured'` for that platform and keeps
  today's average. It does not guess a curve.
- A split that goes over 1.5 times the highest recorded weekly spend is marked
  `beyondHistory: true` and lowers the platform's confidence by one level.

### D3 — One store for predictions: `campaign-intel:prediction`

```ts
interface Prediction {
  key: string;                       // `${tenantId}::${orgId}::${predictionId}`
  predictionId: string; tenantId: string; orgId: string;
  campaignId?: string;
  kind: 'budget-plan' | 'forecast';
  inputs: BudgetGoal | { horizonDays: number };
  result: BudgetPlan | CampaignForecast[];
  assumptions: Array<{ code: AssumptionCode; params?: Record<string, number | string> }>;
  historyFrom: string; historyTo: string;   // dates of the records used
  windowStart: string; windowEnd: string;   // the period it predicts
  createdBy: string; createdAt: string;
}
```

Rows are immutable. "Save to campaign" writes one, and at most one `budget-plan` per
campaign is current: `MarketingCampaign.budgetPlanId` names it, written through
`mutateCampaign`. Saving also offers to set `goal.mediaBudget`. The person confirms this,
because that field drives the pacing alerts.

**Why no existing store can hold it.** `campaign-intel:realloc-plan` is an executable row:
it has platform ops, an approval, a 7-day life and a 200-row trim that would delete the
forecasts accuracy needs. `campaign-ops:report` is a client-facing snapshot with a publish
gate. The campaign row is versioned on every edit, so results there would be copied into
each version. The package, toggle, routes and access rule are the existing ones.

`declareCollection`: owner `campaign-intel`, tenant key `id-prefix`, pii `createdBy`,
erasure `eraser` (added to `features/campaign-intel/erasure.ts`), retention 400 days,
reference `campaignId` with `onDelete: 'cascade'` through `onCampaignDeleted`.

### D4 — A forecast has a range, its assumptions and, later, its accuracy

- The range is the 10th to 90th percentile of the campaign's own rolling 7-day averages
  (spend and conversions), times the horizon. With under 14 days there is no range and the
  code is `too_little_history`.
- Assumptions are a closed list of codes the UI translates: `recent_average`,
  `no_seasonality`, `budget_unchanged`, `platform_reported_conversions`,
  `too_little_history`, `fatigue_detected`.
- Accuracy is **computed on read** once `windowEnd` has passed: actual figures come from
  `listRecords` for the same platforms and dates, with `inRange` and the percentage
  difference. It is not stored, so a late sync corrects it. Missing days give
  `actual: null` and `reason: 'days_missing'`, never a low score.
- The page shows "The last N forecasts: M were inside the range" only from 3 finished ones.

### D5 — Advice per campaign, by rule, with evidence

`recommendCampaigns(records, context)` in `intelligence.ts` is pure and returns at most
one item per campaign:

| Advice | Rule (all need 14 days and 1,000 impressions) | What it opens |
|---|---|---|
| `scale` | CPA at least 20% below the target or the median, no fatigue, no cap near | a reallocation proposal |
| `reduce` | CPA at least 30% above it, conversions above 0 | a reallocation proposal |
| `pause` | spend at least 3 times the target CPA and no conversions | the staged pause (`alertActions.ts`) |
| `refresh` | `creativeFatigue.detected` | the Create step |
| `retarget` | landing visits above 200 and a lead rate under half the client's median | the audience section |
| `reallocate` | today's platform-pair result | a reallocation proposal |

Each item has `evidence: [{ metric, value, compareTo, from, to, source }]`, `confidence`
from days of history (the planner's thresholds) and `reasonCode`. A campaign below that
volume returns `not_enough_data`. No model writes a figure or picks the advice.

### D6 — A change is linked to what followed

`ReallocationPlan` gains optional fields. Old rows read as "not recorded".

```ts
expected?: { cpaMinor: number | null; conversionsPerWeek: number | null; basis: 'planner' | 'advice'; reviewAfterDays: 14 };
// OpResult
platformRequestId?: string;
```

- `expected` is written at propose time and joins `planHash`, so the approver approves the
  promise as well as the change.
- The ads adapter returns the platform's request id where it sends one, beside the
  `changeId` the ADR 0952 addition D10 records. A missing id reads "The platform sent no id".
- the ADR 0952 addition D11 turns plan `ops` into a union. `expected` is set only for `budget` ops.
- After `reviewAfterDays` the plan's read adds `outcome`: the 14 days before and after for
  the changed campaigns, from `listRecords`. The label is "What happened after", with the
  note `not_a_test`. It never claims the change caused the result. A lift test is an
  experiment (`host/experiments`), not this.
- The scheduled check in ADR 1304 sends one notice when
  an outcome is ready.

### D7 — Long B2B cycles

`readSalesCycle(tenantId, orgId, viewerSubject)` in campaign-intel projects, on read:

- **Lag**: median and 80th percentile days from first campaign touch to lead, to each
  pipeline stage and to won. It uses the CRM's recorded stage moves and ADR-1296's credit
  rule. Under 10 finished deals it says `not_enough_deals`.
- **Early signs**: for a campaign younger than the median lag, leads and first-stage moves
  against what past campaigns had at the same age.
- **Goal kinds**: `BudgetGoal.metric?: 'conversions' | 'leads' | 'qualified_leads' | 'opportunities'`.
  The last three multiply platform results by the client's own measured rate, with a range
  from that rate's sample size. No rate means `rate_not_measured` and no verdict.

Deals are read as the viewer (ADR 0272 territory rules), as ADR-1296 D5 does.

### D8 — Where it shows

`/campaign-intelligence` keeps the planner, what-if, plans and advice. The Plan step on the
campaign page shows the saved plan and calls `planBudget` through the existing route. The
Measure step gets registered sections (`host/campaignResults.ts:58`): `advice`, `salesCycle`.
Chat gets `openwop:campaign-intel.compare-splits` (read) in `agentTools.ts`, on the shared
`readGate`. An existing tool cannot hold it: `plan-budget` returns one split. `plan-budget`
and `forecast` gain the new inputs and outputs. Each has a row in the LLM exchange tracker.

## Evaluation matrix

| Row | Answer |
|---|---|
| Feature package | `features/campaign-intel`, extended |
| Toggle and admin UI | existing `campaign-intel`; no new toggle |
| Workflow | none new; `campaign-intel.reallocate` chain unchanged |
| Node pack | `feature.campaign-intel.nodes`: `plan-budget` and `forecast` inputs, version bump |
| Chat and agent pack | one read tool, two widened; `campaign-intel.agents` allowlist and prompt, version bump |
| Public surface | none |
| RBAC and isolation | `workspace:read` to read, `workspace:write` to save; exact client org row |
| Replay and fork | tools and nodes are reads; a recorded node output is served on replay; `now` comes from the caller |
| UI, i18n, a11y | existing page panels; four locales; ranges are text as well as marks |
| RFC gate | none |

## RFC verdict

Host only. Every route is under `/host/openwop-app/campaign-intel/*`. No run event,
capability or contract changes.

## Authorization, consent, erasure, export, replay

- Saving a plan needs `workspace:write` on the client. A plan moves no money. Only an
  approved reallocation does, through the existing two-person gate and caps.
- Predictions hold totals, not people. `createdBy` is erased and exported with the
  package's existing eraser and exporter. Sales-cycle figures are medians over at least 10
  deals and name no contact.
- Mixed currencies: a plan or forecast across two currencies is refused with
  `currency_mixed`. There is no conversion.

## Alternatives weighed

- **Fit a power curve per platform.** Rejected: 8 to 20 noisy weeks give no stable fit.
- **Let the model give advice.** Rejected: the numbers must be reproducible and tested.
- **Store actuals beside each forecast.** Rejected: platforms restate past days.
- **A planner on the Plan step.** Rejected: it would be a second forecast.

## Phases (each is one PR)

| Phase | Scope and files | Done when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D1, D2: `budgetPlanner.ts`, `routes.ts`, `agentTools.ts`, `CampaignIntelPage.tsx`, node inputs (INT-03) | limits hold, sums are exact, unspent money is shown, unmeasured returns say so | `campaign-intel-goal-anomaly.test.ts`, `goalPlanScope.test.tsx`. Drop the maximum clamp: red |
| P2 | D3, D4: store, save and list routes, forecast range, accuracy, erasure, export, catalog (INT-03, INT-06) | a saved plan survives reload; a finished forecast shows range and actual; a missing day is not a low score | `campaign-intel.test.ts`, `campaign-erase-actors.test.ts`. Treat a missing day as 0: red |
| P3 | D5 and the what-if ranges and limits, `compare-splits` tool (INT-05, INT-08) | each rule has a case on both sides of its limit; two splits compare with ranges | `campaign-intel.test.ts`, `campaign-intel-agent-tools.test.ts`, `whatIfPanel.test.tsx`. Remove the volume rule: red |
| P4 | D6: `reallocation.ts`, `host/adsAdapter.ts` request ids, `ReallocationPlansPanel.tsx` (INT-09, INT-12) | an applied plan shows ids and, after 14 days, before and after; editing `expected` after approval refuses the apply | `campaign-intel-reallocation.test.ts`, `reallocationPlans.test.tsx`. Leave `expected` out of the hash: red |
| P5 | D7: `salesCycle.ts`, goal kinds, results sections (INT-04, INT-13). After ADR-1296 merges | lag from recorded moves; under 10 deals it says so; a scoped rep sees only their deals | `adr0956-attribution-models.test.ts`, `campaign-intel-goal-anomaly.test.ts`, `measurementSections.test.tsx`. Read deals without the viewer: red |

P1 to P4 are independent of other areas.

## Overlaps

- `campaign-intel/routes.ts`, `resultsSections.ts` and its four locale files are also edited
  by #7285 (ADR-1294) and the ADR-1296 branch. Rebase on both.
- `reallocation.ts` and `host/adsAdapter.ts` are edited by the ADR 0952 addition P8 and P12. Do P4 after P12.
- `CampaignDetailPage.tsx` is being restyled by #7284. P2 adds one panel.

## Open questions, with the default used

1. Predictions kept 400 days; review 14 days after a change, for every platform.
2. Proving writes in a platform test account needs a real account: outside-party list.
