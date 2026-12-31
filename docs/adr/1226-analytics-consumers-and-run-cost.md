# ADR 1226 — Analytics consumers and run cost: which dashboards read the warehouse, daily rollups, and a run cost that reconciles and never double-counts a fork

Status: Accepted (P1 implemented 2026-12-05; P2 implemented 2026-12-23; P5a, the keyset run read P5 needs, 2026-12-23; P5b, the reconcile and the `run-cost` check, 2026-12-24; P6, the history backfill, 2026-12-25; P3, the rollups, 2026-12-25; P4a, the switch and the backend readers, 2026-12-29; P4b, the "as of" line, and P7 not started)

Date: 2026-12-03

Plan tasks: ANA-5, ANA-9, ANA-6 (Data A+ plan, Wave 3 / WS14). ANA-2a and ANA-2b (the other three
outbox streams and their reconciler) are planned in ADR 1186; ANA-7 (subject erasure and file
retention in the warehouse) is planned in ADR 1186 D7 and ADR 1192 D8. They are referenced, not
redecided.

Host-only: no wire change, no RFC.

## Context

ADR 1186 gave analytics one event schema and an outbox. ADR 1192 exports the outbox to Parquet
files, partitioned tenant first, and reads them with an embedded DuckDB. One route reads the
warehouse today (`…/warehouse/event-counts`). No dashboard does, there are no rollups, and run cost
has never been checked against anything.

Measured on the `docs/data-aplus-adr-breakdown` worktree:

**What the dashboards read today**

| Reader | Reads | Where | Shape |
|---|---|---|---|
| BI metrics (`runMetric`) | **Entity rows**: CRM deals and companies, commerce products, CMS pages, service-desk tickets, and user-defined types. Every row of the type is loaded and aggregated in memory. | `features/bi/biService.ts:433-572`; `features/bi/metricTypes.ts:31` | Current business state. The kernel caps a type at 10,000 rows (`features/entities/entitiesService.ts:50`). |
| Workflow fleet stats | The tenant's most recent 2,000 run rows, grouped in memory: counts, success rate, p50/p95, cost total, cost per day. Cached 30 s per tenant. | `host/workflowFleetStats.ts:18, 90-116` | Events about runs, read from the run table. |
| Web analytics (`summarize`, `trendForDays`, `listEvents`) | The tenant's whole slice of `analytics:event` from the feature store, filtered in memory per request. | `features/analytics/analyticsService.ts:287-298, 392-410, 534-542` | Events. Bounded only by the retention purger. |
| `warehouse/event-counts` | Parquet files through the engine | `host/analytics/analyticsQuery.ts:178` | The only warehouse reader. |

**What the warehouse holds today.** Only run lifecycle events (ADR 1186 D3a), and each row's
`properties` are `{runId, sequence, eventId, nodeId}` (`storage/analyticsOutbox.ts:203`). No workflow
id, no cost, no outcome detail beyond the event type. Cost events (`provider.usage`) are
deliberately not exported (ADR 1186 D3a). A field the source marks PII is never copied (ADR 1186
D1), and the behavioral stream declares `path`, `referrer`, `visitorHash`, `sessionKey` and `props`
as PII (`analyticsService.ts:92`).

**Run cost today**

- Cost **is** persisted per run, and was before the plan: `stampRunCostOnTerminal` folds the run's
  `provider.usage` events and writes `costUsd`, `costTokens` and `costByNode` into `runs.metadata`
  in one atomic merge that never overwrites (`observability/costEmitter.ts:205-271`, ADR 0476 and
  ADR 0482). The three keys are reserved, so a client cannot supply them
  (`host/runDispatch.ts:110`).
- `costEstimateUsd` on each `provider.usage` event is an **estimate** from a static rate table
  (`providers/usageEmitter.ts:41`), not a billed amount.
- The fold reads at most 5,000 events (`costEmitter.ts:226`). A longer run is under-stamped and
  nothing reports it.
- **A fork double-counts.** `:fork` copies the source's prefix into the new run's log as-is,
  every event type, `provider.usage` included (`routes/runs.ts:2240-2275`). A `replay` fork also
  re-emits the source's `provider.usage` payload verbatim for each served call
  (`aiProviders/aiProvidersHost.ts:903-909, 1140-1153`). The fork row drops the source's stamp so
  that "a fork's cost is its OWN" (`routes/runs.ts:2146-2148`), and then the terminal fold sums
  every `provider.usage` event in the fork's log, including the copies. So the fork's `costUsd`
  contains spend the source run already reported, and so do the fleet totals and the per-workflow
  daily budget counter that consume it (`host/workflowBudgets.ts`). The fork row does record where
  the copy ended: `parentSeq` (`routes/runs.ts:2141`).
- Nothing compares a stamp with the events it came from after the fact.

**Two statements about the plan that the code and ADR 1186 contradict**

- ANA-2 said all four streams write the outbox "in the same transaction". ADR 1186 D3: only run
  events do. The three feature-store streams have no transaction to join and are at-least-once on
  retry, at-most-once on a crash, until the ANA-2b reconciler lands.
- ANA-5 said "remove the 10,000-row in-memory cap". `MAX_SERIES_BUCKETS = 10_000`
  (`biService.ts:406`) is not a row cap. It refuses a zero-filled series longer than 10,000 buckets
  (about 27 years of days). The row slice was already removed by ADR 1052; the 10,000 that remains
  is the kernel's cap on rows per entity type.

**The engine in the gate.** The brief for this ADR says the gate requires the engine binding
(PQ-6). In this worktree the flag exists only in the test
(`test/adr1192-analytics-parquet.test.ts:34-38`, `OPENWOP_ANALYTICS_ENGINE_REQUIRED`); no script
under `scripts/` sets it. Not verified beyond that.

### Boundaries audit

| Concept | The one owner | Reused, not rebuilt |
|---|---|---|
| Event schema and outbox | `storage/analyticsOutbox.ts` (ADR 1186) | New rows use `appendAnalyticsOutbox`; no second queue. |
| Export, layout, file store | `host/analytics/analyticsExporter.ts`, `analyticsLayout.ts`, `analyticsFileStore.ts` (ADR 1192) | Rollups reuse the layout's tenant encoding, the store plan and the purge hook. |
| Warehouse reads and their isolation | `host/analytics/analyticsQuery.ts` (ADR 1192 D4: caller's files only, `allowed_paths`, SQL filter, bounds) | Every new query goes through it. |
| Engine and its one slot | `host/analytics/analyticsEngine.ts` | The rollup builder takes the same slot. |
| Run cost | `observability/costEmitter.ts` `stampRunCostOnTerminal` | The only writer of the stamp. The fix and the new fields land there. |
| Budget counter | `host/workflowBudgets.ts` | Consumes the stamp's return, unchanged. |
| Fleet stats | `host/workflowFleetStats.ts` | Gains a history read; the recent window stays. |
| Background jobs | the worker contract (ADR 0650) and `host/backfill/backfillRunner.ts` | The rollup, reconcile and history jobs are jobs there. |
| Operator view | `features/data-health/service.ts` (`analytics-export` exists) | Two more checks. |

## Decision

### D1 — What moves to the analytics tier, and what does not

| Reader | Decision |
|---|---|
| BI metrics over entity rows | **Stay on the transactional store.** They aggregate the current state of mutable business records, at most 10,000 rows per type. The warehouse holds append-only events; exporting state would need snapshots and would show a deal's stage as of the last export. Their scale answer is SQL aggregates over typed tables (ADR 1203), not this tier. `MAX_SERIES_BUCKETS` stays: it guards a response size. |
| Workflow fleet stats | **Split.** The recent window (2,000 runs: active count, last run, top failures, percentiles) stays live, because it must show now. The **daily history** (runs by outcome per workflow per day, cost per day) moves to the rollups in D3 and is no longer limited to the last 2,000 runs. |
| `warehouse/event-counts` | **Moves** to the `event_counts_daily` rollup for closed days; today is still read from the day's part files. |
| Web analytics counts per day and type | **Move when ANA-2a lands** (the behavioral stream in the outbox). Not before: the warehouse has no behavioral rows today. |
| Web analytics top paths, sources, sessions and unique visitors | **Cannot move.** Those fields are declared PII and ADR 1186 D1 never copies them. They stay a bounded live read of the feature's own store. Making that read cheaper is the analytics feature's own work and is out of scope. |

### D2 — One switch, a fallback, and a stated freshness

> **Correction 2026-12-29 (P4a).** "The D6 parity check has passed for 7 consecutive days" counts
> the check that exists: the run-cost reconcile's stamp-against-events pass. A day is clean when
> it found no mismatch and no read failed; each pass updates a streak
> (`analytics-reconcile:run-cost:streak:v1`), and a streak that stopped more than a day before
> yesterday does not count. D6's second half (rollups against stamps) is not built; when it lands
> it joins the same streak, so `auto` only gets stricter. "The export check is `current`" is
> evaluated without the Data Health page: the export is on, has exported once, is not behind by
> the one lag rule (`analyticsExportLag`, now shared with that check) and has no dead-lettered
> rows. The fleet history covers the last 90 closed days; a workflow with spend in the rollups but
> no run in the live window gets no row, because its recent figures would be empty.

`OPENWOP_ANALYTICS_DASHBOARD_READS=live|auto|warehouse`.

- `live`: every reader uses today's transactional path. Nothing changes.
- `auto`: a reader uses the warehouse when all hold: the engine loads; the export check is
  `current`; the D6 parity check has passed for 7 consecutive days. Otherwise it uses the live
  path. The decision is per request and never an error.
- `warehouse`: always the warehouse; 503 `analytics_engine_unavailable` when the engine is absent
  (the existing route's answer). For tests and for an operator who wants the load off the database.
- **Default:** `auto` on an install first booted on the release that ships this or later
  (`host/appVersion.ts` install provenance, the ADR 1172 mechanism). `live` on every older install
  until the operator changes it. The plan's rollback line ("dashboards keep their old read path
  behind a toggle until counts match for a week") is the 7-day condition inside `auto`.
- **Evaluation installs** often have no engine (the binding is an optional dependency). `auto`
  resolves to `live` there, and Data Health says so.

Every response from a moved reader carries `source: 'live' | 'warehouse'` and, for `warehouse`,
`asOf`: the exporter's `lastExportAt` (`readAnalyticsExportState`). The UI shows "Data as of (time)" beside the chart, with the existing `ui/` muted-text and chip primitives, whenever
`source` is `warehouse`. Rows for `anon:` tenants are held 24 hours before export (ADR 1192 D2), so
their `asOf` can be a day old; the same line covers it.

### D3 — Daily rollups: files beside the events, closed days only, rebuilt by overwrite

Three rollups, grain one UTC day, one tenant per file:

| Rollup | Columns | Built from |
|---|---|---|
| `event_counts_daily` | `day, source, event_type, count` | every exported row of the day |
| `run_outcomes_daily` | `day, workflow_id, started, completed, failed, cancelled, dead_lettered` | run lifecycle rows; needs `workflowId` on them (D5) |
| `run_cost_daily` | `day, workflow_id, provider, model, runs, cost_usd, tokens_in, tokens_out` | `run.cost` rows (D5) |

- **Where:** `analytics/rollups/tenant=<encoded>/day=YYYY-MM-DD/<rollup>.parquet`, in the same
  store as the events (ADR 1192 D3 plan: `OPENWOP_ANALYTICS_DIR`, else the durable blob backend,
  never the memory blob), with the same injective tenant encoding. Files, not SQL tables: the point
  is that a dashboard read does not touch the database, and files work the same on Postgres and
  SQLite installs.
- **Aggregates only.** No rollup has a `subject_ref` or any per-person column. The tenant id is in
  the path, and ADR 1192's M4 correction applies: a `user:` or `anon:` tenant id is personal data,
  so the rollups are personal data to the same degree as the event files.
- **Closed days only.** A day is built once it is over and the exporter's `lastExportAt` is past
  its end plus the anon hold. Today's numbers come from the day's event part files.
- **Idempotent rebuild.** The file name is fixed per (tenant, day, rollup). A build is one engine
  statement (`COPY (SELECT … GROUP BY …) TO`) over that tenant-day's part files, deduplicated on
  `dedupe_key` as reads already are, and it overwrites. A day is rebuilt when a part file of that
  day is newer than its rollup, so a late export, a re-export after a failed stamp and an erasure
  rewrite all converge without bookkeeping.
- **Who builds:** a job `analytics-rollup` under the worker contract, after the export tick, under
  the exporter's lease (one builder across instances) and the engine's single slot (ADR 1192 PQ-3).
  A tick that cannot take the slot waits for the next one. Bounded per tick
  (`OPENWOP_ANALYTICS_ROLLUP_MAX_DAYS_PER_TICK`, default 8 tenant-days).
- **Tenant isolation:** the builder lists and opens one tenant's prefix per statement with
  `allowed_paths` locked to those files, as ADR 1192 D4 does for queries. A rollup query lists only
  the caller's rollup prefix and passes the same three layers.
- **Teardown:** `purgeTenantAnalyticsFiles` deletes the rollup prefix as well as the event prefix.
  A ratchet test holds the list of analytics roots equal to the list the purge deletes, so a third
  root cannot be added without it. The anon orphan-prefix sweep (ADR 1192 PQ-1) covers both roots.
- **Erasure and retention (ANA-7):** rollups hold no subject rows, so erasure has nothing to remove
  from them. After ANA-7 rewrites a day's event files, the "newer part file" rule rebuilds that
  day's rollups, so the counts stop including the erased subject. File retention deletes a day's
  rollups with the day.
- **Off switch:** `OPENWOP_ANALYTICS_ROLLUPS=off` stops the job. Readers then use part files or
  the live path. Follows `OPENWOP_ANALYTICS_EXPORT`: no export, no rollups.

### D4 — The source of truth for a run's cost is the stamp on the run row; a fork's stamp is its own spend

`runs.metadata.costUsd` (with `costTokens`, `costByNode`), written once at the terminal transition
by `stampRunCostOnTerminal`, is the one record. ANA-6's "persist cost per run in the database" was
already true. Three corrections to the fold:

1. **A fork counts only its own spend.** For a run with `parentRunId` and `forkMode` set, a
   `provider.usage` event at `sequence <= parentSeq` is a copy and goes to a new
   `costInheritedUsd`, not `costUsd`. For a `replay` fork the tail is the source's recorded calls
   served again, so the whole fold is inherited and `costUsd` is 0. The stamp's return (the budget
   counter's input) is the own figure, so the daily budget stops charging a fork for its parent's
   spend. P1 pins that copied events keep the source's sequence numbers; if they do not, the copy
   loop records the number of copied events on the fork row and the fold uses that.
2. **The whole log is read.** The fold pages through the run's events instead of stopping at
   5,000.
3. **The stamp says which rule wrote it and how the spend splits.** New reserved metadata keys:
   `costStampV: 2`, `costInheritedUsd`, and `costByModel` (`{ "<provider>/<model>": { usd, in, out
   } }`, top 8 by spend plus `__other`, as `costByNode` does).

> **CORRECTED 2026-12-05 (P1):** the test in item 1 is `sequence < parentSeq`, not `<=`. P1 pinned
> the open question against the real `:fork` route: the copy loop appends the source's first
> `fromSeq` events (`listEvents(fromSeq: -1, limit: fromSeq)`) into the fork's empty log before
> anything else, so they take sequences `0 … fromSeq-1` and match the source's sequence for
> sequence, and the row records `parentSeq = fromSeq`. The event AT `parentSeq` is the fork's own
> first event, so `<=` would have charged a fork's first own call to its parent. No copied-count
> field was needed. Also settled in P1: a fork that only inherited is stamped `costUsd: 0`, so the
> never-overwrite key guards it; `costTokens`, `costByNode` and `costByModel` are own spend too; the
> in-process rollup lane (the conformance fixture, keyed by the run's own id) is never copied and
> always counts as own; the fork route also strips the three new keys from the copied metadata.

Existing stamps are never rewritten (the never-overwrite rule stands). A stamp without
`costStampV` is version 1; on a fork it may include inherited spend, and every reader that sums
cost labels it (D6). Residual, stated: a live provider call inside a `replay` fork (a cache miss
that falls through to a real dispatch) is counted as inherited, so it is under-counted. Whether
that path can happen was not established (see Open questions). Under-counting is the same disclosed
trade ADR 0482 made against double-counting.

> **CORRECTED 2026-12-07 (ADR 1235 D1, RCOST-1): the residual is narrower than stated above.**
> P1 closed the open question from source: a replay fork's `callAI` serves the recorded invocation
> or refuses (a source miss is not authority to dispatch), and the tools and managed paths go
> through `viaReplayLane`, which does the same. The one bypass is the local `mock` provider's
> scripted tool round in `callAIWithTools`, a test seam with no external spend. So no host dispatch
> path can count a live paid call as inherited today. `test/adr1235-provider-usage-emit-ratchet.test.ts`
> pins every `provider.usage` emit site and every `emitProviderUsage` caller, and every
> `'provider.usage'` literal in `src/`, `packs/` and `examples/`. A new dispatch path (embedding,
> realtime voice, MCP sampling, a tool loop) or a repo pack that emits the type is red until it is
> shown to go through the replay gate or is listed with its reason.
>
> **Residual, closed in the same change:** a pack installed from the registry (outside this repo)
> could call `ctx.emit('provider.usage', …)`, and the executor passed the type through, so on a
> replay fork such an event would be counted as inherited (and on any run it could forge spend).
> A node's `ctx.emit` now refuses host-reserved types (`HOST_RESERVED_EMIT_TYPES`,
> `executor/normaliseEmitArgs.ts`) in both the positional and the object form, with a typed
> `validation_error`. ADR 1235 D1's overturn condition ("a path that must refuse") is met by refusing.

### D5 — Cost and workflow reach the warehouse as outbox rows

- Run lifecycle rows gain `workflowId` in `properties` (not personal data; additive).
- After a stamp that wrote, the stamper offers one `run.cost` row per `costByModel` entry through
  `appendAnalyticsOutbox`: source `run-events`, `subjectRef` `run:<runId>`, `occurredAt` the run's
  terminal time, dedupe key `run-events:cost:<runId>:<n>`, properties `{runId, workflowId,
  provider, model, costUsd, tokensIn, tokensOut}`. Own spend only, so a replay fork writes none and
  a branch fork writes its tail. Same flag as the rest of the outbox (`OPENWOP_ANALYTICS_OUTBOX`).
- This lane is at-least-once on retry and at-most-once on a crash between the stamp and the append,
  like ADR 1186's feature-store streams. The D6 job re-offers yesterday's stamps; the dedupe key
  makes that free.
- History: a backfill job (`analytics-run-cost-history`, the existing backfill runner, every
  tenant, small batches, pausable) offers `run.cost` rows for runs that are still retained. It
  reads stamps as they are, so version-1 fork stamps keep their inflation and carry `stampV: 1` in
  the row. It deletes nothing.

### D6 — Reconciliation, and what Data Health shows

A daily job `analytics-reconcile` (worker contract) checks yesterday, per tenant, bounded
(`OPENWOP_ANALYTICS_RECONCILE_MAX_RUNS`, default 200 runs per tenant per day, newest first):

1. **Stamp against events.** For each sampled version-2 run whose events are still retained,
   recompute the D4 fold and compare with `costUsd` to 6 decimals.
2. **Rollup against stamps.** `run_cost_daily` for the day against the sum of own `costUsd` over the
   day's terminal runs, and `run_outcomes_daily` against the run table's count by status. Exact for
   run rows, because run events are written in the append's transaction.
3. **Re-offer** any stamped run with no `run.cost` row.

It needs a "terminal runs of a tenant in a time range" read. `listRuns({tenantId, limit})` is the
only one today; P6 adds a keyset read to both storage adapters.

Two checks on the Data Health cheap pass (results are read from the job's stored summary, never
computed on the page), also printed by `scripts/doctor.mjs`:

| Check | Code | Status | When |
|---|---|---|---|
| `analytics-rollups` | `off` / `engine-unavailable` | info | rollups switched off, or no engine: dashboards read the database |
| | `building` | info | closed days still to build; params carry how many |
| | `current` | ok | every closed day is built; params `asOf`, `readsFrom` (`live` or `warehouse`) and days of parity |
| | `mismatch` | attention | a rollup disagrees with the run table; params carry the day and both numbers |
| | `unreadable` | unknown | the summary could not be read |
| `run-cost` | `not-run` | info | no reconcile has run yet |
| | `clean` | ok | every sampled stamp equals its events |
| | `mismatch` | attention | params: how many runs, the largest difference |
| | `legacy-forks` | info | older fork runs carry inherited spend in their cost; params: how many |
| | `unreadable` | unknown | |

Params carry counts, days and amounts, never a tenant id or a run id.

### D7 — Provider invoices are an operator procedure, and are deferred

The app cannot reconcile to an invoice: the figure it holds is an estimate from a rate table, and
under BYOK the invoice goes to the tenant, not the operator. What the app provides is the monthly
`run_cost_daily` total per provider and model, in tokens and estimated USD, through a warehouse
query. Tokens are the quantity an invoice can be checked against. Comparing that with a real
invoice needs an install with provider spend and its invoices; it is deferred to such an install.


> **ADDED 2026-12-07 (ADR 1235 D2, RCOST-2) — older fork stamps in spend sums.**
> A fork stamped before this decision (no `costStampV`) holds its parent's
> spend, and the never-overwrite rule forbids re-folding it. Readers that SUM
> spend now leave such a run out of the sum and of any divisor, and report how
> many in `excludedV1Forks`: fleet stats (`costUsdTotal`, median, p95,
> `costDaily`) and workforce metrics (`costPerClearedUsd`, weekly
> `avgCostUsd`). The workflows dashboard says "N older forked runs not
> counted" under the cost figure. Goals' contributing-run cost keeps counting
> the stamp, because a budget bound is safer over-counted. The helper is
> `isV1ForkStamp` (`observability/costEmitter.ts`). PROBE-W4-2 (how many such
> rows exist on each install) was NOT measured: it needs production row reads.
> If it reads 0 everywhere, the change is inert, not wrong.
> ADR 1235 D2 also names `run_cost_daily` rollups and a BI cost metric. Neither
> exists on this host yet (the usage rollup re-prices tokens; it does not read
> stamps), so none was skipped; whichever lands first must use `isV1ForkStamp`.

## Alternatives weighed

| Option | Why rejected |
|---|---|
| Move BI entity metrics to the warehouse by exporting entity snapshots | A second copy of mutable business state, stale by the export interval, with its own erasure problem (entity rows hold PII fields the outbox refuses). It solves a load problem a 10,000-row cap already bounds. |
| Rollups as SQL tables in the transactional database | Dashboards would still read the database, on every install size, and the tables would need Postgres and SQLite migrations plus tenant teardown. Files reuse ADR 1192's layout, isolation and purge. |
| Compute the cost rollup by reading the run table nightly, with no outbox row | A second export path beside the outbox, with its own tenant isolation and erasure story. One path to the warehouse is the point of ADR 1186. |
| Export `provider.usage` events themselves | ADR 1186 D3a keeps per-call events out of the outbox on purpose (volume on the hottest write path). One row per run and model carries the same totals. |
| Make `costUsd` on a fork include inherited spend and fix the totals downstream | Every consumer (fleet stats, budgets, goals, estimates) would need the same subtraction. ADR 0476 already says a fork's cost is its own; fixing the fold fixes them all. |
| Rewrite old fork stamps | Breaks the never-overwrite rule, and the events may already be pruned. They are labelled instead. |
| Mark replay-served usage events in their payload | The payload must stay byte-equivalent to the source's (RFC 0041 §C). That would be a wire change. |

## Phased plan

| Phase | Scope | Test, and the sabotage that reds it | Rollback |
|---|---|---|---|
| P1 | D4: own vs inherited spend on forks, the paged fold, `costStampV`, `costInheritedUsd`, `costByModel`, the reserved keys | A source run with usage, a branch fork with one new call, a replay fork: the branch fork's `costUsd` is the new call only, the replay fork's is 0, the budget counter moves by the own figure, a 6,000-event run is fully stamped. Sabotage: drop the `sequence < parentSeq` test (strict `<`; see the P1 correction under D4) ⇒ the fork case reds; restore `limit: 5000` ⇒ the long-run case reds. SQLite in the gate; Postgres in the opt-in lane. | Revert. Stamps already written stay valid. |
| P2 | D5: `workflowId` on lifecycle rows, `run.cost` rows | Storage tests on both adapters: one row per model, none for a replay fork, a retried stamp adds none. Sabotage: drop the dedupe key's run id ⇒ red. | `OPENWOP_ANALYTICS_OUTBOX` off. |
| P3 | D3: the three rollups, the builder job, deterministic names, purge of the rollup root, the roots ratchet | Real engine: build, rebuild after a late part file, counts equal a hand count; a foreign tenant's file handed to the builder is refused; teardown leaves no file. Sabotage: random file names ⇒ the rebuild case reds; leave the root out of the purge ⇒ the ratchet reds. Fails without the binding when `OPENWOP_ANALYTICS_ENGINE_REQUIRED=1`. | `OPENWOP_ANALYTICS_ROLLUPS=off`; files are inert. |
| P4 | D2 and D1: the switch, `source` and `asOf` on responses, fleet-stats history and `event-counts` on rollups, the UI line | Route tests: `live` unchanged; `auto` without the engine answers live; `warehouse` without it answers 503; a second tenant sees none of the first's days. Frontend: the "as of" line renders only for `warehouse`. Sabotage: ignore the parity condition in `auto` ⇒ red. | `OPENWOP_ANALYTICS_DASHBOARD_READS=live`, an env update. |
| P5 | D6: the reconcile job, the keyset run read on both adapters, both Data Health checks, doctor, 4 locales | Seed a stamp that disagrees with its events ⇒ `mismatch`; a version-1 fork ⇒ `legacy-forks`; a stamped run with no row is re-offered once. Sabotage: compare against the stamp itself ⇒ red. | Revert; read-only apart from re-offers, which are idempotent. |
| P6 | D5 history backfill | Runner test: every tenant walked, resumes after a restart, pause honoured, a second pass adds nothing. | Pause switch; rows are harmless. |
| P7 | Web analytics counts on the warehouse | **Blocked on ANA-2a, which is blocked on ANA-7** (ADR 1186 phases). | — |

Blocked on production time: the 7 days of parity that let `auto` use the warehouse, and the plan's
"counts match within 0.1% for a week". Blocked on spend and real invoices: D7. Nothing in P1–P6
needs cloud spend; on an install with no object store the files live in `OPENWOP_ANALYTICS_DIR`
or `./data/analytics`, and Data Health already flags a store that is not durable.

### Implementation record

| Phase | What landed | Test |
|---|---|---|
| P1 | `stampRunCostOnTerminal` splits own from inherited spend (`isInheritedSpend`), pages the whole log (`COST_FOLD_PAGE_SIZE`), writes `costStampV: 2`, `costInheritedUsd`, `costByModel`; the return the budget counter folds is the own figure; the three keys are reserved and stripped on fork. Branch `fix/run-cost-fork-own-spend`. | `backend/typescript/test/adr1226-p1-fork-run-cost.test.ts` (SQLite app: the copy-sequence pin, plain run, branch fork with and without own spend, replay fork, 6,000 events, fold ticket, reserved keys), red on the pre-P1 fold. Postgres opt-in lane not run. |
| P2 | Lifecycle rows carry `workflowId`, merged in each adapter's INSERT…SELECT from the same run row as the tenant (SQLite `json_set`, Postgres `jsonb_build_object`), so it can never disagree with the run. `runCostOutboxRows` (`storage/analyticsOutbox.ts`) builds one `run.cost` row per `costByModel` entry: dedupe key `run-events:cost:<runId>:<n>`, with `<n>` the entry's index in the SORTED model keys (so the D6 re-offer and the P6 backfill rebuild the same keys from the stored stamp), `provider: null` for `__other`, `stampV` on every row, none for a `replay` fork. The stamper offers them only after a stamp that wrote; an append failure is counted (`noteAnalyticsOutboxInsertFailed`) and never touches the stamp or the budget ticket | `adr1186-analytics-event-outbox.test.ts` cases 2, 15, 16, on SQLite and live Postgres. Sabotage: drop the run id from the dedupe key ⇒ case 15 red |
| P3 | `host/analytics/analyticsRollups.ts`: the builder job `analytics-rollup` (own timer beside the exporter, worker contract, engine slot shared with queries and the exporter), at most `OPENWOP_ANALYTICS_ROLLUP_MAX_DAYS_PER_TICK` (default 8) tenant-days per tick, newest day first. `lastClosedDay`: before today and no later than `lastExportAt` minus the anon hold. Each build reads exactly one tenant-day's part files (any other key is refused before a read), runs `engine.buildRollups` (one locked connection, dedupe on `dedupe_key`, tenant and day filters, three `COPY … TO`), uploads the three fixed-name files, then a `built-<fingerprint>.json` marker (sha256 of the part-file keys and sizes), then drops older markers. A day whose part files no longer match its marker is rebuilt, which is how a late export, a re-export or an erasure rewrite converge: the store lists no modification times, so the ADR's "part file newer than its rollup" is implemented as "part files differ from the ones built". `ANALYTICS_ROOTS` (`analyticsLayout.ts`) lists both roots; `purgeTenantAnalyticsFiles` deletes the tenant prefix under each. **Correction (lease):** the builder takes its own lease `analytics-rollup-lease`, not the exporter's, so a long export never starves it; running beside the exporter is safe because a part file landing mid-build changes the fingerprint and the next tick rebuilds. **Decision (run.cost stamp rule):** `run_cost_daily` sums every `run.cost` row; all of them are `stampV: 2` (P2 shipped after P1), so no v1 fork stamp can reach the sum. Reading the rollups (the switch, `source` and `asOf`) is P4. | `test/adr1192-analytics-parquet.test.ts` R1–R5: the roots list equals every `analytics/` prefix the layout declares; teardown leaves no file of the tenant under either root and keeps the neighbour's; closed-day boundaries; a foreign tenant's file is refused before the engine reads; on the real engine, the three rollups of a closed day equal a hand count (a re-delivered event once, a neighbour's rows never, an open day not built), an unchanged day is not rebuilt, a late part file rebuilds the same three files by overwrite with one marker, and `OPENWOP_ANALYTICS_ROLLUPS=off` stops it. Sabotage: random rollup file names ⇒ R5 red; the rollup root left out of `ANALYTICS_ROOTS` ⇒ R1 and R2 red. |
| P5a | P5 split in two (decision): P5a is the read D6 names, P5b the job, the checks, doctor and locales. `listRunsCompletedBetween({ fromIso, toIso, limit, before })` on both adapters: every tenant's runs with `completed_at` in `[from, to)` (only a terminal transition sets it), `completed_at DESC, run_id DESC`, keyset on the previous page's last row. D6 said "P6 adds a keyset read"; it is P5's, since P5 is the only reader. Index `idx_runs_completed (completed_at, run_id)`, pg mig 64 / sqlite mig 66 (expand only; a large install can pre-build it `CONCURRENTLY`). Host scope `analytics-reconcile`, pinned in `adr1185-storage-scope-map.test.ts`; on `runs` (RLS rollout group 1) but reached by no replayed route, so in `RLS_REPLAY_UNCOVERED_METHODS`. Branch `feat/adr1226-p5-run-cost-reconcile`. | `storageContractCases.ts` (SQLite, pg-mem, `storage-contract-postgres-live`): two tenants, the half-open window, ties broken by run id, a non-terminal run excluded, three keyset pages. |
| P5b | The daily reconcile (`host/runCostReconcile.ts`), registered as the `run-cost` integrity gauge (ADR 1104: one run per UTC day across instances). It reads yesterday's terminal runs through `listRunsCompletedBetween` under the host scope, newest first, at most `OPENWOP_ANALYTICS_RECONCILE_MAX_RUNS` (default 200) per tenant and 20,000 in all, then each run under its own tenant scope. A version-2 stamp is compared to 6 decimals with `foldRunUsageEvents`, the fold the stamp itself now calls (extracted from `stampRunCostOnTerminal`, no behaviour change). Counted, not compared (decisions): version-1 forks (`legacy-forks`, ADR 1235 D2); **cancelled runs**, whose stamp is the spend so far on purpose (ADR 0482 review C1), so a later call would be a false mismatch; runs with no `provider.usage` event left (pruned, or the in-process conformance lane). Re-offer: every stamped version-2 run's `run.cost` rows, idempotent by dedupe key; **skipped when exported rows are kept under 3 days** (`OPENWOP_ANALYTICS_OUTBOX_RETAIN_DAYS`), since a pruned row would be inserted and exported again. The `run-cost` check reads the stored summary (`not-run`, `clean`, `mismatch` attention, `legacy-forks`, `unreadable`), with alert `data.run-cost.mismatch` (ticket) and its runbook section; doctor prints it with no change. `analytics-rollups` and D6 item 2 (rollups against stamps) wait for P3. 4 locales. | `adr1226-p1-fork-run-cost.test.ts` (real SQLite storage): clean, mismatch, cancelled, v1 fork, no events, unstamped, the window bounds, re-offer once, the per-tenant cap, every check code, and no run or tenant id in the summary or check. `dataHealthPage.test.tsx`: mismatch and clean render localized. `adr1242-alert-coverage.test.ts` counts. Sabotage: compare the stamp with itself ⇒ the mismatch case red. |
| P6 | The history backfill (`host/backfill/runCostHistoryBackfill.ts`, id `analytics-run-cost-history`), registered at boot with the other conversions. It walks every tenant's completed runs newest first through `listRunsCompletedBetween` (the keyset read P5a added), one runner batch per page, and offers each stamp's rows through `appendAnalyticsOutbox` with the stamper's own dedupe key. A version-2 stamp offers its `costByModel` rows; a version-1 stamp has no per-model split, so it offers one `__other` row from `costUsd` and `costTokens` with `stampV: 1`; a replay fork offers none. It applies only while the outbox is on (`not-applicable` otherwise, re-asked each pass) and deletes nothing. An append error is thrown, so the runner records it and retries the page; the dedupe key makes the retry free. Data Health names it in en, es, fr and pt-BR. Decision taken without asking: a version-1 stamp offers one `__other` row rather than nothing, since the reader can tell it by `stampV: 1` and dropping it would leave history spend out of the warehouse. | `adr1226-p1-fork-run-cost` (P6 case: the pause stops it before any batch; a slice cut after one batch keeps its cursor and the next resumes and finishes; every tenant's stamp was offered (re-offering inserts none); the v1 row is `__other` with `stampV: 1`; a replay fork offers nothing; a second full pass inserts none). Sabotage: drop the version-1 path ⇒ red |
| P4a | `host/analytics/dashboardReads.ts`: `OPENWOP_ANALYTICS_DASHBOARD_READS` (`live`, `auto`, `warehouse`; default `auto` from `DASHBOARD_READS_AUTO_SINCE` = 0.29.0 by install provenance, else `live`), `resolveDashboardSource` (auto needs the engine, an export that is on, has run, is not behind and has no dead-lettered rows, and a parity streak of 7 clean days ending no earlier than the day before yesterday), and the streak itself (`analytics-reconcile:run-cost:streak:v1`, written by each reconcile pass: clean = no mismatch and no failed read). `analyticsExportLag` is the one lag rule, now shared with the `analytics-export` check. `analyticsQuery.tenantDaySources`: a day is read from its rollups only when the marker of its CURRENT part files is there with all three rollups, otherwise from its parts. `eventCountsByTypeAndDay` serves such days from `event_counts_daily` (`rollupDays` in the result); `runCostDailyFromRollups` reads `run_cost_daily` per workflow for fresh days only. `GET …/warehouse/event-counts` adds `source: 'warehouse'`, `asOf` and `rollupDays`. `GET /host/openwop-app/workflows/stats` goes through `withWarehouseCostHistory`: on `warehouse`, each workflow's `costDaily` takes the rollup figure for every fresh closed day in the last 90, the live figure for the rest, and the response says `source` and `asOf`; `auto` falls back to live on any warehouse error, `warehouse` answers 503 or 429. | `test/adr1192-analytics-parquet.test.ts` P4-1 (the switch and its conditions, the streak), P4-2 (live unchanged; auto without the engine answers live; warehouse without it 503), P4-3 on the real engine (a fresh day is read from its rollup and counts equal the part files; a stale day reads its parts; another tenant's rollup never answers). Sabotage: make `auto` skip the parity condition ⇒ P4-1 red. |

## A+ exit test

From the plan, corrected:

1. Event counts in the warehouse match the source for a week: **exactly** for run events (same
   transaction); within 0.1% for the three feature-store streams **only after ANA-2b** exists.
   *(Plan: 0.1% for all four, assuming one transaction.)*
2. With `auto` resolved to `warehouse`, the daily-history and event-count dashboards issue no
   statement against the run table, the event table or the analytics collections, confirmed from
   `pg_stat_statements` on a production Postgres. BI entity metrics, the fleet-stats recent window
   and the PII-bearing web analytics tiles are out of scope and still read the database. *(Plan:
   "no dashboard query". Needs a production Postgres with the extension; not available here.)*
3. An erased person does not appear in a warehouse query after the window: ADR 1192 D8 / ANA-7.
   This ADR adds: the rollups of a rewritten day are rebuilt.
4. Outbox lag is reported and alerts: the existing `analytics-export` check (`behind`), ADR 1192.
5. Run cost reconciles **internally**: every sampled version-2 stamp equals its events, and each
   day's rollup equals the sum of that day's stamps. A fork never adds its parent's spend.
   *(Plan: "monthly cost reconciles to invoices within 2%". Deferred, D7.)*
6. Removing the fork rule, the rollup root from the purge, or the parity condition reds a test.

## Evaluation matrix

| Question | Answer |
|---|---|
| Feature package / owner | Host infrastructure: `host/analytics/` (rollups, queries), `observability/costEmitter.ts` (cost), `host/workflowFleetStats.ts` (history read). `data-health` for the checks. `bi` and `analytics` features are not changed by P1–P6. |
| Toggle or flag | No feature toggle. Env: `OPENWOP_ANALYTICS_DASHBOARD_READS`, `OPENWOP_ANALYTICS_ROLLUPS`, `OPENWOP_ANALYTICS_ROLLUP_MAX_DAYS_PER_TICK`, `OPENWOP_ANALYTICS_RECONCILE_MAX_RUNS`, plus ADR 1186/1192's existing flags. |
| Workflow / node pack / agent pack / chat | None — host infrastructure. The BI agent tools keep reading `runMetric`. |
| Public surface | No new route prefix. Existing responses gain `source` and `asOf`. A monthly run-cost read joins the existing `…/analytics/orgs/:orgId/warehouse/*` family. Non-normative `/host/openwop-app/*`. |
| RBAC and tenant isolation | Warehouse reads keep ADR 1192 D5 as corrected: the org gate plus tenant-wide `host:org:manage`, because the rows are tenant-wide. Three-layer file isolation (ADR 1192 D4) for the builder and for queries. Data Health is superadmin-only, fail-closed. |
| Replay / fork safety | The cost stamp is host metadata outside the replay-observable set; event payloads are untouched. A replay fork writes no lifecycle rows (ADR 1186 D3b) and now no cost rows and no own cost. A branch fork's copied prefix is never counted twice. |
| Postgres and SQLite | Rollups are files: identical. The stamp, the outbox rows and the keyset run read are implemented on both adapters. |
| Install profiles | Evaluation: usually no engine, so `live` reads, labelled. Production: `auto`. No recovery tier is involved; the files are derived data and can be rebuilt from the event files. |
| Frontend | The "as of" line on the moved charts and the existing Data Health page, with `ui/` primitives. No new page, no chat UI. |

## RFC verdict

Host-extension only, no RFC. No event payload, capability or endpoint contract changes.
`provider.usage` stays as RFC 0026 defines it, and the replayed payload stays verbatim (RFC 0041
§C). The new keys are host-reserved run metadata. Marking a served usage event on the wire would
need an RFC; this ADR avoids it.

## Plan-vs-architecture corrections

1. **ANA-5** aimed at BI metrics. They aggregate entity state, not events, and stay where they are.
   The event-shaped readers are fleet stats and web analytics.
2. **"The 10,000-row in-memory cap"** is a series-length guard. It stays.
3. **Web analytics cannot fully move**: its most used dimensions are PII the outbox refuses.
4. **ANA-6 "persist cost per run"** was done by ADR 0476. The real defects were the fork
   double-count and the 5,000-event read limit, neither in the plan.
5. **Invoice reconciliation within 2%** is not something the app can do (estimates; BYOK).
6. **ANA-2 "same transaction" for four streams**: only run events (ADR 1186 D3).
7. **"No dashboard query on the transactional database"** is narrowed to the readers D1 moves.

## Amendments this ADR makes

- **ADR 1186, D1 (`properties` row)**, add:
  > **NOTE 2026-12-03 (ADR 1226 D5):** run lifecycle rows also carry `workflowId`. A second kind of
  > row uses source `run-events`: `run.cost`, one per run and model, written after the cost stamp
  > through `appendAnalyticsOutbox` (dedupe key `run-events:cost:<runId>:<n>`). It is not a run
  > event and is not in `RUN_EVENT_ANALYTICS_TYPES`; it is at-least-once, re-offered daily.
- **ADR 1192, D3**, add:
  > **NOTE 2026-12-03 (ADR 1226 D3):** a second root, `analytics/rollups/tenant=<encoded>/day=…/`,
  > holds daily rollups. `purgeTenantAnalyticsFiles` and the anon orphan sweep must delete both
  > roots; a ratchet test holds the two lists equal.
- **ADR 1192, D8**, add:
  > **NOTE 2026-12-03 (ADR 1226 D3):** after an erasure rewrite or a retention delete of a day's
  > part files, that day's rollups are rebuilt or deleted with it. Rollups hold no subject rows.
- **ADR 0476, §1**, add:
  > **CORRECTED 2026-12-03 (ADR 1226 D4):** "a fork's cost is its OWN" was not what the fold did.
  > A fork's log holds the source's copied `provider.usage` events, and a replay fork re-emits
  > them, so the fork's `costUsd` included the parent's spend. The fold now puts copied and
  > replayed spend in `costInheritedUsd`, reads the whole log instead of 5,000 events, and writes
  > `costStampV: 2`. Older stamps are not rewritten.
- **ADR 0482, §2**, add:
  > **NOTE 2026-12-03 (ADR 1226 D4):** the spend-day counter consumes the stamp's own-spend figure,
  > so a fork no longer charges the daily budget for its parent's spend.

## Open questions

Assumptions made instead of asking:

1. Copied prefix events keep the source's sequence numbers, so `sequence < parentSeq` identifies
   them (strict `<`: the event AT `parentSeq` is the fork's own first event; see the P1 correction
   under D4). Not verified; P1 pins it or records the copied count on the fork row.
2. A `replay` fork never dispatches a live provider call. The comment at
   `aiProvidersHost.ts:1136-1139` describes a fallback one level up, and
   `test/adr1001-byok-replay-zero-live-calls.test.ts` exists by name; neither was read in full. If
   a live call is possible, it needs a host-side marker that does not touch the payload.

   > **CLOSED 2026-12-06 (P1 review, B6WF-1):** verified in `aiProvidersHost.ts`. The executor sets
   > `replayInvocationsFromRunId` for every replay fork, including a resumed one
   > (`executor.ts:2202-2203`). With it set, `callAI` serves the recorded invocation or refuses:
   > a failed invocation-log read throws `ai_replay_lookup_failed` (`:1189-1192`, "a fork must never
   > fall through to a live call"), and a missing or recipe-mismatched record throws
   > `replayInvocationSourceMissing` before the dispatch code (`:1215`). The streaming path refuses
   > the same way (`:911`). The one exception is the local `mock` provider with a pending divergence
   > program (`:1129`), a test seam that never reaches an external provider. So a replay fork's own
   > spend is 0, as D4 item 1 assumes, and no marker is needed. Fleet stats now also leave replay
   > forks out of the production figures (`workflowFleetStats.ts` `isProduction`), so their 0 stamps
   > no longer pull the cost median and p95 down; their spend still counts in `costUsdTotal`.
3. Seven days is the parity window (the plan's "a week").
4. `provider.usage` carries no funding marker, so operator-funded and BYOK spend cannot be told
   apart in `run_cost_daily`. An operator who funds a provider reconciles the whole column.
5. Whether `pg_stat_statements` is enabled on the production instance is unknown — not measured.
6. Whether any gate script sets `OPENWOP_ANALYTICS_ENGINE_REQUIRED` was not found in this worktree.
