# ADR 1242 — Observed data: alerts from Data Health and the gauges, on every deploy pack

Status: Accepted — P0a (the alert catalog, its coverage ratchet and the backup and drill signals) is implemented in #6763; P0b (the D4 backups / restore-drill split) is implemented; P1 onward is not started

> **CORRECTED 2026-12-25:** "P1 onward is not started" is stale. P1a–P1c, P2, P5a, P5b and P6 are recorded as implemented below (2026-12-17); P3's two-severity test was run on the reference install on 2026-12-18 (page 259 s, ticket 196 s); P4 is implemented 2026-12-25 (record below). Open: P5h (only if spend), P7 (fly, render), P8 (funded drills), P9 (thresholds after 30 days).
Date: 2026-12-11
Plan tasks: REC-7 (the backup alert), RET-6 (the growth gauge's alert), QUA-6 and
WL-17 (pack qualification, the alerting row), and A+ condition 4 for all 17 data
aspects

Data Health (ADR 1167) knows when the data layer needs attention, but only
someone who opens the page finds out. This record turns its check outcomes, a
short list of log lines and gauges, and one SLO objective into named signals
with stated thresholds. It gives each deploy pack a way to deliver them to a
person. The reference install (gcp, `small-team`) comes first, and its delivery
must cost nothing; whether it does is checked before anything is created. A
pack that cannot deliver says so in Data Health. Host-extension only: no wire
change, no RFC.

> **Revised after architect review (2026-12-11).** The first draft
> (`6b47d3b37`) was reviewed independently and returned "revise before
> accepting as Proposed". The core design stands: one catalog derived from Data
> Health, logs as the primary channel, delivery by the platform, and an
> `alerting` check that is never green. The RFC verdict is confirmed. Changed:
>
> 1. **The evaluator no longer runs on an in-process timer.** The gcp pack
>    scales to zero, so a 15-minute timer does not run on an idle host, and the
>    silence alert would have paged every quiet night. Each install-scoped pass
>    is now driven from outside by a token-authenticated
>    `POST …/data-health/alerts/evaluate` and runs inside that request (D3).
> 2. **The token route is rebuilt.** It is token-only and declared as a feature
>    public path (ADR 0915). It answers a uniform 404. The token is hashed with
>    `hashToken()` and compared with `timingSafeEqual`, and the secret is read
>    with `readSecretEnv`. Superadmins read `report.alerts` from the existing
>    route instead (D8).
> 3. **Each signal has a scope, `instance` or `install`.** Edge state is kept
>    per scope. Flapping is damped, acknowledgement is defined, slots are stored
>    as epoch ms, and state is written emit-then-CAS. Report readers see stored
>    state, not a recomputation. The "each instance" / "one evaluator"
>    contradiction is resolved (D2, D3).
> 4. **Backups masking is fixed.** A failed drill no longer hides a stale backup
>    (D4).
> 5. **The channel is named neutrally.** It is `app_alert`, with a `source` of
>    `data-health` or `slo`. The 5xx signal is an SLO-owned entry that reads A1
>    from `SLO_CATALOG` (D2, D5).
> 6. **Audit gaps are filled.** The audit now covers the ADR 1104 integrity
>    gauges, `surface_rows_gauge` `tenantsAtOrOverTrigger`, `rls-enforce/blocked`
>    as the single source, and `media-bytes` being deep-only.
> 7. **D5 now lists every (check, attention code) pair.** `code` is typed per
>    check id. `tenant-context/latched-off` pages. A "delivered" README must name
>    a drill record. The gate guard is inverted: the scripts refuse to run under
>    a gate marker.
> 8. **Sequencing.** P0 is split into P0a and P0b, the "Blocked on" column is
>    corrected, the rows from ADRs 1221, 1222 and 1223 are marked "added by
>    that ADR", and amendments are added for ADRs 1216, 1221, 1222 and 1223.
> 9. **Honesty fixes.**
>    - Zero spend is conditional on the pricing check.
>    - "Tested" means the operator reported receiving the test alert.
>    - The test alert covers both severities.
>    - The P3 sabotage exercises the real absence policy.
>    - Certify load runs are addressed.
>    - The gauge is replaced by a transitions counter.
>    - The test route is listed.
>    - An unknown override name fails at boot.
>    - The conversions pause carries `since`, and the delete-diff cursor is
>      named.
>    - The cost sentinel is no longer an exemption.

## Context

**Why now.** An independent regrade on 2026-12-09 graded the 17 aspects of the
Data A+ plan. Every one failed A+ condition 4: *"Observed: production emits a
signal for it, with a stated threshold and an alert; where a drill applies, the
drill has been run and timed."* The grader's findings:

1. None of the six deploy packs (`deploy/{aws,azure,compose,fly,gcp,render}`)
   defines an alert.
2. Data Health is a page someone has to open. Nothing pages from it.
3. The SLO panel covers one instance only (`docs/runbooks/slo-alerts.md:19-24`).

**The constraint.** The user has no cloud budget for their own install (ADR 1201,
"The user's decision"; ADR 1218's opening paragraph). The reference install
must get real alerts at zero spend, or the ADR must say plainly that it cannot.
Anything that costs money is named as spend and deferred to a funded install,
the way ADR 1218 D8 records `not-run: needs a funded install`.

### Pre-existing surface audit

Measured on this worktree (branched from `origin/main` at `9d0a9ea6b`) on
2026-12-10 and 2026-12-11, except where a line says otherwise.

**Data Health: the evaluator that already exists.**

| What | Where | Note |
|---|---|---|
| Status enum | `backend/typescript/src/features/data-health/service.ts:59` | `'ok' \| 'attention' \| 'unknown' \| 'info'`. There is no `failed` status; `failed` occurs only as a *code* (`rls-shadow/failed`, `secret-keys/failed`). See correction 1. |
| Check shape | `service.ts:61-82` | `id`, stable `code` per id, `params` (numbers and identifiers only), English `detail` and `action`. `code` is a plain `string`, not typed per id. |
| `backups` | `service.ts:207-224` | Always `unknown` on `main`. PR #6722 (open) adds `reported-fresh`, `reported-stale`, `drill-overdue` and `drill-failed`. **One code per check, first match wins, and `drill-failed` is tested before `reported-stale`.** So a failed drill hides a stale backup (#6722's own case `backup(30), drill(200,'FAIL') → drill-failed`). `reported-stale` also merges two facts under `params.stale: 'backup' \| 'report'`. See D4. |
| `conversions` | `service.ts:253-270` | `paused`, `failing`, `stalled` are `attention`. The pause switch stores a boolean with no time. |
| `media-bytes` | `service.ts:274-304` | The counted codes (`in-database` and the rest) exist only in the **deep** report. The shallow report says only where *new* media go (`target-blob`, `target-inline`, `info`). |
| `orphans` | `service.ts:313-336` | Every non-clean outcome is `info`, including `cross-tenant`. Report-only (ADR 1181). |
| `rls-shadow` | `service.ts:809-876` | **Instance-scoped**: "Every count is THIS INSTANCE's since it started: the counters are in process and are not persisted" (`:799-801`). |
| `rls-enforce` | `service.ts:918-1040` | Codes include `marker-ambient`, `other-login-has-access`, `other-policies`, `mixed` (`:1029`) and `blocked` (`:1036`). `blocked` is the check-side twin of the `pg_rls_enforce_blocked` log line. |
| `tenant-context` | `service.ts:1088`, `:1102` | `latched-off` and `deferred`, read from a **per-process** latch (`storage/tenantTxContext.ts:121`, `tenantContextLatch()`). |
| `collection-schemas`, `recovery-tier`, `analytics-export`, `delete-engine` | `service.ts:1163`, `:1218-1225`, `:650-710`, `:434` | `invalid` (attention under enforce); `production-unmet`, `small-team-sqlite`; `store-ephemeral`, `engine-unavailable` (attention while growing), `behind`, `dead-lettered`; `owned-regressed`. |
| Check ids | `service.ts` | 22 ids by a scan of `id: '…'` and `const id = '…'` literals. 30 literal attention `(id, code)` pairs, plus 2 whose status is computed (`analytics-export/engine-unavailable`, `collection-schemas/invalid`); all are listed in D5. |
| In flight | ADR 1222 P2 (`run-child-integrity`), ADR 1221 D8 (`storage-growth`), ADR 1216 P6 (`contract-steps`), ADR 1223 / PR #6728 (`tenant_op_lock_fenced`) | Proposed or open; none is on `main`. |
| Route | `routes.ts:24-31` | `GET /host/openwop-app/data-health`, `requireSuperadmin`. |
| Doctor | `scripts/doctor.mjs:19-22` | Exit 0 / 1 (`attention`) / 2 (unreadable). Sends nothing (ADR 1167 D6). |
| Tier targets | `host/recoveryTier.ts:45`; copy in `deploy/recovery-tiers.json` | `newestBackupMaxAgeHours: 25` in every tier with targets. `evaluation` has no targets. |

**Gauges outside Data Health.**

| What | Where | Note |
|---|---|---|
| Integrity gauges | `host/integrityGauges.ts` (ADR 1104) | Registered: `commerce-catalog-index`, `cms`, `tutorials` (from their `feature.ts`). Each logs one `integrity_gauge` line of aggregate counts (`:73`), or `integrity_gauge_failed` (`:75`). `integrityGaugeNames()` (`:45`) is the wiring witness. |
| Storage-growth trigger | `host/storageGrowthGauge.ts:62` (ADR 0871) | `surface_rows_gauge` carries `tenantsAtOrOverTrigger` against `OPENWOP_SURFACE_ROW_TRIGGER` (100,000, `:36`). |
| Slot claim | `storageGrowthGauge.ts:41-44` | `claimHour` CASes a kv row holding the slot number, computed as time divided by the period. A changed period would compare unlike numbers. |

**Metrics and SLOs.**

| What | Where | Note |
|---|---|---|
| Closed metric catalog | `observability/metrics.ts:113` | `openwop.*` instruments with closed label sets; `FORBIDDEN_LABELS` (`:67`) refuses unbounded labels. |
| Readers | `metrics.ts:594` | With `OTEL_EXPORTER_OTLP_ENDPOINT` unset the provider has **zero readers**. The local scrape (`:614`) is opt-in and per instance. Whether the reference install sets either is **not measured**. |
| SLO catalog | `observability/sloProjection.ts:266` (`SLO_CATALOG`) | A1 is `severity: 'page'` (`:269-274`), 5xx share above 0.5% (`docs/SLO.md:37`). Runbook anchors are derived by `githubAnchor()` (`:695`) and pinned by `test/slo-projection-doc-parity.test.ts`. *(`slo-alerts.md:9-11` names `test/slo-runbook-anchors.test.ts`, which does not exist. Noted, not fixed here.)* |

**Logs.**

| Line | Where | Note |
|---|---|---|
| Shape | `observability/logger.ts:106-127` | One JSON object per line; `severity` is the logger's own Cloud Logging field (`:7-12`). |
| `tenant_scope_refused` | `middleware/errorEnvelope.ts:188` | **Carries `path: req.path`**, which can contain ids. A log-match alert would copy the line into the incident email. |
| `pg_rls_enforce_blocked` | `storage/postgres/rlsShadowPolicies.ts:510` | Same fact as `rls-enforce/blocked`. |
| `pg_pool_pressure` | `observability/saturationProbe.ts:135` | At most one line per 30 s window, only when a caller queued. Per instance. *(Corrected 2026-12-26: "queued" now means waited ≥ 100 ms; see the D5 correction.)* |
| `delete_engine_shutdown_cap_hit` | `host/deleteEngine.ts:1192` | Per instance, at shutdown. |
| `spa_shell_bundle_gone` | `host/siteShell.ts:276` | Expected after each hosting release; self-heals. |
| `backfill_batch_failed` | `host/backfill/backfillRunner.ts:407` | Also surfaced as `conversions/failing`. |
| `orphan_scan_report` | `host/orphanScan.ts:800` | Nightly totals, read by the `orphans` check. |
| `tenant_op_lock_fenced` | **not on `main`** (PR #6728, ADR 1223) | |

**The runtime the evaluator would live in.**

| What | Where | Note |
|---|---|---|
| Scale to zero | `DEPLOY.md:953-960` | The documented default is `min-instances=0`: "Cloud Run evicts the container after ~15 min of no traffic". A warm instance is about $30–40 a month. |
| The pack's deploy | `deploy/gcp/up.sh:234` | `gcloud run deploy` sets no `--min-instances` and no `--no-cpu-throttling`. |
| Work that outlives its starter | ARCHITECTURE.md, extension-seams row | Finish work in-request; a detached continuation on a throttled instance may never resume (#3056). |
| The reference service | CLAUDE.md, ADR 0741 correction | CPU is always allocated on the reference service since 2026-09-22. Its min-instances is **not re-measured** here, and an idle scale-to-zero host runs no timer whatever its CPU setting. |
| External cron precedent | `routes/admin.ts:28-31`; `middleware/auth.ts:329-333` | Cloud Scheduler calls `POST …/admin/cleanup` with a bearer admin token. The path is exempt from session auth, and the route does its own constant-time check against `OPENWOP_ADMIN_TOKEN`. |
| Unknown bearer | `middleware/auth.ts:1634-1650` | An unrecognised bearer on a non-public path gets a 401 (cookies disabled) or falls through to the cookie path. It never reaches the handler. |
| Token helpers | `host/capabilityToken.ts:27` (`hashToken`); `host/secretEnv.ts:35` (`readSecretEnv`) | A hand-rolled token store under `features/` trips `test/capability-token-tripwire.test.ts` (ADR 0448). |
| Feature public paths | ADR 0915 | A feature declares its own public paths, confined to its namespace. |

**Deploy packs: logs are collected everywhere, alerts nowhere.**

| Pack | What collects logs today | Any alert, notification or monitor? |
|---|---|---|
| `gcp` | Cloud Run stdout to Cloud Logging | None. `up.sh` and `README.md` have no monitoring step. |
| `aws` | `aws_cloudwatch_log_group.app` (`deploy/aws/main.tf:296`), `awslogs` (`:388-393`) | None. A load-balancer `health_check` (`:230`). |
| `azure` | Log Analytics workspace (`deploy/azure/main.bicep:80`, wired `:187-191`) | None. |
| `fly` | Fly's log stream | `[[http_service.checks]]` (`deploy/fly/fly.toml:47`); no notification. |
| `render` | Render's log stream | `healthCheckPath: /api/readiness` (`render.yaml:24`); no notification. |
| `compose` | `docker logs` | A container `healthcheck` (`docker-compose.yml:32`); nothing notifies. |

**Gate markers.** `scripts/ci.sh` sets no "inside a gate" variable today. The
nearest is `OPENWOP_RELEASE_BUS=off` (`:40`), which means something else.

### Boundaries audit

| Concept | Existing owner | This ADR |
|---|---|---|
| Evaluating the data layer | `features/data-health/service.ts` (ADR 1167 D1) | Reused. Signals derive from its checks. |
| Availability objective | `SLO_CATALOG` (ADR 0556) | Reused. A1 has one owner, the SLO catalog. |
| Severity vocabulary | `docs/SLO.md` (`page`, `ticket`) | Reused. |
| Metric names and labels | `METRIC_CATALOG` and the label guard | One counter added. |
| Log line shape | `observability/logger.ts` | Two stable `msg` values added. |
| Runbook anchors | `githubAnchor()` and its parity test | Reused. |
| Periodic install-wide work driven from outside | The admin cleanup cron (`routes/admin.ts`) | Reused pattern, separate token. |
| Feature public paths | ADR 0915 | One path declared by `data-health`. |
| Token hashing and secret reads | `hashToken`, `readSecretEnv` | Reused; nothing hand-rolled. |
| Operator reports (backup, drill) | ADR 1218 D4 route (PR #6722) | One more report kind. |
| Tier and targets | `host/recoveryTier.ts` (ADR 1201) | Read, never retyped. |
| Notifications to people | None in the app, by design (ADR 1218 correction 2) | Not built. The platform delivers. |
| Release coordination | The release bus (ADR 0991) | Untouched. |

## Decision

### D1 — One signal model: the alert catalog

There is no second monitoring system. A signal is an entry in one closed,
reviewed list, `features/data-health/alertCatalog.ts`:

```ts
interface AlertSignal {
  /** Stable, dotted, lower-case. Never renamed; a rename is a new signal plus a removal. */
  name: `data.${string}` | `slo.${string}`;
  owner: 'data-health' | 'slo';
  /** `install`: one truth for the whole install, evaluated once per pass.
   *  `instance`: a fact about one process (in-process counters, a latch). */
  scope: 'install' | 'instance';
  source:
    | { kind: 'check'; checkId: string; codes: readonly string[]; when?: ParamPredicate }
    | { kind: 'log'; msg: string; window: '15m' | '1h'; atLeast: number }
    | { kind: 'platform'; sloId: string };          // evaluated by the platform from SLO_CATALOG
  /** Per tier. `null` = the signal does not fire on that tier. */
  severity: Record<RecoveryTier, Severity | null>;
  /** Damping (D3). Defaults: fireAfter 2, clearAfter 2, refireGapHours 6.
   *  Zero-target signals use fireAfter 1. */
  fireAfter?: number; clearAfter?: number; refireGapHours?: number;
  threshold: { value: number | null; source: string };   // D5: every threshold names its source
  runbook: string;              // a heading in docs/runbooks/data-alerts.md
}
type Severity = 'page' | 'ticket';
```

A pure function, `evaluateAlerts(report, tier, now)`, decides which
install-scoped signals hold. It is the only place a check outcome becomes an
alert condition.

**From a check outcome to a signal:**

| Data Health status | Default | May a catalog entry change it? |
|---|---|---|
| `ok` | clear | No. `ok` never fires. |
| `info` | clear | Upward only, per `(checkId, code)`, with a reason in the catalog. An integrity finding that is `info` on the page may be a `ticket` (for example `orphans/found`). |
| `attention` | fires, at the entry's severity for the tier | Down to "no alert" only through a reviewed exemption (D6). |
| `unknown` | **unobservable**: never fires, never clears | No. It is reported as unobservable and counted by the `alerting` check (D7). A page nobody can act on teaches people to ignore pages. |

### D2 — One neutral channel: `app_alert`, a heartbeat, and a transitions counter

The channel is not data-specific, so the SLO panel's page alerts can use it
later without a second one:

1. **The log line `app_alert`** (the logger's `msg`), at `warn` for `ticket` and
   `error` for `page`. Fields:
   - `source`: `data-health` or `slo`;
   - `signal`: the catalog name, admitted as a closed literal the way
     `reasonCode` is (`logReasonCodes.ts`);
   - `alertSeverity`, `scope`, and `state` (`firing`, `reminder` or `resolved`);
   - `tier`;
   - `checkId` and `code`, when the signal comes from a check;
   - `observed` and `threshold`, both numbers;
   - `runbook`.

   It carries no tenant id, user id, row id, path or free text. The field is
   `alertSeverity` because `severity` is the logger's own field, written last
   (`logger.ts:7-12`).
2. **The log line `app_alert_heartbeat`**, at `info`, once per install-scoped
   pass, with `firing` (a count) and `slotStartMs`. Its absence is
   `data.evaluator.silent`.
3. **The counter `openwop.app_alert.transitions`** in `METRIC_CATALOG`. Its
   labels are `signal`, `alert_severity` and `state`, all from closed sets. It
   is incremented by whichever process emits a line, so a collector's sum is
   correct across instances. This replaces the first draft's gauge: a gauge
   needs every instance to hold the same value, which only stored state could
   give. It is secondary, because with no collector there is no reader
   (`metrics.ts:594`).

**Logs are primary** because every pack already ships stdout to a log store its
platform can alert on, at no new cost.

**Which process emits what** (resolving the first draft's "each instance's
evaluator" against "one evaluator per pass"):

| Scope | Evaluated by | Edge state kept in | When it is evaluated |
|---|---|---|---|
| `install` | The one request that wins the pass slot (D3) | `__app_meta` key `app-alerts:install-state` | Once per pass |
| `instance` | Every process, for its own facts | Process memory, keyed by signal | Log-sourced signals at the site that counts them, inside the request or daemon that logged. Check-sourced signals (`rls-shadow`, `tenant-context`) on the first request after each interval, inside that request, bounded and reading no storage. |

**Instance state never invents a recovery.** A process starts with no state, so
it never emits `resolved` for something it did not itself see firing. A
restart that resets a counter is silent. It is not reported as a recovery.

**Damping.** A signal fires after `fireAfter` consecutive breaching
evaluations, and clears after `clearAfter` clean ones. It does not re-fire
within `refireGapHours` of its last `resolved`. While it is still firing, it
writes a `reminder` every 24 hours. Zero-target signals (`tenant_scope_refused`,
`tenant-context/latched-off`) fire on the first evaluation.

**Acknowledgement** belongs to the deliverer, not the app. On gcp it is the
alert policy's snooze, or acknowledging the incident. For the notifier it is a
silence file (`silences.json`: signal → until) that the notifier reads before
it posts. The app keeps emitting, so the record stays whole.

**Write order: emit, then CAS.** For install-scoped state, the line is written
first, then the new state is compare-and-swapped into `__app_meta`. If the CAS
loses, because another pass won, the next pass may repeat the line. Delivery is
at least once and never lost.

**Readers see the last pass.** `report.alerts`, the alerts route (D8) and the
notifier read the stored last-pass state, plus the serving instance's own
instance-scoped state labelled `scope: instance`. They never recompute, so what
they show is what was emitted.

### D3 — Install-scoped passes are driven from outside, and run in-request

A 15-minute in-process timer does not run on a host that has scaled to zero.
The gcp pack scales to zero by default (`DEPLOY.md:953-960`), so the silence
alert would page every quiet night. The pass is therefore requested from
outside:

> **CORRECTED 2026-12-11: the reference install is not the case this guards
> against.** MEASURED on `openwop-app-backend` in `openwop-dev`:
> `autoscaling.knative.dev/minScale: 1`, `run.googleapis.com/cpu-throttling:
> false`, `maxScale: 3`. That is ADR 0741's always-allocated CPU and one warm
> instance, which the owner approved as spend in September. An in-process timer
> does run there. Scale-to-zero is the **pack default** (`deploy/gcp/up.sh` sets
> neither `--min-instances` nor `--no-cpu-throttling`), so it is what a
> white-label install gets. The external driver stays the design, because it
> works on both kinds of install and one code path is enough. Two consequences:
> - **P2/P3 on the reference install** may start with the opt-in in-process
>   timer (`OPENWOP_DATA_ALERTS_DRIVER=timer`, the always-on case below). The
>   Scheduler job then becomes a second driver rather than the only one. The
>   slot claim already makes two drivers harmless. Its zero-spend premise no
>   longer depends on an unverified Scheduler free tier.
> - **Open question 9 is scoped to white-label installs** that keep the pack
>   default. The reference install's nightly daemons run.

- **The endpoint.** `POST /host/openwop-app/data-health/alerts/evaluate`
  authenticates with the alerts token (D8). It claims the pass slot, runs
  `buildDataHealthReport` (shallow) and `evaluateAlerts`, emits lines and the
  heartbeat, writes state, and returns `{ ran, slotStartMs, firing }`, all
  **inside the request**. This is the ARCHITECTURE.md rule for work that
  outlives its starter, and the admin cleanup cron's shape (`routes/admin.ts`).
- **The slot** is stored as the slot's start in epoch milliseconds
  (`floor(now / intervalMs) * intervalMs`), not as `now / interval`
  (`storageGrowthGauge.ts:41-44`), so a changed interval still compares
  correctly. A request inside an already-claimed slot returns `ran: false`, and
  a duplicate scheduler call is harmless.
- **The driver per pack** is that pack's own scheduler (D6). An always-on host
  may instead set `OPENWOP_DATA_ALERTS_DRIVER=timer`, which runs the same pass
  on an in-process timer (aws ECS with a desired count of at least 1, azure with
  `minReplicas` of at least 1). The default is `external`.
- **The cost alternative.** Keeping one instance warm makes a timer work on gcp
  too, and is priced as **spend**: about $30–40 a month (`DEPLOY.md:956-957`).
  The user has no budget for it.
- **The free tier.** Cloud Scheduler is understood to include a small number of
  free jobs per billing account. That is **unverified** here, and how many jobs
  the user's billing account already has (the cleanup cron is one, if it was
  created) is **not measured**. P2 measures both.
- **The interval** is 15 minutes (`OPENWOP_DATA_ALERTS_INTERVAL_MIN`, minimum 5),
  shallow report only. Deep-only checks are discussed in D5.

### D4 — Backups: no signal may hide another

The `backups` check in #6722 returns one code. `drill-failed` is tested first, so
a stale backup behind a failed drill becomes a ticket where it should page. And
`reported-stale` merges "the backup is old" with "the report is old", which are
different facts: the second means the reporting job stopped, so the backup is
unobservable.

**Decision.** Two checks, and three distinct codes for age:

| Check | Code | Status | Signal |
|---|---|---|---|
| `backups` | `reported-fresh` | `info` | clear |
| `backups` | `backup-stale` | `attention` | `data.backups.stale` |
| `backups` | `report-stale` | `attention` | `data.backups.report-missing` |
| `backups` | `unobservable`, `unobservable-targets` | `unknown` | unobservable |
| `restore-drill` (new id) | `drill-failed`, `drill-overdue` | `attention` | `data.drill.failed`, `data.drill.overdue` |
| `restore-drill` | `none-reported`, `fresh` | `info` | clear |

This is offered to #6722's author before it merges. If #6722 merges as it is,
P0b makes the split and maps the interim `reported-stale` on `params.stale`
(`'backup'` → stale, `'report'` → report-missing) until then. **Test, either
way:** a failed drill plus a backup 30 hours old, on `small-team`, must page
`data.backups.stale` *and* ticket `data.drill.failed`.

> **Addition 2026-12-16 (#6722 merged as it was; P0a #6763):** the interim
> landed with P0a. `CHECK_CODES.backups` declares `drill-failed`,
> `reported-stale` and `drill-overdue` (`attention`) and `reported-fresh`
> (`info`). The catalog maps `drill-failed` → `data.drill.failed`,
> `drill-overdue` → `data.drill.overdue`, and all of `reported-stale` →
> `data.backups.stale`. A `ParamPredicate` cannot match the string
> `params.stale`, so the report-missing half pages as backup-stale until P0b.
> That over-alerts; it never hides. The masking above (a failed drill hides a
> stale backup) stays until P0b, and the `data drill failed` runbook says so.

> **Addition 2026-12-17 (P0b):** the split landed. `backups` now reports
> `backup-stale` and `report-stale`, and `restore-drill` is its own check
> (`drill-failed`, `drill-overdue`, `fresh`, `none-reported`). The catalog maps
> them as the table above says, and `data.backups.report-missing` joins it
> (ticket on small-team and production). `restore-drill` is reported only on a
> tier with targets: the evaluation tier has no drill schedule, and its
> `backups` check stays `unobservable`. The masking test is
> `test/adr1242-evaluate.test.ts` "no signal may hide another", built through
> the real checks.

### D5 — Thresholds and the full code table

Every threshold names its source. "Chosen" means this ADR picked it. A chosen
threshold is provisional until 30 days of the reference install's lines have
been read (P9). A dash means the signal does not fire on that tier. The tier
columns are `evaluation` / `small-team` / `production`.

**Install-scoped, from checks.** Every attention `(check, code)` pair on `main`,
plus the codes this ADR and #6722 add:

| Check | Code(s) | Signal | eval / small / prod | Threshold and source |
|---|---|---|---|---|
| `backups` | `backup-stale` | `data.backups.stale` | — / page / page | newest reported backup > 25 h; `deploy/recovery-tiers.json`, ADR 1201 D2, ADR 1218 D4 |
| `backups` | `report-stale` | `data.backups.report-missing` | — / ticket / ticket | no report for > 25 h after one was made; ADR 1218 D4 |
| `restore-drill` | `drill-failed` | `data.drill.failed` | — / ticket / page | the newest drill is `FAIL`; ADR 1218 D4 |
| `restore-drill` | `drill-overdue` | `data.drill.overdue` | — / ticket / ticket | > 100 days; ADR 1218 D6 |
| `conversions` | `failing`, `stalled` | `data.conversions.failing` | ticket / ticket / ticket | the status; ADR 1164, ADR 1167 D3 |
| `conversions` | `paused` | `data.conversions.paused` | — / ticket / ticket | paused > 7 days, timed from the install state's `since` for this signal (first pass that saw `paused`); chosen |
| `secret-keys` | `missing-key`, `unreadable` | `data.secrets.unreadable` | ticket / page / page | the status; ADR 1183 |
| `teardown-progress` | `stalled`, `failed-permanent` | `data.teardown.unfinished` | — / ticket / ticket | the status; ADR 1191 |
| `analytics-export` | `behind`, `dead-lettered`, `store-ephemeral`, `engine-unavailable` | `data.analytics.behind` | — / ticket / ticket | the status; ADR 1192 |
| `delete-engine` | `owned-regressed` | `data.delete.regressed` | — / ticket / page | the status; ADR 1235 A3 via ADR 1188 |
| `db-isolation-posture` | `superuser`, `bypassrls` | `data.isolation.posture` | — / ticket / page | the status; ADR 1185 D4 |
| `rls-enforce` | `blocked` | `data.rls.enforce-blocked` | — / ticket / ticket | the status (the single source; the `pg_rls_enforce_blocked` log line is not catalogued); ADR 1185 |
| `rls-enforce` | `other-login-has-access` | `data.rls.enforce-integrity` | — / page / page | another login can read tenant tables; ADR 1185 |
| `rls-enforce` | `marker-ambient`, `other-policies`, `mixed` | `data.rls.enforce-integrity` | — / ticket / page | the status; ADR 1185 |
| `collection-schemas` | `invalid` | `data.schemas.invalid` | — / ticket / ticket | attention only under enforce; ADR 1217 D3 |
| `recovery-tier` | `production-unmet`, `small-team-sqlite` | `data.recovery.tier-unmet` | — / ticket / ticket | the declared tier's promise is not met; ADR 1201 D2a |
| `orphans` | `found`, `unchecked` (`info`, raised) | `data.orphans.found` | — / ticket / ticket | ≥ 1 row in the last scan; ADR 1181 |
| `orphans` | `cross-tenant` (`info`, raised) | `data.orphans.cross-tenant` | ticket / page / page | ≥ 1 row; ADR 1181, an isolation question |
| `delete-engine`, `teardown-walk` | `diff`, `leftover` (`info`, raised) | `data.delete.diff` | — / ticket / ticket | `withDiff` (or `withLeftover`) grew since the last pass. The previous counts live in `__app_meta` key `app-alerts:delete-diff-cursor`; ADR 1188, ADR 1191 |
| `alerting` | `test-stale` | `data.alerting.test-stale` | — / ticket / ticket | > 100 days; reuses ADR 1218 D4's line |
| `storage-growth` | `over-budget` | `data.storage.over-budget` | — / ticket / ticket | **Added by ADR 1221** with its check. Silent until ADR 1221 P6 makes it `attention`. |
| `run-child-integrity` | its non-zero code | `data.run-children.orphaned` | — / ticket / ticket | **Added by ADR 1222** with its check. |
| `run-cost` | `mismatch` | `data.cost.run-mismatch` | — / ticket / ticket | a sampled cost stamp differs from its events on the last daily check. **Added by ADR 1226 P5b** with its check. |
| `contract-steps` | its attention codes | per ADR 1216 | per ADR 1216 | **Added by ADR 1216 P6** with its check. |

**Exempt attention pairs.** These are configuration states, shown by the page
and the ADR 1217 D6 banner rather than raised as incidents. Each exemption is
recorded with its reason:

- `database/sqlite`
- `object-storage/none`
- `secret-wrapping/local`
- `media-bytes/in-database`, which is deep-only and never reached by the
  shallow pass; its configuration half is `object-storage/none`, already exempt.
- `alerting/evaluator-stalled`: it is circular, since a stalled evaluator cannot
  emit. `data.evaluator.silent` carries it.

**Instance-scoped.**

| Source | Signal | eval / small / prod | Threshold and source |
|---|---|---|---|
| `tenant-context/latched-off` | `data.tenant.context-latched` | ticket / page / page | the latch is set (`fireAfter 1`): this process stopped stamping tenant context, an isolation failure; ADR 1189 |
| `tenant-context/deferred` | `data.tenant.context-deferred` | — / ticket / ticket | the status; ADR 1189 |
| `rls-shadow/violations` | `data.rls.violations` | ticket / ticket / page | ≥ 1, this instance (`service.ts:804`, "alert at one") |
| `rls-shadow/not-observable` | `data.isolation.posture` | — / ticket / page | the status; same signal as the posture check |
| `rls-shadow/failed`, `/pending` | `data.rls.reconcile` | — / ticket / ticket | `failed` at once; `pending` after 4 consecutive evaluations (it retries); ADR 1185 |
| log `tenant_scope_refused` | `data.tenant.scope-refused` | ticket / page / page | ≥ 1 in 1 h (`fireAfter 1`); ADR 1185 |
| log `pg_pool_pressure` | `data.pool.pressure` | — / ticket / ticket | ≥ 3 windows of 30 s in 15 min; chosen (one window is normal in a deploy overlap, ADR 0802) |
| log `delete_engine_shutdown_cap_hit` | `data.delete.shutdown-cap` | — / ticket / ticket | ≥ 1; ADR 1188 |
| log `integrity_gauge_failed` | `data.integrity.gauge-failed` | — / ticket / ticket | ≥ 1; ADR 1104 |
| log `surface_rows_gauge` `tenantsAtOrOverTrigger` | `data.storage.tenant-over-trigger` | — / ticket / ticket | > 0; `OPENWOP_SURFACE_ROW_TRIGGER`, ADR 0871 |
| log `tenant_op_lock_fenced` | `data.lock.fenced` | — / ticket / ticket | > 5 in 1 h; chosen. **Added by ADR 1223 (#6728)** with its line. |

> **CORRECTED 2026-12-26 — `data.pool.pressure`: what a window means, and the
> count.** The row above (≥ 3 windows in 15 min) is kept as the history.
>
> *Measured* on the reference install (openwop-dev, 2026-12-26 11:30–14:07Z,
> `OPENWOP_PG_POOL_MAX` 4): 379 `pg_pool_pressure` lines, which is every 30 s
> window. 262 had `maxWaiting` 0 and `samplesWaiting` 0, so no 250 ms sample saw a
> queue. The fraction of samples waiting was 0.000 at p50 and 0.017 at p95, and the
> alert reported observed=30 (all 30 windows), so it could never go quiet. The
> cause: `saturationProbe.ts` marked a window pressured when one `connect()` merely
> STARTED while every connection was busy, which is often a handoff of microseconds.
> 117 windows had a sample see a queue, almost all 1–4 deep, spread through every
> hour. The real bursts (`maxWaiting` 179 at 11:40:42Z and 13:09Z on two
> instances, 526 at 12:40:42Z; mostly `DurableCollection.get < kvGet`) each filled
> **one** window, and the next window was back to ≤ 4.
>
> *Changed:*
> 1. **A window is pressure only when a caller really waited.** The probe times
>    every `connect()` that starts while the pool is full (callback and promise
>    forms; no timer) and counts it only at ≥ 100 ms (`POOL_WAIT_THRESHOLD_MS`).
>    `topCallers` lists only those callers; the line adds `maxWaitMs` and
>    `waitThresholdMs`. A sampled queue makes a window pressured on its own only
>    when `connect` cannot be timed (a pool without it). Where it can, pg-pool
>    queues a caller only in exactly the state the wrapper times, so the timed wait
>    is the direct measure and a sample landing on a sub-100 ms queue is not.
> 2. **The count is 1 window in 15 min, `fireAfter 1`** (was 3 and the default
>    `fireAfter 2`). Under the stricter definition a burst fills one window, and
>    bursts came ~30 min apart, so neither 3 windows nor two consecutive 15-minute
>    passes would ever have seen one. The deploy-overlap reason for 3 (ADR 0802)
>    now holds only if callers really waited ≥ 100 ms in the overlap, which is
>    worth a ticket. `clearAfter 2` and the 6 h re-fire gap still bound the rate.
>
> *Not measured:* how often a healthy window holds a ≥ 100 ms wait. The line's
> `maxWaitMs` measures it from the first deploy. If the ticket is noisy, raise the
> wait threshold, or the count with `OPENWOP_DATA_ALERT_DATA_POOL_PRESSURE`. The
> same day `OPENWOP_PG_POOL_MAX` went 4 → 8 on the reference install (a separate
> env change), so the next lines are not comparable with the ones above.

**Integrity gauges by name.** `integrityGaugeNames()` lists
`commerce-catalog-index`, `cms` and `tutorials`. Their numeric fields have no
declared "bad" direction yet. Each name is therefore an exemption whose reason
is "ADR 1104 declares no failing value", until ADR 1104 or its owning feature
declares one. The ratchet reads `integrityGaugeNames()` after the features
register, so a new gauge needs an entry or an exemption.

> **Addition 2026-12-16 (ADR 1222 landed, #6797):** `run-children` is a fourth
> registered gauge (`retentionSweepDaemon.ts`). It is exempt by name: its
> result is the `run-child-integrity` check, the single source, whose codes
> (`not-run`, `orphans`, `scanning`, `clean`) are never `attention`. ADR 1222
> reports leftover rows as `info` until its P7 cleanup and P8 validation, so the
> gauge has no failing value yet. When P8 gives `orphans` an `attention` status,
> the check gets a catalog entry and this exemption is removed. The pin rises by
> this one name.

> **Addition 2026-12-24 (ADR 1226 P5b):** `run-cost` is a fifth registered gauge
> (`retentionSweepDaemon.ts`), the daily run-cost reconcile. It is exempt by
> name for the reason `run-children` is: its result is the `run-cost` check, the
> single source, and that check's `mismatch` code carries `data.cost.run-mismatch`.
> Alerting on the gauge as well would raise the same fact twice. The pin rises by
> this one name.

> **Addition 2026-12-25 (ADR 1220 P10):** `tenant-index-agreement` is a sixth
> registered gauge (`retentionSweepDaemon.ts`), the daily check that the
> `(ns, tenant_id)` columns and the per-tenant index markers agree. It is exempt
> by name for the reason `run-children` is: its result is the
> `tenant-index-agreement` check, the single source, whose codes are never
> `attention`. ADR 1220 D5 keeps `differ` at `info` until the index has agreed
> for 30 days, so the gauge has no failing value yet. The pin rises by this one
> name.

**Platform-scoped.**

| Source | Signal | Severity | Threshold and source |
|---|---|---|---|
| `SLO_CATALOG` A1 | `slo.http.availability` (`owner: 'slo'`) | per `SLO_CATALOG` (page) on `small-team` and `production`; none on `evaluation` | 5xx share > 0.5% over 15 min, at least 50 requests. The 0.5% and the severity are read from `SLO_CATALOG` and `docs/SLO.md:37`; the window and the floor are chosen. |
| absence of `app_alert_heartbeat` | `data.evaluator.silent` | page on `small-team` and `production` | no heartbeat for 3 intervals (45 min). Chosen: one slow pass or one deploy does not page. |

**The tier rules.** `evaluation` promises nothing (ADR 1201 D1). It never pages,
and its tickets are kept for isolation and unreadable-secret findings, which
are wrong on any install. `small-team` pages only for lost data, broken
isolation, unreadable secrets, a silent evaluator and availability.
`production` also pages on a failed drill and on enforcement integrity.

**Overrides.** An operator may change a *chosen* threshold, never a sourced one,
with `OPENWOP_DATA_ALERT_<SIGNAL>=<n>` (the signal name upper-cased, dots to
underscores). These are read at boot. **An unknown signal name, or an override
of a sourced threshold, fails boot** with the list of valid names, the way an
unknown recovery tier fails closed (ADR 1201 D1b). The doctor prints the
overrides in effect.

**Certify and load runs.** The reference install's certify step loads the
service (CLAUDE.md, the Postgres connection budget), so `data.pool.pressure`
and `slo.http.availability` can fire during it. On the reference install,
`deploy.sh` creates a 30-minute gcp snooze on those two policies before the
certify step, and lets it expire. Snoozes are free, but the command's
availability is **not verified**; P3 checks it. Anywhere else, a pool or 5xx
alert during a load test is expected, and the runbook says so.

### D6 — Delivery per pack: the platform delivers, the app only emits

The app never sends an alert. Each pack wires its platform's alerting to the
D2 names and its scheduler to the D3 endpoint. Each pack's step is **dry-run by
default and prints what it would create**, like `deploy/gcp/up.sh`.

| Pack | Pass driver | Delivery | Spend |
|---|---|---|---|
| **gcp** (reference) | A Cloud Scheduler job every 15 min to the evaluate endpoint, with the token from Secret Manager | `deploy/gcp/alerts.sh` creates the following. Log-based counter metrics: `openwop_app_alert` (filter `jsonPayload.msg="app_alert" AND jsonPayload.state!="resolved"`, labels `signal`, `alert_severity`), `openwop_app_alert_heartbeat`, and **`openwop_tenant_scope_refused` with no labels**. Never a log-match condition on that line, because its `path` can carry ids. Alert-policy conditions: page lines > 0, ticket lines > 0, heartbeat absent 45 min, and A1 from the built-in `run.googleapis.com/request_count` by `response_code_class`, with its threshold generated from `SLO_CATALOG`. One email channel. | **Zero only if P2's pricing check says so.** Email channels and built-in Cloud Run metrics are understood to be free; user-defined log metrics bill above a free allotment. Alert-policy conditions and Scheduler jobs are both **unverified**. If anything would bill, see open question 1. |
| **aws** | EventBridge Scheduler to the evaluate endpoint, or `DRIVER=timer` (ECS desired count ≥ 1) | `deploy/aws/alerts.tf` behind `var.enable_alerts` (default `false`): metric filters on `aws_cloudwatch_log_group.app`, alarms for the four conditions, an SNS topic with an email subscription. | Within the free tier for a handful of alarms, **not verified by a run**. Beyond it, billed per alarm. |
| **azure** | `DRIVER=timer` with `minReplicas` ≥ 1, or a scheduled Container Apps job | `deploy/azure/alerts.bicep` behind `param enableAlerts bool = false`: scheduled-query alert rules on the existing Log Analytics workspace, an action group with email. | **Needs spend** (scheduled-query rules bill per rule). |
| **fly** | The notifier as a scheduled Fly Machine, which also calls the evaluate endpoint | The notifier's webhook; a README step for Fly's health-check notifications. | **Needs spend** (machine seconds). Fly's notification behaviour is **not verified**. |
| **render** | The notifier as a Render cron job | The notifier's webhook; Render's service notifications for liveness. | **Needs spend** (the cron job). Render's notifications are **not verified**. |
| **compose** | The `alert-notify` sidecar (`docker-compose.alerts.yml`), every 15 min: POST evaluate, then GET alerts | `scripts/alert-notify.mjs` keeps no edge state of its own; it reads the stored state, applies `silences.json`, remembers which `(signal, state, since)` it already posted, and posts JSON to `OPENWOP_ALERT_WEBHOOK_URL` (ntfy, Slack-compatible, or any HTTPS webhook the operator owns). A backend that does not answer is a page. | **Zero.** The README states the limit: if the whole host is down, so is the sidecar. |

> **CORRECTED 2026-12-25 (P7):** the fly row is one always-on machine running the loop (Fly schedules are hourly at best), and the render row is a background worker with a disk (a cron job keeps no state). See the P7 record.

**The zero-spend fallback for gcp (`notifier-home`).** The same notifier, on the
steward's home machine under launchd, every 15 minutes against the reference
install. It costs nothing and is weaker: it alerts only while the machine is
awake. The `alerting` check names which delivery form is declared, so the
weaker one is never mistaken for the stronger.

### D7 — Honesty: the `alerting` check, never `ok`

The app cannot see whether a platform policy exists, any more than it can see a
backup (ADR 1167 D2). A new check, `alerting`:

| Code | Status | When |
|---|---|---|
| `off` | `info` | `OPENWOP_DATA_ALERTS=off`. No lines are emitted. |
| `unobservable` | `unknown` | No delivery declared (`OPENWOP_ALERT_DELIVERY` unset). The action names the pack's alert step. Existing installs see this after upgrading. |
| `declared` | `info` | `OPENWOP_ALERT_DELIVERY` is `gcp-monitoring`, `cloudwatch`, `azure-monitor`, `notifier`, `notifier-home` or `otel`, but no receipt has been reported. |
| `tested` | `info` | **The operator reported receiving** both test alerts within 100 days. It means a person said so, not that the app observed delivery. |
| `test-stale` | `attention` | The last reported receipt is older than 100 days. |
| `evaluator-stalled` | `attention` | The last install pass is older than 3 intervals. It is seen only while serving, and is exempt from emission (D5). |

**The test alert.** `POST /host/openwop-app/data-health/test-alert`. It requires
a superadmin session and passes the cookie-session CSRF check. It is audited
(`data_health.alert_test`) and limited to one call per 5 minutes. It sits
outside the `alerts` public subtree on purpose, so it can never be reached with
the alerts token. It emits **two** lines, `data.alerting.test-page` (`page`) and
`data.alerting.test-ticket` (`ticket`), because the two severities take
different routes on most packs. `scripts/alert-test.sh` calls it. The operator
reports receipt of each to the ADR 1218 D4 route as
`{ "kind": "alert-test", "at": "<emitted>", "receivedAt": { "page": "…", "ticket": "…" } }`.
The gap between emission and receipt is the **timed drill** A+ condition 4
asks for. This project's own drills are recorded in
`docs/qualification/alert-drills/`.

**Pack READMEs.** Each gains an "Alerts" section with one of two sentences:
"Alerts: delivered by `<mechanism>`, tested `<date>`, record
`docs/qualification/alert-drills/<file>`", or "Alerts: unobservable on this
pack until `<what is missing>`". A pack never says "delivered" without a record
that exists (D9, item 7).

**Never page from inside a gate.** The app emits lines and nothing else, and no
gate creates a platform policy. The scripts that could deliver refuse under a
gate:

- P5 makes `scripts/ci.sh` export `OPENWOP_IN_GATE=1`, which `merge-train.sh`,
  certify and every child process inherit.
- `alert-notify.mjs` and `alert-test.sh` exit non-zero without sending when
  `OPENWOP_IN_GATE` or `CI` is set.
- The app's emitter and evaluate endpoint emit nothing when `OPENWOP_IN_GATE` is
  set. The evaluate endpoint answers `{ ran: false, reason: 'gate' }`. The
  emitter also does not start under vitest or `memory://` storage.
- A text test asserts that `ci.sh` exports the marker. A behaviour test asserts
  the refusals.

The guard is a marker the deliverers check, not a list of scripts that must not
mention them. A new gate script cannot route around it.

**The release bus is not an alert channel.** Production alerts never publish to
it (ADR 0991): it coordinates releases between sessions, and an operator's
install has no bus. The cost sentinel's `--bus` remains steward tooling about
the steward's own spend, outside this catalog.

### D8 — The alerts routes: token-only, a uniform 404, and no hand-rolled secrets

`middleware/auth.ts:1634-1650` turns an unknown bearer into a 401, or a
cookie fall-through, before any handler runs. So the token routes must sit on a
declared public path, and must do their own check:

- **Paths.** `GET /host/openwop-app/data-health/alerts` and
  `POST /host/openwop-app/data-health/alerts/evaluate`. The `data-health`
  feature declares exactly the `/host/openwop-app/data-health/alerts` subtree as
  public, through ADR 0915. `/data-health` itself and `/data-health/test-alert`
  stay session-authenticated.
- **Token only.** No session is consulted. Superadmins read `report.alerts` from
  the existing `GET /host/openwop-app/data-health`.
- **The secret** is `OPENWOP_ALERTS_TOKEN`, read with `readSecretEnv`, so it can
  come from Secret Manager the way `OPENWOP_ADMIN_TOKEN` does. At boot it is
  hashed with `hashToken()`. Each request hashes the presented bearer and
  compares the two with `timingSafeEqual`. It is a separate secret from the admin
  token, because the alerts token can do much less.
- **The alternative** is a revocable token on `host/capabilityToken.ts`, issued
  from the Data Health page. It is weighed in open question 6. Nothing is
  hand-rolled under `features/`, which the `capability-token-tripwire` test
  forbids.
- **Uniform 404.** No token, a wrong token and an unset variable all answer the
  same 404, with the same body and no audit row. The rate limiter's existing
  per-IP budget applies.
- **The body** of the GET is
  `{ evaluatedAt, slotStartMs, tier, alerts: [{ signal, severity, scope, state, since }] }`,
  from stored state: catalog names only, with no `detail`, `params` or tenant
  data.
- **The route test** runs through the real auth middleware, not a mounted
  handler. It asserts:
  - a 404 for each of the three refusal cases;
  - that `/data-health` still refuses the token;
  - that `/data-health/test-alert` refuses the token;
  - that a cookie-only request to `/alerts` gets a 404.

### D9 — Proof: a ratchet nobody can step around

`backend/typescript/test/adr1242-alert-coverage.test.ts`:

1. **`code` is typed per check id.** `service.ts` exports `CHECK_CODES`, a
   const map `{ [checkId]: { [code]: DataHealthStatus } }`, and `DataHealthCheck`
   becomes a union over it, so `tsc` refuses a code its id does not declare. The
   test also scans `features/data-health/` for every `id`/`code` literal pair,
   including codes chosen by a ternary, and asserts that each is in
   `CHECK_CODES`. A computed status such as `analytics-export/engine-unavailable`
   is declared with both statuses.
2. **Every attention pair fires or is exempt.** For each `(id, code)` that
   `CHECK_CODES` can mark `attention`, the catalog names it, or
   `ALERT_EXEMPTIONS` does with a reason and an ADR. The D5 table is that list.
3. **Exemptions are shrink-only.** The list has a pinned length that can only
   go down without a new ADR row. It holds check codes, log `msg`s and gauge
   names, nothing else (the cost sentinel is not one of them).
4. **Every log-sourced signal's `msg` exists in `src/`,** and every
   `integrityGaugeNames()` entry has an entry or an exemption.
5. **Every signal names a runbook heading** in `docs/runbooks/data-alerts.md`,
   through `githubAnchor()`.
6. **No forbidden field** on an `app_alert` line: a closed allow-list, checked
   against `FORBIDDEN_LABELS`, with `path` and `tenantId` named explicitly.
7. **Pack parity.**
   - `alerts.sh`, `alerts.tf` and `alerts.bicep` are read as text. Their
     filters name exactly `app_alert`, `app_alert_heartbeat` and the label-free
     `tenant_scope_refused` metric.
   - Their severities are exactly `page` and `ticket`.
   - The A1 threshold equals `SLO_CATALOG`'s.
   - Each README's "Alerts" section is one of the two D7 forms, and a
     "delivered" form names a drill record file that exists.
8. **The gate marker.** `ci.sh` exports `OPENWOP_IN_GATE=1`. The notifier, the
   test script and the evaluate endpoint each refuse under it.

When ADR 1216, 1221, 1222 or 1223 adds a check, code or log line, it lands with
its catalog entry or exemption, or item 1 or 2 fails.

### D10 — The runbook

`docs/runbooks/data-alerts.md` has one heading per signal, in the shape of
`slo-alerts.md`: what fired, what to check in order, what not to do, and when
it is not an incident. It includes "during a certify or load run" for the pool
and availability signals. It ships in the bundle. `slo-alerts.md` gains one
line pointing to it.

## Alternatives weighed

- **A new monitoring feature package with its own checks.** Rejected: a second
  evaluator beside Data Health is the parallel system the architecture contract
  forbids.
- **An in-process timer for the pass.** Rejected as the default, because it does
  not run on a host that has scaled to zero and would page every quiet night.
  Kept as `DRIVER=timer` for always-on hosts.
- **A warm instance on gcp.** Spend, about $30–40 a month; the user has no
  budget for it.
- **Metrics as the primary channel.** Rejected for now: there is no reader
  without a collector.
- **The app sends email or webhooks itself.** Rejected: an app cannot page
  about its own death, and it would put an outbound effect and its credentials
  into every install.
- **One log line per check.** Rejected: dozens of filters per pack, re-edited
  for every new check.
- **A data-specific channel name (`data_alert`).** Rejected after review: the
  SLO panel's page alerts need the same path, and two channels would drift.
- **A log-match alert on `tenant_scope_refused`.** Rejected: its `path` can carry
  ids into an email. A label-free log metric counts it instead.
- **Map `unknown` to a page.** Rejected: nobody can act on it.
- **Level-triggered lines.** Rejected: a counting platform would re-page every
  pass.
- **A superadmin session for the notifier.** Rejected: the widest credential on
  the host, sitting in a sidecar.
- **Use the release bus.** Rejected (D7).

## Phased plan

Each phase is one PR, gateable alone. The reference install (gcp, `small-team`)
has real alerts at the end of P3 **if P2's pricing check finds zero spend**. If
it does not, it has the `notifier-home` fallback at the end of P5, and the user
decides on the rest.

| Phase | What | Test, and the sabotage that reddens it | Rollback | Blocked on |
|---|---|---|---|---|
| P0a | D1 catalog for the codes on `main` today; `CHECK_CODES` and the typed `code`; `evaluateAlerts`; the D9 ratchet, items 1–6; the runbook skeleton | `adr1242-alert-coverage.test.ts`; `adr1242-evaluate.test.ts`, covering each D1 mapping row, each tier rule and each damping parameter. Sabotages: add a code by ternary without declaring it (item 1 red); drop `tenant-context/latched-off` from the catalog (item 2 red); make `ok` fire (evaluate red). | Revert. Nothing is emitted. | — |
| P0b | The D4 backups split (`backups`, `restore-drill`, three age codes) and their catalog entries | The masking test: failed drill plus a backup 30 h old on `small-team` pages `data.backups.stale` and tickets `data.drill.failed`. Sabotage: test `drill-failed` first in one check again (red). | Revert to the interim `params.stale` mapping. | #6722 merged, or its author takes the split |
| P1 | D2 and D3: the evaluate endpoint (behind a temporary superadmin-only guard until P5), the install state and slot in epoch ms, emit-then-CAS, damping, the instance-scoped evaluation for check-sourced signals, `app_alert`, the heartbeat, the transitions counter, the D7 `alerting` check in four locales, `report.alerts` from stored state, the boot check on overrides. **Read the reference service's min-instances and CPU-throttling setting** (`gcloud run services describe`, read-only), and measure the shallow report's duration on its data shape. Record both. | First breach with `fireAfter 2` → no line; second → `firing`; same → none; 24 h → `reminder`; two clean → `resolved`; a re-fire inside the gap → none; a restarted process never emits `resolved`; two concurrent passes in one slot → one runs. Sabotages: CAS before emit, with the emit failing (the at-least-once case red); store the slot as `now / interval` and change the interval (slot case red); return `ok` for `tested` (red); add `path` to the line (item 6 red); an unknown override name boots (red). | `OPENWOP_DATA_ALERTS=off`, then revert. Older binaries ignore the `__app_meta` keys. | P0a |
| P2 | gcp `alerts.sh` (dry run by default) with the Scheduler job, the three log metrics, four conditions and the email channel; gcp README "Alerts"; the pricing check (alert-condition SKUs, the log-metric allotment, Scheduler free jobs and the account's existing job count) | `scripts/test-gcp-alerts.sh` with a fake `gcloud` (the `test-release-bus.sh` pattern): the printed filters, the label-free `tenant_scope_refused` metric, the A1 threshold from `SLO_CATALOG`, and that a dry run changes nothing. Sabotage: rename `app_alert` in the catalog but not in the script (item 7 red). | `alerts.sh --remove`; revert. | P1; P5 for the alerts token the Scheduler job sends |
| P3 | Apply P2 to the reference install; set `OPENWOP_RECOVERY_TIER` and `OPENWOP_ALERT_DELIVERY`; run the two-severity alert test and record it; the certify snooze in `deploy.sh` | The recorded drill: emit-to-inbox times for page and ticket, in `docs/qualification/alert-drills/`. **Sabotage on the real policy:** pause the Scheduler job (or set `OPENWOP_DATA_ALERTS=off`) for 45 minutes, observe `data.evaluator.silent` arrive, then resume. Snooze check: a certify run raises no page. | `alerts.sh --remove`; resume the job. | P2 with zero spend measured (else open question 1); the user's yes for the live monitoring change, the env change and the notification address |
| P4 | Instance-scoped log signals: `alertSignalWindow.ts` and the counter calls at `tenant_scope_refused`, `pg_pool_pressure`, `delete_engine_shutdown_cap_hit`, `integrity_gauge_failed` and the `surface_rows_gauge` trigger | Window counts and thresholds per D5; two `pg_pool_pressure` windows do not fire, three do. *(Corrected 2026-12-26: one window fires; see the D5 correction.)* Sabotages: count one window as three (red); remove the counter call at `errorEnvelope.ts:188` (behaviour test red). | Revert; the lines stay as today. | P1 |
| P5 | D8 token routes and their public-path declaration; `OPENWOP_ALERTS_TOKEN`; the test-alert route; the `alert-test` report kind; `OPENWOP_IN_GATE` in `ci.sh`; `alert-notify.mjs`, `alert-test.sh` and `silences.json`; `docker-compose.alerts.yml`; the compose README | The D8 route test through the real middleware. The test route: superadmin, CSRF, audit, rate limit. Notifier: dedupe, silences, refusal under the gate marker. Sabotages: answer 401 instead of 404 for a wrong token (red); return `params` in the body (red); let the notifier send with `OPENWOP_IN_GATE=1` (red). Compose drill on the home machine under Colima through `heavy.sh`, recorded. | Remove the overlay; unset the token (the routes 404); revert. | P1; ADR 1218 P5 (#6722) for the report route |
| P5h | The `notifier-home` fallback, only if P2 finds spend | A recorded drill against the reference install from the home machine. | Unload the launchd job. | P5; open question 1 decided that way |
| P6 | aws `alerts.tf` (`enable_alerts=false`) with the EventBridge driver, and azure `alerts.bicep` (`enableAlerts=false`); parity item 7; READMEs in the "unobservable until" form | Template text tests in the style of `adr1201-deploy-pack-tiers.test.ts`. Sabotage: default `enable_alerts` to `true` (red). | Revert; set the flag to false on a deployed stack. | P1, P2 (the shape it mirrors), P5 (the token) |
| P7 | fly and render: the notifier as a scheduled machine or cron job; READMEs | Template text tests. Sabotage: a README saying "delivered" with no record file (item 7 red). | Revert. | P5 |
| P8 | Funded drills on aws, azure, fly and render; `production`-tier rows | Recorded drills per pack. | Remove the alert resources. | A funded install |
| P9 | Reset the "chosen" thresholds from 30 days of the reference install's lines; record the reading | The reading, committed with the change; the P0a evaluate tests pin the new numbers. | Revert the numbers. | P3 plus 30 days |

## A+ exit test

1. Every `(check id, attention code)` pair is typed, and maps to a signal or a
   reviewed exemption. The ratchet goes red on a new pair without one.
2. On the reference install, a page and a ticket test alert were each reported
   received, with their times recorded.
3. The real heartbeat-absence policy fired when the pass was stopped.
4. A failed drill with a stale backup pages.
5. Compose is recorded as delivered by the notifier, with a drill record.
6. The other four packs say "unobservable until a funded install" or name a
   record.
7. *(Plan: "every aspect is Observed on every pack".)* Not reachable without
   spend. Per aspect, the grader's evidence is the signal, its threshold and
   source from D5, the gcp policy and the P3 drill. A pack without a drill is
   `not-evidenced (needs a funded install)`, which caps that aspect on that pack
   (ADR 1216 D7).

## Evaluation matrix

| Question | Answer |
|---|---|
| Feature package / owner | No new package. The catalog, evaluator, routes and `alerting` check belong to the always-on `data-health` feature. The A1 entry is owned by the SLO catalog. The window counter is in `observability/`. Pack steps go in `deploy/`, scripts in `scripts/`. |
| Toggle or flag | No feature toggle. New env: `OPENWOP_DATA_ALERTS` (default on; `off` stops all lines); `OPENWOP_DATA_ALERTS_DRIVER` (`external` by default, or `timer`); `OPENWOP_DATA_ALERTS_INTERVAL_MIN` (15); `OPENWOP_ALERT_DELIVERY` (a declaration only); `OPENWOP_ALERTS_TOKEN` (a secret; unset means 404); `OPENWOP_DATA_ALERT_<SIGNAL>` (chosen thresholds only; an unknown name fails boot); `OPENWOP_IN_GATE` (set by the gate). Notifier: `OPENWOP_ALERT_WEBHOOK_URL`. |
| Workflow / node pack / agent pack / chat | None. No AI exchange. |
| Public surface | `GET` and `POST` under `/host/openwop-app/data-health/alerts`, token-only, a feature-declared public path (ADR 0915), with a uniform 404. `POST /host/openwop-app/data-health/test-alert` (superadmin, CSRF, audited). One report kind on the ADR 1218 D4 route. `alerts` on the existing report. |
| RBAC and tenant isolation | The token is a separate secret, hashed and compared in constant time, and never reaches session routes. No tenant id, user id, row or path appears on any line, metric or body. |
| Replay / fork safety | Untouched. |
| Frontend | The Data Health page renders `alerting`, an "Alerts" list from `report.alerts`, and a "Send test alerts" button, in en, es, fr and pt-BR. No new page. |
| Spend | Zero on the reference install if P2 says so, otherwise the `notifier-home` fallback. aws within free tier (unverified); azure, fly and render need spend. A warm gcp instance (about $30–40 a month) is the rejected alternative. |

## RFC verdict

Host-extension only. Routes under `/host/openwop-app/*`, two log line names, one
counter in the host's `openwop.*` catalog, deploy templates and scripts. No
run-event field, capability flag, endpoint contract or normative `MUST`, and
nothing is advertised in `/.well-known/openwop`. Confirmed by the architect
review. No RFC.

## Existing installs and white-label

- **Upgrade.** Instance-scoped lines begin with the release. Install-scoped
  passes run only when something calls the evaluate endpoint, which needs
  `OPENWOP_ALERTS_TOKEN`, or with `DRIVER=timer`. Nothing reaches a person until
  the operator runs their pack's alert step. Delivery is opt-in, and so are the
  install passes. Instance lines are on by default, because they are only log
  lines.
- **What an operator sees.** `alerting` reads `unobservable` (`unknown`), which
  never fails the doctor and does not raise the banner. Signals already true on
  the first pass emit `firing` once; the upgrade note says so.
- **Volume.** About 96 heartbeat lines a day per install once passes run, plus
  transitions.
- **SQLite and `evaluation`.** Nothing pages (D5); `alerting` says what it
  would take.
- **Turning it off.** `OPENWOP_DATA_ALERTS=off`.
- **Release notes.** The release with P1 carries an "Upgrading from" block (ADR
  1216 D8, ADR 1217 D6): the two line names, the env variables, the `alerting`
  check, and "run your pack's alert step". The release with P5 adds the token
  and the public path. Each pack phase adds its line.
- **White-label.** Each pack ships its alert step with the honest README
  sentence. "Delivered" needs a drill record that exists (D9, item 7).

## Plan-vs-architecture corrections

1. **"Data Health check outcomes (ok / info / attention / failed)".** The
   statuses are `ok`, `attention`, `unknown`, `info` (`service.ts:59`). `failed`
   is a code, not a status.
2. **"Alert from Data Health".** Data Health is read, not changed. The one
   exception is D4's backups split, which fixes a masking bug rather than adding
   an alert.
3. **REC-7 "page on a stale backup".** The app sees only a reported backup age
   (ADR 1218 D4). This ADR delivers its `attention` as a page on `small-team`
   and above. A backup nobody reports stays unobservable.
4. **RET-6 "alert on growth".** Silent until ADR 1221 P6.
5. **QUA-6 / WL-17 (alerting row).** gcp (if the pricing check allows) and
   compose are reachable at zero spend. The other four need a funded install.

## Open questions

- [ ] **1. Do Cloud Monitoring alert conditions or the Scheduler job bill on the
      user's account?** Not measured. *Decision:* P2 reads the SKUs and counts
      the account's existing Scheduler jobs before anything is created. If
      anything bills, P5h's `notifier-home` fallback is used, and the user
      decides whether to pay for the gcp policies.
- [ ] **2. Where do the reference install's emails go?** *Decision:* the user
      gives an address at P3. It is held only in the notification channel.
- [ ] **3. The reference service's min-instances and CPU-throttling setting.**
      Not re-measured. *Decision:* P1 reads them. The design does not depend on
      the answer: the external driver works either way.
- [ ] **4. Is the shallow report cheap enough every 15 minutes?** *Decision:* P1
      measures it. If a pass takes over 2 s, the interval becomes 60 minutes and
      the absence window 3 hours, and D5 is corrected.
- [ ] **5. `info` integrity codes as tickets?** *Decision:* yes (D5); revisit at
      P9.
- [ ] **6. A `readSecretEnv` secret or a revocable `capabilityToken.ts` token?**
      *Decision:* the secret, matching the admin-token precedent and the
      Scheduler's static header. Revocation is rotation. Revisit if an operator
      needs per-notifier tokens. The review lane reviews P5 either way.
- [ ] **7. The chosen thresholds.** *Decision:* provisional; P9 resets them.
- [ ] **8. Fly and Render behaviour.** *Decision:* "unobservable until" a drill
      (P8).
- [ ] **9. Stale nightly results.** The checks for orphans, growth and
      integrity read results that their own in-process daemons produce. On a
      host that scales to zero, those daemons may not run either. *Decision:* out
      of scope here. Each such check already reports `not-run`. A follow-up ADR
      decides whether those daemons need the same external driver.
      *Scoped 2026-12-11:* this affects only installs that keep the gcp pack's
      scale-to-zero default (and Fly or Render equivalents). The reference
      install runs warm with CPU always allocated (ADR 0741, measured, D3
      correction). The follow-up ADR should cover the daemons listed in the
      ARCHITECTURE.md seam row "Work that OUTLIVES the thing that started it":
      the orphan scan, storage growth, integrity gauges, the retention sweep, and
      the run-child gauge once ADR 1222 lands.

## Amendments this ADR makes

- **ADR 1167, D3.** Add: "> **Addition 2026-12-11 (ADR 1242):** new checks
  `alerting` (never `ok`) and `restore-drill`; `backups` splits its stale code
  into `backup-stale` and `report-stale` (ADR 1242 D4). The report gains
  `alerts`, read from stored alert state."
- **ADR 1167, D6.** Add: "> **Addition 2026-12-11 (ADR 1242 D6):** the doctor
  still sends nothing. `scripts/alert-notify.mjs` is a separate, opt-in script."
- **ADR 1218, D4.** Add: "> **Amended 2026-12-11 (ADR 1242 D4):** a failed drill
  must not hide a stale backup. The drill outcomes move to a `restore-drill`
  check, and `reported-stale` splits into `backup-stale` and `report-stale`. The
  route accepts a third kind, `alert-test`."
- **ADR 1218, D8.** Add: "> **Addition 2026-12-11 (ADR 1242):** a pack's
  qualification gains a fourth row, alerting: a recorded two-severity
  alert-test drill."
- **ADR 1216, P6.** Add: "> **Addition 2026-12-11 (ADR 1242 D9):** the
  `contract-steps` check lands with its `CHECK_CODES` entry and an alert-catalog
  entry or exemption."
- **ADR 1221, D8.** Add: "> **Addition 2026-12-11 (ADR 1242 D5):** the
  `storage-growth` check lands with its catalog entry, `data.storage.over-budget`.
  The `namespace_over_budget` line is not separately catalogued."
- **ADR 1222, P2.** Add: "> **Addition 2026-12-11 (ADR 1242 D5):**
  `run-child-integrity` lands with its catalog entry,
  `data.run-children.orphaned`."
- **ADR 1223.** Add: "> **Addition 2026-12-11 (ADR 1242 D5):**
  `tenant_op_lock_fenced` lands with its catalog entry, `data.lock.fenced`
  (instance-scoped, > 5 in 1 h, provisional)."
- **`docs/runbooks/slo-alerts.md`.** One line pointing to
  `docs/runbooks/data-alerts.md`, and the corrected name of its anchor test.

## Implementation record

| Phase | Date | What landed | Tests | Commit / PR |
|---|---|---|---|---|
| P0a | 2026-12-11 | `CHECK_CODES` and the typed `DataHealthCheck` union in `service.ts`; `features/data-health/alertCatalog.ts` (24 signals, 8 pinned exemptions, `evaluateAlerts`, the `app_alert` line shape, `parseAlertOverrides`); `docs/runbooks/data-alerts.md` (one section per signal). Nothing is emitted. | `test/adr1242-alert-coverage.test.ts` (D9 items 1–6), `test/adr1242-evaluate.test.ts`. **Not run when written**: the authoring machine's heavy slot was reserved. Verification is listed in the PR. | this PR |
| P0b | 2026-12-17 | D4: `backupsCheck` judges only the backup report (`backup-stale`, `report-stale`); new `restoreDrillCheck` (`restore-drill`: `drill-failed`, `drill-overdue`, `fresh`, `none-reported`), pushed only when the tier has targets. Catalog: `data.backups.stale` → `backup-stale`; new `data.backups.report-missing` → `report-stale` (ticket); `data.drill.*` → `restore-drill`. Runbook sections updated, one added. Data Health page: two backups cases and four restore-drill cases in four locales. | `test/adr1242-evaluate.test.ts` (D4 masking, report-missing), `test/adr1167-data-health.test.ts` (both outcome tables), `test/adr1242-alert-coverage.test.ts` (counts 25 / 37 / 29), `frontend/react/src/settings/__tests__/dataHealthPage.test.tsx`. | this PR |

> **P0a decisions (2026-12-11).** Decisions the ADR left open, or that
> implementation changed. Status stays `Proposed` until the ADR's own PR merges.
>
> 1. **`CHECK_CODES` is typed in `service.ts`, and the source scan is kept as
>    well.** The map is `{ [checkId]: { [code]: readonly DataHealthStatus[] } }`.
>    A computed status (`analytics-export/engine-unavailable`,
>    `collection-schemas/invalid`) lists both statuses. `DataHealthCheck` is now a
>    union over it, so `tsc` refuses an undeclared code. Only one line of check
>    code changed: the `owned-regressed` rewrite restates `id: 'delete-engine'`
>    after `...prior`. `prior` was found by that id, so the value is the same and
>    behaviour is unchanged. The D9 item 1 scan parses `features/data-health/`
>    with the TypeScript parser, not a regex, and asserts the map *equals* what
>    the checks build: ids, codes and statuses, ternaries paired branch by branch.
>    So a declared code that nothing builds is red too.
> 2. **A check source is a list of matches.** D5 maps several checks onto one
>    signal (`data.isolation.posture`, `data.delete.diff`). It also gives one
>    signal two severities (`data.rls.enforce-integrity`: `other-login-has-access`
>    pages on small-team, the rest ticket) and two fire-afters
>    (`data.rls.reconcile`: `failed` 1, `pending` 4). So D1's
>    `{ checkId, codes, when? }` became `match: [{ checkId, codes, when?, severity?,
>    raise?, fireAfter? }]`. `raise` is the required reason for raising an
>    `info`-only code (D1).
> 3. **`evaluateAlerts(report, tier, now, ctx?, opts?)`.** `ctx` carries what a
>    pure function cannot know, and P1 fills it from stored state:
>    - `previous`: the numeric params of the last pass, for the `grew`
>      predicate (`data.delete.diff`). With no previous reading the first pass is
>      a baseline and reports `pending`.
>    - `since`: the first pass that saw each signal's condition, for `held-for`
>      (`data.conversions.paused`).
>    - `overrides`: the parsed overrides.
>
>    The function covers check-sourced signals of **both** scopes, and
>    `opts.scope` filters to one. D1 said "install-scoped", but D2's
>    instance-scoped check signals need the same mapping, and a second mapping
>    would drift. Its input is structural (`AlertInputCheck`), so a stored or
>    wire report needs no cast. It returns `firing` (one per signal, highest
>    severity), `pending`, `quietOnTier`, `exempt`, `unobservable` and
>    `unmapped`. The last is an `attention` outcome with no entry, reported and
>    never given a severity.
> 4. **`data.conversions.failing` does not fire on `evaluation`.** D5's row says
>    ticket, but D5's tier rule keeps evaluation tickets for isolation and
>    unreadable secrets only. The rule wins, because the row was the only one to
>    break it.
> 5. **`data.schemas.invalid` is instance-scoped.** D5 listed it as
>    install-scoped. `collection-schemas` counts this process's writes since it
>    started (CS-2), so by D1's own definition it is an instance fact.
> 6. **`orphans/found` with cross-tenant rows also raises
>    `data.orphans.cross-tenant`.** `found` wins first in the check, so a scan with
>    both orphans and cross-tenant rows reported only `found`. The match uses
>    `params.crossTenant > 0`, which is D4's "no signal may hide another" applied
>    here.
> 7. **Gauges are read by source scan, not `integrityGaugeNames()`.** Calling it
>    "after the features register" means booting features in a unit test. The
>    ratchet scans `src/` for `registerIntegrityGauge('<literal>'` instead, and
>    asserts that every call site passes a literal, so the scan cannot be stepped
>    around.
> 8. **Log signals carry their count in `threshold.value`**, not a separate
>    `atLeast`, so an override has one place to land. `surface_rows_gauge` takes
>    a `field` (`tenantsAtOrOverTrigger`). Each threshold also carries a `unit`.
> 9. **Override names turn dashes into underscores as well as dots**
>    (`OPENWOP_DATA_ALERT_DATA_POOL_PRESSURE`). The ratchet asserts the names are
>    unique. An unknown name is refused whatever its value. Only
>    `data.conversions.paused` and `data.pool.pressure` are chosen, so only they
>    can be overridden. `parseAlertOverrides` throws; P1 wires it into boot.
> 10. **Exemptions at P0a: 8, pinned.** These are `database/sqlite`,
>     `object-storage/none`, `secret-wrapping/local`, `media-bytes/in-database`,
>     the log line `pg_rls_enforce_blocked`, and the gauges
>     `commerce-catalog-index`, `cms` and `tutorials`.
>     `alerting/evaluator-stalled` lands with P1's `alerting` check and raises
>     the pin to 9 under D5's existing row. The pin is shrink-only: removing a
>     dead entry stays green, and adding one is red.
> 11. **Left out until their source exists:**
>     - `data.backups.*` and `data.drill.*` (#6722 / P0b);
>     - `data.storage.over-budget` (ADR 1221);
>     - `data.run-children.orphaned` (ADR 1222);
>     - `contract-steps` (ADR 1216 P6);
>     - `data.lock.fenced` (ADR 1223);
>     - `data.alerting.test-stale` and `data.evaluator.silent` (P1, with the
>       `alerting` check and the heartbeat).
>
>     A test pins their absence and the catalog's size (24).
> 12. **Runbook headings** are the signal name with dots as spaces
>     (`data pool pressure`). They use letters, digits, spaces and hyphens only,
>     the `slo-alerts.md` rule. The ratchet holds headings and signals in
>     bijection.
>
> **Found, not fixed (open for P1).** `secret-keys` is computed on the **deep**
> report only (`buildDataHealthReport`, inside `if (opts.deep)`). The shallow
> pass D3 runs never sees it, so `data.secrets.unreadable` cannot fire from the
> install pass as designed. That is the same situation as `media-bytes`, which
> D5 exempts for being deep-only. But this signal pages on small-team, so it
> must not be exempted. P1 decides between two options: move the key census
> (one grouped count, no row reads) into the shallow report, or run a deep
> pass at a longer interval. Until then the catalog entry stands, and the
> runbook section says so.

## P1a record (2026-12-17)

P1 is split in two PRs so each can be reviewed and gated on its own:

- **P1a (this record):** the install-scoped pass. `features/data-health/alertState.ts`
  (the slot, damping, the edge state, the cursors; pure) and `alertPass.ts`
  (claim, evaluate, step, emit, then CAS). `POST /host/openwop-app/data-health/alerts/evaluate`
  behind `requireSuperadmin` until P5. The `openwop.app_alert.transitions`
  counter. The boot check on `OPENWOP_DATA_ALERT_*` overrides and
  `OPENWOP_DATA_ALERTS_INTERVAL_MIN`. `OPENWOP_DATA_ALERTS=off` and the
  `OPENWOP_IN_GATE` refusal (the evaluate route answers `{ ran: false, reason }`).
- **P1b (next):** the D7 `alerting` check in four locales, `report.alerts` from
  the stored state, the instance-scoped check-sourced evaluation (`rls-shadow`,
  `tenant-context`), the deep-only `secret-keys` question, and the two
  measurements (the reference service's scaling settings, the shallow report's
  duration).

Decisions P1a made:

1. **The state lives in the key-value store, not `__app_meta`.** D2 and D3 name
   `__app_meta` key `app-alerts:install-state`. The slot claim and the write-back
   both need a compare-and-swap, and `Storage.getAppMeta`/`setAppMeta` have none.
   The key is the same, in `kvGet`/`kvCompareAndSwap`, the storage-growth gauge's
   lease shape (`host/storageGrowthGauge.ts`). An older binary never reads it.
2. **The `grew` cursor is inside the install state,** not in a second key
   (`app-alerts:delete-diff-cursor` in D5). One CAS moves the cursor and the
   edges together; two keys could tear, and a torn cursor either fires a `grew`
   signal twice or swallows it.
3. **The slot is claimed by a CAS before the pass runs,** and the result is
   CAS'd over the claim. Two requests in one slot: one runs. If the final CAS
   loses (a later slot claimed meanwhile), the later pass starts from the
   pre-pass edges and may repeat a line: at least once, never lost (D2).
4. **A signal escalating from `ticket` to `page` while firing writes a new
   `firing` line.** D2 does not say. A page takes a different route on most
   packs, so a reminder 24 h later would be too late.
5. **Held signals.** A signal whose check is `unknown` this pass, or whose
   condition waits for a baseline or a held-for duration, holds its edge: it
   neither counts as a breach nor as clean (D1).
6. **An unreadable stored state starts empty** and logs
   `app_alert_state_unreadable`. Empty can only miss a `resolved`, never invent
   one.

| Phase | Date | What landed | Tests | Commit / PR |
|---|---|---|---|---|
| P1a | 2026-12-17 | `alertState.ts`, `alertPass.ts`, the evaluate route (superadmin), the transitions counter, the boot check | `test/adr1242-alert-pass.test.ts`: damping, reminder, resolve, re-fire gap, restart, held, escalation, one pass per slot under concurrency, interval change, emit-then-CAS, off and gate, the route (403, one run per slot). Sabotages: CAS before emit (red: the at-least-once case); slot stored as `now / interval` (red: two slot cases). | this PR |

## P1b record (2026-12-17)

**What landed.** The D7 `alerting` check (`off`, `unobservable`, `declared`,
`evaluator-stalled`) in `service.ts`, with the Data Health page's text in en,
fr, es and pt-BR. `report.alerts` (`lastPassAt`, `intervalMinutes`, `firing`),
read from the stored install state and never recomputed, and an "Alerts"
section on the page that shows it once a pass has run. The boot check now also
refuses an unknown `OPENWOP_ALERT_DELIVERY` and a bad
`OPENWOP_DATA_ALERTS_CENSUS_HOURS`.

Decisions P1b made:

1. **`secret-keys` (open question, D5).** The census reads and opens every
   stored secret (`countRowsByKeyId`), so it is not a grouped count and does
   not belong in a 15-minute shallow report. The install pass runs it itself,
   at most every `OPENWOP_DATA_ALERTS_CENSUS_HOURS` (default 6), stores the
   result in the install state (`census`), and reuses it on the passes between.
   Damping still counts every pass, so an unreadable secret pages on the second
   pass after the census sees it, not 12 hours later. The page keeps the census
   deep-only. `secretKeysCensusCheck` is the one function both call.
2. **`tested` and `test-stale` wait for P5,** which adds the `alert-test`
   report. Until then a declared delivery reads `declared`: a person's
   declaration, which the check says in so many words.
3. **`evaluator-stalled` needs a pass to have run.** A declared install where
   no pass ever ran reads `declared` with "No alert pass has run yet". The
   platform's heartbeat-absence condition (`data.evaluator.silent`, P2) is what
   catches a driver that never started.
4. **The `alerting/evaluator-stalled` exemption** (D5 names it) is added and
   the pin raised by that one name.
5. **Measured, read-only (P1's first measurement):** `openwop-app-backend` in
   `openwop-dev` on 2026-12-17: `minScale 1`, `maxScale 3`,
   `cpu-throttling false`. Unchanged from the 2026-12-11 correction in D3. The
   shallow report's duration on the reference data is not measured yet: it is
   measured with P3, when the first real passes run there.

Still open in P1: the instance-scoped check-sourced evaluation (`rls-shadow`,
`tenant-context`) on the first request after each interval (P1c).

| Phase | Date | What landed | Tests | Commit / PR |
|---|---|---|---|---|
| P1b | 2026-12-17 | the `alerting` check, `report.alerts` and its page section, the census cadence, the delivery and census boot checks | `test/adr1242-alerting-check.test.ts`; `adr1242-alert-coverage.test.ts` pins (26 ids, 38 attention pairs, one exemption); `dataHealthPage.test.tsx` "ADR 1242 D7". Sabotages: `declared` returns `ok` (red: "is never ok"); the census not reused between reruns (red: "keeps breaching between reruns"). | this PR |

## P1c record — 2026-12-17

The instance-scoped evaluation of check-sourced signals (D2's `instance` row).
With it, P1 is complete.

1. **Where it runs: a per-request tick.** A feature cannot mount an early
   middleware (features register after the core routes, and Express runs
   middleware in mount order), and core must not import a feature (ADR 0001).
   So core mounts one middleware, `observability/requestTicks.ts`, right after
   the HTTP metrics and before auth. It runs whatever features registered at
   boot, by name. A tick is synchronous, reads no storage, decides for itself
   whether there is work, and never fails the request (a throw is logged as
   `request_tick_failed`). Before auth on purpose: a process refusing every
   caller still evaluates its own isolation signals.
2. **What it evaluates:** `tenant-context`, `rls-shadow` and
   `collection-schemas`, built from in-process counters and the environment,
   through `evaluateAlerts(…, { scope: 'instance' })`. So the five
   instance-scoped check signals (`data.schemas.invalid`,
   `data.tenant.context-latched`, `data.tenant.context-deferred`,
   `data.rls.violations`, `data.rls.reconcile`) use the same mapping as the
   install pass, and no second mapping exists.
3. **When:** on the first request after each interval
   (`OPENWOP_DATA_ALERTS_INTERVAL_MIN`), and on the first request after boot.
   The interval is claimed before evaluating, so a concurrent request skips.
   Off (`OPENWOP_DATA_ALERTS=off`) and the gate marker evaluate nothing.
4. **State:** process memory (`instanceAlertState.ts`), never persisted. A new
   process starts empty, so it never emits `resolved` for what it did not see
   firing, and a restart is silent. Damping is the install pass's
   (`stepAlertEdges`).
5. **The posture gap.** `rls-shadow` needs the isolation posture to say
   `not-observable`, and reading it is a catalog query. The tick passes the
   posture this process last read for a report (`lastReadIsolationPosture`),
   or none. Without it the tick cannot say `not-observable`. Nothing is lost:
   that code maps to the install-scoped `data.isolation.posture`, which the
   install pass evaluates with the posture read. An instance whose login is a
   superuser and which also has a failed or pending table change may raise
   `data.rls.reconcile` where the full report shows `not-observable`; both are
   true of that instance.
6. **Readers:** `report.alerts.instance` (`evaluatedAt`, `firing`) is the
   serving instance's state, labelled as such on the page in four locales.
   Another instance may differ. The Alerts section now shows when either the
   install pass or this instance has evaluated.
7. **Log-sourced instance signals stay P4** (`tenant_scope_refused`,
   `pg_pool_pressure` and the rest): they are counted where they are logged.

| Phase | Date | What landed | Tests | Commit / PR |
|---|---|---|---|---|
| P1c | 2026-12-17 | the request-tick seam, the instance tick, `report.alerts.instance` and its page lines | `test/adr1242-instance-alerts.test.ts`; `dataHealthPage.test.tsx` "ADR 1242 P1c". Sabotages: drop the interval check (red: "does not evaluate again inside the interval"); evaluate with `scope: 'install'` (red: "latched-off fires on the first evaluation", "install-scoped codes never fire here"). | this PR |

## P5a record — 2026-12-17

P5 is split in two PRs. **P5a (this record)** is everything the app serves:
the D8 token routes, the D7 test alert and its report, the `tested` and
`test-stale` codes, the gate marker in `ci.sh`, and `scripts/alert-test.sh`.
**P5b** is the delivery side outside the app: `alert-notify.mjs`,
`silences.json`, `docker-compose.alerts.yml` and the Compose README.

1. **The token routes.** `features/data-health/feature.ts` declares exactly
   `/host/openwop-app/data-health/alerts` public (ADR 0915). `alertsToken.ts`
   reads `OPENWOP_ALERTS_TOKEN` with `readSecretEnv` once, when the routes
   register, hashes it with `hashToken`, and compares each presented bearer's
   hash with `timingSafeEqual`. The evaluate route lost its P1 superadmin guard:
   a session, superadmin or not, gets the 404.
2. **The 404 is the app's own.** No token, a wrong token, a malformed header, a
   cookie session, the admin bearer and an unset variable all answer exactly
   the catch-all's `{ error: 'not_found', message: 'No route matches this
   request.' }`, so a refusal cannot tell a caller the route exists. No audit
   row. The test compares each refusal with a real no-route path.
3. **A short token stops the boot.** D8 does not set a length. A set token under
   32 characters throws when the routes register, the way an unknown recovery
   tier does, with `openssl rand -hex 32` in the message. Unset stays legal.
4. **The GET body** is built field by field (`readAlertsBody`): `signal`,
   `severity`, `scope`, `state: 'firing'`, `since`. No `checkId`, `code`,
   `observed` or `params` can arrive through a spread. It includes this
   instance's instance-scoped state, labelled `scope: 'instance'` (D2).
5. **The test alert.** `POST …/data-health/test-alert`: superadmin, the global
   CSRF origin guard (the path is not public), audited as
   `data_health.alert_test`, at most one per 5 minutes per install, claimed by a
   compare-and-swap on `app-alerts:test-alert-at` so two instances cannot both
   send. 429 with `Retry-After` inside the window; 409 when alerts are off or
   under the gate marker. The two lines are `data.alerting.test-page` and
   `data.alerting.test-ticket`, ordinary `app_alert` lines. **They are not
   catalog signals** (`ALERT_TEST_SIGNALS`): nothing evaluates them and they
   never resolve. Both point at one runbook heading, `data alerting test`,
   which the coverage test now accepts alongside the catalog's.
6. **The `alert-test` report** is a third kind on the ADR 1218 D4 route, stored
   under its own key and read only by the `alerting` check. A receipt before
   `at` or more than 24 hours after it is refused: it is not the same test.
7. **`tested` and `test-stale`** date the test by the OLDER of the two
   receipts: both routes must have worked recently. The order is off →
   unobservable → evaluator-stalled → test-stale → tested → declared. A stalled
   evaluator reads first because it is the more urgent fact, and it is exempt
   from emission anyway. `data.alerting.test-stale` is a ticket on small-team
   and production (D5), default damping.
8. **The gate marker.** `scripts/ci.sh` exports `OPENWOP_IN_GATE=1` at top
   level, before any stage (D9 item 8 checks the line and its position). The
   tests that exercise emission already clear it for themselves (P1).
9. **`scripts/alert-test.sh`** sends, or with `--report` reports. The token
   comes from `OPENWOP_TOKEN`, through `scripts/lib/recovery-report.mjs`, so it
   never appears in the process list. Under `OPENWOP_IN_GATE` (not `0`) or `CI`
   it exits 4 before parsing anything else, and sends nothing.
10. **Review note on #6882, pinned.** The instance tick keeps no `since` or
    `previous` cursor. A new test fails if any catalog match on an instance
    check uses `held-for` or `grew`, which would otherwise never fire.

| Phase | Date | What landed | Tests | Commit / PR |
|---|---|---|---|---|
| P5a | 2026-12-17 | the token routes and their public path, the test alert, the `alert-test` report, `tested`/`test-stale` in four locales, `data.alerting.test-stale`, `OPENWOP_IN_GATE` in `ci.sh`, `scripts/alert-test.sh` | `test/adr1242-alerts-routes.test.ts` (through `createApp`: every refusal equals the no-route 404, the token reads and evaluates, the token reaches nothing else, the test alert's superadmin/CSRF/audit/rate limit, the report); `adr1242-alert-test-script.test.ts`; `adr1242-alerting-check.test.ts`; `adr1242-alert-coverage.test.ts` items 5, 6, 8; `adr1242-instance-alerts.test.ts` (the pin); `dataHealthPage.test.tsx` "ADR 1242 P5". Sabotages: listed in the PR. | this PR |


## P5b record — 2026-12-17

The delivery side outside the app, for packs whose platform does not deliver.

1. **`scripts/alert-notify.mjs`.** One run asks for a pass (`POST …/alerts/evaluate`),
   reads the stored state (`GET …/alerts`), and posts each alert that starts
   or stops to `OPENWOP_ALERT_WEBHOOK_URL`, once. It keeps no alert state: the
   app decides what fires. It remembers only which `(scope, signal, since)` it
   posted (`OPENWOP_ALERT_STATE_FILE`), so a new `since` is a new alert. The
   body is Slack-compatible `text` plus the D8 fields, nothing more.
2. **A backend that does not answer is a page,** `notifier.backend-unreachable`,
   posted once per outage and resolved when the app answers. While it cannot
   read the app it never posts `resolved` for what the app last reported. A 404
   says the token does not match (the D8 refusal looks like no route).
3. **Silences** (`silences.json`, signal → end time) stop posts, never the
   app's record. A silenced signal is not remembered as posted, so it is posted
   when the silence ends if it still fires. `--silence <signal> --for <N>h|<N>d`,
   `--unsilence`, `--silences` edit and list the file.
4. **The gate marker** is checked first: under `OPENWOP_IN_GATE` (not `0`) or
   `CI` it exits 4 before reading arguments or calling anything.
5. **A failed webhook post** exits 1 and is not remembered, so the next run
   retries it.
6. **`deploy/compose/docker-compose.alerts.yml`** runs it every 15 minutes in a
   `node:22-alpine` sidecar, the script mounted read-only and its state in a
   volume. The overlay sets `OPENWOP_ALERT_DELIVERY=notifier` and requires
   `OPENWOP_ALERTS_TOKEN` and `OPENWOP_ALERT_WEBHOOK_URL`.
7. **The Compose README's "Alerts" line is the D7 "unobservable until" form.**
   **Parked: the Compose drill** (the P5 row's "Compose drill on the home
   machine under Colima"). It boots the whole stack, an openwop-app heavy job,
   and the authoring machine runs CasaVoga heavy jobs only. Whoever runs it
   records it in `docs/qualification/alert-drills/` and switches the README
   line to the "delivered by" form; the README test then checks the record
   exists.

| Phase | Date | What landed | Tests | Commit / PR |
|---|---|---|---|---|
| P5b | 2026-12-17 | `scripts/alert-notify.mjs`, silences, `deploy/compose/docker-compose.alerts.yml`, the Compose README "Alerts" section | `test/adr1242-alert-notify.test.ts` (a real process against a fake app and a fake webhook: gate refusal with no calls, once-only firing and resolved, silences, the unreachable page, retry after a failed post, bad configuration; the overlay and README text). Sabotages: listed in the PR. | this PR |

## P2 record — 2026-12-17

### The pricing check (open question 1)

Measured read-only on 2026-12-17 against Google's published prices, and against
the reference install's billing account:

| Item | Price | This install | Spend |
|---|---|---|---|
| Cloud Scheduler job | 3 free jobs per **billing account**, then $0.10 per job per 31 days ([pricing](https://cloud.google.com/scheduler/pricing)) | The account holds 5 projects and **2 jobs**, both in `openwop-dev`. This makes 3. | **$0** while nobody adds a fourth job anywhere on that account |
| 3 log-based counter metrics | Billed by bytes ingested, 8 bytes a point, above a shared **150 MiB a month** per billing account ([pricing](https://cloud.google.com/products/observability/pricing)) | At most a few series at one point a minute: under 4 MiB a month. The backend exports no other metrics to Cloud Monitoring (no OTel exporter is set on the service). | **$0** |
| 4 alert-policy conditions | $0.35 per metric reference a month, plus $0.50 per million points returned. **Not charged before 2027-09-01** ([cost control](https://docs.cloud.google.com/monitoring/alerts/cost-control)) | 3 single-metric conditions, plus the PromQL A1 condition with 2 metric references: 5 references. | **$0 now; about $1.75 a month from 2027-09-01**, inside the user's $2 cap (decision 2026-12-17) |
| Email channel | Free | 1 | $0 |

So P3 needs no `notifier-home` fallback. Before 2027-09-01, re-check two
things: the alerting price, and the job count on the billing account. A
fourth Scheduler job anywhere on the account adds $0.10 a month.

### Decisions

1. **A REST call, not `gcloud alpha`, for policies and the channel.** The local
   gcloud (594.0.1) has no GA `monitoring policies` group, and installing alpha
   components on every operator machine is worse than one `curl` with
   `gcloud auth print-access-token`.
2. **The token lives in the Scheduler job's header.** Cloud Scheduler cannot
   read Secret Manager at call time. The script reads the secret only when
   confirmed, never prints it, and refuses one under 32 characters. Anyone who
   can read the job can read the token. The token opens only the two alerts
   routes (D8), so this is accepted.
3. **A1 is a `CRITICAL` policy,** because `SLO_CATALOG` files A1 as a page. Its
   5xx share is `1 − objective`, and the parity test pins the objective.
4. **The test is a vitest file,** `test/adr1242-gcp-alerts.test.ts`, not
   `scripts/test-gcp-alerts.sh` as the P2 row planned, so the gate runs it.
   It uses the same fake-`gcloud` pattern, with a fake `curl` beside it.
5. **`--remove` keeps the email channel.** It holds the address, and deleting
   it would also unlink it from any policy the operator added by hand.
6. **The gcp README's "Alerts" line stays in the "unobservable until" form**
   until P3 records a drill. P3 needs the user's yes.

| Phase | Date | What landed | Tests | Commit / PR |
|---|---|---|---|---|
| P2 | 2026-12-17 | `deploy/gcp/alerts.sh` (dry run by default): the Scheduler job, three log metrics (the refusal one label-free), the email channel, four policies; gcp README "Alerts"; the pricing check above | `test/adr1242-gcp-alerts.test.ts`: a dry run calls nothing; the confirmed run's metrics, policies, channel and job; the token and address never printed; a short token refused; D9 item 7 parity (msgs, severities, A1, the README form). Sabotages: listed in the PR. | this PR |

## P6 record — 2026-12-17

The aws and azure packs get the same alerts as gcp, **off by default**. No CI
here runs terraform or bicep, so both are tested as text, in the
`adr1201-deploy-pack-tiers` style, and neither has been applied anywhere.

1. **aws: `deploy/aws/alerts.tf` behind `enable_alerts = false`.** Every
   resource has `count`/`for_each` on the switch. When enabled it creates:
   - a random token in Secrets Manager, set on the task as
     `OPENWOP_ALERTS_TOKEN` with `OPENWOP_ALERT_DELIVERY=cloudwatch`;
   - an EventBridge rule every 15 minutes, calling an API destination with
     the token;
   - metric filters, an SNS email topic and four alarms.
2. **aws: one `app_alert` metric per severity,** not one metric with a
   severity dimension. A CloudWatch alarm cannot sum across a dimension, so a
   `signal` dimension would need one alarm per signal.
   `tenant_scope_refused` has no dimensions (D6).
3. **aws: `alerts_target_url` is required and must be `https://`.** EventBridge
   API destinations call HTTPS only, and the ALB's own DNS name has no
   certificate. The pack's `backend_url` output is `http://`.
4. **azure: `deploy/azure/alerts.bicep` is a module of `main.bicep`, behind
   `enableAlerts = false`.** The pass driver is a scheduled Container Apps job
   (curl). The rules are scheduled queries on `ContainerAppConsoleLogs_CL`.
   `tenant_scope_refused` is a count-only saved search, because Log Analytics
   has no free log-based metric.
5. **azure does not cover SLO A1.** This corrects the D6 table, which implied
   four conditions on every platform pack. Container Apps does not log
   requests by status, and its metric alerts cannot divide two series. The
   template declares `a1Covered = false`, and the README says so.
6. **Every pack README states a D7 form.** All four (aws, azure, gcp, compose)
   say "unobservable until" a drill is recorded, and one test checks all four.

| Phase | Date | What landed | Tests | Commit / PR |
|---|---|---|---|---|
| P6 | 2026-12-17 | `deploy/aws/alerts.tf` (+ `main.tf` wiring), `deploy/azure/alerts.bicep` (+ `main.bicep` module and params), aws and azure README "Alerts" | `test/adr1242-pack-alerts-parity.test.ts`: off by default, every aws resource behind the switch, msgs, severities, the label-free refusal metric or search, A1 (aws equals `SLO_CATALOG`; azure declared not covered), the task or app gets the token only when enabled, and all four README forms. Sabotages: listed in the PR. | this PR |

## P3 record — 2026-12-18

Applied to the reference install (`openwop-dev`, app.openwop.dev) with the
user's yes of 2026-12-17 (the live monitoring change, the env change and the
address, which is held only in the notification channel). Live commit
`ea7da1659` (the P1b–P6 merges, landed in #6914).

| Step | When (UTC) | Result |
|---|---|---|
| `deploy/gcp/alerts.sh`, confirmed | 2026-12-18 10:50 | 3 log metrics, the email channel, 4 policies (page, ticket, evaluator silent, A1), the Scheduler job `openwop-alerts-evaluate` every 15 min. Page and ticket group by `metric.label.signal`, so each signal opens its own incident. |
| Secret access | 10:51 | `openwop-alerts-token` granted `secretAccessor` to the service's runtime account, per secret, the way the other bound secrets are. Without it the new revision cannot start. |
| `scripts/update-env.sh OPENWOP_ALERT_DELIVERY=gcp-monitoring -- --update-secrets=OPENWOP_ALERTS_TOKEN=openwop-alerts-token:latest` | 10:52 | Revision `openwop-app-backend-01400-wcj`, same commit, every value verified, 100% by name. `OPENWOP_RECOVERY_TIER=small-team` was already set. |
| First evaluate (job run by hand) | 10:52:51 | HTTP 200 and an `app_alert_heartbeat` from `01400-wcj`. |
| First real pass with lines | 11:00:03 | `data.orphans.cross-tenant` (page, observed 13) and `data.orphans.found` (ticket). See "Finding" below. |
| Test alert (`POST …/test-alert`, superadmin) | 11:28:16.475 | Both lines written at 11:28:16.490 (`data.alerting.test-page` ERROR, `data.alerting.test-ticket` WARNING); counted by `openwop_app_alert` at 11:28:54. |
| Sabotage: Scheduler job paused | 11:36 → 12:46 | Last heartbeat before the pause 11:30:17; the job resumed at 12:46 and its run wrote a heartbeat at 12:46:25. |

**Sabotage result — the silence alert fired and recovered.** Google Cloud
Alerting emailed the configured address twice for `openwop data evaluator
silent` (CRITICAL, condition `app_alert_heartbeat absent 45 min`): **fired
12:25 UTC**, 55 minutes after the last heartbeat (11:30:17, plus the 45-minute
absence window and about 10 minutes of metric alignment), and **recovered
12:48 UTC** (incident duration 23 min 37 s), two minutes after the resumed
job's heartbeat at 12:46:25. Read by the user from the two emails; sender
`alerting-noreply@google.com`.

**Emit-to-notify times (the drill) — PASS.** Read from the Cloud Monitoring
alerts API (`projects/openwop-dev/alerts`): the **ticket** incident opened at
11:31:32 (**196 s** after the emit) and the **page** incident at 11:32:35
(**259 s**); both closed 11:37:01. An incident's open time is when the email
is sent; the silence alert's email showed in the inbox at its open time. The
operator did not read back the inbox times of the two test emails, so the
record states emit-to-notify, not emit-to-inbox. Record:
`docs/qualification/alert-drills/2026-12-18-gcp.json`; `deploy/gcp/README.md`
now says "delivered". The live `alerting` check reads `tested` once the times
are reported through `scripts/alert-test.sh --report` (needs a superadmin
token).

**Correction — the certify snooze is not needed.** D5 ("Certify and load
runs") and the P3 row assumed that `deploy.sh`'s certify step loads the live
service, so it planned a 30-minute snooze on the pool and A1 policies. Since
ADR 0869 the deploy builds no image bundle, and the step that still runs, the
major-2 ratchet (`scripts/check-conformance-major2.sh` → `npm run
test:conformance` → `conformance/run.ts`), boots its own local host and never
calls the deployed service. Nothing in a deploy loads production, so there is
nothing to snooze, and no snooze code was added. The snooze API itself answers
on `openwop-dev` (`GET …/snoozes` → 200), recorded here because D5 called its
availability unverified. If a future deploy step loads the live service, the
snooze comes back with it.

**Finding — the first page is real, and old.** The 13 cross-tenant rows are
13 version rows pointing at a parent another tenant now owns:

- 12 in `documents:version` → `documents:doc`. The content-marketing demo
  seeder used the same `doc:demo-cm-<slug>` ids in every tenant, and the
  document key carries no tenant. One user seeded on 2026-07-06; a second
  user's seed on 2026-07-09 overwrote those 12 documents. ADR 0838 D1 already
  namespaced the ids (`doc:demo-cm-<ns>-<slug>`); nothing in either namespace
  has been written since 2026-12-04.
- 1 in `canvas:version` → `canvas`: a user's version (2026-11-09) pointing at
  a canvas owned by the conformance tenant.

Measured read-only (a `READ ONLY` transaction through the Cloud SQL proxy; no
tenant id printed). No new rows of either kind are being created. Removing the
13 stale version rows is a production data change and waits for the user's yes;
until then the page and the ticket stay open, which is the alert doing its job.

**Resolved 2026-12-18 18:51 UTC (the user's yes).** One transaction
re-selected the rows by the scan's own rule (a version whose parent's content
`tenantId` differs), refused unless it found exactly 12 + 1, wrote all 13 rows
(keys and values) to an operator-only backup file outside the repo and read it
back, then deleted by exact key and refused unless exactly 13 rows went.
Committed: 13 deleted. A read-only re-check then found 0 cross-tenant version
rows. The next nightly orphan scan should clear both alerts; if it reports a
cross-tenant row again, the cause is new and is not this one.

## P7 record — 2026-12-25

The notifier for the fly and render packs. Off unless the operator creates it,
because it costs money on both.

1. **One image for both:** `deploy/notifier/Dockerfile` copies
   `scripts/alert-notify.mjs` into `node:22-alpine` and runs the Compose
   sidecar's loop (900 s), with its state under `/state`. The backend image does
   not carry the script (the root `Dockerfile` copies only `backend/typescript`).
2. **fly:** `deploy/fly/fly.alerts.toml` is a second app, with a 1 GB volume at
   `/state`, no `[http_service]` and no secret in the file. **Correction to D10's
   fly row:** it said "a scheduled Fly Machine". Fly's machine schedules run
   hourly at best, and D6 asks for a pass every 15 minutes, so it is one small
   always-on machine running the loop.
3. **render:** `deploy/render/render.alerts.yaml` is a second Blueprint, so the
   main `render.yaml` never provisions it. **Correction to D10's render row:** it
   said "a Render cron job". The notifier must remember what it already posted
   (D6), and a Render cron job has no persistent disk (per Render's docs; not
   verified here). A cron job would re-post every firing alert on each run and
   could never post a recovery. So it is a background worker with a 1 GB disk.
   The three values the operator supplies are `sync: false`.
4. **READMEs:** each pack has an "Alerts" section with the D7 line (still
   `unobservable … until a two-severity alert drill is recorded`), the backend
   switch (`OPENWOP_ALERT_DELIVERY=notifier`), the spend, the drill, and the limit
   (the notifier shares the platform with the app). D9 item 7 now covers all six
   packs.
5. **Not done:** no live deploy on either platform. That needs an account and
   spend, so both packs stay "unobservable" until an operator runs the drill (P8).

| Phase | Date | What landed | Tests | Commit / PR |
|---|---|---|---|---|
| P7 | 2026-12-25 | the notifier image, `fly.alerts.toml`, `render.alerts.yaml`, the fly and render README "Alerts" sections | `adr1242-pack-alerts-parity.test.ts`: D9 item 7 over six packs, and four "P7" cases (the image, fly, render, the READMEs). Sabotages: the render README claims "delivered" with no record file (item 7 red, the ADR's own recipe); the render notifier made a `cron` job (the render case red) | this PR |

## P4 record — 2026-12-25

The five instance-scoped log signals (D5) are counted where they are logged and
judged by the instance tick.

1. **The window:** `observability/alertSignalWindow.ts`, a core module with no
   imports, so the core sites call it without importing a feature (ADR 0001). It
   keeps the time of each event per message for one hour, at most 1,024 per
   message (a burst keeps its newest). No id, path or tenant is kept.
2. **The sites:** `countAlertLogEvent(msg)` beside `tenant_scope_refused`
   (`middleware/errorEnvelope.ts`), `pg_pool_pressure`
   (`observability/saturationProbe.ts`), `delete_engine_shutdown_cap_hit`
   (`host/deleteEngine.ts`), `integrity_gauge_failed` (`host/integrityGauges.ts`)
   and `surface_rows_gauge` (`host/storageGrowthGauge.ts`), the last only for a
   line whose `tenantsAtOrOverTrigger` is above 0, which is the catalog's
   `field`.
3. **The judgement:** `evaluateAlerts` takes `ctx.logCount(msg, window)`. A log
   signal fires at or over its threshold, at the tier's severity (`null` is
   quiet). Its condition carries `checkId: 'log'` and `code: <msg>`, so the
   `app_alert` line names its source and nothing else. The install pass passes
   no `logCount`: these signals are instance-scoped. The instance tick passes
   this process's counts. Damping is unchanged (`stepAlertEdges`).
4. **A ratchet:** `adr1242-alert-coverage` now requires a
   `countAlertLogEvent('<msg>')` call in `src/` for every log-sourced catalog
   signal, so a log signal cannot be declared and never counted.
5. **Not added:** `data.lock.fenced` (D5's table, ADR 1223). Its line exists and
   `tenantOpFenceStats()` counts it, but it has no catalog entry yet; adding it
   moves the coverage pins and is left to its own change.
6. **Not measured:** how often production writes these lines. The read was
   attempted and refused for an expired gcloud login, so nothing is claimed about
   how often the new alerts will fire.

| Phase | Date | What landed | Tests | Commit / PR |
|---|---|---|---|---|
| P4 | 2026-12-25 | the window, the five counter calls, the `logCount` branch of `evaluateAlerts`, the tick wiring, the counted-where-logged ratchet | `adr1242-instance-alerts.test.ts` "P4" cases (a refusal pages at once and is named by its message; pool pressure needs 3 windows in 15 minutes and ignores older ones; the evaluation tier stays quiet; the cap holds and the hour expires); `adr1242-alert-coverage.test.ts` the ratchet. Sabotages: the evaluator's log branch off (both behaviour cases red); the counter beside `tenant_scope_refused` removed (the ratchet red) | this PR |
