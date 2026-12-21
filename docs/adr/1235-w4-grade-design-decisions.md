# ADR 1235 — Design decisions left open by the Data A+ batch W4 grades

Status: Accepted

Date: 2026-12-06

Host-only: no wire change, no RFC. One option weighed below (a `replayed` flag on the
`provider.usage` run-event payload, RCOST-1) WOULD be a wire change and would need an RFC in
`../openwop`; it is rejected, so nothing here needs one.

Decided by: the `/architect` skill, Track A, options-evaluation mode, under the user's standing
instruction to resolve design questions through that skill rather than ask. Every item below is
decided; none is left for the user.

## Context

The end-of-run grades of the Data A+ plan batch (13 open PRs, graded 2026-12-06 against
`origin/main` `26fdba57f`) left design items open. They are recorded on branch
`docs/grades-2026-12-06` (PR #6662):

- `docs/steward/DATA-ASSESSMENT.md`, section "Data A+ plan, batch W4": EVB-1, EVB-3, EVB-6,
  RLS-1, RLS-7, MEDIA-2, RCOST-1, RCOST-2, CAT-W4-2, MAN-W4-1, MAN-W4-2, MAN-W4-6.
- `docs/steward/CODEBASE-ASSESSMENT.md`, the `B1206-` batch: B1206-D1 (= EVB-1), B1206-D2
  (= EVB-3), B1206-D6 (= MAN-W4-2), B1206-D7 (editing a published `releases.json` entry),
  B1206-15 (= CAT-W4-2).
- `docs/steward/UX-ASSESSMENT-data-aplus-final.md`, the 2026-12-06 batch pass: B6UX-6, B6UX-7,
  B6UX-8.
- `docs/steward/workflows-assessment/2026-12-06-batch-13-open-prs.md`: B6WF-3 (= RUNS-W4-1 in
  the data tracker).

The code they refer to is in open PRs, read for this ADR at these heads (static only: no suite,
build or install was run):

| PR | Branch | Head read |
|---|---|---|
| #6607 | `fix/data-aplus-carried-gaps` | `7410ea4c7` |
| #6606 | `feat/ref2b-evidence-bar` (carries every #6607 commit) | `43f8f1da5` |
| #6620 | `feat/rls-replay-evidence-bar` | `e12394d5e` |
| #6651 | `feat/release-train-manifest` | `943e5404d` |
| #6652 | `fix/run-cost-fork-own-spend` | `21d712a19` |
| #6653 | `fix/media-blob-key-survives-fold` | branch tip on 2026-12-06 |
| #6611 | `fix/runs-tenant-scope-leaks` | branch tip on 2026-12-06 |

Line numbers below are on those heads, under `backend/typescript/` unless shown otherwise.

### Two facts that changed since the grades were written

1. **CAT-W4-2 is already closed on #6607.** Commit `a090505e0` adds
   `PURGE_HOOK_EXTERNAL_STORES` (`src/host/dataCatalog.ts`), a closed list of six
   `external:` / `sql:` stores. `declarePurgeHook` throws on a cover outside it, and the
   teardown compare counts only listed ones (`src/host/tenantTeardownWalk.ts`). So the
   decision below covers only what is left: a `sql:` name on the list is not checked against
   a real table.
2. **v0.24.0 is already tagged and published.** `refs/tags/v0.24.0` points at `26fdba57f`, and
   the `openwop/openwop-app-install` release was published 2026-12-06T19:24:12Z. MAN-W4-6
   ("tag v0.24.0 only after #6651 merges") can no longer be followed. #6651's edit of the 0.24.0
   entry (two added backfill ids, one added operator action) is therefore an edit of a
   **published** release's entry. Decision E3 says how that is allowed.

## Decisions

Each item gives the forces, the options, the decision, the PR it lands in, and what evidence
would overturn it. The phase table at the end maps each decision to its follow-up PR and to the
open PR that must merge first.

---

### A. Delete engine: the REF-2b evidence bar (ADR 1188 P2)

The bar is `ref2bReadiness` (`src/host/deleteEngine.ts:763-826` on #6606). It is advisory
today: no delete path switches on it. ADR 1188's 2026-12-03 correction says a P2 switch PR
will read it. So each decision here must hold before that PR exists.

#### A1. EVB-1 / B1206-D1: the bar reads "ready" with no evidence from the install

**Forces.** A "ready" verdict will gate an irreversible change (which code deletes rows). "Ready"
must mean "evidence on this install says safe", never "nothing was looked at". An empty source
is a real fact, though: if no row references the collection, neither the bespoke delete nor the
engine can leave an orphan. And part 2 of the bar (the CI edge-coverage test) already proves the
engine's plan for every non-`keep` edge, independently of any install.

**Where it happens.** `orphanScan.ts:598` marks a `no-rows` reference both `verified` and, via
`censusCleanRead` (`:683`), clean. A collection with no compare row has no live diff
(`deleteEngine.ts:797-805`). So on an install whose sources are empty and that never compared a
delete, a seam reads `ready`. `test/adr1188-ref2b-readiness.test.ts:144-146,341` pins this.

| Option | Cost now | Debt left | Forecloses | Reversible |
|---|---|---|---|---|
| a. Accept: an empty source is clean | none | "ready" is ambiguous; the switch PR inherits it | nothing | yes |
| b. `no-rows` stops counting as `verified` (reads `census-unverified`) | S | a seam on an install that never holds such rows waits forever | switching an empty install | yes |
| c. A fourth bar part: `REF2B_MIN_COMPLETE_COMPARES` in the window | S | a quiet install never reaches it; it brings back the clock-like wait the 12-03 correction removed | same as b | yes |
| d. **A distinct state, `ready-vacuous`** | S | one more state on the page and in the switch rule | nothing | yes |

**Decision: d.** `ref2bReadiness` keeps `ready: true` only when at least one required reference
had a clean read with rows, or at least one complete compare landed after the census. When every
required reference's clean read was `no-rows` (or `required === 0`) and no complete compare
landed, the collection reads the new state `ready-vacuous`, not `ready`, and goes in a new
`vacuous[]` list, not in `ready[]`. To tell an empty read from a non-empty one, the orphan scan
stores which `cleanAt` keys came from a `no-rows` read: a bounded `cleanEmpty` key list beside
`verified`, capped and pruned like it. The P2 switch rule (ADR 1188 correction) reads: a seam's
flag may be set when it is `ready`. It may also be set when it is `ready-vacuous` and the operator
lists that seam in `OPENWOP_DELETE_ENGINE_ACCEPT_VACUOUS`. Then the evidence is the CI edge
coverage alone, and the operator has said so. Data Health shows `ready-vacuous` as an info state:
"no rows on this install reference it yet; ready on CI evidence only".

Dominant force: the verdict feeds an irreversible switch, so its words must be exact. b and c
block installs where the switch is harmless. a leaves the ambiguity to the switch PR.

**Lands in:** F1 (after #6606). **Overturn if** P2 is redesigned so the switch never reads the
verdict, or the orphan scan gains another positive witness for an empty source (for example,
a resolver probe that proves the value form without rows). Then `ready-vacuous` folds back into
`ready`.

#### A2. EVB-3 / B1206-D2: `keep` references and undeclared stores are invisible to the behaviour-change check

**Forces.** `REF2B_BEHAVIOUR_CHANGE` (`deleteEngine.ts:601`) lists seams whose bespoke delete
does something the engine would not. It is filled from what the edge-coverage test sees, and that
test seeds only non-`keep` edges (`test/adr1188-ref2b-edge-coverage.test.ts:8,409`). A bespoke
delete that ALSO removes rows on a `keep` edge, or rows in a store with no declared reference
(for example `roster` has 8 `keep` edges and `connections:connection` 5), would silently stop
doing so after the switch. That is a data change nobody decided. The catalog is the one source
both the census and the engine read, so neither can see a reference the catalog does not declare.

| Option | Cost now | Debt left | Forecloses | Reversible |
|---|---|---|---|---|
| a. Accept: `keep` means "the engine never touches it", by declaration | none | the switch can change behaviour with no signal | nothing | yes |
| b. Seed `keep` edges too; a `keep` row the bespoke path deletes is pinned as `deleted-by-bespoke` | S | still blind to undeclared stores | nothing | yes |
| c. **b, plus a whole-store effect diff**: snapshot the feature store (`host_ext_kv`) and the run tables for BOTH tenants before and after the real bespoke delete, and require effect ⊆ engine plan | M | the snapshot is test-only and costs CI time | nothing | yes |
| d. Read undeclared references from the catalog's teardown-compare report at runtime | M | runtime reads; still blind to what no report names | nothing | yes |

**Decision: c.** The edge-coverage test gains two checks per seam collection.
(1) It seeds a row on every `keep` edge through the store's own create path, and records
`kept` or `deleted-by-bespoke`. (2) It snapshots every row of the test app's feature store and
run tables, for the real tenant and the decoy tenant, before and after the bespoke delete. Every
row deleted or changed must be the target itself, or a row on a non-`keep` edge the engine's plan
names. A `keep` row the bespoke path deletes, or any row outside the plan, must appear in
`REF2B_BEHAVIOUR_CHANGE` with what it is (the test pins equality, as it already does for
`access-orgs`). It may leave that list only in the change that either declares the edge as a
cascade or switches the seam and accepts the change. The whole-store diff is the independent
oracle: it does not read the catalog, so it sees what the catalog forgot.

**Lands in:** F1 (after #6606). **Overturn if** the snapshot proves too slow for the gate (more
than about 30 s added to the file, MEASURED). Then fall back to b, plus a per-seam list of the
stores each handler writes, pinned by a static scan of the handler's calls.

#### A3. EVB-6: what happens on a mismatch after a seam switches to the engine

**Forces.** After the switch, compare would check the engine's delete against the same catalog
the engine deleted by, so it can only confirm itself (ADR 1188 lines 383-387). Deletes cannot be
undone, so any "revert" changes only future deletes. A flag in env cannot be flipped by the app
itself. Automatic flapping between two delete implementations would be worse than either one.

| Option | Cost now | Debt left | Forecloses | Reversible |
|---|---|---|---|---|
| a. Keep compare as the monitor (ADR 1188 text today) | none | a self-confirming check reads as a safety net | nothing | yes |
| b. Auto-revert: a durable kill-switch row the engine trips on a diff | M | flapping; a second switch beside the env flag | nothing | yes |
| c. **Define the oracles explicitly; alert, never auto-revert** | S | operator action is needed | auto-recovery | yes |

**Decision: c.** For a switched seam, a mismatch is any of three signals. Each has a defined
response:

1. **The edge-coverage test, run with the seam's flag ON, disagrees with its pinned
   `EXPECTED`.** The pins were taken from the bespoke path's real behaviour and are hand-held,
   not derived from the catalog, so this is the independent plan oracle. The P2 switch PR must
   add this flag-on run for every seam it switches. A red here blocks the merge. It never
   reaches an install.
2. **The nightly orphan census regresses** (a required reference of a switched collection
   shows orphans or loses `cleanAt`). `ref2bReadiness` turns not-ready. For a switched seam that
   also raises a warn-level Data Health state, `delete-engine/owned-regressed`, and logs
   `delete_engine_owned_regressed` with the collection and the reference names (never ids). The
   runbook response: turn the seam's flag off, which restores the bespoke path while it is still
   in the tree (ADR 1188 rule: one release).
3. **A post-switch compare of the engine's own delete reports `missed` or `incomplete`.** This
   is relabelled an EXECUTION check (the delete partly failed or ran out of budget), not a plan
   check, and is reported the same way as 2.

There is no automatic revert. The doctor and Data Health name the flag to turn off.

**Lands in:** F1 (the ADR 1188 rule text, the state and the log line). The flag-on test run
lands with the P2 switch PR itself, which this ADR makes a precondition for it. **Overturn if** a
switched seam ever needs to be reverted faster than an env update (`scripts/update-env.sh`,
minutes). Then a durable per-seam kill-switch row, read by the engine, becomes worth its cost.

#### A4. CAT-W4-2 / B1206-15: purge-hook `sql:` and `external:` covers taken on their word

**State.** Closed in substance by #6607 `a090505e0` (the closed list `PURGE_HOOK_EXTERNAL_STORES`).
A typo now throws at declaration. What is left: a `sql:` name added to the list in review is not
checked against a real table.

**Decision: accept the closed list as the fix, and add one static check.** A test asserts that
each `sql:<table>` on the list names a table created in the migration ladder (SQLite and
Postgres DDL). It also asserts that each `external:<store>` entry has an owner comment naming its
ADR. Rejected: introspecting tables at runtime, which costs a database read to check a constant.

**Lands in:** F1 (after #6607, which #6606 carries). **Overturn if** an operator-registered hook
needs its own `sql:` store. Then the list needs an operator extension point, and the check moves
to boot.

---

### B. Row-level security entry bar (ADR 1185, #6620)

#### B1. RLS-1: the callers of 12 storage methods are not shown to carry a scope

**The 12, computed from the scope map on #6620** (`src/storage/storageScopeMap.ts:71-131`
against `test/helpers/rlsReplayCoverage.ts`). These are the `AMBIENT` methods in
`RLS_DIRECT_VERIFIED` but not in `RLS_ROUTE_REPLAYED`: `getRunsByIds`, `clearRunRemoval`,
`appendEventsBatch`, `putInvocation`, `claimInvocation`, `appendEffectEscape`, `deleteRun`,
`setRunDispatchLease`, `renewRunDispatchLeaseIfOwner`, `getDispatchOutbox`,
`completeDispatchOutbox`, `rescheduleDispatchOutbox`.

**Why only `AMBIENT` matters.**
- A `host(reason)` method always runs under the marker, whoever calls it.
- A `tenant-arg` method binds the named tenant when its caller has no scope, so a missing scope
  still works. A wrong one is counted as a mismatch.
- An `AMBIENT` method called with NO scope is refused under enforcement (a typed 500). Called
  under the WRONG tenant scope, it finds nothing: a silent no-op write, such as an outbox row that
  never completes.

**Forces.** Enforcement is opt-in (`OPENWOP_PG_RLS` defaults to `off`), so nothing is at risk
today. But the entry bar exists to stop enforcement from turning a working path into an outage,
and the install rehearsal needs only 25% of a table's methods to be observed
(`rlsEnforce.ts:272,605`). A rare path such as `deleteRun` (a user action or the removal sweep)
can miss a 4-hour window entirely. #6620's PR body ("every scoped method has run under
enforcement") overstates this.

| Option | Cost now | Debt left | Forecloses | Reversible |
|---|---|---|---|---|
| a. Accept: rehearsal counts would-refuse calls, and failure is closed | none | an outage path the bar cannot see | nothing | yes |
| b. Per-method rehearsal requirement: each of the 12 must be observed on the install | S | quiet installs never enforce (`deleteRun` touches 10 tables) | enforcing on quiet installs | yes |
| c. Static call-site proof (every caller is inside a scope) | L | async scope is not provable from the AST with confidence | nothing | yes |
| d. **Count them as uncovered in the build, then cover them with a run-lifecycle replay** | M | group-1 run tables stay blocked until the replay lands | nothing (enforcement is opt-in) | yes |

**Decision: d.** `RLS_REPLAY_UNCOVERED_METHODS` is redefined as the `AMBIENT` classified
methods not in `RLS_ROUTE_REPLAYED`. Direct verification proves the SQL, not the callers. So
the tables those 12 methods touch read the existing build blocker `replay-uncovered` until it is
closed: `runs`, `events`, `invocation_log`, `invocation_claim`, `effect_escape_ledger`,
`dispatch_outbox`, plus `deleteRun`'s child tables. Chat, workspace-file and idempotency tables
are not affected. The cover is one new scenario in `adr1185-enforce-replay-postgres-live`. It
dispatches a run through the outbox with the real dispatcher, renews its lease, makes a recorded
invocation and an effect escape, appends an event batch, reschedules once, completes, then
deletes the run through the route and clears a removal through the sweep. It does all this under
`enforce` and with zero denials. When it passes, the 12 move into `RLS_ROUTE_REPLAYED` and the
list is empty again. #6620's PR body claim is corrected in the same follow-up.

Dominant force: the bar's job is to make "enforce" safe. Blocking costs nothing while
enforcement is opt-in, and the scenario is one file.

**Lands in:** F2 (after #6620). **Overturn if** the scenario cannot drive one of the 12 through
real callers (for example `clearRunRemoval` has no reachable caller under the test app). Then
that method gets a named `RLS_CALLER_EXEMPT` entry with its reason, pinned by the scope-map
test, instead of blocking forever.

#### B2. RLS-7: the replay pin is checked only in the opt-in Postgres lane

**Forces.** `adr1185-storage-scope-map.test.ts:224-230` checks the hand-kept lists against each
other in the gate. Only the `*-postgres-live` files check them against what actually ran, and the
gate runs those as SKIPPED with no DSN (ADR 1200). A skip reads as a pass. So an edit to the
lists can claim coverage that never ran.

| Option | Cost now | Debt left | Forecloses | Reversible |
|---|---|---|---|---|
| a. Rule in prose ("run `ci:pg-live` for these files") | none | memory-enforced, which CLAUDE.md shows does not hold | nothing | yes |
| b. Always run pg-live in `npm run ci` | M per gate | every gate needs Postgres, and pays for it on unrelated diffs | gating on a machine without Postgres | yes |
| c. **Path-triggered: `ci.sh` runs the two ADR 1185 live files when the diff touches the RLS surface, and FAILS without a DSN** | S | a machine without Postgres cannot gate those diffs | the same, scoped | yes |

**Decision: c.** `scripts/ci.sh` computes the diff against the merge base with `origin/main`.
When it touches any of the paths below, it runs `adr1185-enforce-postgres-live` and
`adr1185-enforce-replay-postgres-live` through the ADR 1200 runner (each file alone, a skip is a
failure):

- `src/storage/rlsEnforce.ts`
- `src/storage/storageScopeMap.ts`
- `src/storage/postgres/rlsShadowPolicies.ts`
- `test/helpers/rlsReplayCoverage.ts`
- any `src/storage/postgres/` adapter method listed in the scope map

With no `OPENWOP_PG_TEST_DSN`, the gate fails and prints how to point it at a local Postgres. The
escape `OPENWOP_CI_PG_LIVE=skip` prints the DEBT-3-style "reds are not evidence" banner and is
recorded in the gate log. `scripts/review-lane.mjs` adds the same paths to its risky set, so a PR
touching them needs the lane's sabotage witness.

**Lands in:** F2 (after #6620, which creates the files). **Overturn if** the release machine that
runs trains has no Postgres and cannot get one. Then the trigger moves from the gate to
`review-lane` alone, and the lane must show a pg-live run on the PR's head sha before it passes.

---

### C. Media: pre-ADR-1219 blob rows without `blobKey` (MEDIA-2)

**Forces.** #6653 stores `blobKey` on every new `'blob'` row. A row written before ADR 1219 has
none, so reads fall back to `mediaBlobKey(tenantId, token)` = `media/<tenant>/<token>`
(`src/host/inMemorySurfaces.ts:2150,2196`). After a fold rewrites `tenantId`, that derivation
points at the NEW tenant's prefix, and the asset resolves to `null`. The exposure is only installs
that set `OPENWOP_MEDIA_BYTES` to `blob` or `auto` by hand. PROBE-W4-1 counts them, and the count
is not yet measured on any install. A row already folded cannot recover its key from the row.
But the token is unique and is the last segment of the object key, so a single listing of the
media prefix can find it.

| Option | Cost now | Debt left | Forecloses | Reversible |
|---|---|---|---|---|
| a. Accept (blob mode is opt-in) | none | silent `null` assets on exactly the installs that opted in | nothing | yes |
| b. The fold stamps `blobKey` from the OLD tenant before rewriting | S | only fixes future folds; folds are generic SQL (`reassignTenant`), so this adds a media-specific step to them | nothing | yes |
| c. **A background conversion that stamps `blobKey` on every blob row lacking it, and recovers already-folded rows** | M | one more conversion in the manifest | nothing | yes (the field is additive, and reads keep the fallback) |

**Decision: c.** A new conversion `media-blob-key-stamp` on the ADR 1164 / 1215 framework.
For each `media:bytes` row with `bytesAt === 'blob'` and no `blobKey`, in order:
1. If the object exists at the derived key, stamp `blobKey` with it (an unfolded row).
2. Otherwise, look the token up in a token→key map built from one bounded listing of the
   `media/` prefix, made once per conversion run and paged. If exactly one key ends in
   `/<token>`, stamp it (an already-folded row).
3. Otherwise, stamp `blobMissing: true`. Do not delete the row. Data Health's media check
   counts these rows.

Each stamp is a compare-and-swap on the row. The read fallback stays, so a half-run conversion is
harmless. The conversion's applicability follows decision E1: it applies only when blob storage is
configured. Until the conversion reports `done`, `purgeTenantMediaBlobs` keeps today's behaviour.
In the meantime the old prefix's bytes are kept safe only by MEDIA-1's guard (skip an object
whose row belongs to another tenant). That guard is on #6653 at 62ec03f9c (it also keeps an
object whose row cannot be read), witnessed red without it (`adr1219-media-fold` case 7). The
first draft of this ADR read an older head and said it was missing.

**Lands in:** F6 (after #6653, and after F5 because it uses E1's applicability).
**Overturn if** PROBE-W4-1 reads 0 on every install that has blob mode on, with no blob-mode
install left older than 0.24.0. Then the conversion is not worth shipping and a and the probe are
enough. Record the probe result before writing F6.

---

### D. Run cost stamps (ADR 1226 D4, #6652)

#### D1. RCOST-1: replay-fork usage is all counted as inherited

**Forces.** `isInheritedSpend` (`src/observability/costEmitter.ts:234-238`) returns `true` for
every `provider.usage` event on a `forkMode: 'replay'` run. The grade's worry is that a diverged
replay fork could make a live call that is then never charged. #6652's own P1 review closed ADR
1226 open question 2 from source:
- The executor sets `replayInvocationsFromRunId` on every replay fork (`executor.ts:2202-2203`).
- With it set, `callAI` serves the recorded invocation or refuses
  (`aiProviders/aiProvidersHost.ts:886,911,941,1189-1192,1215`).
- The one bypass is the local `mock` provider's divergence program (`:1122-1129`), a test seam
  with no external spend.

So the live-spend path the grade describes is refused, not under-counted. The remaining risk is a
FUTURE provider dispatch path that does not go through `callAI`'s replay gate.

| Option | Cost now | Debt left | Forecloses | Reversible |
|---|---|---|---|---|
| a. A `replayed: true` flag on the `provider.usage` payload | M + an RFC | it changes a run-event payload, which is replay-observable wire and needs an RFC in `../openwop` | nothing | no (wire) |
| b. Classify from the recorded-invocation id at the emit seam (host side) | M | a second classification beside `forkMode` that must agree with it | nothing | yes |
| c. **Keep `forkMode` classification, and pin the invariant it rests on with a ratchet** | S | a new dispatch path must join the ratchet | nothing | yes |

**Decision: c.** The decision rests on an invariant that is already tested ("a replay fork makes
no live provider call", `test/adr1001-byok-replay-zero-live-calls.test.ts`). Measuring around
that invariant would add a second source of truth. A static ratchet test enumerates every source
module that emits `provider.usage`, and pins that set. Each module in it must dispatch through a
function that checks `replayInvocationsFromRunId`, or be listed with the reason it cannot run in
a replay fork. A new emit site reddens the ratchet until someone decides which. ADR 1226 D4's
"Residual, stated" sentence is narrowed to the mock divergence seam.

**Lands in:** F7 (after #6652). **Overturn if** any `provider.usage` emit site is found that
can run inside a replay fork without the replay gate: an embedding, realtime-voice, MCP sampling
or tool-loop dispatch. Then that path must refuse in replay forks (preferred), or b is adopted
for it. a stays rejected unless an RFC adds the field for its own reasons.

#### D2. RCOST-2: older (v1) fork stamps include the parent's spend

**Forces.** The never-overwrite rule (ADR 0476 / 1226) forbids rewriting stamps. A v1 fork's
`costUsd` includes its parent's spend, so summing v1 and v2 rows double-counts. ADR 0482 chose
under-counting over double-counting. PROBE-W4-2 counts the affected rows, and that count is not
yet measured.

| Option | Cost now | Debt left | Forecloses | Reversible |
|---|---|---|---|---|
| a. Rewrite v1 fork stamps by re-folding | M | breaks never-overwrite; history changes under reports already read | nothing | no |
| b. Label the roll-up only | S | the figure stays double-counted | nothing | yes |
| c. **Exclude v1 forks from spend sums, and report how many were excluded** | S | their own spend is under-counted | nothing | yes |

**Decision: c.** Every reader that sums spend (fleet stats `costUsdTotal` and cost-per-day,
`run_cost_daily` rollups, the BI cost metric where it exists) skips a run with `parentRunId` set
and no `costStampV`. It reports `excludedV1Forks: <n>` beside the figure, and the page shows "N
older forks not counted". This matches ADR 0482's under-count-over-double-count trade. Plain
(non-fork) v1 stamps are unaffected, because they never included anyone else's spend.

**Lands in:** F7 (after #6652). **Overturn if** PROBE-W4-2 reads 0 on every install. Then
there is nothing to exclude, and the reader change is dropped in favour of a one-line note in
ADR 1226.

---

### E. Release manifest (ADR 1215, #6651)

#### E1. MAN-W4-1: conversion ids do not record which hosts they apply to

**Forces.** `kv-json-copy` registers only on Postgres. The media conversions register only when
blob storage is on. A future `requiresBackfills` naming one of them would refuse to boot forever
on a host where it never registers. #6651 keeps an invariant: a conversion cannot be declared
done without running (`host/backfill/backfillRunner.ts:181-183`). The code that registers a job
is the only place that knows its condition.

| Option | Cost now | Debt left | Forecloses | Reversible |
|---|---|---|---|---|
| a. An `appliesTo` field in `releases.json` | S | duplicates runtime conditions as data; they drift | nothing | yes |
| b. Mark a non-applicable id `done` at registration | S | breaks "done means it ran"; a host that later becomes applicable (SQLite→Postgres move, blob mode switched on) skips the work | nothing | no (a false `done` is durable) |
| c. **Always register every job, with an `applies(ctx)` predicate; a false predicate is a separate, re-evaluated state `not-applicable`** | S | one new status | nothing | yes |

**Decision: c.** Every manifest conversion is registered on every host. `BackfillJob` gains
`applies(ctx): boolean | Promise<boolean>`, with a one-line reason. The runner evaluates it at
each boot. When it is false, the runner stores status `not-applicable` (never `done`) with the
reason and the time, and logs `backfill_not_applicable`. `assertBackfillsDone` treats a job as
satisfied when it is `done`, or when it is `not-applicable` AND its predicate is still false
NOW. If the predicate turns true later, the job runs as usual. The manifest's two-way check then
never sees host-dependent registration.

**Lands in:** F5 (after #6651). **Overturn if** a conversion's applicability cannot be decided
at boot (for example, it depends on data that only a scan reveals). Then that job uses its first
slice to decide and record `not-applicable`, under the same rule.

#### E2. MAN-W4-2 / B1206-D6: retired conversions

**Forces.** The two-way check (`test/adr1215-release-manifest.test.ts:103-118`) requires every id
listed in any released entry to stay registered forever. A contract release that deletes a
finished conversion's code would then fail it for good. Deleting the code is the point of a
contract release.

| Option | Cost now | Debt left | Forecloses | Reversible |
|---|---|---|---|---|
| a. Keep every conversion's code forever | none | dead code grows with every release | contract releases | yes |
| b. Delete the id from old entries | none | rewrites history (see E3) | upgrade planning across it | no |
| c. **A top-level `retiredBackfills` list** | S | one more list to keep | nothing | yes |

**Decision: c.** `releases.json` gains a top-level
`retiredBackfills: [{ id, retiredIn, finishOn }]`. The rules:
- **Two-way check:** an id listed in a released entry but not registered passes only if it is
  in `retiredBackfills`.
- **Retirement window:** `retiredIn` must be a release after the id's `finishOn` required stop
  (`finishOnFor`).
- **No new requirements:** no entry at or after `retiredIn` may name the id in
  `requiresBackfills`.
- **Upgrade planning:** `upgrade-plan.mjs` refuses a path from below `finishOn` to at or above
  `retiredIn` that does not stop at `finishOn`. That already holds when `finishOn` is a required
  stop, and the check makes it explicit.

**Lands in:** F5 (after #6651). **Overturn if** retired conversions turn out to need to run again
(for example, a restore from a pre-`finishOn` backup onto a post-`retiredIn` binary). Then
retirement also needs a refusal at boot. That refusal is the existing `assertBackfillsDone` on the
`finishOn` stop, so this is expected to hold.

#### E3. B1206-D7 / MAN-W4-6: editing a published `releases.json` entry

**Forces.** v0.24.0 is tagged and published (see Context). The published bundle carries its own
`releases.json`, which cannot change. The copy on `main` is what FUTURE releases ship and what
`upgrade-plan.mjs` reads for later upgrades. So a correction there helps every later upgrade, but
a silent one hides that the published copy was wrong. Some edits are safe after publication and
some are not. An edit that tightens (adding a backfill id the code already runs, adding an
operator action, `requiredStop` false→true, `rollingSafe` true→false) only makes later plans more
careful. An edit that loosens one could skip a stop that a 0.24.0 install needs.

| Option | Cost now | Debt left | Forecloses | Reversible |
|---|---|---|---|---|
| a. Entries are immutable after the tag; corrections go into the next entry | none | the 0.24.0 entry stays wrong for every later plan that reads it | correcting a stop | yes |
| b. Free edits | none | silent history change; a loosening edit can skip a needed stop | nothing | no |
| c. **Tightening-only corrections after the tag, each recorded in the entry** | S | one field and one check | loosening a published entry | yes |

**Decision: c.** After a version's tag exists, its entry may change only by tightening:
- add to `backfills`, `operatorActions` or `breakingConfig`;
- set `requiredStop` false→true or `rollingSafe` true→false, with the reason field filled;
- add `requiresBackfills`.

Each such edit appends `{ date, change, reason }` to an entry-level `corrections` list. Any other
change to a tagged entry is refused. A steward-lane test (it needs git, so it is in
`test/steward/`, which the white-label zip strips) compares each entry whose `v<version>` tag
exists against `git show v<version>:releases.json`, and fails on an unrecorded or loosening
change. #6651's three additions to 0.24.0 are tightening and allowed. They need a `corrections`
record, plus the CHANGELOG "Upgrading from 0.23.0" block fix from MAN-W4-6. Both go on #6651
before it merges, or as F5's first commit if #6651 merges first. MAN-W4-6's "tag only after #6651
merges" is moot: the tag exists. ADR 1215 gets a correction note pointing here.

**Lands in:** #6651 (the `corrections` record and the CHANGELOG fix) and F5 (the check). **Overturn
if** a published entry is found to have been too strict in a way that blocks real upgrades (an
unneeded required stop). Then a loosening edit needs its own ADR-cited `corrections` record with
a `loosens: true` flag, which the check allows only with an ADR reference.

> **CORRECTED 2026-12-20 (user decision, at the v0.26.1 cut): `schemaVersion` may rise.** The
> published v0.26.0 entry says sqlite 61 / postgres 59, but its tag (99682a61f1) carries 63 / 61:
> ADR 1008 P2 and its SQLite mirror were batched in after the notes were written. Under the rule
> above the numbers could not change, so every later plan would list pg 60–61 as still to run
> after 0.26.0, and the 0.26.0 upgrade fixture (63 / 61, built from the tag) could not match its
> entry. A RAISE only makes the entry say what the tagged code runs, so it joins the tightening
> set: each component may go up, never down, and only to the `schemaVersion` of that version's
> upgrade fixture built from its tag (so a raise can never claim more than the code has). It is
> recorded in `corrections` like any other edit. Lowering, removing a component, or raising with
> no tag-built fixture is still refused. The steward test
> (`test/steward/adr1235-published-release-entries.test.ts`) enforces this; 0.26.0 is the first
> such record. Options weighed with the user: leave 0.26.0 wrong and except the fixture test
> (plans stay wrong), or ship no 0.26.0 fixture (no upgrade test from the release most adopters
> come from).

---

### F. Data Health presentation (B6UX-6/7/8)

All three are on `frontend/react/src/settings/DataHealthPage.tsx` and the four settings catalogs.
One force covers them: one page should show per-item state ONE way, and every number should be
formatted by the viewer's locale. The delete-path list #6606 added (`SeamList`: `role="list"`,
`<code>` name, state chip, `formatList` reasons) is the better of the two shapes on the page.

#### F1. B6UX-6: RLS `progress` arrives as a pre-built English string

**Decision: send structured params; format on the page.** The backend stops building
`` `${table} ${cleanHours}/${minHours} h ${observed}/${methods}` `` in
`features/data-health/service.ts`. It sends indexed params per table instead (`p0Table`,
`p0CleanHours`, `p0MinHours`, `p0Observed`, `p0Methods`, … as the collection-schemas check does,
CS-5), as strings because check params are a string map. The page parses them, formats them with
`Intl.NumberFormat(locale)` and a translated hours unit key, and renders them inside the F2 list.
The old `progress` param is still read when present, so an older backend still shows something
during deploy skew. Rejected: keeping the string and translating "h" alone, which leaves `2.5` in
fr/es/pt-BR. **Lands in:** F4 (after #6620). **Overturn if** check params move to typed JSON
values, which would make indexed string params unnecessary.

#### F2. B6UX-7: the RLS check as one paragraph versus a chip list

**Decision: render the tables as a list, using the same component as the delete paths.**
`SeamList` is lifted into a shared Data Health component (`DataHealthItemList`: name, state chip,
localized reasons via `formatList`, optional progress line). Both the delete-path list and the
RLS per-table list use it. The RLS lead sentence and the entry-bar sentence stay as the check's
detail. Per-table sentences, progress and denials move into the list items. Rejected: a second
list component for RLS, which would be two ways of showing one shape on one page. **Lands in:**
F4 (after #6606 and #6620). **Overturn if** the RLS per-table state needs more than a chip, a
reason list and one progress line (for example a time series). Then it gets its own detail view,
still reached from a list item.

#### F3. B6UX-8: the delete-engine text repeats the list

**Decision: when `seams` is present, the list is the detail.** The check keeps its
"{{ready}} of {{total}}" headline, plus one count sentence per non-empty state (including
`ready-vacuous` from A1). It drops the per-state census sentences, which the list already shows
per path. When `seams` is absent (an older backend during deploy skew), the sentences stay as
today. Rejected: collapsing the list behind a disclosure, because the list is the actionable part
and the sentences are the redundant part. **Lands in:** F4 (after #6606). **Overturn if** user
testing shows operators read the headline sentences and skip the list. Then invert it: keep the
sentences and put the list behind a disclosure.

---

### G. B6WF-3 / RUNS-W4-1: host-wide `hasRunForWorkflow` reveals id use across tenants

**Forces.** A workflow definition is stored once per id with no tenant in its key (`wfreg:<id>`).
Replay and `:fork` re-resolve it by id. The delete guard (`src/host/tenantWorkflowDelete.ts:57-61`
on #6611) must see every tenant's runs of that id. Otherwise tenant A's delete removes the
definition that tenant B's run history depends on, which is cross-tenant data destruction. #6620
encodes the same rule as `host('workflow-in-use-check')` in the scope map, so it survives RLS
enforcement. The leak is one bit: "some other tenant has a run of this definition id". It is
shown only to a caller who already owns the definition (ownership is checked first). Minted ids
(`…/workflows/from-chain`) are unique per tenant, so the bit can only be set for ids that tenants
share by design.

| Option | Cost now | Debt left | Forecloses | Reversible |
|---|---|---|---|---|
| a. **Accept the one-bit signal** | none | the bit | nothing | yes |
| b. Per-tenant definition keys (`wfreg:<tenant>:<id>`) | L | a storage and replay re-resolution change, with a conversion for existing runs | nothing | no (a key-shape conversion) |
| c. A reference count on the definition row | M | a second truth that drifts from the run table | nothing | yes |
| d. Answer the same 409 whether the reference is the caller's own or another tenant's | S | already the case: the message does not say whose | nothing | yes |

**Decision: a (with d, which already holds).** The guard stays host-wide. The 409
`workflow_referenced` must not say which tenant, or whether the run is the caller's own, and a
test pins that. The structural cure (b) is recorded as the path if the product ever wants the bit
gone. It belongs with ADR 0789's copy-on-write model, not in a host comment. **Lands in:** no PR
(accepted); the message pin goes into F2's test file because #6620 owns the scope-map
declaration. **Overturn if** definition ids become user-chosen and guessable across tenants (the
bit then reveals another tenant's activity on a name the caller picked), or if per-tenant
definition keys land for another reason. Then scope the probe to the tenant.

## Phase table

Each follow-up PR branches from `origin/main` after the PR it depends on has merged. None of them
is stacked on an open PR (CLAUDE.md: do not stack).

| Phase | Follow-up PR | Decisions | Must merge first | Effort |
|---|---|---|---|---|
| F0 | this ADR (docs only) | all, as decisions | none | S |
| — | F5's first commit (#6651 stays as reviewed) | E3: `corrections` record on the 0.24.0 entry; CHANGELOG "Upgrading from 0.23.0" block (MAN-W4-6) | #6651 | S |
| F1 | `feat/ref2b-vacuous-and-effect-diff` | A1 `ready-vacuous` + `cleanEmpty` + `OPENWOP_DELETE_ENGINE_ACCEPT_VACUOUS` rule; A2 `keep`-edge seeding + whole-store effect diff; A3 ADR 1188 switch-rule text, `delete-engine/owned-regressed`, `delete_engine_owned_regressed`; A4 `sql:` table parity check | #6607, then #6606 | M |
| F2 | `feat/rls-run-lifecycle-replay` | B1 redefine `RLS_REPLAY_UNCOVERED_METHODS`, the run-lifecycle replay scenario, PR-body correction; B2 path-triggered pg-live in `ci.sh` + review-lane paths (shipped in the review lane instead: see the correction under the implementation record); G the 409 message pin | #6620 | M |
| F4 | `feat/data-health-item-list` | F1 structured RLS progress params; F2 shared `DataHealthItemList`; F3 delete-engine text trimmed when `seams` is present | #6606 and #6620 (and F1 for the `ready-vacuous` chip) | M |
| F5 | `feat/backfill-applicability-and-retirement` | E1 `applies()` + `not-applicable`; E2 `retiredBackfills`; E3 the steward-lane tag-compare check | #6651 | M |
| F6 | `feat/media-blob-key-stamp` | C `media-blob-key-stamp` conversion + Data Health `blobMissing` count | #6653 and F5 (read PROBE-W4-1 first) | M |
| F7 | `fix/run-cost-usage-ratchet-and-v1-forks` | D1 `provider.usage` emit-site ratchet + ADR 1226 residual narrowed; D2 `excludedV1Forks` in spend readers (read PROBE-W4-2 first) | #6652 | S |
| — | none | A4's list itself (closed by #6607 `a090505e0`); G's guard (accepted) | — | — |

Order: F1, F2, F5 and F7 are independent of each other once their prerequisites merge, so they
can ride one merge train. F4 follows F1 and F2. F6 follows F5.

## Open questions and decisions checklist

- [x] EVB-1: `ready-vacuous` state; switch needs `ready`, or `ready-vacuous` plus an explicit operator list (A1).
- [x] EVB-3: `keep` edges seeded and a whole-store effect diff in the edge-coverage test (A2).
- [x] EVB-6: three named oracles after the switch; alert, never auto-revert (A3).
- [x] CAT-W4-2: closed by #6607's closed list; add a `sql:` table parity check (A4).
- [x] RLS-1: the 12 ambient, non-replayed methods block as `replay-uncovered` until a run-lifecycle replay covers them (B1).
- [x] RLS-7: path-triggered pg-live in the gate; it fails without a DSN (B2). *Overturned 2026-12-07: the review lane requires `local/pg-live` on the head; `ci.sh` only self-tests the trigger.*
- [x] MEDIA-2: `media-blob-key-stamp` conversion with prefix-listing recovery (C).
- [x] RCOST-1: keep `forkMode` classification; ratchet the emit sites; the payload flag is rejected as a wire change (D1).
- [x] RCOST-2: exclude v1 forks from spend sums and report the count (D2).
- [x] MAN-W4-1: `applies()` predicate and a re-evaluated `not-applicable` state, never `done` (E1).
- [x] MAN-W4-2: top-level `retiredBackfills` with window rules (E2).
- [x] Published-entry edits: tightening-only, recorded in `corrections`, checked against the tag (E3).
- [x] B6UX-6: structured params, locale formatting on the page (F1).
- [x] B6UX-7: one shared item-list component for both checks (F2).
- [x] B6UX-8: the list is the detail when `seams` is present (F3).
- [x] B6WF-3: accept the one bit; the 409 must not name the tenant (G).
- [ ] PROBE-W4-1 and PROBE-W4-2 measured on the production installs before F6 and F7 are
      written (each can overturn its decision).
- [x] F2's scenario shows every one of the 12 methods is reachable through a real caller
      (B1's overturn condition). *11 are, through their real callers; the 12th, `getDispatchOutbox`,
      has no caller and is `RLS_CALLER_EXEMPT`, as the overturn allows (#6677).*
- [ ] A2's whole-store diff cost, MEASURED in the gate (its overturn condition).

## Implementation record

| Phase | Commit / PR | Evidence |
|---|---|---|
| F0 | this ADR | static reading of #6606, #6607, #6611, #6620, #6651, #6652 and #6653 at the heads in Context; no test was run |
| F1 (A1–A4) | #6674 | edge coverage + readiness + vacuous + Data Health + compare 99/99, purge parity 22/22, frontend 70/70; sabotages witnessed. A2 found six behaviour-change seams (kv and SQLite effect diff) |
| F2 (B1, B2, G) | #6677 (`33fd43c3e`) | the run-lifecycle replay covers all 11 ambient methods through real callers under enforcement; `RLS_REPLAY_UNCOVERED_METHODS` empty; live files 20/20 and 103/103 on local Postgres 15 (`local/pg-live` on the head); `getDispatchOutbox` caller-exempt (no caller); witnesses for the trigger, the exemption and the replay list |
| F5 (E1–E3) | `feat/backfill-applicability-and-retirement` (opens after #6651) | applicability tests 7/7 with sabotages; published-entry and retirement checks |
| F6 (C) | not built | PROBE-W4-1 = 0 (below) |
| F7 (D1, D2) | #6668 (D1), `fix/run-cost-v1-forks` (D2) | emit ratchet + node emit refusal; older-fork exclusion with disclosure |
| — | #6671, #6672, #6670 | bugs the follow-up reviews found: eval runs and the showcase seed lacked a tenant scope; the draft GC ignored scheduler jobs; the delete 409 offered no way out |

> **CORRECTED 2026-12-07 (implementation) — what changed against the text above.**
>
> - **A1:** a complete compare is NOT evidence (a review found it cannot tell
>   rows removed from rows never there, and it flapped as the census moved).
>   Only a clean read WITH rows is (`cleanWithRows`, a positive list so a
>   missing one fails closed).
> - **A3:** a regression is evidence the switched delete went wrong
>   (`REF2B_REGRESSION_CODES`: orphans, unchecked, a diff, an incomplete
>   compare). A missing or stale census is "not known" and does not alarm.
>   The log line is written when Data Health is built; the P2 switch PR must
>   also write it from the nightly pass.
> - **B2:** the release machine has no Postgres (answered 2026-12-07), so the
>   overturn applies: the review lane, not `ci.sh`, requires a `local/pg-live`
>   run of the two live files on the PR's exact head (`review-lane.mjs <pr>
>   --pg-live`). Commit `e75925318`'s message still describes the `ci.sh`
  trigger; later commits in #6677 replaced it, and this note is the record.
- **B1:** the overturn applies to one method. `getDispatchOutbox` has no
  caller outside the storage adapters (the dispatcher reads through
  `claimDispatchOutbox`), so it is a named `RLS_CALLER_EXEMPT` entry with its
  reason. A scope-map test pins that each exempt method is ambient, has a
  reason and has zero callers in `src`; its SQL stays in
  `RLS_DIRECT_VERIFIED`.
> - **C:** PROBE-W4-1 = 0 by configuration. `OPENWOP_MEDIA_BYTES` is unset on
>   all six openwop-app backends in all 1,442 retained Cloud Run revisions and
>   the default has been `inline` since the writer shipped, so no pre-ADR-1219
>   `blob` row exists there. The overturn holds; F6 is not built.
> - **D1:** the residual is closed by refusing, as the overturn says: a node's
>   `ctx.emit` refuses host-reserved `provider.usage`.
> - **D2:** PROBE-W4-2 was NOT measured (it needs production row reads). The
>   reader change is inert if the count is 0. Goals keep counting older fork
>   stamps (a budget bound is safer over-counted).
> - **E1:** the applicability predicate is re-asked on every pass, not only at
>   boot. Only a storage-only predicate may be declared pre-boot (kv-json-copy);
>   the media one reads boot-time blob config and fails closed until its job
>   registers. A job another revision started that does not apply here is
>   reported `stalled` (it blocks the next required stop), never `not-applicable`.
> - **A2 follow-up:** declaring `scheduler:job.workflowId → wfreg` as `refuse`
>   is ADR 1222 D9; its GC prerequisite is #6672, and it waits for each
>   install's dangling count on that edge.
