# ADR 1172 — Run retention defaults to 180 days on new installs

Status: Accepted (2026-11-27). Implemented in the PR that carries this ADR.
Data A+ plan Wave 2, WS9 (first step).

A new install keeps finished runs for **180 days** unless the operator sets
`OPENWOP_RUN_RETENTION_DAYS`. Every install that existed before the release
carrying this change keeps runs forever, exactly as before. Host-only: no wire
change, no RFC.

## Context

Run history (runs, events, interrupts, checkpoints) is the largest store in the
app and grows without limit by default. Retention exists (ADR 0287 whole-run
prune, ADR 0371 removal stamp, ADR 0077 sweep daemon), but it is opt-in:
`OPENWOP_RUN_RETENTION_DAYS` absent means keep forever. Most white-label
operators never set it, so their databases grow until someone notices the bill.
The data-architecture review graded lifecycle and retention C for this.

The opt-in was deliberate: "a destructive data-deletion feature must never
activate by omission" (`runRetentionStamp.ts`). That rule is right for an
existing install, whose operator has been told runs are kept and may rely on
it. It does not apply to an install that does not exist yet: a new operator can
be told the default before they have any data.

## Decision

### D1 — The default depends on when the install was created

At boot, after the app version is recorded, `applyInstallRunRetentionDefault`
asks ADR 1164's `installPredates(storage, '0.24.0')`:

| Install | Default when the env var is absent |
|---|---|
| created on 0.24.0 or later | 180 days |
| created before 0.24.0 | keep forever (unchanged) |
| existed before provenance was stamped (`pre:`) | keep forever |
| cannot prove its age | keep forever |

`0.24.0` (`RUN_RETENTION_DEFAULT_FROM`) is the first release that can carry this
change. If the release ships under another number, installs created on an
earlier number keep runs forever, which is the safe direction.

### D2 — The operator's value always wins

`OPENWOP_RUN_RETENTION_DAYS=0` turns retention off on a new install. Any other
valid value replaces the default. A value that does not parse still means keep
forever, never "start deleting".

### D3 — Durable storage only

An in-memory store (`memory://`: the evaluation profile and the test suite)
loses everything on restart, so it never gets the default. This also keeps the
test suite's behaviour from changing the day the version reaches 0.24.0.

### D4 — One reader

The sweep daemon's two run-retention reads and the boot gate now all go through
`defaultRetentionDays()`, so the removal stamp, the whole-run prune, the dry-run
report and the daemon's start condition cannot disagree.

> **CORRECTED 2026-11-28 (grade-workflows, two P2 findings) — turning the default
> on made two pre-existing holes in the deleting lanes live, so they are fixed in
> this PR rather than shipped behind the default.**
>
> 1. **A live fork's source was deletable.** The run-retention sweeper
>    (`host/runRetentionSweeper.ts`) re-validated only the candidate. A resumed
>    replay fork re-reads its source's events and resolved interrupts
>    (`executor/executor.ts` `replaySourceRunId`, `executor/forkReplayResolutions.ts`);
>    with the source gone, its inherited side effects fire for real. Under a
>    180-day default, a fork of a 170-day-old run waiting 10 days on an approval
>    lost its source. Both lanes now keep any run that a NON-terminal run names as
>    `parent_run_id` (forks of either mode, and sub-runs, since keeping is the
>    safe side): the sweeper with one indexed read per batch
>    (`Storage.listRunIdsWithLiveDependents`, both adapters; a failed read keeps
>    the batch) and a one-day push of `removal_at` so a kept source does not hold
>    the head of the feed; the engine prune in its own selection. Once the fork is
>    terminal the source is eligible again. Only the direct parent is read by a
>    fork, so only the direct parent is kept.
> 2. **The engine-table prune ignored legal holds and pins** (`CNWF-16`, which the
>    destructive-lane census had recorded as a GAP). D4 routed `pruneEngineTables`
>    through this default, so `OPENWOP_RETENTION_SWEEP_ENABLED` alone would have
>    deleted held and pinned runs after 180 days, while the sweeper honoured both.
>    `pruneTerminalRuns` and its dry-run twin `countPrunableEngineRows` now share
>    one selection per adapter (`prunableRunWhere`) that keeps held tenants'
>    runs (the daemon reads `listHeldTenantsFrom` once per tick and skips the run
>    prune if that read throws), pinned runs (`metadata.pinned` true or "true";
>    on SQLite an unparseable `metadata` is kept) and live forks' sources. The
>    filters sit in the `WHERE`, so kept rows never fill a batch. The census row
>    is now `asserts` and its unpinned ceiling went 4 → 3.
>
> Witness: `backend/typescript/test/adr1172-retention-keeps.test.ts` (SQLite, and
> real Postgres 15 with `OPENWOP_PG_TEST_DSN`; the default gate skips that half).

### D5 — Operators can see it

Data Health reports `run-retention/bounded-default` ("the default for new
installs"), with the action to change it or set 0. Copy is in four locales.

### D6 — The same rule for chain-pack signatures (plan MAN-11)

Registry-installed chain packs are verified against the pinned keyring (ADR
0427). Until now, an unsigned or failed pack was refused only when
`OPENWOP_REQUIRE_CHAINPACK_SIGNATURES=true`; otherwise it loaded with a warning.

A **new, durable, strict-profile** install (`deployProfile() === 'strict'`,
created on 0.24.0 or later) now refuses such packs by default. Every other
install keeps the warning. The env var wins in both directions: `true`
enforces, `false` opts out. In-tree and operator-override packs are trusted
source, as before.

## Why 180 days

It is long enough for quarterly reporting and an audit lookback of two
quarters, and short enough to bound a busy install. It matches the plan's
recommendation and common SaaS defaults for execution logs. Replay and fork need
the full event log, so the prune is whole-run only (ADR 0287), never thinning.

## What this does not do yet

- Retention classes on every collection, enforced by a sweep over an indexed
  `expires_at` on `host_ext_kv` (WS9 P2, reading ADR 1182 declarations). It
  starts report-only.
- Growth budgets per class, and an operator settings page (WS9 P3).

> **UPDATED 2026-12-03 (ADR 1221):** both items are ADR 1221 (sweep, budgets, page) with
> ADR 1220 D4 (the `expires_at` writer).

## Alternatives weighed

- **Default on for every install.** An upgrade would start deleting history its
  operator was told is kept. Rejected.
- **Keep it opt-in and only warn.** Data Health already warns; the default is
  what most operators keep, so the warning alone does not bound growth.
- **A shorter default (30 or 90 days).** Too short for quarterly reporting
  without an export.

## White-label and existing installs

Existing installs: no change, no migration, no action. New installs: finished
runs are removed after 180 days. To keep them forever set
`OPENWOP_RUN_RETENTION_DAYS=0`. The release notes say so.

## Tests

`backend/typescript/test/adr1172-run-retention-default.test.ts` (5 cases):

| Case | What it pins |
|---|---|
| 1 | explicit value, `0` and a typo |
| 2 | the provenance table above, and memory storage |
| 3 | the removal stamp on a new install |
| 4 | the Data Health codes |
| 5 | the chain-pack signature default (D6) and both env overrides |

`backend/typescript/test/adr1172-retention-keeps.test.ts` (9 cases, the D4
correction): per adapter, a live fork's source kept and released, pinned and held
runs kept, and kept rows not filling a batch; then the sweeper's live-fork keep
and its fail-closed read, and `pruneEngineTables` under a hold and a failed hold
read.
