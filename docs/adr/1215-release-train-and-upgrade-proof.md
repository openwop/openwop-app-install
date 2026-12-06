# ADR 1215 — The release train and the upgrade proof

Status: Proposed
Date: 2026-12-03
Plan tasks: WL-4, WL-6 (content), WL-8, WL-14, MIG-6, MIG-7, MIG-8, and the definition of releases A–F

The Data A+ plan describes six releases, A to F, that carry its changes to
installs we cannot see. This record maps those letters onto real versions, fills
the three manifest fields ADR 1164 added and nobody has used, and defines the
proof that an install on any published release reaches the same end state:
committed upgrade fixtures, a test that upgrades each one, a kill-the-process
test, a ladder check for the two backends, and a rehearsal the release cut cannot
skip. Host-only: no wire change, no RFC.

## Context

Measured on this worktree (`docs/data-aplus-adr-breakdown`, on the merge-train
tree) on 2026-12-03.

**The manifest.** `releases.json` has 24 entries, `0.1.0` (2026-06-30) to
`0.23.0` (2026-11-27); `latest` is `0.23.0`, and `git tag -l 'v0.*'` lists 24
tags. The union of keys over all entries is `version, date, requiredStop,
requiredStopReason, rollingSafe, rollingUnsafeReason, schemaVersion,
appMigrationVersion, breakingConfig, notes`. **No entry carries `backfills`,
`requiresBackfills`, `operatorActions` or `migrationRunnerChange`.** The validator
accepts them (`scripts/upgrade-plan.mjs:84-92`), enforces "a release that
requires a conversion sits above a required stop" (`:109-117`), and
`planUpgrade` carries `backfills` and `operatorActions` per hop (`:162-165`).
`requiresBackfills` is validated but never printed: `formatPlan` (`:206-228`)
does not mention it. The release skill's manifest step
(`.claude/skills/cut-app-release/SKILL.md:58-71`) names none of the three ADR
1164 fields.

**Releases A–F are defined nowhere but the plan.** No ADR, no manifest entry.

**What is on `main` and unreleased.** `0.23.0` records schema `sqlite 54 /
postgres 52`, app-migration 27. The ladders now end at **sqlite 61 / postgres
59** (`storage/{sqlite,postgres}/schema.ts:1321`, derived from the map);
`APP_MIGRATIONS` still ends at 27 (`host/appMigrations.ts:830`). So the next
release carries seven schema steps per backend, the ADR 1163 migration lock, the
ADR 1164 runner and every conversion below. The plan's releases A to D are not
four releases. Their content is already one unreleased tree.

**Conversions registered today** (`registerBackfill` call sites):

| id | Where | Registered when | ADR |
|---|---|---|---|
| `audit-tenant-column` | `host/backfill/tenantKeyBackfills.ts:19,92` | always | 1165 |
| `run-children-tenant-column` | `tenantKeyBackfills.ts:20,93` | always | 1165 |
| `parent-tenant-columns` | `tenantKeyBackfills.ts:21,94` | always | 1185 ISO-9 |
| `media-bytes-to-object-storage` | `mediaBytesBackfill.ts:18,35-39` | only when media targets the blob backend | 1168 |
| `media-legacy-asset-rows` | `mediaBytesBackfill.ts:49,63` | always | 1179 follow-up |
| `kv-namespace-stamp` | `kvNamespaceBackfill.ts:67,167` | always | 1180 P3 |
| `kv-json-copy` | `kvJsonCopyBackfill.ts:46,94-98` | Postgres only | 1180 P7 |
| `secret-envelope` | `byok/secretEnvelopeMigration.ts:89,613` | always | 1190 |
| `byok-local-key-rewrap-to-<id>` | `byok/localKeyRewrap.ts:578` | only during a key rotation | 1183 |

ADR 1165 (line 189), ADR 1168 (line 153) and ADR 1190 (lines 352, 419) each say
their ids must be listed under `backfills` in the release that ships them. None
is.

**The removal gate has one caller.** `assertBackfillsDone`
(`backfillRunner.ts:201`) is called only by `assertLegacySecretsRetired`
(`secretEnvelopeMigration.ts:643-646`), which itself has no production caller.
`BackfillIncompleteError` says "Run the previous release" without naming it
(`backfillRunner.ts:185-195`). `releases.json` is not in the backend image (the
`Dockerfile` has no `COPY` of `releases.json`; it copies the backend source,
`schemas/v2`, `providers.json` and the conformance fixtures), so the binary
cannot look the name up.

**Upgrade proof today.** `upgrade-plan.mjs --fixture-set` (ADR 1201 D8) prints
the releases a fixture test must cover: 0.1.0, 0.2.0, 0.11.0, 0.14.0, 0.21.0,
0.22.0, 0.23.0. No fixture database and no fixture test exists. The only
"old database" helper is `test/_legacyDbFixture.ts`, which builds today's schema
and rewinds the stamp; it is SQLite-only and holds no rows. ADR 1163 P3 (the
rehearsal) is open. No test kills a process between steps.

**The ladder check.** `scripts/check-migration-integrity.mjs:59-60` checks each
backend's map is contiguous on its own. It does not compare them. The two
ladders are kept in step by convention: each SQLite step carries a "Mirrors
postgres mig N" comment, and SQLite step 58 is a deliberate no-op written "so
the two migration ladders stay in lockstep" (`sqlite/schema.ts:1244-1250`). The
offset has been 2 in every release since 0.2.0 (3 at 0.1.0).

**The bundle smoke.** `scripts/check-whitelabel-build.sh` checks the strip
(`:29`), the schema tree (`:40-49`) and that both halves build (`:79-81`). It
boots nothing. `publish-install-repo.sh:92` runs it before every public push.

**MIG-8.** The contradictory required-stop entry was v0.2.0 (not rolling-safe in
prose, no field to say so). #5185 (merged `6114d882d`) added `rollingSafe`,
recorded 0.2.0 as `false`, and made the validator refuse the contradiction
(`upgrade-plan.mjs:54,94`). ADR 0970 line 93 records it and keeps tracker item
OPS-02 open for two other things: the boot guard against an older binary
(ADR 0052 §D2a follow-up) and real-database migration witnesses (S01-R5).

**Boundaries audit.** One owner per concept, all reused:

| Concept | Owner | This ADR |
|---|---|---|
| Release manifest and its rules | `releases.json` + `validateReleases` | adds content and two rules |
| Upgrade path | `planUpgrade` / `formatPlan` | prints one more field |
| Fixture set | `fixtureSet` (ADR 1201 D8) | consumed, unchanged |
| Conversions and the removal gate | `host/backfill/backfillRunner.ts` | one optional argument |
| Schema runners, lock, stamps | ADR 1163 | tested, unchanged |
| Real-Postgres lane | `scripts/pg-live-lane.sh` (ADR 1200) | new files join it |
| Bundle smoke | `check-whitelabel-build.sh` | one more step |
| Release gate | `check-migration-integrity.mjs` | one more check |

## Decision

### D1 — A to F are roles. The real versions are 0.24.0, a conversion stop, and a contract release

| Plan letter | Role | Real release |
|---|---|---|
| A, B, C, D | **Expand.** New columns, new stores, conversions start, both shapes written | **0.24.0** carries all of it that is merged. Later expand work (the `OPENWOP_MEDIA_BYTES=auto` default, ADR 1168 D2; a typed-table move; a read switch) ships in ordinary releases after it. |
| E | **Conversion stop.** The last release that still writes and reads both shapes. `requiredStop: true`. | Not cut yet. Named when the D2 entry conditions hold. |
| F | **Contract.** Removes an old shape, behind the removal gate. `requiresBackfills` set, `rollingSafe: false`. | Defined by ADR 1216. Never the release directly after E's first publication (D2). |

The plan's promise is unchanged: an install on any published release reaches the
same end state. What changes is the count. Six releases would have meant
publishing four of them for work that is already merged.

### D2 — When E and F may be cut

E is cut when every one of these holds:

1. Every conversion the contract release will require is registered and listed
   under some release's `backfills` (D3).
2. The fixture test (D6) shows each of them reaching `done` with zero remaining
   on every fixture, on both backends where the conversion applies.
3. No expand step is still open for a shape the contract release removes.

F is cut no sooner than one published release after E, and only when ADR 1216's
precondition for each removal holds. `validateReleases` already refuses F
without a required stop at or above the release that starts each conversion.

### D3 — What each manifest field holds

- **`backfills`**: the ids a release registers for the first time, whether or not
  every install runs them. For 0.24.0: the eight fixed ids in the Context table.
  `byok-local-key-rewrap-to-<id>` is never listed: it exists only during an
  operator's key rotation and its id is the operator's.
  `media-bytes-to-object-storage` is listed twice: by 0.24.0, where it runs only
  for an operator who set `OPENWOP_MEDIA_BYTES=auto`, and by the release that
  makes `auto` the default (ADR 1168 D2), where most installs start it. E cannot
  be cut before that second release.
- **`operatorActions`**: one sentence each, for things only the operator can do.
  For 0.24.0: declare `OPENWOP_RECOVERY_TIER` (ADR 1201); configure object
  storage if media should leave the database (ADR 1168); do not roll back below
  this release once `secret-envelope` has run, unless it was held (ADR 1190 D6).
- **`requiresBackfills`**: set only on a contract release, by ADR 1216.
- **`migrationRunnerChange`**: 0.24.0 sets it ("ADR 1163: per-step stamps and a
  cross-instance migration lock"), as ADR 1201 D8 requires.
- **A parity test** (`test/adr1215-release-manifest.test.ts`) boots the app on
  SQLite and on pg-mem and requires: every registered conversion id, minus the
  rotation pattern, appears in `backfills` of the entry for the current
  `VERSION` or an older one. Before the cut the current version has no entry, so
  the test reads a committed `releases.next.json` fragment that the release
  skill merges into the manifest. An id registered but unlisted is red.

### D4 — The planner prints what a release requires, and the boot gate names the stop

- `planUpgrade` adds `requires` per hop (the `requiresBackfills` of every release
  in the hop). `formatPlan` prints: "Needs these conversions complete before it
  starts: …. They finish on `<stop>`."
- **`upgrade-plan` does not refuse a skip, and will not.** It already routes a
  skip through the stop as its own hop (`:144`). The refusal belongs to the
  binary, which is the only thing that can see the install.
- `assertBackfillsDone(storage, ids, { finishOn })` takes an optional release
  name. `BackfillIncompleteError` then reads "Run release `<finishOn>` until its
  Data Health page shows every conversion complete". Omitted, the message is
  today's. A test requires every `finishOn` literal in `src/` to be a
  `requiredStop` release in the manifest.

### D5 — Upgrade fixtures: one saved database per fixture release, per backend

**Where.** `backend/typescript/test/fixtures/upgrade/<version>/`:
`sqlite.db.gz`, `postgres.sql.gz` (a plain `pg_dump`), and `manifest.json`
(version, schema versions, the commit of the tag, the PostgreSQL major that made
the dump, row counts per table, and what was seeded). The directory ships in the
bundle, because the bundle smoke needs it (D8).

**How one is built.** `scripts/build-upgrade-fixture.sh <tag>`: a detached
worktree at the tag, `npm ci` there, that release's own backend booted once
against a fresh SQLite file and once against a scratch Postgres, seeded through
that release's own code (its demo seeding, one tenant with two workspaces and
two projects), then stopped and dumped. It boots with
`OPENWOP_MOUNT_LOCAL_PACKS=false`, so it cannot re-point the shared pack mounts.
A fixture is built once and never rebuilt: it is evidence of what that release
wrote.

**Which.** Exactly `upgrade-plan.mjs --fixture-set`. A test requires the
directory names to equal that set, so cutting a release that joins the set
without building its fixture is red. One extra, `0.23.0-50t`, is the 0.23.0
build seeded with 50 tenants (ten of them anonymous, ten with no activity) for
the plan's "every tenant is converted" exit test.

**A tag that will not build.** Not measured: nobody has tried to build v0.1.0 on
today's Node. If a tag cannot be built, its `manifest.json` records
`"built": false` and the reason, and the fixture is the rewind form
(`_legacyDbFixture.ts`: today's schema with the stamp set to that release's
`schemaVersion`). The test report names it as the weaker witness. It is never
silently substituted.

### D6 — The fixture test

`test/adr1215-upgrade-fixtures.test.ts` (SQLite, in the gate) and
`test/adr1215-upgrade-fixtures-postgres-live.test.ts` (the ADR 1200 lane). For
each fixture:

1. Restore it. Run the real boot path: `applyMigrationsLocked`,
   `runAppMigrations`, then `runBackfillPass` in a loop until every registered
   conversion reports `done`.
2. **Schema equality.** The upgraded database's tables, columns, types, indexes
   and constraints equal a fresh install's. Known historical differences go in a
   committed allowlist, each with a reason. It only shrinks.
3. **Nothing lost.** Every table's row count is at least the fixture manifest's.
4. **Everything converted.** Each conversion's `remaining()` is zero.
5. **It serves.** The app boots on the result and lists the seeded tenant's
   workspaces and projects.
6. **Twice is the same.** A second boot applies nothing and changes no row count.

The Postgres file restores the dump into the lane's scratch database. PostgreSQL
15 is the floor (the local server is 15.20; Compose ships 16).

### D7 — The crash test (MIG-6)

`test/adr1215-migration-crash-postgres-live.test.ts` and a SQLite twin. A child
process runs the real runner against a fixture. A wrapper around its database
client sends `SIGKILL` to the child at a chosen point: after step k's `COMMIT`,
inside step k before its `COMMIT`, between two app migrations, and with a second
process waiting on the lock. The parent then boots normally and applies D6's
checks 2, 4 and 6. The kill is in the test's wrapper. No production code gains a
hook.

Each run picks its kill points from a seed and prints the seed. The live lane
runs 20 seeds. SQLite has no per-step transaction (ADR 1163 D4), so a kill
inside a step can leave it half applied. If that reddens a step, the step is
made re-runnable. The test is not narrowed.

### D8 — The rehearsal (MIG-7) and the bundle smoke (WL-14) are one test, run at two points

- **In the gate:** D6 on the source tree, every run.
- **At the cut:** `check-whitelabel-build.sh` gains a step after the build smoke:
  inside the extracted zip, run `adr1215-upgrade-fixtures.test.ts` for the newest
  fixture and `adr1215-release-manifest.test.ts`. That proves the stripped tree
  upgrades the previous release's database and finishes every conversion, with
  no file missing. `publish-install-repo.sh:92` already refuses to push when the
  smoke fails, so a release cannot be cut without it. With
  `OPENWOP_PG_TEST_DSN` set it also runs the Postgres fixture file.
- `OPENWOP_SKIP_WHITELABEL_SMOKE=1` still skips the build and now the rehearsal.
  The release skill says a release cut with it set is not rehearsed.
- The skill's step 3 gains the three ADR 1164 fields and the `releases.next.json`
  merge. Step 4 names the rehearsal.

### D9 — The ladder check (WL-8)

`check-migration-integrity.mjs` gains one rule: `LATEST(sqlite) − LATEST(postgres)
== 2`. `validateReleases` gains the same rule for every entry newer than
0.23.0. A schema change therefore adds a step to both ladders. Where one backend
needs nothing, it adds a no-op with a comment saying why, as SQLite 58 does. The
rule checks step count, not meaning: whether the two steps produce equivalent
stores is the ADR 1200 SEC-7 contract suite's job and D6's schema comparison.

### D10 — MIG-8 is recorded as done; OPS-02 stays open for what remains

MIG-8's contradiction is fixed by #5185 and guarded by the validator. Nothing is
built for it here. OPS-02's real-database witnesses are D6 and D7. Its boot
guard against an older binary stays open under ADR 0052 §D2a, with a named
dependency: a per-migration compatibility marker in `__schema_version`.

### Existing installs

Nothing here changes a running install. The manifest fields are advice the
planner prints. The `finishOn` argument changes one error message. Fixtures,
tests and the smoke run on our machines and at the cut.

## Alternatives weighed

- **Six real releases, as the plan drew them.** Rejected: A–D are already one
  tree. Splitting it would mean cutting releases from commits picked out of
  `main`'s history, each needing its own gate, to deliver the same end state.
- **Build fixtures in the test, from tags, every run.** Rejected: seven
  `npm ci` and builds per gate, on a machine where one gate is 45 minutes.
- **Only the rewind fixture.** Rejected as the main witness: it models a
  database that never existed (the file's own header says so), has no rows, and
  cannot show a conversion converting anything.
- **Make `upgrade-plan` refuse a skip.** Rejected: the planner cannot see the
  install, and an operator who never runs it gets no protection. The binary's
  gate protects both.
- **Copy `releases.json` into the image so the error can look the stop up.**
  Rejected: a second runtime reader of the manifest for one string. A literal
  pinned by a test is smaller.
- **Renumber one ladder so both end at the same number.** Rejected: step numbers
  are stamped in every install's `__schema_version`.

## Phased plan

| Phase | What | Test, and the sabotage that reddens it | Blocked on |
|---|---|---|---|
| P1 | D3 content as `releases.next.json`; the parity test; skill step 3 | `adr1215-release-manifest.test.ts`. Sabotage: delete `kv-namespace-stamp` from the fragment. | — |
| P2 | D4: `requires` in the plan and its text; `finishOn` | `upgrade-plan.test.ts` new cases; `adr1164-backfill-framework.test.ts` case 8 extended. Sabotage: drop `requires` from `planUpgrade`; point a `finishOn` at a non-stop release. | — |
| P3 | D9 ladder rule in both checkers | `upgrade-plan.test.ts`; a script test for the integrity gate. Sabotage: add SQLite step 62 alone. | — |
| P4 | D5 builder, and the 0.21.0–0.23.0 and `0.23.0-50t` fixtures | Directory set equals `--fixture-set`. Sabotage: remove one directory. | Machine time (three builds through `heavy.sh`) |
| P5 | D6 fixture test, SQLite then the live file | Sabotage: skip one conversion in the loop (check 4 red); drop an index after upgrade (check 2 red). | P4; local Postgres for the live file |
| P6 | Fixtures for 0.1.0, 0.2.0, 0.11.0, 0.14.0 | Same test, more rows. | Machine time; whether old tags build is unknown |
| P7 | D7 crash test | 20 seeds green. Sabotage: stamp the version before the step's `COMMIT`; remove the lock (the two-process seed reddens). | P4 |
| P8 | D8 smoke step and skill step 4 | `scripts/test-whitelabel-smoke.sh`: a zip with the fixture directory removed fails the smoke. | P5 |
| P9 | Cut 0.24.0 with the fragment merged and its fixture built | The cut's own gates | The release manager's slot |

Rollback, every phase: revert the commit. No phase changes stored data or a
running install. A fixture, once committed, is not deleted by a rollback of the
test that reads it.

## A+ exit test

1. Every fixture in `--fixture-set` upgrades to the current tree on SQLite and on
   real Postgres, and passes D6's six checks. *(Plan: "matches a fresh install
   seeded the same way". Corrected below.)*
2. `0.23.0-50t` ends with zero remaining rows for every conversion.
3. A binary whose removal gate is unmet refuses to boot with a message naming the
   stop release. `upgrade-plan <old> <contract release>` prints the stop as its
   own step. *(Plan: "the skip is refused". Corrected below.)*
4. D7 passes 20 seeds in a row on real Postgres, and removing the lock reddens it.
5. The stripped bundle passes the smoke with the rehearsal, and a bundle missing
   a fixture fails it.
6. A SQLite-only schema step fails the integrity gate.

## Evaluation matrix

| Question | Answer |
|---|---|
| Feature package / owner | None. Host infrastructure and release tooling: `scripts/`, `releases.json`, `host/backfill/`. |
| Toggle or flag | No feature toggle. `OPENWOP_PG_TEST_DSN` (existing) runs the live files; `OPENWOP_SKIP_WHITELABEL_SMOKE` (existing) skips the smoke. |
| Workflow / node pack / agent pack / chat | None — host infrastructure. |
| Public surface | None. `upgrade-plan.mjs` output gains lines; `--json` gains `requires`. |
| RBAC and tenant isolation | No route. Fixtures hold seeded demo data only, never production data. |
| Replay / fork safety | Untouched. No run, event or executor path changes. |
| Frontend | None. Conversion progress stays on the existing Data Health page. |

## RFC verdict

Host-extension only. Nothing here is on the OpenWOP wire: a manifest for this
app's own releases, test fixtures and scripts. No RFC.

## Plan-vs-architecture corrections

1. **"Today's v0.22.0."** The newest release is 0.23.0 (24 entries, 24 tags).
2. **Releases A to D as four releases.** Their content is merged and unreleased;
   it ships as 0.24.0 (D1).
3. **"A skip from v0.22.0 to F is refused."** `upgrade-plan` routes it through
   the stop. The refusal is the binary's boot gate (D4).
4. **"`upgrade-plan.mjs` already reads these flags and tells the operator."** It
   reads `backfills` and `operatorActions`. It never printed `requiresBackfills`,
   and no entry carried any of them.
5. **"The converted data matches a fresh install seeded the same way."** A
   release from June cannot run today's seeder, and today's cannot write June's
   shapes. The bar is schema equality, no row lost, every conversion at zero,
   and the app serving the seeded data (D6).
6. **WL-8 "fail if one backend is missing a step".** The ladders are offset by 2
   and legitimately contain no-ops. The check is the fixed offset (D9).
7. **MIG-8.** Already merged (#5185). The open half of OPS-02 is different work.
8. **Conditional conversions.** `media-bytes-to-object-storage` and `kv-json-copy`
   are not registered on every install. The manifest lists them anyway (D3);
   what a contract release may require of an install that never ran one is
   ADR 1216's decision.

## Open questions

- [ ] Do v0.1.0, v0.2.0, v0.11.0 and v0.14.0 build on today's Node and npm?
      Assumed: some will not, and D5's rewind form covers them, labelled.
- [ ] Does each old release's demo seeding write the shapes the plan converts
      (inline media bytes, a v1 secret, audit rows)? Assumed: not all. Where it
      does not, the builder inserts those rows through that release's own store
      code and records it in the fixture manifest.
- [ ] Size of seven fixture pairs in git. Assumed under 1 MB each compressed;
      measured at P4. Over 5 MB in total, the Postgres dumps move to a release
      asset and the test downloads by hash.
- [ ] Is 0.24.0 rolling-safe? Assumed yes (its steps add columns and tables),
      to be confirmed at the cut by reading steps 55–61 / 53–59.

## Amendments this ADR makes

- **ADR 1163, Phases, row P3.** Add: "> **Updated 2026-12-03 (ADR 1215 D8):** the
  rehearsal is the upgrade-fixture test, run in the gate and again inside the
  stripped bundle by `check-whitelabel-build.sh`. MIG-6's kill test is ADR 1215
  D7."
- **ADR 1164, D2.** Add: "> **Addition 2026-12-03 (ADR 1215 D4):**
  `assertBackfillsDone` takes an optional `{ finishOn }` release name, and the
  error then names the release to run. The binary cannot read `releases.json`
  (it is not in the image), so the name is a literal pinned to the manifest by a
  test."
- **ADR 1164, D4.** Add: "> **Recorded 2026-12-03 (ADR 1215):** no release entry
  carried these fields until 0.24.0. `requiresBackfills` was validated but not
  printed by `formatPlan`; ADR 1215 D4 prints it. The ids each release lists are
  defined in ADR 1215 D3."
- **ADR 1165 (White-label), ADR 1168 (White-label), ADR 1190 (Open questions,
  second box).** Add to each: "> **Resolved 2026-12-03:** listed under
  `backfills` for 0.24.0 by ADR 1215 D3; a parity test fails when a registered
  conversion is unlisted."
- **ADR 1201, Phases, row "Open".** Add: "> **Updated 2026-12-03:** migration
  fixture tests per fixture release are ADR 1215 D5–D6. Production drills per
  pack are ADR 1218."
- **ADR 0052, D2a, "Still open".** Add: "> **Recorded 2026-12-03 (ADR 1215
  D10):** still open. The real-database witnesses OPS-02 also asked for are
  ADR 1215 D6 and D7."
