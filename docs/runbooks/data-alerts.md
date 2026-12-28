# Data alert runbook

Status: skeleton, written 2026-12-11 with ADR 1242 P0a. One section per signal
in the alert catalog (`backend/typescript/src/features/data-health/alertCatalog.ts`).
The SLO panel's own alerts are in [`slo-alerts.md`](slo-alerts.md).

Each alert line (`app_alert`) carries a `runbook` link to one heading below. The
link is derived from the heading text by `githubAnchor()`, and
`test/adr1242-alert-coverage.test.ts` fails if a signal's heading is missing
here, or if a heading here belongs to no signal. Headings use only letters,
digits, spaces and hyphens, for the reason `slo-alerts.md` gives.

Every section has the same four parts: what fired, what to check (in order),
what not to do, and when it is not an incident. The severity per recovery tier
and the threshold are in the catalog and in ADR 1242 D5, not repeated here.
Nothing in the app sends an alert: P0a defines the signals only. Delivery is
your deploy pack's alert step (ADR 1242 D6), once it exists.

Two rules hold for every section:

- **Open Data Health first** (the superadmin Data Health page, or `scripts/doctor.mjs`).
  The check named in the alert says what it saw, in the operator's words.
- **`unknown` is not an alert.** A check the app cannot observe never fires and
  never clears. If the check you expected reads `unknown`, fix what it cannot
  read; do not wait for an alert.

## data conversions failing

**What fired.** The `conversions` check reads `failing` (a background data
conversion keeps hitting an error) or `stalled` (one started under a setup that
no longer applies, so nothing advances it).

**Check, in order.** 1. Data Health → Data conversions: which job ids. 2. The
server log for `backfill_batch_failed` with those ids. 3. For `stalled`, the
setting the job needs (object storage, usually) and whether it was removed.

**Do not** delete the job's progress rows, or upgrade past a required stop while
a conversion is open.

**Not an incident** when one retry fails during a deploy and the next pass
clears it.

## data conversions paused

**What fired.** Data conversions have been paused for longer than the threshold
(7 days by default, chosen; `OPENWOP_DATA_ALERT_DATA_CONVERSIONS_PAUSED`
overrides it, in hours).

**Check, in order.** 1. Who paused them: the audit log action
`data_health.conversions_paused`. 2. Whether the reason still holds.

**Do not** resume during a heavy load test or a restore.

**Not an incident** when the pause is deliberate and recorded; raise the
override instead of ignoring the ticket.

## data backups stale

**What fired.** The `backups` check reads `backup-stale`: the newest backup
reported by `scripts/backup-age.sh --report-to` is older than the recovery tier
allows. The report itself is recent, so the reporting job runs; the backups
are what stopped.

**Check, in order.** 1. Data Health → Backups: the backup's time and age. 2.
The provider's backup list (Cloud SQL backups, the compose volume job): is a
backup being taken at all?

**Do not** re-run the report job by hand to clear the alert without reading the
backup's real age: the report is only as true as the backup it names.

**Not an incident** on an `evaluation` install, which takes no backups.

## data backups report-missing

**What fired.** The `backups` check reads `report-stale`: no backup report has
arrived for longer than the recovery tier allows, after one was made. The
reporting job stopped, so the backup's age is unobservable, not known to be bad.

**Check, in order.** 1. Whether the daily `scripts/backup-age.sh --pack <pack>
--report-to` job still runs, and its last output. 2. Then the backup itself, as
for `data backups stale`.

**Do not** treat this as "backups are fine": the app can no longer see them.

**Not an incident** on an `evaluation` install, which takes no backups.

## data drill failed

**What fired.** The `restore-drill` check reads `drill-failed`: the newest
restore drill reported to this install failed.

**Check, in order.** 1. That drill's report (`docs/qualification/restore-drills/`
or the operator's copy). 2. What it names: the step that failed. 3. The
`backups` check, which is separate (ADR 1242 D4), for the newest backup's age.

**Do not** report a new drill without fixing what the failed one named.

**Not an incident** never: a failed restore drill means recovery is unproven.

## data drill overdue

**What fired.** The `restore-drill` check reads `drill-overdue`: the newest
reported restore drill is more than 100 days old (drills are due every quarter).

**Check, in order.** 1. Run `scripts/restore-drill.sh --newest-backup
--report-to <url>` (`deploy/RESTORE.md`). 2. Read its verdict.

**Do not** report a drill that was not run against the newest backup.

**Not an incident** on an `evaluation` install, which takes no backups.

## data alerting test-stale

**What fired.** The `alerting` check reads `test-stale`: the last time someone
reported receiving both test alerts was more than 100 days ago (tests are due
every quarter, like restore drills).

**Check, in order.** 1. Run `scripts/alert-test.sh` (superadmin): it writes one
`page` and one `ticket` test alert. 2. Note when each arrives, wherever your
pack delivers them. 3. Report both times to the recovery-observations route as
`{ "kind": "alert-test", "at": …, "receivedAt": { "page": …, "ticket": … } }`
(`alert-test.sh --report` prints the exact command).

**Do not** report a receipt you did not see arrive. The check says "tested"
because a person said so; it is only as true as the report.

**Not an incident** on an `evaluation` install, which declares no delivery.

## data alerting test

**What fired.** Nothing is wrong. Someone ran `scripts/alert-test.sh` (or
`POST /host/openwop-app/data-health/test-alert`), which writes the two test
alerts `data.alerting.test-page` and `data.alerting.test-ticket` so each
delivery route can be checked.

**Check, in order.** 1. Confirm a test was expected (the audit log has a
`data_health.alert_test` row naming who sent it). 2. Note when each arrived and
report it (see the section above).

**Do not** silence these signals at the platform: a silenced test proves
nothing about delivery.

**Not an incident** ever. If nobody sent one, read the audit row.

## data secrets unreadable

**What fired.** The `secret-keys` check reads `missing-key` (stored secrets are
sealed under a key this server no longer has) or `unreadable` (rows that are not
a readable sealed record).

**Check, in order.** 1. Data Health → Encryption keys for stored secrets: which
key ids. 2. Whether `OPENWOP_BYOK_ENCRYPTION_KEY` was rotated without keeping the
old one in `OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS`. 3. The re-wrap job's log.

**Do not** delete the rows: with the old key back they can be re-wrapped.

**Not an incident** on an evaluation install whose secrets are test values; it
still needs fixing before real use.

Note: `secret-keys` is computed on the deep report only, so the shallow pass
(ADR 1242 D3) does not see it yet. See ADR 1242's P0a record.

## data teardown unfinished

**What fired.** The `teardown-progress` check reads `stalled` (a recent account
deletion did not finish) or `failed-permanent` (an anonymous-tenant teardown ran
out of retries).

**Check, in order.** 1. Data Health → Unfinished teardowns: which lanes and the
last finished steps. 2. The server log for `anon tenant teardown retry failed`.

**Do not** edit tenant rows by hand. Every teardown step is safe to repeat; the
person can delete the account again.

**Not an incident** when only anonymous tenants are listed and the next
retention sweep retries them (that reads `retrying`, which does not fire).

## data vector degraded

**What fired.** The `vector-search` check reads `extension-missing` (pgvector is
selected but the `vector` extension is absent, and the server started with
keyword search only), `scan-large` (a full-scan backend has a collection past
`OPENWOP_VECTOR_SCAN_WARN_ROWS`) or `process-local` (vectors live in each
instance's memory on a host that runs several instances).

**Check, in order.** 1. Data Health → Vector search: the code and its numbers.
2. For `extension-missing`: run `CREATE EXTENSION vector;` once as a superuser,
or move to a Postgres image that ships pgvector, then restart. 3. For
`scan-large` and `process-local`: set `OPENWOP_SURFACE_VECTOR=pgvector`. 4. The
server log for `vector_scan_large`.

**Do not** raise `OPENWOP_VECTOR_SCAN_MAX_ROWS` to silence it: every search on a
full-scan backend reads the whole collection, and the limit is measured.

**Not an incident** on an evaluation install that knowingly runs the in-memory
backend on one instance.

## data analytics behind

**What fired.** The `analytics-export` check reads `behind`, `dead-lettered`,
`store-ephemeral`, or `engine-unavailable` while events are being recorded.

**Check, in order.** 1. Data Health → Analytics export: the code and its last
error. 2. The server log for `analytics_export_batch_failed`,
`analytics_export_partition_failed` and `analytics_export_dead_lettered`. 3. That
the object store accepts writes.

**Do not** truncate the outbox; dead-lettered rows are kept, not lost.

**Not an incident** while the outbox is far from its cap and the exporter is
catching up after a deploy.

## data delete regressed

**What fired.** The `delete-engine` check reads `owned-regressed`: a delete path
already moved to the catalog delete engine no longer meets the evidence bar.

**Check, in order.** 1. Data Health → Delete cascades: the regressed paths and
their reasons. 2. The `delete_engine_owned_regressed` log line.

**Do not** wait for it to clear by itself. Remove those paths from
`OPENWOP_DELETE_ENGINE_OWNS` (`scripts/update-env.sh`), which restores their own
delete.

**Always an incident:** it needs that change.

## data isolation posture

**What fired.** The database login is a superuser or has BYPASSRLS
(`db-isolation-posture`), so row-level security can neither enforce nor observe
tenant isolation. `rls-shadow` reading `not-observable` is the same fact.

**Check, in order.** 1. Data Health → Database isolation posture: the role.
2. The DSN in `OPENWOP_STORAGE_DSN`.

**Do not** grant BYPASSRLS to work around a migration.

**Not an incident** on a fresh install that has not created its ordinary login
role yet; it is still the first thing to fix (ADR 1185 D4).

## data rls enforce-blocked

**What fired.** `OPENWOP_PG_RLS=enforce` is set and some tables are still only
rehearsed because their gate does not pass (`rls-enforce` reads `blocked`). The
`pg_rls_enforce_blocked` log line is the same fact and is not alerted on.

**Check, in order.** 1. Data Health → Tenant isolation enforcement: the blocker
next to each table. 2. `rls_enforce_would_refuse` in the log.

**Do not** force a table to enforce past its gate.

**Not an incident** while `census-*` blockers clear by themselves as rehearsal
runs clean.

## data rls enforce-integrity

**What fired.** Enforcement is in place and something undermines it:
`other-login-has-access` (another role can read enforced tables; pages on
small-team), `marker-ambient`, `other-policies` or `mixed`.

**Check, in order.** 1. Data Health → Tenant isolation enforcement: the code and
the tables. 2. For `other-login-has-access`, the grants on those tables. 3. For
`mixed`, every instance's `OPENWOP_PG_RLS`.

**Do not** leave a second permissive policy on an enforced table.

**Not an incident** during a rolling deploy that changes `OPENWOP_PG_RLS`, while
instances disagree for minutes (`mixed`).

## data recovery tier-unmet

**What fired.** The declared recovery tier's promise is not met:
`production-unmet` (production declared, evaluation profile observed) or
`small-team-sqlite`.

**Check, in order.** 1. Data Health → Recovery tier: what is missing.
2. `OPENWOP_RECOVERY_TIER` against how the database is really set up.

**Do not** declare a higher tier to silence it.

**Not an incident** while an install is being set up; declare the tier it has.

## data orphans found

**What fired.** The last nightly reference scan found rows pointing at missing
records (`orphans` reads `found`), or references it could not check
(`unchecked`). The page shows these as `info`; on a tier that keeps its data
they are a ticket.

**Check, in order.** 1. Data Health → Dangling references. 2. The
`orphan_scan_report` log line.

**Do not** delete the rows yet: nothing was deleted, and cleanup is a later
phase (ADR 1181).

**Not an incident** for a handful of rows a known bug left; track it.

## data orphans cross-tenant

**What fired.** The last scan found rows pointing at another tenant's record.
It fires whether the check reads `cross-tenant` or `found` with cross-tenant
rows, so one finding cannot hide the other.

**Check, in order.** 1. Data Health → Dangling references: the cross-tenant
counts. 2. The `orphan_scan_report` log line: which references.

**Do not** treat it as an orphan cleanup. It is a tenant-isolation question
first.

**Not an incident** when the reference is declared wrongly (a shared,
host-global record); fix the declaration.

## data delete diff

**What fired.** Compared deletes (`delete-engine` `diff`) or compared teardowns
(`teardown-walk` `leftover`) that left rows grew since the last pass. The first
pass only records a baseline.

**Check, in order.** 1. Data Health → Delete cascades or Tenant teardown.
2. The `delete_engine_compare` or `teardown_compare` log lines.

**Do not** switch a delete path to the engine while it differs.

**Not an incident** in itself: compare mode deletes nothing. It is evidence the
cascade declarations need work.

## data schemas invalid

**What fired.** On this instance, writes were refused because they did not match
their collection's declared schema (`collection-schemas` `invalid` under
`OPENWOP_HOSTEXT_SCHEMA_MODE=enforce`). Counts are this process's since it
started.

**Check, in order.** 1. Data Health → Collection schemas: the namespaces.
2. The `hostext_value_schema_invalid` log lines (path and rule, never the
value).

**Do not** turn enforcement off without reporting the writer bug.

**Not an incident** in `warn` mode, where the writes were stored (that reads
`info` and does not fire).

## data values too-large

**What fired.** On this instance, writes over the value-size cap were refused
(`value-cap` `refused` under `OPENWOP_HOSTEXT_VALUE_CAP_MODE=enforce`). That data
was not saved. Counts are this process's since it started.

**Check, in order.** 1. Data Health → Value size cap: the collections. 2. The
`hostext_value_over_cap` errors (collection and size, never the value).

**Do not** raise `OPENWOP_HOSTEXT_VALUE_CAP_BYTES` to silence it: a value over
the cap belongs in the blob store (ADR 1219) or a split row.

**Not an incident** in `warn` mode, where the writes were stored (that reads
`info` and does not fire).

## data tenant context-latched

**What fired.** At boot, the database refused `set_config('app.tenant_id', …)`,
so this process stopped stamping tenant context on its transactions. It fires on
the first evaluation.

**Check, in order.** 1. The `pg_tenant_context_latched_off` log line for this
instance. 2. The database or proxy in front of it.

**Do not** ignore it because results look normal: tenant enforcement depends on
it.

**Always an incident:** fix the cause and restart the instance.

## data tenant context-deferred

**What fired.** The tenant-context boot probe could not reach the database, so
the feature is off on this instance until a re-probe succeeds.

**Check, in order.** 1. The `pg_tenant_context_probe_deferred` log lines.
2. Database reachability from this instance.

**Do not** restart every instance at once.

**Not an incident** when the database was briefly unreachable and a re-probe
cleared it.

## data rls violations

**What fired.** On this instance, a statement returned another tenant's row
(either shadow layer counted one). The threshold is one.

**Check, in order.** 1. The `rls_shadow_violation` log lines: the table and the
statement. 2. Whether the query filters by tenant.

**Do not** dismiss a single row: the plan's rule is "alert at one".

**Not an incident** when the statement is a host job meant to cross tenants that
is not yet named as one; name it (ADR 1185 D2a).

## data rls reconcile

**What fired.** The shadow policies' reconcile on this instance `failed` (needs
a fix and a restart; fires at once) or stayed `pending` for 4 evaluations in a
row (waiting on a lock).

**Check, in order.** 1. `pg_rls_shadow_failed` or `pg_rls_shadow_pending` in the
log: the table, the stage and the SQLSTATE.

**Do not** take long locks on the table to force it through.

**Not an incident** for one `pending` evaluation; it retries.

## data tenant scope-refused

**What fired.** This instance logged `tenant_scope_refused` at least once in an
hour: a storage call was refused for lack of a tenant scope. It fires on the
first evaluation.

**Check, in order.** 1. The log lines on the instance (the alert never carries
the request path). 2. The storage method and tables they name.

**Do not** copy the log line's `path` into a ticket shared outside the team: it
can carry ids.

**Always an incident** on small-team and production; on evaluation it is a ticket.

## data pool pressure

**What fired.** At least 1 `pg_pool_pressure` window (30 s) in 15 minutes on
this instance (chosen; `OPENWOP_DATA_ALERT_DATA_POOL_PRESSURE` overrides the
count). A window is logged only when a caller waited at least 100 ms for a
database connection (`waitThresholdMs`), not merely when the pool was busy.
*(Corrected 2026-12-26, ADR 1242 D5: this used to be 3 windows, and a window was
logged whenever one request started while every connection was busy, so it fired
on every window.)*

**Check, in order.** 1. The line's `topCallers` (who waited), `maxWaitMs` (how
long) and `maxWaiting` (how deep the queue got). 2. Whether a deploy overlap,
certify run or load test is running. 3. `OPENWOP_PG_POOL_MAX` against the
connection budget.

**Do not** raise the pool size past the database's `max_connections` budget.

**Not an incident** during a certify or load run. One window in a deploy
overlap (ADR 0802) is worth a look but is usually not an incident.

## data delete shutdown-cap

**What fired.** An instance hit the delete engine's shutdown cap
(`delete_engine_shutdown_cap_hit`): held work was cut short at shutdown.

**Check, in order.** 1. The log line's `heldSkips` and `inFlight`. 2. Whether
shutdowns are being forced early.

**Do not** raise the cap without knowing why shutdowns are slow.

**Not an incident** once during a forced restart.

## data integrity gauge-failed

**What fired.** An ADR 1104 integrity gauge threw (`integrity_gauge_failed`);
the others still ran.

**Check, in order.** 1. The log line's `gauge` and `error`. 2. The owning
feature's gauge code.

**Do not** turn all gauges off (`OPENWOP_INTEGRITY_GAUGES=false`) for one
failure.

**Not an incident** when the database was unreachable for that day's run.

## data storage tenant-over-trigger

**What fired.** A `surface_rows_gauge` line reported `tenantsAtOrOverTrigger`
above 0: a tenant reached the per-surface row trigger
(`OPENWOP_SURFACE_ROW_TRIGGER`, ADR 0871).

**Check, in order.** 1. The gauge line's `family` and counts. 2. Whether that
surface needs its ADR 0871 split.

**Do not** delete the tenant's rows to clear it.

**Not an incident** on a test tenant seeded on purpose.

## data storage over budget

**Signal:** `data.storage.over-budget` (ticket on small-team and production).
**Source:** the `storage-growth` check (ADR 1221 D8), from the daily namespace snapshot.
**Silent until** the budgets stop being provisional: while `BUDGETS_PROVISIONAL`
is true the check reports `over-budget` as info.

1. Open Data Health and read the `storage-growth` card: it lists the top
   namespaces over their retention class budget, with rows and bytes.
2. Read the `namespace_over_budget` log lines for the same day.
3. Nothing was deleted. Decide per namespace: the retention class is wrong
   (reclassify it), the budget is too low (raise it in the ADR 1221 table), or
   the namespace really grows too fast (open an issue for its owner).

## data run-cost mismatch

**Signal:** `data.cost.run-mismatch` (ticket on small-team and production).
**Source:** the `run-cost` check (ADR 1226 D6), from the daily reconcile's stored
summary: yesterday's sampled version-2 cost stamps against a fresh fold of their
own `provider.usage` events.

1. Open Data Health and read the `run-cost` card: the day, how many stamps
   differ, and the largest difference.
2. Read the `integrity_gauge` line with `gauge: run-cost` for the same day. It
   carries the same counts, never a run or tenant id.
3. Nothing was changed. A stamp is never rewritten (the never-overwrite rule), so
   decide from the size: a difference in the last decimals across many runs
   points at the fold (open an issue against `foldRunUsageEvents`); a few large
   differences point at events written after the stamp (a late usage event,
   or a retried dispatch).

**Not an incident:** cancelled runs and older fork runs are not compared, so they
never raise this.

## slo http availability

**What fired.** The platform's 5xx share for the service is above the A1
objective (from `SLO_CATALOG`, `docs/SLO.md`) over 15 minutes, with at least 50
requests. The platform evaluates this one; the app only declares it.

**Check, in order.** Follow [`slo-alerts.md` A1 HTTP availability](slo-alerts.md#a1-http-availability).

**Do not** read one instance's SLO panel as the fleet.

**Not an incident** during a certify or load run on the reference install.

## data subject-rights uncovered

**Signal:** `data.privacy.uncovered-erasers` (ticket on small-team and production).
**Source:** the `subject-rights` check (ADR 1227 D7): a registered subject eraser
that no exporter mirrors and no exemption names.

1. Open Data Health and read the `subject-rights` card: how many erasers are uncovered.
2. On this repository the count is held at 0 by `adr1170-subject-export.test.ts`, so
   the eraser is usually an operator's own feature. Find it with
   `subjectExportCoverage().uncovered`.
3. Register an exporter that returns the same person's rows (`registerSubjectExporter`,
   `mirrors` naming the eraser), or name an exemption with its reason when the store
   holds no per-person data to show.
4. Nothing is deleted or blocked meanwhile. An erasure request still runs; the person
   could not see that store's data first.

## data subject-rights requests-due

**Signal:** `data.privacy.requests-due` (ticket on small-team and production).
**Source:** the `subject-rights` check (ADR 1227 D7), from the data subject request
log: open requests past day 20 of their 30, or past their due date.

1. Open Data Health and read the `subject-rights` card: overdue and past-day-20 counts.
2. Read the `dsar_request_due` log lines (hourly) for which workspaces, and each
   workspace's privacy requests page to answer them.
3. Complete each request (export or erasure) and close it. The counts drop at the
   next page load.
