# ADR 1008 — drop the `envelope_correlations` table

Status: Accepted (decided 2026-12-19); build the drop

> **DECIDED 2026-12-19 (user, release manager session 76):** accept and build, in this order:
>
> 1. Read the production row count first, read-only.
> 2. A forward-only DROP migration in both databases.
> 3. Remove the methods and cascades.
> 4. Rewrite the ADR 1222 and cc-search tests.
> 5. Run `npm run ci:pg-live`.
>
> Prior Status line, kept for the record: Proposed
Status: Accepted (P1 built, PR pending; P2 waits on P1 being live for the contract window)
Status: implemented (P1 and P2 built; P2 deploys right after P1 once the old revisions have drained, by the user's decision of 2026-12-19 under Plan)

## Context

ADR 1007 deleted the acceptor, the only writer of `envelope_correlations`. The table held 0 rows in the production census of 2026-10-30, and the owner approved the drop that day. It stays in the schema for one release so a rollback to a pre-1007 revision still finds it.

## Decision

Once a release after ADR 1007 is live with no rollback pending, a forward migration drops the table on Postgres and SQLite, and the storage methods that read and write it are deleted, along with the cascade deletes that name it.

## Alternatives

- Drop it with ADR 1007. Rejected: the table is cheap to keep and a rollback would fail against a missing table.
- Keep it. Rejected: nothing writes it.

## Plan

1. Re-measure the row count in production; a non-zero count stops the work.
2. Add the migrations, and delete the storage methods and cascade entries.

> **DECIDED 2026-12-19 (user, release manager session 76):** ACCEPT + BUILD.
> Read the production row count (read-only) first, then a forward-only DROP
> migration on both databases, remove the methods and cascades, rewrite the
> ADR 1222 and cc-search tests, and run `ci:pg-live`.

> **CORRECTION 2026-12-19 (builder d1008) — step 2 is two phases, not one.**
> Every binary on `main` before this work still names the table in SQL: the
> run-child cascade deletes in `deleteRun`, the retention prune and tenant
> teardown, and the nightly run-child gauge. On Postgres a deploy keeps the
> previous revision serving, and running its daemons, while the new one boots
> and migrates (ADR 0802), and a rollback returns to it. A DROP in the same
> release as the code removal would fail those paths on the old revision: run
> deletion, retention and tenant erasure, for the overlap and after any rollback.
> ADR 1169 F6 says the same thing as policy: a contract runs only "when no
> deployed revision still reads the old shape", and `scripts/migration-guard.mjs`
> refuses a contract unless the expand it names has been live and healthy for
> `OPENWOP_CONTRACT_MIN_DAYS` (7). So:
>
> - **P1 (expand)**: delete `getEnvelopeCorrelation` / `putEnvelopeCorrelation`
>   (interface, both adapters, the storage port list, the contract case) and take
>   the table out of `RUN_CHILD_TABLES`, the cascade delete SQL and the FK tier.
>   The table is classed `retired` (`RUN_RETIRED_TABLES`) while Postgres still
>   holds it. **Postgres mig 60** is a declared `expand` no-op that marks "no
>   binary from here on names the table". **SQLite mig 62** drops the table at
>   once: one process owns the file, so no older binary runs beside it, and
>   dropping it there closes the window in which a table no code deletes from
>   would keep a pre-ADR-1007 row past its run's deletion or its tenant's
>   erasure. On Postgres that window is covered by the run foreign key the ADR
>   1222 reconciler already put on the table (cold tier, `ON DELETE CASCADE`),
>   which P1 leaves in place; with `OPENWOP_PG_RUN_CHILD_FK=off` a row could
>   outlive its run until P2, and production holds none.
> - **P2 (contract)**: **Postgres mig 61** drops the table, declared
>   `migration-kind: contract expands=pg:60`, so the guard holds it until mig 60
>   has been live and healthy for the contract window. SQLite mig 63 is the
>   lockstep no-op (ADR 1215 D9). P2 removes the `retired` class and the RLS map
>   entry.
>
> P2 must not merge before P1 is deployed: a release carrying both would be
> refused by the guard (mig 60 has no ledger history), and that would hold every
> other change in the same deploy.

> **DECIDED 2026-12-19 (user, release manager session 76): the 7-day soak is
> waived. Drain sequencing replaces it.** P1 (#7029, including the SQLite drop)
> is approved. P2 (#7033) deploys right after it, not after 7 days:
>
> 1. Deploy P1.
> 2. Verify that the new revision serves 100% of traffic and that every older
>    revision has drained (instance count 0). Only then does no running binary
>    name the table, which is the condition the soak stood in for.
> 3. Deploy P2 at once, with `OPENWOP_CONTRACT_MIN_DAYS=0` for that one
>    migration-guard run. The backup and the rehearsal still run.
>
> **After P2's drop, rolling back to any revision before P1 is unsafe.** Such a
> revision deletes from the dropped table in `deleteRun`, the retention prune,
> tenant teardown and the run-child gauge, so those paths would fail. Roll
> forward instead. A rollback to P1 itself is safe, because P1 never names the
> table. The `migration-kind: contract expands=pg:60` declaration on mig 61
> stays as written. Only this one run's window is waived.

## Implementation record

**Step 1, production row count (release manager, 2026-12-19 13:14Z, read-only):**
`envelope_correlations` exists in production Postgres; `count(*)` = 0; pg_stat
shows `n_live_tup` 0, `n_tup_ins` 0, `n_tup_del` 0 (nothing has ever been inserted
or deleted since the stats were last reset). The connection was proven by a
cross-check on the same session: 48 tables, `runs` 5,483 live. A zero count lets
the work proceed.

| Phase | What | Commit | Tests |
|---|---|---|---|
| P1 | methods + cascades removed; `RUN_RETIRED_TABLES`; pg mig 60 (expand marker); sqlite mig 62 (DROP) | `f3a9a35f0e`, `c0004e818d` (#7029) | `adr1222-run-children` (incl. the new no-SQL-names-a-retired-table guard), `adr1222-run-child-gauge`, `adr1222-run-child-fk-postgres-live`, `cc-search-1b-*`, `run-child-cascade-witness`, `teardown-child-drift-guard`, `sql-table-erasure-classification`, `adr1185-rls-shape-map`, storage contract (both adapters + pg-live) |
| P2 | pg mig 61 (DROP, contract expands=pg:60); sqlite mig 63 (no-op); retired class + RLS entry removed | `b373371969`, `1ab49df259` (#7033; deploys after P1 has drained, soak waived 2026-12-19) | `adr1222-run-children` (the dropped table is gone from both schemas; no src SQL names it), `adr1185-rls-shape-map`, `adr1185-isolation-posture-postgres-live`, the pg-live lane on the migration and adapter files |
