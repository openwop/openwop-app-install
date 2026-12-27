# ADR 1300 — One place to limit campaign agents, one button to stop them, and an AI budget

Status: Accepted (2026-12-22, user direction: build all planned work)

Date: 2026-12-22

Program: Campaign Studio. Requirements: AGT-05 (stage R2), AGT-13 (stage R3).

Extends: ADR 0942 (autonomy policy), ADR 0921 (client accounts), ADR 0952 (spend caps),
ADR 0482 (workflow budgets), ADR 0476 (run cost stamp), ADR 0943 (agent bindings).
Siblings: ADR 1301, the ADR 0942 addition (email policy; stop).

## Context

Limits exist, but in different places, and two kinds are missing. There is no stop for a
whole client. (Searched `stopAll`, `stop-all`, `killSwitch` and `automationStop` in
`backend/typescript/src` and `frontend/react/src`: nothing for campaigns.)

### Boundaries audit (`origin/main` at `f3d6e28813`, paths under `backend/typescript/src/`)

| Limit | Existing seam | Gap |
|---|---|---|
| What an agent may do | 20 action classes and `enforceCampaignAction` (`host/autonomyPolicy/enforce.ts:117`) | none; it is the action limit |
| What it may read | pack tool allowlist, the acting person's org scope, client binding | shown nowhere together |
| Ad spend | `campaign-intel:spend-cap` (`createCap`, `features/campaign-intel/spendCaps.ts:150`) | shown on another page |
| Stop one campaign | `campaignStopReason` (`enforce.ts:93`), read by ads, SMS, social and email (`marketingCampaignStop`, `features/email/emailService.ts:1280`); `setCampaignStatus` pauses its ads (`features/campaign-orchestration/campaignPause.ts:133`) | one campaign at a time |
| Stop a client | `status: 'paused'` is a policy floor (`host/autonomyPolicy/resolve.ts:158`) | only for runs with a policy; also blocks people's own work; live runs go on |
| Hours | none | missing |
| Run length | `configurable.runTimeoutMs`, at most the host's 10 minutes (`executor/executor.ts:218`, `:2627`); waiting for a person does not count | cannot be set per client |
| AI cost of a run | `stampRunCostOnTerminal` (`observability/costEmitter.ts:278`) | none |
| AI cost of a campaign | `campaignAiCost` (`features/campaign-orchestration/aiCost.ts:33`), read from its runs | reads every run; no client total; no limit |
| AI budget | `workflowBudgetExhausted` (`host/workflowBudgets.ts:302`), per workflow and day | not per campaign or client |
| Cancel a run | `cancelRunAndCascade` (`host/runCancel.ts:47`) | none |

## Decision

### D1 — The limits page shows the owners' values

The "Autopilot" view under `/campaign-ops` (`OperationsPage.tsx`, next to
`AutonomyPolicyPanel`) becomes one page with five parts: actions, data, spend, hours and
run length, AI budget. Each part reads and writes its owner's route. Actions stay in the
policy, ad spend in spend caps. "Data" is read only: the agent's tools and the client it is
held to, from `getClientTeam` (`features/campaign-ops/teamService.ts:97`).

Hours, run length, AI budget and the stop are new optional fields on the existing
`ClientAccount` row (`features/campaign-ops/types.ts:20`), written by `updateClient`
(compare-and-swap). No new store.

```ts
automationStop?: { at: string; by: string; reason?: string };
agentLimits?: {
  hours?: { timezone: string; days: number[]; from: string; to: string };  // 'HH:MM'
  maxRunMinutes?: number;                    // 1–10; can only lower the host's limit
};
aiBudget?: { monthlyUsd: number; hardStop: boolean };
```

`ClientAgentBinding` (`types.ts:297`) gains optional `limits` of the same shape. The
stricter of client and agent wins.

### D2 — Stop all automation for a client

`POST …/campaign-ops/clients/:orgId/automation-stop {reason?, pauseAds}`. The order matters:

1. **Set the flag first.** From then on nothing new can act, even if a later step fails.
2. `campaignStopReason` also reads the client of the campaign's org. A new reason
   `client_stopped` joins `CAMPAIGN_STOP_REASONS`, so ads, SMS, social and email sends all
   refuse, with or without a policy. A run with a client and no campaign asks the same
   question by org, through `clientStopReason(tenantId, orgId)`. An unreadable client row
   means stopped, as it does today for a campaign.
3. New runs for that client are refused at start (D4) and scheduled jobs are skipped.
4. Live runs are cancelled with `cancelRunAndCascade`, found through the run index of the
   client's campaigns and through the client stamp. Paused runs waiting on an approval are
   cancelled too. The answer lists what was cancelled and what could not be.
5. With `pauseAds`, each active campaign's ads are paused through the code
   `setCampaignStatus` uses. The dialog has this on by default and says what it does.
   Ads that could not be confirmed as paused are listed with a retry.

Who: `workspace:write` on the client, because stopping is the safe direction. **Resuming**
needs `host:members:manage`, clears the flag only, and never turns an ad on or restarts a
run. A "Stop for every client" button calls the same service per client and reports each.

People can still edit, review and approve while stopped. An approval of a send, a launch or
a budget change while stopped is refused with `client_stopped` and stays pending.

The run timeline's list of stop codes (`frontend/react/src/runs/RunTimeline.tsx`) gains the
new code; a parity test already compares the two lists.

### D3 — Hours

Outside the hours:

- an **unattended** start (schedule, trigger, stage) is skipped with a new
  `ScheduleSkipReason` `'outside-hours'` and runs at its next slot inside them;
- an external action by a run already going gets `ceiling: 'approve'`, which
  `enforceCampaignAction` accepts today. So it waits for a person. It is not lost;
- a person's own chat turn or click is not limited.

Hours use the client's timezone. A window may cross midnight. No hours means always.
A cap check or a pause always runs: stopping spend has no hours.

### D4 — One question at run start

`host/campaignRunPolicy.ts` holds a registered resolver, following
`host/campaignRefs.ts`: `campaignStartVerdict({tenantId, orgId, campaignId?, agentId?, attended})`
returns `{ refuse?: 'client_stopped' | 'outside_hours' | 'ai_budget_spent'; maxRunMs? }`.
campaign-ops registers it. Called beside `workflowBudgetExhausted` in
`host/runStarter.ts:153` and the two sites in `routes/runs.ts`, only for a run that carries
a campaign tag or a client stamp. The starter sets
`configurable.runTimeoutMs = min(given, maxRunMs)`, so RFC 0058 does the enforcing.

Child runs are not refused mid-flight, as ADR 0482 decided: that would strand the parent.
They end with the parent's own limits. The schedule daemon turns a refusal into a skip.

If the row cannot be read: an unattended start is refused and retried at the next slot; a
person's start goes on, and the stop flag is still enforced at every send and spend.

### D5 — AI cost by campaign and client, from the stamp that exists

`CampaignRunIndexRow` (`features/campaign-orchestration/types.ts:176`) gains
`costUsd?: number` and `endedAt?: string`. An
`onAnyRunTerminal` subscriber (`executor/runLifecycle.ts:220`) **sets** the value from the
stamp. It never adds, so a second fold cannot double it. That fan-out can be lost, so a read
fills any finished row that has no cost from its run. Campaign month to date is one prefix read. A client's is the sum of its
campaigns. A run with a client stamp and no campaign gets an index row under the reserved
campaign id `client:${orgId}`, which no campaign screen lists.

**Why not a ledger.** The stamp is the truth and the index is already per campaign. A
second total could disagree with it.

The page shows unpriced and running work as counts beside the sum, as `aiCost.ts` does.
Chat turns outside a tagged run are not included, and the page says so. A fork's inherited
cost is not counted twice: the stamp already excludes it.

### D6 — AI budget

- `aiBudget` on the client, and the same field on `MarketingCampaign`. Months are UTC.
- At 80% and 100%, one notice each to the client's people through `emitToOrg`
  (`features/campaign-intel/orgAlerts.ts:34`), claimed by compare-and-swap on an
  `aiBudgetAlert { month, level }` field, checked when a run's cost lands.
- At 100% with `hardStop`, a new start is refused with `ai_budget_spent` and the message
  names who can raise it. Without it, runs go on and the page shows the overspend.
- Two starts at 99% can both pass. That is accepted, as in ADR 0482, and the page says the
  limit is checked when work starts.
- Raising a budget or turning off `hardStop` needs `host:members:manage`. Lowering needs
  `workspace:write`. This is the spend-cap rule.

## Evaluation matrix

| Row | Answer |
|---|---|
| Feature package | `campaign-ops` (fields, stop, page), `campaign-orchestration` (index, cost), one host resolver |
| Toggle and admin UI | existing `campaign-ops`. The stop works even when the autonomy toggle is off |
| Workflow | none |
| Node pack | none |
| Chat and agent pack | stop is a chat tool in the sibling ADR; agents can never resume or raise a limit |
| Public surface | none |
| RBAC and isolation | exact client org row; stop with write, loosen with admin |
| Replay and fork | see below |
| UI, i18n, a11y | one page, a confirm dialog that lists effects; four locales |
| RFC gate | none |

## RFC verdict

Host only. `runTimeoutMs` is RFC 0058 (Accepted), used as defined. Cancelling uses
`run.cancelled` as built. A refused start is the existing error shape with a host reason.

## Authorization, erasure, replay

- `automationStop.by` is a person: the campaign-ops eraser and exporter gain the field, as
  they do for `createdBy`. Stop, resume and every limit change write an audit row.
- **Replay** re-derives nothing: `runCampaignStopReason` returns early on a replay and the
  replay guard refuses real effects. A replayed run keeps its recorded `configurable`.
- **Branch fork** is a new start, so D4 asks again with today's limits.
- Cost figures hold run ids and totals, no prompt text.

## Alternatives weighed

- **Use `status: 'paused'` as the stop.** Rejected: it also stops people's own requests and
  assets for that client, and hides why.
- **Loop over campaigns and pause each.** Rejected: a campaign made a minute later runs.
- **Block model calls mid-run at the limit.** Rejected: half-finished work costs the same
  and leaves partial drafts.

## Phases (each is one PR)

| Phase | Scope and files | Done when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D2 steps 1, 2, 5 and resume: `campaign-ops/types.ts`, `clientService.ts`, `routes.ts`, `enforce.ts`, `RunTimeline.tsx` | with the flag set, ads, email, SMS and social each refuse with the autonomy toggle on and off; resume turns no ad on | `campaign-pause-stops-everything.test.ts`, `adr0942-p2-autonomy-gate.test.ts`. Drop the client check: red |
| P2 | D4 and D2 steps 3, 4: `host/campaignRunPolicy.ts`, `runStarter.ts`, `routes/runs.ts`, schedule skip, cancel | a start is refused in every lane; live and waiting runs end; the answer lists failures | `workflow-budgets.test.ts`, `campaign-pause-stops-everything.test.ts`. Remove the call in one lane: red |
| P3 | D3 and run length: limits fields, hours helper, ceiling | a night job is skipped and runs next morning; an action outside hours waits for approval; clock change days hold | the existing schedule daemon test, `adr0942-p2-autonomy-gate.test.ts`. Ignore the timezone: red |
| P4 | D5: index fields, terminal subscriber, repair on read for lost and old rows (AGT-13) | campaign and client totals equal the run stamps; two folds give one amount | `campaign-ai-cost.test.ts`. Add instead of set: red |
| P5 | D6: budgets, alerts, refusal (AGT-13) | one notice per level per month under concurrency; a hard stop refuses | `workflow-budgets.test.ts`, `campaign-ai-cost.test.ts`. Skip the claim: two notices, red |
| P6 | D1: the one page, stop button, all parts | every limit is seen and changed in one place; a viewer sees it read only | `autonomyPolicyPanel.test.tsx`, the OperationsPage test. Show the raise control to a writer: red |

Order with the ADR 0942 addition (approval steps roles and stop) D14 (stop one campaign, channel or
agent): P1 here, then its P8, then P2 here, which calls its `stopCampaignWork` for each
campaign instead of cancelling and pausing by itself. There is one stop report.

P1 ships first: it is the safety part. P6 may start after P1 and grow.

## Overlaps

- `enforce.ts` is also edited by the ADR 0942 addition. Land P1 first.
- `runStarter.ts` and `routes/runs.ts` are shared by every feature. P2 adds one call.
- `campaign-ops/routes.ts` and `types.ts` are edited by the clients and approvals area.
- Spend caps by day and account come from the ADR 0952 addition P9; P6 shows them, unchanged.

## Open questions, with the default used

1. A workspace with no client accounts: campaigns there can be paused one by one, and the
   page offers "Set up your own business", which creates the house client. Default yes.
2. Pause ads inside the stop dialog: on by default.
3. Default budget for a new client: none, with a prompt. No invented number.
