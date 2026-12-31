# ADR 1216 — The contract release and the qualification evidence

Status: Accepted (P1 implemented; P3 implemented 2026-12-25; P2 run for every row of the 90-row inventory, two rows blocked on a red control: see the implementation record and its 2026-12-08 correction)
Date: 2026-12-03
Plan tasks: QUA-1, QUA-2, QUA-3, QUA-5, QUA-7, QUA-8 (QUA-4 and QUA-6 are ADR 1218)

Wave 4 of the Data A+ plan does two things. It removes the old data shapes
(the contract release, plan release F), and it produces the evidence that each
aspect meets the A+ bar. This record decides what the contract release may
remove and what must be true first, how "we broke every ratchet once" is
recorded so it can be re-run, what a two-instance fault run and a 10x load run
mean on a machine with no cloud budget, and who may award a grade. Host-only: no
wire change, no RFC.

## Context

Measured on this worktree on 2026-12-03.

**No ADR defines the contract release.** The gates that exist were each written
by the ADR that needed one:

| Gate | Where | State |
|---|---|---|
| `assertBackfillsDone(storage, ids)` | `host/backfill/backfillRunner.ts:201` | One caller, below |
| `assertLegacySecretsRetired` (done marker **and** a live count of zero) | `byok/secretEnvelopeMigration.ts:643-650` | No production caller. Tests only. |
| The v1 secret reader it guards | `byok/encryption.ts:408-413` | Present; its comment says remove only after the gate |
| ADR 1180 P6, drop the text compare in compare-and-swap | ADR 1180 Phases | Planned; "needs a monotonic version first" |
| ADR 1180 D5, the text read | ADR 1180 line 317 | "`v` stays until a contract step, per collection, removes the text read" |
| ADR 1203 D7 steps 4–5, a moved domain's kv rows | ADR 1203 lines 321–327 | No domain has moved |
| The `media:asset` legacy byte-row handle | `host/backfill/mediaBytesBackfill.ts:42-49` | "a later release removes the legacy handle" |

**Three plan removals do not hold against the code.**

- *"Drop the old TEXT column."* SQLite never got a second column: its step 58 is
  a no-op and it reads JSON from the TEXT `v` (`storage/sqlite/schema.ts:1244-1250`,
  ADR 1180 line 329). On Postgres, workflow definitions and revisions must
  always be read from the TEXT `v`, never from `v_json`, because `jsonb`
  reorders keys and the approval hash is taken over the stored text (ADR 1180,
  the 2026-11-29 decision; `KV_JSON_COPY_NEVER_READ_PREFIXES` in
  `storage/kvJsonCopy.ts`). The column cannot be dropped on either backend.
- *"Drop the old inline media bytes."* Inline is the designed fallback when the
  blob write fails (ADR 1168 D3) and the only store on an install with no object
  storage. `media-bytes-to-object-storage` is registered only when media targets
  the blob backend (`mediaBytesBackfill.ts:35-39`).
- *"Every dual-write."* The conversions are not all registered on every install:
  `kv-json-copy` is Postgres-only (`kvJsonCopyBackfill.ts:94-98`). A gate that
  demands its done-marker would refuse every SQLite install forever.

**Ratchets.** `backend/typescript/test` holds 105 test files for ADRs 1163–1203.
A keyword scan (ratchet, ceiling, allowlist, shrink-only, "only goes down")
matches 16 of them; 24 name a sabotage in their header. Both counts are keyword
matches, not an inventory. Each ADR recorded its own sabotage witnesses in
prose. Nothing lists them together, and nothing can re-run one.

**Real Postgres.** `scripts/pg-live-lane.sh` (ADR 1200) runs each
`*-postgres-live` file alone in a scratch database and fails a file that skips.
There are 30 such files, 16 of them for ADRs 1163–1203. The lane is opt-in
(`OPENWOP_PG_TEST_DSN`).

**Fault and load.** No script runs two backend processes and kills one. No
script loads the store to a multiple of production. `backend/typescript/scripts/
adr0987-admission-load.ts` is the only load script, and it covers admission.
ADR 1164 P2 (a two-process lease test on real Postgres) is open.

**The machine.** There is no budget for cloud spend. The home machine is an 8 GB
Mac with a local PostgreSQL 15 (ADR 1163's live witness ran on 15.20) and Docker
through Colima. One heavy step runs at a time, through `scripts/heavy.sh`.

**Boundaries audit.**

| Concept | Owner | This ADR |
|---|---|---|
| Done markers and the removal gate | `host/backfill/backfillRunner.ts` | one new export that generalises an existing function |
| Manifest fields | `releases.json`, ADR 1164 D4, ADR 1215 D3 | sets `requiresBackfills` content |
| Real-Postgres execution | `scripts/pg-live-lane.sh` | reused by the break-it runner and the fault run |
| Event-order check | `scripts/restore-drill.sh` check 4 | reused by the fault run |
| Grading | the `/grade-data` skill and `docs/steward/DATA-ASSESSMENT.md` | unchanged; a rule about who runs it |
| Operator notes | `CHANGELOG.md` "Upgrading from" (ADR 0052 D6) | content rule; the mechanics are ADR 1217 |

## Decision

### D1 — What the contract release may remove, and what must be true first

| # | Removal | Applies to | Precondition |
|---|---|---|---|
| R1 | The v1 branch of `decrypt` | both backends | `secret-envelope` done, zero v1 rows counted live, `OPENWOP_BYOK_SECRET_ENVELOPE_MIGRATION=hold` unset |
| R2 | The legacy byte-row handle on `media:asset` | both backends | `media-legacy-asset-rows` done, zero byte rows under `media:asset` |
| R3 | The text compare in kv compare-and-swap (ADR 1180 P6) | both backends | ADR 1180's monotonic version shipped in an earlier release; `kv-namespace-stamp` done |
| R4 | The text **read**, per collection, for collections whose reads moved to `v_json` | Postgres only | `kv-json-copy` done, zero `v_json IS NULL` rows in that namespace, and the namespace is not under a never-read prefix |
| R5 | Tolerance for a NULL tenant on the audit log and run tables | both backends | `audit-tenant-column`, `run-children-tenant-column`, `parent-tenant-columns` done, zero NULL rows |
| R6 | A moved domain's `host_ext_kv` rows and its `declareCollection` (ADR 1203 D7 step 5) | per domain | that domain's own done-marker; operator confirmation (D3) |

**Not removed, by decision:**

- The TEXT column `v`, on either backend.
- The inline media read path and the inline fallback write.
- Any SQLite shape that has no Postgres-only twin to retire.

R5 removes code tolerance only. Making the columns `NOT NULL` or turning on
row-level-security enforcement is an operator opt-in (ADR 1185), not something
an upgrade does.

### D2 — One gate shape: marker, live count, and "does this shape exist here"

`assertShapeRetired(storage, { ids, countOldShape, finishOn })` joins
`backfillRunner.ts`. It passes when:

1. `countOldShape()` returns zero, **and**
2. every id in `ids` is either marked done, or was never registered on this
   install (its state row does not exist).

It throws `BackfillIncompleteError`, naming `finishOn` (ADR 1215 D4), otherwise.

The live count is the authority. A marker can be stale: an old instance can
write an old-shape row after the conversion reported done (ADR 1183 step 3
records exactly that). A missing registration with a zero count is the SQLite
install that never had the shape. A missing registration with a non-zero count
refuses. `assertLegacySecretsRetired` already has this shape and becomes a
caller.

The gate runs after migrations and before `listen`. A refusal exits the boot,
like a failed migration, and nothing has been removed at that point.

**The manifest.** The contract release sets `requiresBackfills` to the
conversions every install runs: `secret-envelope`, `media-legacy-asset-rows`,
`kv-namespace-stamp`, and the three tenant-column ids. It does **not** list
`kv-json-copy` or `media-bytes-to-object-storage`. `upgrade-plan` would tell a
SQLite operator to wait for a job their install never registers. Those are
guarded at the removal site by D2's count.

It is `rollingSafe: false`: an old binary still writes the shapes it removes.

### D3 — Nothing that deletes data runs without the operator saying so

R1 to R5 delete code, not data. R6 deletes rows. Any step that deletes rows or
drops a column:

- is a conversion on the ADR 1164 runner, so it is batched, resumable and
  pausable;
- is registered only when `OPENWOP_CONTRACT_CONFIRM` lists its id;
- until then appears on Data Health as a `contract-steps` check, status `info`,
  with the row count it would delete and the exact value to set.

The release boots and serves without the confirmation. The old rows stay,
unread.

**A backup cannot be enforced.** The plan says the install check requires the
pre-upgrade backup before release F proceeds. The app cannot see backups
(ADR 1167 D2). `upgrade-plan` already prints "back up first" on every hop
(`upgrade-plan.mjs:211`), and ADR 1218 D4 lets an operator report backup age to
Data Health. Neither is a gate, and this ADR does not pretend one exists.

### D4 — The break-it ledger (QUA-2)

**Files**, all under `docs/qualification/` (shipped: `docs/` is in the bundle,
and none of these names matches the bundle's steward-report filter):

- `ratchets.json`: the inventory. One row per ratchet: test file, case, ADR,
  plan task, lane (`gate`, `pg-live`, `frontend`).
- `sabotage/<id>.patch`: the smallest change to `src/` that should redden it.
- `break-it-ledger.json`: one row per run: ratchet id, patch hash, commit, date,
  who ran it, the failing case names, the first failing assertion's file and
  line, and the control result.

**The runner.** `scripts/break-it.mjs <id>|--all`: in a scratch worktree at the
named commit, run the test file unpatched (the control: must be green), apply
the patch (`git apply --check` first), run the file again (must be red, on the
named case), discard the worktree, write the row. Before it applies anything
it refuses a patch that touches a path its row's `guards` do not name, or any
test, fixture or baseline (`TEST_PATH`) even inside a directory guard; git
lists the paths, renames and deletions included. Live ratchets run through
`pg-live-lane.sh`. Runs are serial, through `heavy.sh`.

**Outcomes a row may record:** `red` (the pass), `green-under-sabotage` (the
ratchet does not ratchet: a finding, filed in the tracker), `control-red`,
`patch-stale` (the code moved; the patch is rewritten, the old row kept). The
steward test `adr1216-sabotage-paths` applies every patch to HEAD, so a stale
patch shows up as a red gate on the change that moved the code, not only on the
next runner pass. That check needs `.git`, so it is not shipped: the
white-label zip has none, and an adopter who edits a patched file is not
breaking this inventory. The runner refuses to run in the main checkout (a
sabotage patch is applied in place, where another session's commit or gate
could pick it up), stops a batch whose revert left the tree dirty, reverts
before exiting on SIGINT or SIGTERM, and `--unrun` counts a row as done only
with a `red` run on its current patch.

**The inventory is a committed list, seeded from two scans and then reviewed by
hand:** test files for ADRs 1163–1203 and 1215–1227 that match the ratchet
keywords (16 today), and test files whose header records a sabotage (24 today).
Every sabotage those ADRs recorded in prose is re-run through the runner. A
prose witness is not carried over as a row.

**Two tests keep it honest.**

- `test/adr1216-break-it-ledger.test.ts` (shipped): every inventory row has a
  patch and at least one `red` ledger row; no test file or patch a row names is
  missing.
- `test/steward/adr1216-ratchet-inventory.test.ts` (steward lane, not shipped):
  the two scans find no test file absent from the inventory. An operator's own
  ratchet tests are never asked for ledger rows.

> **Corrections 2026-12-05 (P1, as built):**
>
> 1. **Three scans, not two.** `scripts/lib/ratchet-scan.mjs` adds the prose
>    scan: a test file named on a "sabotage" line of an in-scope ADR document.
>    That is the "every sabotage those ADRs recorded in prose" sentence above,
>    made mechanical. The keyword list also gained "only shrinks", "may only
>    shrink", "cannot grow", "must not grow", "closed set" and "census", which
>    is how `adr1179-one-handle-per-namespace` ("may only shrink") was found.
>    MEASURED at `25562fe3b`: keyword 27, header 40, prose 18, union 69. A hand
>    review of the other 79 test files those ADRs own added 6 rows; an ADR
>    number is not membership (the `ri12-*` and `adr1169-*` files name the data
>    catalog ADR's pre-renumber number, 1169, and belong to the plan). The
>    inventory is **79 rows over 62 files**, 15 scan hits `excluded` with a
>    reason (non-plan ADRs 1193–1197, a CI-script test, one keyword false hit).
>    The assumed 30 to 50 rows (Open questions) was low.
> 2. **The runner works in the checkout it is started from, not a scratch
>    worktree.** A scratch worktree needs its own `npm ci` per run, which on
>    this 8 GB machine is a heavy step of its own. Instead `break-it.mjs`
>    refuses a dirty tree (its own ledger file excepted), applies the patch
>    inside the heavy slot, reverts it in a `finally` and on SIGINT/SIGTERM,
>    and after the slot checks with `git apply -R --check` that the patch is
>    gone and the tree is clean again. The commit it records is `HEAD`.
> 3. **A fifth outcome, `red-off-case`.** "Must be red, on the named case" needs
>    a name for the run that is red on a different case, or red because the
>    file failed to load: that is not a witness of the ratchet. `red` is
>    recorded only when the named case failed on an assertion.
> 4. **Rows without a red run say why, in `open`.** The shipped test asks every
>    row for a `red` run whose `patchSha256` equals the current patch, or an
>    `open` value: `pending-run`, or the finding its latest run recorded
>    (`green-under-sabotage …`, `red-off-case …`, `control-red …`). A row cannot
>    keep `open` once it has a red run. `pending-run` exists for P2; the A+ exit
>    test still needs none left.
> 5. **Live files the lane does not drive.** `pgvector-hnsw-live` and
>    `pgvector-embedder-identity-live` read `OPENWOP_PGVECTOR_EMBEDDER_TEST_DSN`
>    (a local `openwop_vec*` database), not `OPENWOP_PG_TEST_DSN`, so their rows
>    carry `dsnEnv` and run under backend vitest with that variable. A live run
>    that skips any case is not a green control. `pg-live-lane.sh` gained
>    `OPENWOP_PG_LIVE_REPORT_DIR` so the runner can read which case failed.

### D5 — The two-instance fault run (QUA-3)

**Zero-spend form, run now.** `scripts/fault-run.sh` on the home machine: two
backend processes from one build against one scratch database on the local
Postgres, with `OPENWOP_MOUNT_LOCAL_PACKS=false`. Four scenarios, each ending
in `SIGKILL` of one process at a seeded point:

| Scenario | Kill | Pass when |
|---|---|---|
| Mid-run | the instance executing a run, between two events | the survivor finishes or fails the run with a typed error; `events` has no gap and no duplicate sequence (the restore drill's check 4) |
| Mid-migration | the lock holder, between two steps, the peer waiting | the peer takes the lock when the connection dies and finishes; schema equals a fresh install (ADR 1215 D6 check 2) |
| Mid-teardown | the instance walking a tenant teardown (ADR 1191) | the survivor resumes the walk; Data Health `teardown-progress` ends complete; no row of that tenant remains |
| Mid-conversion | the lease holder, mid-batch (closes ADR 1164 P2) | the peer takes the lease after expiry; `remaining()` reaches zero; no row converted twice into a different value |

Each scenario runs 10 seeds. Results go to `docs/qualification/fault-runs.json`
with commit, seeds, PostgreSQL version and per-seed outcome.

**What it does not prove, and waits for an install with budget:** two instances
on separate hosts with a real network between them and the database; a managed
database's failover; Cloud Run's own instance replacement. The results file
states that in a `notCovered` field.

### D6 — The 10x load run (QUA-5)

**"Current volume"** is the row count per table and per `host_ext_kv` namespace
on the user's production install: `scripts/doctor.mjs --deep` for the feature
store per namespace (ADR 1180 P1), and a read-only `count(*)` per engine table.
Reads only, no spend. The count file is committed with the result. It holds
counts, never rows.

**"The 20 main list calls"** are the 20 `GET` list routes with the most requests
in seven days of production request logs. Reading logs is free. The chosen
routes and their counts are committed with the result.

**Zero-spend form, run now.** A generator fills a local scratch Postgres to 1x
and then 10x those counts with synthetic rows across 50 tenants. The run records
p50 and p95 for each call at both sizes and the `EXPLAIN` plan at 10x.

**Pass, per call:** the plan at 10x uses an index for every table over 10,000
rows, and p95 at 10x is at most twice p95 at 1x. A paged list should not grow
with the table at all.

**What it does not prove:** an absolute latency. A laptop's milliseconds are not
a production figure, so no millisecond threshold is set. That, and the run on
the tier's real instance size, wait for an install with budget. The result file
says `absoluteLatency: not-measured`.

### D7 — Who may award a grade (QUA-7)

- The re-grade is run by a session that authored none of the commits under
  review. The check is mechanical: the grader's session id appears in no
  `Co-Authored-By` trailer or PR author field in the range.
- A grade cites only evidence the grader produced or re-ran: a ledger row with
  the grader as runner, a fault-run or load-run file from the grader's run, a
  Data Health report the grader fetched. Evidence produced by the work's author
  is input to read, not grounds for a grade.
- Conditions 2 to 5 of the A+ bar each need an artifact. Without one the aspect
  is reported at its real grade with the gap named. Conditions that wait for
  spend are recorded as `not-evidenced (needs a funded install)`, which caps
  that aspect below A+.
- The grader updates `docs/steward/DATA-ASSESSMENT.md` in place (the
  `/grade-data` skill's own rule) and the review artifact. Those are steward
  files and are not shipped.

### D8 — Operator upgrade notes (QUA-8)

The notes for the conversion stop and the contract release are "Upgrading from"
blocks in `CHANGELOG.md`. The release skill generates each block's body from the
manifest, and the integrity gate checks the block against it (ADR 1217 D6). For the
contract release the block must state, from D1 and D3: each removal in one
sentence; that old instances must be stopped first; the `finishOn` release; each
`OPENWOP_CONTRACT_CONFIRM` id and the row count check that precedes it; that
rollback is a restore.

### Existing installs, both backends, three tiers

An install that never reaches the contract release is unaffected. One that does
either passes D2 or refuses to boot with the old data intact. SQLite installs
pass R4 by having no such shape. The recovery tier changes nothing here.

## Alternatives weighed

- **One `requiresBackfills` list as the only gate.** Rejected: it cannot express
  "not applicable on this install", and a marker can be stale.
- **Drop `v` on Postgres and keep definitions in a side table.** Rejected: it
  moves the approval-hash input, which ADR 1180 decided against, to save one
  column.
- **Keep sabotage witnesses as prose in each ADR.** Rejected: 24 files already do
  that and none can be re-run. A patch that no longer applies is information; a
  sentence that no longer describes the code is not.
- **Mutation testing across `src/`.** Rejected for now: hours per run on this
  machine, and it answers a broader question than "does this named ratchet
  ratchet".
- **Wait for cloud budget before any fault or load run.** Rejected: the lock,
  the lease, the event order and the query plans are properties of Postgres and
  our code, and a local Postgres shows them. Only the network and the managed
  service are missing, and the results say so.
- **Run the contract steps automatically once markers are done.** Rejected: the
  plan's own rule is that an upgrade deletes nothing without the operator.

## Phased plan

| Phase | What | Test, and the sabotage that reddens it | Blocked on |
|---|---|---|---|
| P1 | D4 inventory, runner, ledger schema, both tests; first ten ratchets run | The ledger test. Sabotage: remove one row's patch file; add a ratchet test file without an inventory row (steward test red). | The train merging (plan: QUA-2 starts then) |
| P2 | D4 for the remaining ratchets, gate and live | Ledger complete; every `green-under-sabotage` filed | Machine time |
| P3 | D2 `assertShapeRetired`; `assertLegacySecretsRetired` calls it | `adr1216-shape-retired.test.ts`: done+zero passes; done+non-zero refuses; unregistered+zero passes; unregistered+non-zero refuses. Sabotage: trust the marker alone (case 2 goes green, test red). | — |
| P4 | D5 fault-run script and first results | 40 seeded runs. Sabotage: remove the migration lock; stop renewing the lease. | Local Postgres; machine time |
| P5 | D6 volume read, route selection, generator, first results | Result file validates against its schema. Sabotage: drop one list index before the run (its plan check reddens). | A production deploy of the Wave 3 tree (for `--deep` counts); log read access |
| P6 | D3 `contract-steps` check and `OPENWOP_CONTRACT_CONFIRM` | Data Health test: unconfirmed step is `info` with a count and registers nothing. Sabotage: register the step without the confirmation. | A first R6 candidate (none exists) |
| P7 | The contract release: R1, R2, R5 behind D2; manifest entry | ADR 1215's fixture test, upgraded through the stop and then the contract tree. Sabotage: remove the gate call (the half-converted fixture boots: red). | The conversion stop published and one release old (ADR 1215 D2) |
| P8 | R3, R4 | Their own ADR 1180 phases | ADR 1180 P6's monotonic version; the read switch |
| P9 | D7 re-grade and D8 notes | The grader's evidence list | P1–P5; a different session |

Rollback. P1–P6 and P9: revert the commit; no stored data changes. P7 and P8:
the previous binary plus the pre-upgrade backup (ADR 0052 D3). That is why they
are gated and `rollingSafe: false`.

## Implementation record

| Phase | Commit | What | Evidence |
|---|---|---|---|
| P1 | `25562fe3b` | `docs/qualification/` (inventory, 79 patches, ledger), `scripts/break-it.mjs`, `scripts/lib/ratchet-scan.mjs`, `test/adr1216-break-it-ledger.test.ts`, `test/steward/adr1216-ratchet-inventory.test.ts` | see the PR body: both tests seen red under their own sabotage, then green |
| P2 | (the ledger commit on this branch) | every row run once at `d4464acef` through the heavy slot, runner `claude-session-63927b55` | `break-it-ledger.json`: 79 runs, **77 `red`** on the named case, **0 `green-under-sabotage`**, **2 `control-red`** (below) |
| P3 | (this branch) | `assertShapeRetired(storage, { ids, countOldShape, finishOn })` in `host/backfill/backfillRunner.ts`: passes only on a zero live count with every id done, still not applicable, or never registered here (no state row); a non-zero count refuses whatever the markers say. `assertLegacySecretsRetired` now calls it and still throws `LegacySecretsNotRetiredError` with `SECRET_ENVELOPE_FINISH_ON`. Behaviour change: an install where `secret-envelope` never ran and no legacy row exists now passes (it refused before). Cases in `test/adr1164-backfill-framework.test.ts` (8b), not a new `adr1216-shape-retired.test.ts`: the test-file cap | Sabotage: trust the marker alone (ignore the count) → 8b and adr1190 cases 3b, 7g, 15b red |

> **Findings 2026-12-06 (P2).** No ratchet in the inventory is vacuous: each of
> the 77 runnable rows went red on its named case under its patch. Two rows
> could not be judged, because their test file is red **without** any patch on
> local PostgreSQL 15.20 + pgvector 0.8.7 (both use
> `OPENWOP_PGVECTOR_EMBEDDER_TEST_DSN`, and are driven by no lane):
> `pgvector-hnsw-live` (ANN recall 0.934 against its 0.95 floor, and "a second
> builder that does not hold the advisory lock backs off" reads `built`, not
> `busy`) and `pgvector-embedder-identity-live` (the same second-builder
> back-off). They carry `open: control-red …` in `ratchets.json`. Fixing them
> is not this ADR's work; they need an owner under ADR 1184 / ADR 1225. P2 is
> done for every row except these two, and the A+ exit test's first line stays
> open until they have a green control and a red run (and the grader re-runs
> the ledger, D7).

> **CORRECTED 2026-12-08 — the counts above are the first pass's, not this
> branch's.** Main moved for two days while this PR waited, so the inventory
> grew and three patches went stale. MEASURED at the head that carries this
> note:
> - **90 rows over the scans, 20 `excluded`** (was 79 and 15). Five scan hits
>   main added (`c62f2eb05`: three rows, and two "census" keyword false hits
>   excluded), then eight ratchets that landed since the branch was cut and
>   three more exclusions (`894e0a9c1`: the two ADR 1195 office-attachment
>   tests, not a plan ADR, and the #6671 tenant-scope behaviour test).
> - **Three ADR 1185 patches rewritten** after #6620 moved the code they
>   sabotage (`1f41cc55d`); the old runs stay in the ledger, told apart by
>   `patchSha256`, and each rewritten patch has its own red run (`80be0d3b7`).
> - **Ledger: 93 runs, 91 `red`, 2 `control-red`, 0 `green-under-sabotage`.**
>   By row on its current patch: **88 rows red on their named case**, the same
>   two `pgvector-*-live` rows `control-red`. No row is `pending-run`; the
>   three that were (`adr1188-ref2b-edge-coverage`, `adr1219-media-fold`,
>   `adr1226-p1-fork-run-cost`) were run 2026-12-08 and went red.
> - The "77 runnable rows" sentence above is therefore now 88. The finding is
>   unchanged: no ratchet in the inventory is vacuous.

> **ADDED 2026-12-29 — the two `pgvector-*-live` rows now have green controls
> and red runs.** Both were re-run through `scripts/break-it.mjs` on local
> PostgreSQL 15.20 + pgvector 0.8.7, runner `claude-session-63927b55`:
> - `pgvector-embedder-identity-live` at `a4443eab5`: the unpatched file
>   passed (9/9), and the named case went red under its patch.
> - `pgvector-hnsw-live` at `2c9b64f1f`: the unpatched file passed, and both
>   named cases went red under its patch.
>
> Their `open: control-red` notes are removed. The "second builder backs off"
> failure both notes named no longer reproduces; between `d4464acef` and these
> runs, `1f36dede1` changed how the adapter finds its own indexes, which is the
> likely reason, not measured here.
>
> **The HNSW recall flake was the test's random data, not the index.** The
> recall case built its data and queries from `Math.random()`, so each run
> measured a different set. MEASURED unseeded: 0.934 and 0.940 in the full file
> (the second also failed), while the same case alone passed at ef_search 100,
> 200 and 400. `2c9b64f1f` seeds the rows, the centres and the queries
> (`setseed` plus a mulberry32 for the queries). The HNSW build still has its
> own randomness, so recall still varies by build: seeded, it read 0.954 to
> 0.994 over ten builds at the default ef_search 100, and 0.970 to 0.998 at
> 200, which is no better. The 0.95 floor and the default are unchanged; the
> lowest seeded build is 0.004 above the floor, which the test's comment
> records.
>
> **No row is `control-red` or `pending-run` any more.** The nine rows added
> to the inventory since the last pass ran in one batch on 2026-12-29: all nine
> went `red` under their sabotage (data health, the two KV columns, worker job
> names, both approval-authority rows, the teardown drift guard, the
> qualification table and the upgrade fixtures). Every inventory row now has a
> red run on this branch. The A+ exit test's first line still needs those runs
> at a commit on `main`, and the grader's re-run (D7).

## A+ exit test

1. Every inventory ratchet has a `red` ledger row at a commit on `main`, run by
   the grader, and every `green-under-sabotage` is fixed or filed.
2. The four fault scenarios pass 10 seeds each on real Postgres.
3. The 20 list calls pass D6 at 10x.
4. A fixture that stopped half-converted refuses the contract release, naming
   the stop; a fully converted one boots; a SQLite one boots.
5. The grader's report gives each of the 17 aspects its real grade, with the
   artifact for each A+ condition or the words "not evidenced".
6. *(Plan: "all 17 aspects hold A+".)* Not reachable without spend. See the
   corrections.

## Evaluation matrix

| Question | Answer |
|---|---|
| Feature package / owner | None. Host infrastructure: `host/backfill/`, `scripts/`, `docs/qualification/`. The `contract-steps` check lives in the existing `features/data-health/service.ts`. |
| Toggle or flag | No feature toggle. `OPENWOP_CONTRACT_CONFIRM` (new, default empty: nothing is deleted). `OPENWOP_PG_TEST_DSN` (existing). |
| Workflow / node pack / agent pack / chat | None — host infrastructure. |
| Public surface | None new. One more check in the existing superadmin Data Health report. |
| RBAC and tenant isolation | Data Health stays `requireSuperadmin`, fail-closed. Committed evidence holds counts and route names, never rows, tenant ids or DSNs. |
| Replay / fork safety | R4 never reads definitions or revisions from `v_json`, so the approval hash is untouched. The fault run checks event order. |
| Frontend | One check rendered by the existing Data Health page from its code, in four locales. No new page, no chat UI. |

## RFC verdict

Host-extension only. Removals are of this host's internal storage shapes;
evidence files are this repo's. Nothing changes a run event, capability or
endpoint contract. No RFC.

## Plan-vs-architecture corrections

1. **"Drop the old TEXT column."** Not possible on either backend (Context). The
   removal is the text read, per collection, on Postgres (R4).
2. **"Drop the old inline media bytes."** Inline stays as fallback and as the
   store on installs without object storage. The removal is the legacy handle (R2).
3. **"Every dual-write."** Removals are per shape, and a shape that cannot exist
   on an install is passed by counting it, not by demanding a marker (D2).
4. **"Release F needs the pre-upgrade backup, which the install check requires."**
   The app cannot observe a backup. It is advised, not enforced (D3).
5. **"All 17 aspects hold A+."** Conditions 2 and 4 need a real multi-host run
   and a production drill for several aspects, and condition 5 needs six packs
   qualified. With no spend, those aspects are graded below A+ with the gap
   named, which is the plan's own fourth exit line.
6. **"Enforcement options unlocked" in release F.** Enforcement is an operator
   opt-in owned by ADR 1185. The contract release only removes the tolerance
   that would contradict it (R5).

## Open questions

- [ ] The inventory's size after the hand review. Assumed 30 to 50 rows.
- [ ] Whether seven days of production request logs are readable at no cost by
      the deploy account. Assumed yes. If not, the 20 routes are the list routes
      the SPA's main pages call, chosen from the frontend's route table, and the
      result file says the selection was not measured.
- [ ] Whether a 10x dataset fits the home machine's disk. Not measured: it
      depends on the production counts P5 reads. Assumed yes at today's size
      (the production disk is 10 GB).
- [ ] Which collections R4 covers. None until ADR 1180's read switch ships.

## Amendments this ADR makes

- **ADR 1164, Phases, row P2.** Add: "> **Updated 2026-12-03:** the two-process
  lease test on real Postgres is ADR 1216 D5's mid-conversion scenario."
- **ADR 1164, D2.** Add: "> **Addition 2026-12-03 (ADR 1216 D2):** a removal
  calls `assertShapeRetired`, which also takes a live count of the old shape and
  passes an install where the conversion was never registered and the count is
  zero. A done-marker alone is not sufficient: it can be stale, and it cannot say
  'not applicable here'."
- **ADR 1190, D1 (phase 2) and Open questions, third box.** Add: "> **Defined
  2026-12-03:** phase 2 is removal R1 of ADR 1216, in the contract release.
  `assertLegacySecretsRetired` has no production caller until then."
- **ADR 1180, Phases, row P6, and D5 first paragraph.** Add: "> **Recorded
  2026-12-03 (ADR 1216 D1):** the TEXT column `v` is never dropped, on either
  backend. The contract steps are P6's text compare (R3) and the per-collection
  text read on Postgres (R4)."
- **ADR 1168, D3.** Add: "> **Recorded 2026-12-03 (ADR 1216 D1):** the inline
  path is permanent. The contract release removes only the legacy byte-row
  handle on `media:asset` (R2)."
- **ADR 1203, D7 step 5.** Add: "> **Addition 2026-12-03 (ADR 1216 D3):** the
  cleanup conversion is registered only when `OPENWOP_CONTRACT_CONFIRM` names
  it. Until then Data Health lists it with its row count."
