# ADR 1164 — Backfill framework, install provenance, and conversion fields in the release manifest

Status: Accepted (2026-11-26). Implemented in the PR that carries this ADR.

Data that already sits in an install is converted by a **backfill**: a
background job that works in small batches, saves a cursor, holds a
cross-instance lease, can be paused, and records a done-marker. A later release
may remove an old data shape only after checking that marker. Each install
records the version it was first created on, so a new default can apply to new
installs only. `releases.json` gains three optional fields that tell an operator
which conversions a release starts and which it requires. Host-only: no wire
change, no RFC. Foundation workstream (WS0) of the Data A+ plan.

## Context

The Data A+ plan changes the shape of stored data: tenant columns on engine
tables, media bytes moved out of `host_ext_kv`, documents moved to JSONB and
typed tables. The app ships as immutable releases that operators install and
upgrade themselves, on six deploy packs, and may skip versions. So every such
change has to reach data that already exists, on installs we cannot see.

Three things were missing.

1. **Nothing can carry a long conversion.** `BACKGROUND_APP_JOBS` (ADR 0789)
   starts each job once per boot with a 30-minute deadline. A job that reports
   `complete: false` waits for the next boot. On a host that boots weekly, a
   six-hour conversion would take months. App migrations run before `listen`
   and are awaited, so they cannot carry it either: that took a deploy down on
   2026-09-30, which is why ADR 0789 exists.
2. **Nothing stops a release removing a shape too early.** If release N+1 drops
   a column that release N was still converting out of, the unconverted rows
   are lost. Operators may skip from N−1 straight to N+1.
3. **A default change cannot tell old installs from new.** `app_version` says
   what an install runs now, not what it was created on.

## Decision

### D1 — Backfills (`host/backfill/backfillRunner.ts`)

A `BackfillJob` is `{ id, description, runBatch(storage, cursor, { batchSize }),
remaining? }`. `runBatch` returns the next cursor, or `null` when finished.

- **State** is one JSON value per job in `__app_meta` (`app_backfill:<id>`):
  status, cursor, processed, batches, timestamps, last error.
- **Resumable.** The cursor is written after every batch. A restart continues
  from it.
- **Continuing.** `startBackfills` runs after `listen` and re-enters on an
  `unref`'d timer (30 s) until every job is done. Each entry works a job for up
  to 60 s, then yields.
- **Leased.** A `host_ext_kv` row taken by compare-and-swap, 120 s, renewed after
  each batch, released on exit, taken over when expired.
- **Throttled and pausable.** A pause between batches (250 ms) and a batch size
  (200), both env-tunable. `OPENWOP_BACKFILL_PAUSED=1` or the `__app_meta` key
  `app_backfill_paused` stops all work on all instances.
- **Bounded on failure.** A failing batch is retried with backoff. After five
  consecutive failures the job gives up for that slice, keeps its cursor and its
  error, and is retried on the next timer tick.
- **A job that neither advances nor finishes is stopped**, not spun.

**The contract a job must meet:** `runBatch` is idempotent and tolerates a
concurrent duplicate of the same batch. The lease makes overlap rare, not
impossible: a holder that stalls past its lease keeps running while a peer takes
over, and there is no fencing token. Converting an already-converted row must be
a no-op.

### D2 — The removal gate

`assertBackfillsDone(storage, ids)` throws `BackfillIncompleteError` unless every
named job is marked done. Any migration that removes an old shape calls it first.
The error names the unfinished conversions and tells the operator to run the
previous release until they complete.

> **UPDATED 2026-12-03 (ADR 1215 D4, ADR 1216 D2):** two additions to the removal gate.
> (ADR 1215 D4) `assertBackfillsDone` takes an optional `{ finishOn }` release name, and
> the error then names the release to run. The binary cannot read `releases.json` (it is
> not in the image), so the name is a literal pinned to the manifest by a test. (ADR 1216
> D2) A removal calls `assertShapeRetired`, which also takes a live count of the old shape
> and passes an install where the conversion was never registered and the count is zero. A
> done-marker alone is not sufficient: it can be stale, and it cannot say 'not applicable
> here'.

### D3 — Install provenance (`host/appVersion.ts`)

`app_first_install_version` is written once on the first boot of a release that
has this code:

- a fresh store records the version it was created on;
- a store that already had an `app_version` records `pre:<that version>`.

`installPredates(storage, version)` answers "was this install created before
`version`?". An install with no stamp, or a `pre:` stamp, counts as older than
every version. That is the conservative answer: it keeps existing behaviour.

### D4 — `releases.json` fields (all optional)

| Field | Meaning |
|---|---|
| `backfills` | ids of the conversions this release **starts** |
| `requiresBackfills` | conversions that must be **done** before this release boots |
| `operatorActions` | things only the operator can do (apply a pack change, opt in) |

`validateReleases` now refuses a manifest where a release requires a conversion
but no release between it and the one that starts it is a required stop. Without
that rule `upgrade-plan` would route an install from before the conversion
straight to the release that removes the old shape, and that release would
refuse to boot. `planUpgrade` carries `backfills` per hop, merges
`operatorActions` into the hop's actions, and `formatPlan` tells the operator to
wait at a required stop until Data Health shows every conversion complete.

> **UPDATED 2026-12-03 (ADR 1215):** no release entry carried these fields until 0.24.0.
> `requiresBackfills` was validated but not printed by `formatPlan`; ADR 1215 D4 prints
> it. The ids each release lists are defined in ADR 1215 D3.

## Alternatives weighed

- **Extend `BACKGROUND_APP_JOBS` in place.** Its once-per-boot contract is relied
  on by six existing jobs and their tests. A second runner with a different
  contract is clearer than one runner with two modes.
- **A queue worker (`durableQueue`).** That surface is tenant-scoped and
  pack-facing. A host-level conversion is neither.
- **Convert inside the schema migration.** That is the outage ADR 0789 recorded.
- **Fencing tokens on the lease.** Correct, but every write a job makes would have
  to carry the token. Idempotent batches give the same safety for conversions,
  which only ever move a row toward the converted state. Fencing for money and
  ownership locks is its own workstream (plan WS6).
- **Infer install age from the oldest row.** Fragile, and wrong after a restore.

## Consequences

- One more timer per process while conversions are open; none once all are done.
- A conversion's speed is bounded by the throttle: at the defaults, about 800
  rows per second of working time per instance, on one instance.
- The stamp cannot say what a pre-stamp install was created on, only that it is
  older than the stamp. Every default change in the plan is written against that.

## White-label and existing installs

- **In the release image**, on every pack and both backends. No operator action.
- **Existing installs** get a `pre:` stamp on their first boot of this release,
  and keep every current default.
- **Operators see conversions** through `reportBackfills`, which the Data Health
  page and `scripts/doctor.mjs` read (a later PR in this wave).
- **Operator-added code** can register its own backfills with the same call.

## Tests

`backend/typescript/test/adr1164-backfill-framework.test.ts` (13 cases, real
SQLite adapter):

| Claim | Case |
|---|---|
| Runs to completion in batches; a later slice does no work | 1 |
| Resumes from the saved cursor | 2 |
| A failed batch is retried and recorded; repeated failure stays resumable | 3 |
| A live lease excludes a second instance | 4 |
| An expired lease is taken over, and the lease is released on exit | 5 |
| The pause switch stops and resumes work | 6 |
| A non-advancing job is stopped | 7 |
| The removal gate refuses and names what is unfinished | 8 |
| The report lists every job with its remaining count | 9 |
| Fresh and pre-stamp installs are told apart; the stamp is written once | 10, 11 |
| The manifest rule and the plan output | 12, 13 |

**Stated gap.** The lease is exercised on the SQLite adapter's compare-and-swap.
A two-process run on real Postgres is not in this PR.

## Phases

| Phase | What | Where |
|---|---|---|
| P1 | D1–D4 and the in-gate tests | this PR |
| P2 | Two-process lease test on real Postgres | open |
| P3 | Data Health page and `scripts/doctor.mjs` read `reportBackfills` | Wave 1, later PR |
| P4 | First real conversions (audit and engine tenant columns, media bytes) | Wave 1, later PRs |

> **UPDATED 2026-12-03 (ADR 1216):** row P2: the two-process lease test on real Postgres
> is ADR 1216 D5's mid-conversion scenario.
