# ADR 1169 — The lights-out software factory

Status: Accepted (2026-11-27, user: "Write up the ADR, code, commit, pr, and merge across the apps asap"). Open decisions take their stated defaults until the user changes them. User direction: "Capping at 8 code PRs per repo per night isn't
going to cut it, it could be 100s of PRs per repo. My 'yes' for migration won't cut it either,
this is a lights out software factory, we need to auto patch issues by sending notes back out
over the bus and have migrations happen automatically for healthy deploys."

This ADR builds on ADR 1166 (build by day, release by night). It replaces three of 1166's
human steps with machinery: the "ready" message, the human yes for migrations, and the human
fix after a red. Where it conflicts with 1166, this ADR wins once Accepted: the 8-PR cap (D3.2),
migrations under a per-deploy yes (proposed D14), and the human review label for risky PRs.
Process and tooling only: no wire change, no RFC.

## Context

ADR 1166 assumes a person or a coordinator session in the loop: sessions message "ready", the
coordinator builds the batch, the user approves migrations, and a red waits for its owner to
notice. On 2026-11-27 that loop consumed most of the coordinator's time and tokens at about 30
PRs a day. At hundreds of PRs per repo per night it cannot work at all.

Two limits are physical, and the design has to respect them rather than wish them away:

- **Compute.** A full gate is 45–110 minutes. Gating each PR alone is impossible at this volume,
  and one huge batch is too: a red in an N-PR batch costs about log2(N)+1 more gates, and with
  hundreds of PRs several reds a night are certain.
- **Data.** Code rolls back by shifting traffic; a database migration does not. Automatic
  migrations are safe only if every migration is reversible by construction or proven against a
  copy of production before it runs.

## Decision

### F1. Readiness is a commit status, not a message

The per-PR bar (ADR 1166 D2) runs as one command, `tracegate pr` (ADR 1166 D9.2). On success it
posts a GitHub commit status, `local/pr-bar = success`, on the PR's exact head sha, with the
counts in the description. A new commit has no status, so a PR that changes must pass again.
Nothing is messaged to a coordinator; any machine can read the status.

### F2. Continuous integration into partitioned batches

An **integrator** on the build machine (light; every 10 minutes) collects every open, non-draft
PR whose current head has `local/pr-bar = success` and that is not labelled `hold`. It sorts them
into **sub-batches by footprint**: Tracegate already knows which files and tests each PR can
affect, so PRs with disjoint footprints go into separate sub-batches, and PRs that touch the same
area go together. Sub-batch size adapts (the Zuul-style window): it shrinks after a red and grows
after greens, starting at about 25.

- There is **no fixed per-night cap**. The limit is compute, and the night report says how many
  PRs were left queued and why.
- Sub-batches gate **in parallel** on the build machine, each in its own capped container
  (ADR 1166 D8), under the machine-wide broker. A red bisects only its own sub-batch.
- Under Tracegate enforce, a sub-batch runs only what its PRs can affect plus the audit sample.
  The FULL lane still runs at least once every 24 hours (ADR 0880), so selection cannot hide a
  regression for long.
- Each green sub-batch merges to `main` at once (its tree is checked, as `merge-train.sh` does),
  so later sub-batches are built on the new main. This is a merge queue: main is always the
  tree that was gated.
- Merging runs all night and through the day, as long as PRs are ready. Deploys stay in the
  window (F5), unless the user asks.

  > **CORRECTED 2026-12-02 (user decision): the night release window is retired; trains, merges and deploys run 24/7 whenever the heavy slot is free.** F5's deploys therefore run whenever a repo's main moves
  > and the slot is free (no window, no 05:00 ET cutoff), still under the user's go.

**Throughput, honestly.** On the user's PC with three to four parallel slots and gates cut to
about 20–30 minutes by Tracegate selection, a night holds roughly 40–80 sub-batch gates. At 25
PRs a sub-batch that is 1,000–2,000 PRs across all repos, if almost every PR arrives green. Each
red costs its sub-batch about 5 more gates. The levers, in order: the per-PR bar (fewer reds),
Tracegate selection (shorter gates), more parallel slots (a bigger machine). The morning report
measures all three.

### F3. Reds patch themselves over the bus

A red sub-batch bisects to its culprit (`batch.sh bisect` / `merge-train.sh`), merges the green
rest, and sends a **fix request** for the culprit:

- `kind: "fix-request"` on the bus, to the PR's owning session if it is alive, else to `*` for
  the repo's fixer pool. It carries the PR, the head sha, the failure packet's id (the failing
  test, its output, the re-run-alone result, the diff) and the attempt number. No secrets.
- The fixer pushes a fix to the PR's branch and re-runs `tracegate pr`. The new status puts the
  PR back in the queue by itself.
- **Bounded:** at most two fix attempts per PR per night. A third red, or a red the fixer judges
  to be in someone else's code, becomes `needs-human` in the morning report. A fix may never
  weaken or delete a test to pass; that is checked by the review lane (F4).
- A red caused by the machine, not the code (a timeout or memory error whose files pass alone),
  gets one automatic re-run first (ADR 1166 D16) and no fix request.

### F4. An automated review lane replaces the review label

PRs that quick checks cannot vouch for (security, authentication, erasure and tenant data,
payments, migrations, lockfiles, the gate's own scripts, very wide diffs; `batch.sh` already
detects most of these) go through a **review agent** before the integrator takes them. It reads
the diff against the repo's rules (AGENTS.md, CLAUDE.md, the relevant ADRs), checks that each
risky change has a sabotage witness that actually ran, and either passes the PR (a commit status,
`local/review = success`) or sends it back with a fix request. It can block, and it can pass only
with the witness evidence present. Its decisions are logged in the morning report so they can be
audited.

### F5. Healthy deploys deploy themselves

After the last green merge of the window (and before the 05:00 ET start cutoff, ADR 1166 D13),
each repo whose main moved deploys automatically under the user's standing nightly approval
(given in the deploying session). A deploy is **healthy** only if all of these hold:

1. preflight passes (the tip is main's gated tree; production does not move backwards);
2. the new revision serves the new commit (`verify-deploy.sh`: readiness and build-info stamps,
   bundle content types);
3. a **canary window**: the error rate, 5xx rate and p95 latency over 15 minutes stay within the
   previous revision's baseline;
4. the deploy machine still holds the deployer role at the deploy's epoch (ADR 1166 D10).

> **CORRECTED 2026-12-17: the canary's p95 no longer counts live streams.**
> Cloud Run's latency metric records how long a stream stayed open and has no
> path label. Two ~290 s notification streams closing at t+7m moved the p95 of
> f53d1510 from 434 to 574 ms, over the 500 ms floor, and it was rolled back with
> no 5xx, no error log and no code cause found. The same flaw can hide a real
> slowdown: one baseline read 270,693 ms. The p95 now comes from the request log
> with the stream routes left out, for both the baseline and the new revision.
> The metric still judges when the log is unreadable, incomplete or over 10,000
> requests, and each canary line says which one judged. A metric baseline above
> 30 s can only be streams, so p95 is then judged against the floor alone. No
> threshold changed. **Known blind spot:** `GET /runs/:id/events` has a JSON mode
> the log cannot tell from its stream, so a slowdown of only that mode is missed.

> **CORRECTED 2026-12-26 (#6813): readiness probes of a keyless host are not 5xx.**
> The deploy's own `GET /api/readiness` probes answer 503 on a host with no managed
> provider key. On a quiet host they rolled back a84fc6ef at 2 of 33 requests. They
> are now left out of the 5xx and error-log counts, for both revisions, only while
> the host's readiness body names that one cause for the deployed commit, with config
> and storage passing. The canary reads it again before every verdict; one bad reading
> counts every probe for the rest of the window. No threshold changed. **Known blind
> spots:** a managed key lost in this very release reads the same as one never set,
> and a failure that starts and ends between two readings is not seen in the probes
> (other failing requests still count).

> **CORRECTED 2026-12-25 (user decision): p95 needs 100 requests and 5 minutes.**
> It was judged from 20 requests, where p95 is the slowest one or two. Four deploys
> were rolled back for p95 that day, on 98, 59, 51 and 28 requests that were not
> streams (p95 507-542 ms). One of them, 1d86a591, then passed unchanged 34 minutes
> later. On 20-99 requests only a p95 above 2,000 ms now breaches; a lesser one over
> the limit prints a WARN note. That tier exists because 5 of 7 healthy windows
> measured that day never reached 100 requests. The 5xx and error-log bars did not
> move. **Cost:** a moderate slowdown (0.5-2 s) on a quiet day is reported, not
> rolled back, and any slowdown stays live for at least 5 minutes.

Any failure shifts traffic back to the kept previous revision by name (ADR 1166 D12), confirms
the old commit is serving, and sends fix requests to the owners of the PRs in that deploy.

> **CORRECTED 2026-12-02 — reconciled with ADR 1198 (one rollback path).** While
> #6325 waited, main gained ADR 1198 (`docs/adr/1198-deploy-smoke-auto-rollback.md`):
> a browser smoke after verify, and `scripts/lib/deploy-rollback.sh`, which rolls
> BOTH halves back by name and refuses to roll the backend back across a
> migration. Merging both as written would have given deploy.sh two rollback
> mechanisms. They are now one:
>
> - **`deploy-rollback.sh`'s `rollback_run` is the only executor.** The canary
>   (`deploy-canary.mjs watch`) is a judge: it reads the metrics and answers
>   healthy (0) or breach (5, with the reason). It shifts nothing. deploy.sh runs
>   verify → smoke (`deploy_post_ship_gate`) → canary (`deploy_canary_gate`), and a
>   failure at any step goes to `rollback_run`.
> - **Each design's safety rules are kept, in that one path.** From ADR 1198:
>   owner-checked (a newer release is never overwritten), frontend first, and
>   **never the backend across a migration**. From this ADR: the previous revision
>   must route 100%, be Ready and carry its recorded commit (and `/api/readiness`
>   must report it), a confirmed rollback announces `set-production` for it, and
>   every failure publishes a fix request naming the release's PRs and records the
>   deploy unhealthy in the ledger (`deploy-canary.mjs notify`, which also prints,
>   never runs, the backup restore command).
> - **The "expand-only keeps a code rollback safe" claim (F6 below) no longer drives
>   behaviour.** A 15-minute canary that breaches after a release changed any
>   migration file leaves the backend on the new revision, rolls the frontend back,
>   exits 4 and says why. The guard's expand/contract classification still decides
>   whether a migration may run at all.
> - **The rollback target is read once before the migration guard and again right
>   before the build.** If it changed in between (hour hold, cut lock), the deploy
>   stops: the guard judged the old commit.
> - **One switch, and a default change.** `OPENWOP_DEPLOY_AUTO_ROLLBACK` governs
>   every automatic rollback. ADR 1198 made it opt-in; the user decided the canary
>   is on for unattended deploys. So unset now means `1` whenever the canary runs
>   (a backend deploy without `--no-canary`); `--no-canary` and frontend-only
>   deploys keep ADR 1198's opt-in. `=0` keeps the canary as a judge that reports
>   a breach and undoes nothing. With it on, ADR 1198 D3 applies: a deploy with no
>   runnable browser for the smoke is refused before anything ships.
>   **Default change accepted by the user 2026-12-02** (first-hand, in the team
>   lead's session): unset → `1` for unattended canary deploys, a canary breach
>   rolls back both halves, and a backend that ran migrations is never rolled back.
> - **"The frontend is not rolled back automatically" (Implementation record) is
>   superseded:** a failed release is one release, so both halves this run shipped
>   are undone (ADR 1198 D2).
>
> The migration guard (F6) is unchanged and separate. Tests:
> `scripts/test-deploy-smoke.sh` (the canary-gate arms, migration arm included),
> `scripts/test-healthy-deploys.mjs`, `scripts/test-deploy-gates.sh`.

### F6. Migrations run themselves, under three guardrails

Replaces ADR 1166's proposed D14 (a human yes per migration). A migration runs automatically
when every guardrail holds; otherwise its deploy is held and a fix request goes to its owner.

1. **Expand, then contract.** Every migration is classified from `releases.json`
   (`rollingSafe`, `requiredStop`) and the migration itself:
   - **Expand** (additive: new tables or columns, new indexes built concurrently, backfills that
     keep the old shape). The previous binary still works, so a code rollback stays safe. These
     run automatically.
   - **Contract** (drop, rename, type change, destructive backfill). It runs automatically only
     in a release **after** the matching expand has been live and healthy for at least 7 days,
     and only when no deployed revision still reads the old shape.
   - A migration that is neither (expand and contract in one step) is refused by the review lane
     and sent back to be split.
2. **A backup first, verified.** A fresh database backup (Cloud SQL on-demand backup or the
   app's own export) completes successfully before the migration starts. No backup, no
   migration.
3. **A rehearsal on a copy.** The migration runs first against a restore of the newest backup in
   a scratch instance, with the migration-integrity check and the app's boot-time checks. It must
   succeed and finish within a time budget. Then it runs on production.

If a migration fails on production, the deploy rolls back its code (safe, because expand-only
leaves the old binary working), the scratch copy is kept for the fixer, and a fix request goes
out. Restoring the backup over production is NOT automatic. It loses writes since the backup,
so it is the one step that stays with the user.

> **DECIDED 2026-12-20 (release manager session 76, from KickTodo's release session):
> expand now, contract later, as a real two-step for every adopter.**
>
> **The problem.** Guardrail 1 assumed the expand and its contract ship in different releases.
> The boot runner applied every `MIGRATIONS` entry up to `LATEST_SCHEMA_VERSION`, so a release
> that carried both could only ship by running the contract at once, and the guard refused that
> whole deploy until the expand had been live for the window. A white-label fork that syncs
> upstream gets both together. ADR 1008 is the live case: pg 60 is the expand (a no-op marking
> that no binary names `envelope_correlations` any more) and pg 61 is
> `migration-kind: contract expands=pg:60` (`DROP TABLE envelope_correlations`). KickTodo could
> not deploy at all without editing upstream `schema.ts`. openwop-app only got through because
> P2 was reverted on main for a while.
>
> **The decision.**
> 1. **The boot runner stops before an ungranted contract.** `applyMigrations` (Postgres) checks
>    each step against `PG_CONTRACTS` (version → the expand it completes). It stops BEFORE the
>    first contract the revision was not granted, logs `pg_schema_contract_deferred`, and boots at
>    the version below it. The grant is `OPENWOP_PG_CONTRACT_GRANT` on the revision:
>    - unset, empty or `all`: every contract runs, which is the behaviour before this note. Local
>      dev, tests, `--no-migration-guard` and adopters who do not use `deploy.sh` are unchanged.
>    - an integer N: contracts at versions ≤ N may run.
>    - anything else: 0, so a typo never widens the grant.
>
>    Steps stay strictly ordered under the one version stamp, so nothing after a deferred
>    contract runs either. `PG_CONTRACTS` and the `// migration-kind: contract` declarations the
>    guard reads are held equal by the ADR 1169 F6 block of `adr1163-migration-lock.test.ts`. SQLite has no contracts (one
>    process, no rolling deploy, ADR 1008 drops at once there). The app-migration runner cannot
>    defer either, so an app contract keeps the old rule: refused until its expand has aged.
> 2. **The guard grants; it no longer refuses "a contract is in the range".** `plan()` defers the
>    first Postgres contract whose expand is not live and healthy for `OPENWOP_CONTRACT_MIN_DAYS`
>    (unknown history included). The grant is the version below that contract, or the head's
>    newest Postgres version when nothing is deferred. `deploy.sh` stamps it on the new revision
>    with `--update-env-vars … OPENWOP_PG_CONTRACT_GRANT=<n>`, in the same flag as
>    `OPENWOP_BUILD_COMMIT`. A guard pass that names no grant refuses the deploy rather than
>    guessing one. The guard still refuses:
>    - a contract that would RUN without its policy (it is never granted);
>    - mixed, unknown and mismatched steps, and a contract that names no expand, as before;
>    - **any Postgres migration after a deferred contract.** It would not run, and the new code
>      may need it. The remedy is printed: deploy a commit whose newest migration is below the
>      contract first.
>
>    > **CORRECTED 2026-12-25 (ADR 1374): this refusal, and item 1's "stops BEFORE", are
>    > retired.** The runner now SKIPS an ungranted contract, runs every later step, and records
>    > the skipped versions in `__schema_version.deferred_versions` (`version` = the highest step
>    > run); the boot that is granted the contract runs it once. A later step that depends on the
>    > contract declares `after=pg:N` on its kind line and is skipped with it. The guard refuses
>    > instead an undeclared later step that names an SQL object the skipped step names, or whose
>    > objects it cannot read (fail closed). Why: main added expand-only pg 62–64 after contract
>    > 61, and KickTodo on 0.26.1 (61 still deferred) could not sync main at all; a side branch
>    > and a "finish 0.26.1's second deploy first" note in v0.27.0 were the cost, and every
>    > future contract would have blocked every later release for the contract window.
>
>    Backup and rehearsal run only when something will actually run. A deploy where the only
>    new step is the deferred contract takes neither.
> 3. **"New" is measured from where the serving revision STOPPED, not from its source.**
>    `deploy.sh` reads the serving revision's `OPENWOP_PG_CONTRACT_GRANT` and passes it to the
>    guard (`--base-grant`), which replays the base commit's migrations under that grant
>    (`pgReached`). A contract deferred last deploy is therefore new again on the next one, and
>    gets granted once its expand has aged. A serving revision with no grant reached its newest
>    migration, which is exactly what the guard assumed before.
>    *(Review of #7165, same day:)* `rollback_record` reads that grant in the SAME
>    `gcloud run revisions describe` as the serving commit, as `set` / `unset` / `unread`.
>    A failed describe or unparseable JSON is `unread`, and `deploy.sh` refuses the deploy.
>    Reading it as `all` would make a deferred contract look applied and stamp a grant that
>    runs it. Only a revision that was read and carries no variable means `all`.
> 4. **The ledger records the version the boot reached.** `deploy-canary.mjs`'s `schemaNow`
>    replays the same rule from the serving revision's version under the new grant (exported by
>    `deploy.sh` as `OPENWOP_DEPLOY_PG_GRANT` / `OPENWOP_DEPLOY_PG_BASE`). So a step-1 deploy
>    records `postgres: 60`, and pg 61's clock reads from it. Recording the newest migration
>    there (61) would claim a drop that never ran. It builds on the 2026-12-19 fix that stopped
>    `schemaNow` recording postgres 0.
> 5. **The rehearsal applies the same subset as the boot.** The guard passes the grant to the
>    rehearsal hook as `MIGRATION_CONTRACT_GRANT` and `OPENWOP_PG_CONTRACT_GRANT`.
>    `apply-pg-migrations.mjs` stops where the boot will, and asserts that version instead of
>    LATEST. It prints that the deferred contract was NOT rehearsed. The contract is rehearsed on
>    the deploy that grants it, against a backup taken then.
>
> **The rule this puts on authors: a contract's CODE half ships with, or before, its expand.** A
> binary at the contract's version may now run on the schema one step below it, for as long as
> the contract is deferred. So the release that adds the contract must not depend on its effect.
> If code needs it (an `ON CONFLICT` on a new unique index, a dropped name reused), that code
> belongs in a release after the contract. ADR 1008 meets the rule: P1 (pg 60) already deleted
> every read, write and delete of the table, so a binary at 61 running on 60 never names it.
>
> **Alternatives weighed.**
> - *Convention: a contract always lands in a later upstream release than its expand.* No code
>   change. But it fails the case that prompted this note. A fork syncs whatever range it is
>   behind by, so two upstream releases arrive as one deploy. The convention also leans on every
>   author remembering, which is what the guard exists to replace. Still good practice, and the
>   guard's refusal of "a migration after a deferred contract" points forks back at it.
> - *A per-fork schema overlay (a fork-owned file that masks upstream contracts until it
>   unmasks them).* It works without a grant, but every fork carries and edits a second source
>   for the ladder. That second source can drift from `MIGRATIONS` and from the deploy ledger.
>   It also moves the decision of when a contract may run from the guard, which reads the
>   ledger, to a hand edit. Rejected.
> - *Let later steps run past a deferred contract, and apply it out of order later.* That needs
>   a per-step applied set instead of the one version stamp, and every reader of
>   `__schema_version` (the release manifest, the integrity gate, data health) would have to
>   follow. Too wide for the gain. Rejected for now; the refusal names the remedy instead.
>   *(Corrected 2026-12-25: adopted as ADR 1374. Measured, the readers of the table were the
>   runner, one writer gate, the rehearsal and the scripts' prediction; the release manifest and
>   the integrity gate read the MIGRATIONS map, not the table. Keeping `version` as the highest
>   step run plus a skipped-steps column left older readers correct.)*
>
> **What changes for openwop-app.** Production is at pg 61, and its serving revision carries no
> grant, so it reached 61. The next deploy sees no new migration, takes no backup and stamps
> `OPENWOP_PG_CONTRACT_GRANT=61` (the head's newest), so the boot applies nothing, as today. The
> first deploy after this lands ADDS that variable to the service, merged like the commit stamp.
> Tests: the ADR 1169 F6 blocks of `backend/typescript/test/adr1163-migration-lock.test.ts` and its `-postgres-live` twin cover the runner and the
> parity. `scripts/test-healthy-deploys.mjs` covers `plan`, the two steps end to end, the ledger
> and the rehearsal grant. `scripts/test-deploy-gates.sh` covers the `deploy.sh` wiring.

### F7. The user's controls

- **One off switch for automation**, owned by the user: a `factory: paused` note on the bus (or
  a file on the build machine) stops new merges and deploys at the next step. It is the user's
  own control over the user's own automation, not a freeze on any other machine or session.
- **What stays out of automation unless the user extends it:** production env and pin changes
  (`update-env.sh`), registry pack publishes, the public white-label release, and restoring a
  backup over production.
- **The morning report** (ADR 1166 D15) adds per repo: PRs merged, sub-batches gated, reds and
  their fix requests, PRs left queued, migrations run (expand or contract, backup id, rehearsal
  time), deploys and canary results, and every review-lane decision.

## Alternatives considered

- **Raise the cap and keep one batch per repo.** At hundreds of PRs, each red costs about 8
  gates and the night overflows by morning. Rejected.
- **Merge straight to main on the per-PR bar, gate at night.** Main would be untested in the day,
  and every session would build on it. Rejected: the merge queue keeps main gated at the same
  throughput.
- **Run every migration automatically after a backup.** A destructive migration with a code
  rollback leaves the old binary on the wrong schema, and restoring the backup loses data.
  Rejected in favour of expand/contract plus the rehearsal.
- **Keep a human review label.** It does not scale, and it is the opposite of lights-out.
  Replaced by the review lane, which can block but needs evidence to pass.

## Implementation plan

| Phase | What | Where |
|---|---|---|
| F1 | `tracegate pr` posts `local/pr-bar` | tracegate-ci (ADR 1166 D9.2) |
| F2a | The integrator: collect by status, footprint sub-batches, adaptive size | openwop-app `batch.sh auto`, then the adopters via sync |
| F2b | Parallel sub-batch gates under the machine broker | the build machine (ADR 1166 D8) |
| F3 | Fix requests on the bus; bounded attempts; the fixer pool | `release-bus.mjs` note kind + the batch failure packet |
| F4 | The review agent and `local/review` | an agent definition + status, per repo |
| F5 | The canary window and auto-rollback in `deploy.sh` | openwop-app, then the adopters |
| F6 | Migration classification, verified backup, scratch rehearsal | openwop-app migration tooling, then the adopters |
| F7 | The off switch and the extended morning report | the night driver (ADR 1166 P4) |

### Implementation record (2026-11-27)

| Phase | PR | Status |
|---|---|---|
| F1 `tracegate pr` + `local/pr-bar` | davidscotttufts/tracegate-ci#31 | MERGED 38627491ab (9/9 GitHub checks; 17 tests, 10 witnesses). Repos must vendor it. |
| D10 deployer role + sign-in preflight (ADR 1166) | tracegate-ci #29, #30 | MERGED 00659b9f2d, 0233e14533 |
| F4 review lane, shared `scripts/lib/risk-rules.mjs`, `local/witness` | openwop/openwop-app#6335 | open; lands first of the three |
| F2a integrator `batch.sh auto`, F3 fix requests, F7 `factory-switch.sh` | openwop/openwop-app#6337 | open; lands after #6335 (carries its module) |
| F5 canary + rollback by name, F6 `migration-guard.mjs` | openwop/openwop-app#6325 | open; last (changes deploy.sh) |
| F2b parallel sub-batch gates | — | open: `auto` runs sub-batches serially until the build machine's broker is vendored |
| Adopters (casavoga, bookai, decktalk, myndhyve, kicktodo) | their sync PRs | after the openwop-app PRs merge and a tag is cut |

Decisions taken while building (each reversible):

- Witness evidence is a commit status `local/witness` on the exact head (a commit trailer was rejected: it survives commits it never covered).
- The integrator requires `local/review` for the batch risk rules AND the security areas (auth, erasure/tenant data, payments, egress, secrets).
- The review lane may pass a security PR on its own only with witness evidence for every risky area.
- Fix requests are `kind: "note"` with `re: "fix-request <repo>#<pr>"`; the owner session comes from a `Session:` line in the PR body, else `*`.
- Footprint partitioning uses changed paths; Tracegate's per-test footprints are not yet per-PR.
- The off switch blocks per clone (a file); its bus note only announces. Whether a remote pause should block is open.
- Migrations stay held until `deploy.env` names `OPENWOP_DEPLOY_SQL_INSTANCE` and `OPENWOP_MIGRATION_REHEARSAL_CMD`. A live read-only check confirmed the canary's metrics exist on openwop-dev (requests, 5xx class, p95, error logs).
- The frontend is not rolled back automatically. *(Superseded 2026-12-02: see the correction above F6; both halves roll back, ADR 1198.)*

Build order: F1 → F2a → F3 first (they remove the "ready" messages and the human fix loop), then
F5 and F6 (the riskiest, behind the canary and the rehearsal), then F4 and F7.

## Open decisions (the user's)

- [x] Accept this ADR (user, 2026-11-27).
- [ ] The canary thresholds (default: within the previous revision's 15-minute baseline).
- [ ] The contract wait (default: 7 days healthy after the expand).
- [ ] The fixer pool: which sessions or machines fix orphaned PRs for each repo.
- [x] Whether the review lane may pass security PRs on its own, or only block them.
  **Decided by the user, 2026-11-29 (in openwop-app-76's session): it may pass them, with
  evidence.** A security-sensitive PR (authentication, public paths, erasure, tenant data)
  passes `local/review` only when every risky area it touches carries a sabotage witness
  (`review-lane.mjs --witness`). A missing witness for any area keeps the PR blocked for a
  person. This is what #6335 builds.
