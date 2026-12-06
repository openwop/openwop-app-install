# ADR 1165 — Tenant keys on the audit log and the run's child tables

Status: Accepted (2026-11-26). Implemented in the PR that carries this ADR.

`audit_log`, `events`, `interrupts`, `invocation_log` and `invocation_claim`
gain a nullable `tenant_id`. New rows are filled at write time from the owning
run (or, for audit rows, from the recorded tenant). Rows that existed before the
upgrade are filled by two background conversions. The governance audit view now
filters by tenant in the query. `audit_log` stays exempt from tenant teardown
and the tenant fold. Two duplicate indexes are retired, and the batch event
append takes its locks in sorted order. Host-only: no wire change, no RFC.
Data A+ plan WS4 and WS10a (`DG-PII-3`, `DG-ARCH-9`, `DG-ARCH-10`).

## Context

Measured 2026-11-26:

- **`audit_log` had no tenant column** (`DG-PII-3`, open since 2026-07-06). The
  governance view read the newest `limit` rows of every tenant, then filtered on
  `payload.tenantId` in the route handler. Two faults follow. Isolation depended
  on every reader remembering to filter. And a tenant-scoped admin saw only
  their rows among the newest N of all tenants, so on a busy host their own
  history was truncated or empty.
- **The run's child tables carried no tenant.** `events`, `interrupts`,
  `invocation_log` and `invocation_claim` are reachable only through `runs`.
  Database-enforced isolation (plan Wave 3) needs the key on the row.
- **Two indexes duplicated a constraint.** `idx_events_run_seq` repeats
  `UNIQUE (run_id, sequence)`; `idx_workspace_files_owner` repeats that table's
  primary key. Each cost a second index write on every insert.
- **`appendEventsBatch` locked runs in input order.** Two batches naming the
  same runs in opposite order could each hold the lock the other waits for.

## Decision

### D1 — Nullable columns, added without a rewrite

Postgres mig 53 / SQLite mig 55 add `tenant_id TEXT` to the five tables, with no
default. `ADD COLUMN` with no default rewrites no rows. The migration does no
work proportional to data volume (ADR 0789).

> **CORRECTED 2026-11-28 (grade-code MIG-1).** "Rewrites no rows" was true and
> not enough: each `ALTER` still needs a brief ACCESS EXCLUSIVE lock, and WAITING
> for it behind a long reader queues every later writer of `events` while the
> previous revision is still serving. Mig 53 now runs `SET LOCAL lock_timeout =
> '5s'` first, so a contended step fails fast and rolls back whole (the next boot
> retries it; ADR 1163 runs each step in its own transaction, which also scopes
> the `SET LOCAL`). The `audit_log` index moved to its own statement under the
> same bound, with the operator's `CREATE INDEX CONCURRENTLY IF NOT EXISTS`
> pre-build note (mig 49's route). The number (53) and idempotency are unchanged.
> Test: `adr1165-tenant-keys-postgres-live.test.ts` 9 (the bound is set in the
> step's transaction, gone after it, and a held lock makes the step fail fast).

`audit_log` gets a partial index `(tenant_id, timestamp DESC) WHERE tenant_id IS
NOT NULL`. The child tables get **no index yet**: nothing queries by the column
until isolation is enforced, and building one on `events` inside a boot
migration would hold a write lock on the largest table in the system.

### D2 — Filled at write time, in the same statement

Each insert reads the tenant from the run row in SQL:
`(SELECT tenant_id FROM runs WHERE run_id = …)`. The `Storage` interface does
not change for these four tables, and the stored tenant cannot disagree with the
run. The multi-row batch insert carries one subquery per tuple.

SQLite's `invocation_log` write is `INSERT OR REPLACE`, which rewrites the whole
row. The tenant is therefore re-derived on every put. A test pins that a second
put keeps it.

**Replay and fork.** The column is not part of an event's payload, its wire
projection or its sequence. Replay reads the same rows in the same order. A
fork's events belong to the fork's own run and take that run's tenant.

### D3 — Audit rows: explicit, then the recorded stamp, else NULL

`appendAudit` accepts an optional `tenantId`. When it is absent the adapter reads
`payload.tenantId`, the long-standing convention. A row with neither is a
host-level event and stores NULL. No placeholder tenant is invented, because a
real tenant id could collide with it.

**Only a string is a tenant.** The old filter was `p.tenantId === tenantId`. The
first Postgres draft used `payload->>'tenantId'`, which turns the number `7`
into the tenant `'7'`; the real-Postgres test caught the two backends
disagreeing. Both now require a JSON string.

### D4 — The audit view filters in the query

`listAudit` takes `tenantId`. The predicate is
`COALESCE(tenant_id, <string payload stamp>) = $n`, so it is correct from the
first boot and not only once the conversion has finished. The governance route
passes the tenant for every caller except the wildcard admin, and still
re-checks the rows it gets back.

### D5 — `audit_log` is exempt from teardown and the fold

Tenant teardown and the anon→user fold find their tables by introspecting for a
`tenant_id` column. The audit trail survives account deletion **by design**
(`countAuditRows`), and until now it survived only because it had no such
column. `TENANT_BULK_EXEMPT_TABLES` (`storage/auditTenant.ts`) names it, and both
adapters filter their introspection through that set.

This is the finding the pre-implementation review ranked first. Without it,
adding the column would have made every account deletion erase that tenant's
security events, with every existing test green.

> **CORRECTED 2026-11-28 (grade-code STO-1, blocker; STO-2).** D5 exempted the
> audit log and missed that the SAME introspection now also finds the four run
> child tables. Every sign-in fold and every teardown therefore ran
> `UPDATE/DELETE … WHERE tenant_id = $1` on `events`, `interrupts`,
> `invocation_log` and `invocation_claim` — a column D1 deliberately left
> unindexed — so each one was a full scan of the largest table in the system,
> inside the fold's or teardown's transaction. And because the introspected list
> is alphabetical, the fold updated `events` BEFORE `runs`: an event appended
> between the two read the run's old tenant and kept it.
>
> Fixed: `isTenantBulkTable` (`storage/auditTenant.ts`) excludes the exempt set
> AND `RUN_CHILD_TENANT_TABLES`; both adapters filter their introspection
> through it. Teardown already removed the children through the run cascade
> (`DELETE … WHERE run_id = ANY(…)`, before the per-table loop), so it loses
> nothing. The fold re-stamps the children BY `run_id`, for exactly the runs it
> moved (Postgres: `UPDATE runs … RETURNING run_id`; SQLite: the same set read
> inside its transaction), as its LAST statement before COMMIT, on the
> run_id-leading indexes, in chunks of 1000 runs per statement on Postgres. A
> child row written after the re-stamp reads the run's tenant at write time (D2).
>
> **Residual, Postgres only:** an append whose statement snapshot predates the
> fold's COMMIT reads the old committed tenant. If that append also commits
> after the re-stamp statement started, its row keeps the old tenant. The
> window is now the re-stamp→COMMIT gap, not the whole fold. Closing it fully
> would need the child writes to take a row lock on `runs` (`FOR SHARE`), which
> puts lock traffic on the hottest row in the system. Nothing reads the child
> `tenant_id` until database-enforced isolation lands; that wave must re-derive
> it from `runs` (or close this window) before it trusts the column. SQLite has
> a single writer and no window. Tests: `adr1165-tenant-keys.test.ts` 11–12,
> `adr1165-tenant-keys-postgres-live.test.ts` 7–8 (a real append committed
> between the runs move and the re-stamp).

### D6 — Two conversions for existing rows (ADR 1164)

| Id | Fills | Window |
|---|---|---|
| `audit-tenant-column` | `audit_log.tenant_id` from the payload stamp | rows by `audit_id` |
| `run-children-tenant-column` | the four child tables from `runs` | runs by `run_id`, a twentieth of the row batch size |

Both only touch rows whose `tenant_id` is still NULL, so a duplicated batch is a
no-op. A child row whose run no longer exists has no tenant to derive and stays
NULL. Nothing depends on either conversion finishing until Wave 3, which will
gate on these ids with `assertBackfillsDone`.

### D7 — Retire the duplicate indexes; sort the batch lock order

`DROP INDEX IF EXISTS` for both. `appendEventsBatch` sorts its run ids before
taking advisory locks.

## What was deliberately not done

- **Foreign keys from the child tables to `runs`** (plan task ENG-4). A foreign
  key rejects a child row whose run is missing, and existing installs may hold
  such orphans. Validating would fail, and deleting them in an upgrade breaks the
  plan's rule that an upgrade deletes nothing. On SQLite it also means rebuilding
  `events`. This moves to Wave 3 (WS12), after the orphan scan exists.

  > **CORRECTED 2026-12-03 (ADR 1222):** picked up by ADR 1222 D1–D4: one child list on
  > both backends; Postgres keys `NOT VALID` by a reconciler, validated after the orphan
  > gauge is clean; no key on SQLite.

- **One shared cascade helper for `deleteRun`, `pruneTerminalRuns` and
  `deleteAllTenantData`.** Still wanted. It is a refactor of three delete paths
  and belongs in its own PR with its own gate.

## Alternatives weighed

- **A `tenants` join instead of a column.** Row-level security over a join to
  `runs` on every event read is slow, and the plan needs RLS on `events`.
- **Fill in application code and pass the tenant down.** That changes the
  `Storage` interface for four methods and lets the caller pass the wrong tenant.
- **`NOT NULL` with a backfill in the migration.** An outage on a large install.
- **Include `audit_log` in teardown.** Reverses a recorded design decision. If a
  retention period for audit rows is wanted, it is a retention policy, not a
  side effect of a schema change.

## Consequences

- Each child-table insert does one indexed primary-key lookup on `runs`.
- The anon→user fold now also rewrites `tenant_id` on the folded tenant's event
  rows. That is correct and proportional to that tenant's own data.
- Until the conversions finish, pre-upgrade child rows have a NULL tenant.
  Tenant teardown still removes them through the run, as before.

## White-label and existing installs

- **In the release image**, both backends, every pack. No operator action.
- **Existing data** is converted in the background after the upgrade, on every
  tenant. Progress is in `reportBackfills` (the Data Health page, a later PR).
- **Nothing is deleted**, and no default changes.
- Release notes must list `audit-tenant-column` and
  `run-children-tenant-column` under `backfills` for the release that ships this.

  > **UPDATED 2026-12-03 (ADR 1215 D3):** listed under `backfills` for 0.24.0 by ADR 1215
  > D3; a parity test fails when a registered conversion is unlisted.

## Tests

`adr1165-tenant-keys.test.ts` — 10 cases on the real SQLite adapter, against a
file database read back through a second raw connection.

| Claim | Case | Sabotage that reddens it (witnessed 2026-11-26) |
|---|---|---|
| Every child row carries its run's tenant | 1 | events insert writes NULL → 1, 7, 8 |
| A second invocation put keeps the tenant | 2 | — |
| The conversion fills pre-upgrade rows; orphans stay NULL | 3 | — |
| The audit conversion fills from a string stamp only, never overwrites | 4 | — |
| The audit filter runs in the query, including unconverted rows | 5 | filter ignored → 5, 6 |
| A tenant's rows are not truncated behind other tenants' | 6 | filter ignored → 5, 6 |
| Teardown keeps audit rows and removes run rows | 7 | exemption emptied → 7, 8 |
| The fold moves child rows and leaves audit rows | 8 | exemption emptied → 7, 8 |
| The duplicate indexes are gone; uniqueness still holds | 9 | — |

`adr1165-tenant-keys-postgres-live.test.ts` — 7 cases through the real Postgres
adapter. **Witnessed 2026-11-26 on PostgreSQL 15.20: 7 of 7 pass.** It boots a
fresh database, so it also applies every real migration through the ADR 1163
per-step runner on a real server. It covers the multi-row batch insert across
two runs, two opposite-order batches committing together, both conversions, the
audit filter with its since/before clauses, and the teardown exemption. It skips
in `npm run ci` without `OPENWOP_PG_TEST_DSN`.

Existing suites re-run green: storage adapter parity, tenant teardown, the
teardown drift guard, SQL table erasure classification, governance, audit chain,
tenant migration, and the migration-integrity script (SQLite 55, Postgres 53).

## Phases

| Phase | What | Where |
|---|---|---|
| P1 | D1–D7 and the tests | this PR |
| P2 | Data Health shows conversion progress | Wave 1, later PR |
| P3 | Foreign keys and the shared cascade helper | Wave 3 (WS12) |
| P4 | Row-level security gated on both conversions | Wave 3 (WS10b) |

> **CORRECTED 2026-12-03 (ADR 1222):** row P3: picked up by ADR 1222 D1–D4: one child list
> on both backends; Postgres keys `NOT VALID` by a reconciler, validated after the orphan
> gauge is clean; no key on SQLite.
