# ADR 1163 — Migrations are serialised across instances and stamped per step

Status: Accepted (2026-11-26). Implemented in the PR that carries this ADR.

Schema migrations and app migrations each take a cross-instance lock, re-read
their version inside it, and record that version after every step. A second
instance booting at the same time waits and then applies nothing. A crash
between steps resumes at the first unapplied step. Host-only: no wire change, no
RFC. First workstream of the Data A+ plan (WS2, `DG-ARCH-3`).

## Context

Both runners had the same two properties (measured 2026-11-26 on `5ea847222`):

1. **No lock.** `applyMigrations` (`storage/postgres/schema.ts`) and
   `runAppMigrations` (`host/appMigrations.ts`) read a version, ran everything
   above it, and wrote the new version. Cloud Run starts several instances on a
   deploy, and every white-label pack that scales out does the same, so they all
   read the same version and all ran every pending step.
2. **One stamp, at the end.** The version was written once, after the last step.
   A crash after step 3 of 5 left the database at step 3 with the stamp at 0, and
   the next boot re-ran all five.

That was survivable only where every step was re-runnable. For app migrations
that is an enforced property (`app-migration-idempotence.test.ts`). For schema
migrations it was not: Postgres v21 and v22 were a bare `ADD COLUMN`, and v34 a
bare `DROP CONSTRAINT`. A re-run of any of them fails, and a failed boot
migration exits the process.

`MIG-LOCK-1` had considered a lock for app migrations and rejected it, because it
needed a new `Storage` primitive in both adapters and idempotency covered more
cases. That reasoning was sound for app migrations alone. It left the schema
runner, which has no idempotency test, with nothing.

## Decision

### D1 — Schema runner: one transaction per step, stamp inside it

`applyMigrations` wraps each step in `BEGIN … COMMIT` together with the write
that sets `__schema_version` to that step. Postgres DDL is transactional, so a
step lands whole with its stamp or not at all. A failure rolls the step back and
throws an error that names the step and the version the database is at.

A step must not need to run outside a transaction (`CREATE INDEX CONCURRENTLY`,
`VACUUM`). None does today: the three mentions of `CONCURRENTLY` in the schema
are comments recording production hotfixes. A future step that needs it gets its
own runner path. This one is not weakened for it.

### D2 — Schema runner: a session advisory lock

`applyMigrationsLocked` is the production entry point. It polls
`pg_try_advisory_lock(class, id)` on the dedicated migration connection, runs
`applyMigrations`, and unlocks in a `finally`.

- **Session-level, not transaction-level**, because the steps open and commit
  their own transactions.
- **Polled, not blocking**, so the wait is bounded (10 minutes) and logged once
  (`pg_schema_migration_waiting`).
- **Two-key form.** The class is the bytes of `owpm`; the id separates the schema
  runner (1) from the app runner (2). Event appends use the one-argument hashed
  form with partitions 1 and 3, a different key space.
- **A dead holder cannot strand it.** The lock belongs to the connection and is
  released when the connection closes.
- **Timeout fails closed.** `MigrationLockTimeoutError` exits the boot. A schema
  that may be mid-migration is not safe to serve.

The version is read by `applyMigrations` after the lock is held. That re-read is
what makes waiting useful: the waiter finds the version current and applies
nothing.

> **CORRECTED 2026-11-27 (first gate of this PR, red) — a database without the
> lock function must not stop the boot.** The gate failed nine adapter test files:
> pg-mem implements no advisory-lock functions, and one test's scripted `pg` driver
> answers every query with no rows, so the poll waited its full ten minutes. A
> Postgres-compatible service an operator points a white-label install at can lack
> them too. Now: SQLSTATE `42883` (undefined function), pg-mem's wording for it,
> or a lock query that returns no row, each logs `pg_migration_lock_unavailable`
> and runs the migrations **unlocked**, which is the behaviour before this ADR. Any
> other error (a dropped connection) is still thrown, and the migrations do not
> run. Real Postgres always has the function and always returns one row, so
> production is unaffected. Witnessed: case 4b in the in-gate test; the nine
> pg-mem files and seven `pg`-mocking files pass; the live test passes on 15.20.

### D3 — App runner: the same lock, failing open

`Storage.withMigrationLock(fn)` is the new primitive `MIG-LOCK-1` priced.
Postgres holds the id-2 advisory lock on a dedicated connection while `fn` uses
the pool. SQLite uses an in-process queue, because one process owns the file.
The method is optional on the interface so a hand-written test double need not
implement it.

`runAppMigrations` checks for pending work without the lock (the common boot has
none and must not open a lock connection), then takes the lock, re-reads the
counter, and writes it after each migration.

On `MigrationLockTimeoutError` (5 minutes) it **logs and proceeds unlocked**.
Every entry is idempotent and tolerates a concurrent second execution, so
unlocked is the previous behaviour and not a new risk, and refusing to boot would
turn a slow peer into an outage. Any other lock failure is thrown.

**The idempotency requirement is not relaxed.** The lock stops N instances doing
the same work N times. Idempotency still covers a retry, a partial failure, a
manual re-run, and the timeout path above.

### D4 — SQLite: stamp per step, no wrapping transaction

The SQLite runner stamps after each step. It does not wrap steps in a
transaction: two steps open their own (a raw `BEGIN` in the `user_agents`
rebuild, `db.transaction` in a later one) and SQLite cannot nest a raw `BEGIN`.
There is no second runner to serialise against.

### D5 — v21, v22 and v34 become re-runnable

`ADD COLUMN IF NOT EXISTS` and `DROP CONSTRAINT IF EXISTS`. With D1 a completed
step can no longer be re-run, so this matters only for an install that crashed
mid-set under the old runner and is stamped lower than its real schema. Those
installs exist only if such a crash happened, and they would fail to boot today.

## Alternatives weighed

- **A lock row in a table, with a TTL.** Works on any database, but a crashed
  holder strands it until the TTL, and the TTL has to be longer than the longest
  migration. An advisory lock has neither problem.
- **`pg_advisory_lock` (blocking).** Simpler, but unbounded and silent. A stuck
  peer would hang every boot with no log line.
- **Fail closed on the app-runner timeout.** Rejected: see D3.
- **A transaction per step on SQLite too.** Rejected: see D4.

## Consequences

- A rolling deploy applies each step once. The second instance's boot waits for
  the first, which adds the migration's duration to its start time.
- The lock holds one pool connection for the length of the app migrations. With
  the demo pool of 4 that leaves 3 for the migrations themselves.
- Old binaries take no lock. That is safe: an old binary never has a pending step
  that a new binary is running.
- `applyMigrations` now returns `{ from, to, applied }`, logged at boot as
  `pg_schema_migration_done`.

## White-label and existing installs

Nothing for an operator to do. The change is in the release image, applies on
every pack, and needs no data conversion. An install on any earlier release
upgrades through it unchanged.

## Tests

`backend/typescript/test/adr1163-migration-lock.test.ts` (12 cases):

| Claim | Case | Sabotage that reddens it (witnessed 2026-11-26) |
|---|---|---|
| A failing step leaves the stamp at the last committed step | 2, 3 | run the step after `COMMIT` |
| Two boots apply each step once | 7 | drop the lock from `applyMigrationsLocked` |
| Without the lock both run it (the control) | 8 | — |
| The lock is released on a throw, and not released when never held | 5, 6 | — |
| Two concurrent app-migration boots run each entry once | 9 | bypass `withMigrationLock` |
| The counter is written per entry | 9 | — |
| A lock timeout fails open; any other lock error is thrown | 10, 11 | bypass `withMigrationLock` |

**Real Postgres.** pg-mem has no advisory locks, so case 7 above runs the real
`applyMigrationsLocked` over a lock table written in the test. Postgres's own
lock semantics are covered by `adr1163-migration-lock-postgres-live.test.ts`
(3 cases), which needs `OPENWOP_PG_TEST_DSN` or Docker and skips in `npm run ci`.

**Witnessed 2026-11-26 on PostgreSQL 15.20 (local, `OPENWOP_PG_TEST_DSN`): 3 of 3
pass.** A second session cannot take the lock; the lock dies with its
connection; two real boots apply each non-re-runnable step once, and a failed
step's `CREATE TABLE` is rolled back with the stamp left at the prior version.
Sabotage on the same server: dropping the lock from `applyMigrationsLocked` reds
case 3.

## Phases

| Phase | What | Where |
|---|---|---|
| P1 | D1–D5 and the in-gate tests | this PR |
| P2 | Run the live test on real Postgres; record the result here | done 2026-11-26 (above) |
| P3 | Upgrade rehearsal from the previous release's snapshot in `/cut-app-release` (plan task MIG-7) | open |

> **UPDATED 2026-12-03 (ADR 1215 D8):** row P3: the rehearsal is the upgrade-fixture test,
> run in the gate and again inside the stripped bundle by `check-whitelabel-build.sh`.
> MIG-6's kill test is ADR 1215 D7.
