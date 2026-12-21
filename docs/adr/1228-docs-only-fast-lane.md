# ADR 1228 — The docs-only fast lane

Status: Accepted (2026-12-03, user direction: "docs only changes pushed immediately in
parallel and have them skip the train"). Implemented by the PR that carries this record; it
goes live for the drain when that PR merges (`OPENWOP_DRAIN_DOCS_LANE=off` keeps it out).

Process and gate tooling only: no wire change, no RFC.

## Context

A prose-only PR (an ADR, a steward tracker, the root `STATUS.md` session ledger) waits in the
same queue as code and rides a ~45-minute merge train. Two incidents show it cannot simply
skip every check:

- **#6505**: a hand-merged `STATUS.md` change reddened `main`, because `check-adr-refs` reads
  docs (it resolves every "ADR NNNN" and refuses duplicate numbers).
- **#6514**: a `STATUS.md`-only hand merge moved `main` under a green train. `merge-train.sh`
  refuses to land when `main` moved during its gate, so it rebuilt and re-gated: a full gate
  spent on a change no test of that train could see.

Some tests read docs: the steward lane (`backend/typescript/test/steward/`), ADR-reference and
ADR-status checks, `FEATURES.md`/`SLO.md` parity tests and others. MEASURED 2026-12-03 from the
Tracegate ledger (ADR 0880): of every footprint kept, **12 test files** record a read of
anything under `docs/`, and only 6 of those read a `.md` file. So "skip the train" has to mean
a small exact gate, never no gate.

## Decision

### D1. What qualifies (fail closed)

A change qualifies iff EVERY path it touches is an **added or modified, regular (100644), text
`.md` file under `docs/`, or the root `STATUS.md`** (`scripts/lib/docs-lane.mjs qualify`).
Anything else disqualifies the whole change: a delete, rename, copy, mode or type change, a
binary, a symlink named `.md`, `CLAUDE.md` or `AGENTS.md` anywhere, a hidden path segment, an
upper-case `.MD`, any other extension or root file, and an empty diff. A git error is "does not
qualify". Both the PR's own diff (merge-base..head) and its merge onto **current** `origin/main`
must qualify.

> Refinement of the request, recorded: the request also named "TODO-style .md". The repo's
> TODO trackers already live under `docs/steward/`, so the rule needs no separate root-file
> case. Other root `.md` files (`README.md`, `FEATURES.md`, `ROADMAP.md`, `CHANGELOG.md`)
> stay train-only: several ship to adopters or feed parity tests, and widening is an open
> question (Q1), not a default.

Nothing builds from `docs/`: checked 2026-12-03, no `Dockerfile` `COPY`, Vite config, backend or
frontend source imports or reads a `docs/**/*.md`.

### D2. The fast gate: the PR merged onto current main, statics plus exactly the reachable tests

`scripts/docs-lane.sh <pr>` builds `origin/main` + the PR head in a persistent worktree
(`<checkout>-docslane`, one lane at a time per clone, with its own lock) and gates THAT tree:

1. **The gate's static checks**, extracted from `ci.sh` between `# >>> static checks` and
   `# <<< static checks` (`scripts/lib/docs-lane-static.sh`): all 22 `check-*` and `gen-* --check`
   steps, `check-adr-refs` among them. Extracting instead of listing means a check added to
   the gate is a check the lane runs. Missing or doubled markers, or a block below a floor of
   10 checks, refuse: a lane that ran no checks must never read green. 7 s measured.

   > **CORRECTED 2026-12-19 (Proofline exit check, release manager session 76):** the
   > count saw only bare `node "$ROOT/scripts/…"` lines. ADR 1252 then prefixed every
   > check with `sc`, so on main the lane counted 1 check and refused every run. It also
   > ran the block without `sc` defined. The count now includes `sc` and `sc_in <dir>`
   > runs (27 checks on 2026-12-19). The default floor is now 20, and the lane defines
   > `sc` with ci.sh's keep-going rule: any red check fails it.
   > `scripts/test-docs-lane.sh` checks the real block against the floor.
2. **The vitest files a doc change can reach** (`docs-lane.mjs affected`), per lane. A file
   runs when any of these holds:
   - Tracegate's own `decide()` at the merged commit cannot reuse its verdict, for any reason
     it knows: it read or loaded a changed doc, its code changed since its footprint, it has
     no footprint, the lockfile or Node changed;
   - ANY footprint the ledger kept for it, of any age, read or loaded a changed path or a
     directory above one (a superset of the first rule for doc reads);
   - its footprint is **opaque** (it spawned a child process the recorder cannot see) and
     `scripts/docs-lane-opaque.tsv` does not clear it (D3);
   - its lane is suspended by a recent Tracegate miss: then the whole backend steward lane
     runs too (D4).

   More than `DEFAULT_MAX` (60, in `docs-lane.mjs`, the one constant;
   `OPENWOP_DOCSLANE_MAX` overrides it) files, or any error, and the PR goes to the train
   (exit 3).

On red, the same gate runs on bare `main`: red there too is `MAIN-RED` (exit 4, nobody's PR),
otherwise the PR is red (exit 1). On green, with `main` and the PR head unchanged since the
build, it merges with `gh pr merge --merge --match-head-commit <head>` (the train's method),
verifies `MERGED` with `gh pr view`, and checks that `main`'s tree is the gated tree (exit 6 if
something landed in between). `main` moving during the gate rebuilds and re-gates once.
Every result is one `kind:gate, phase:docs-lane` event on the release bus.

> **Refinement: the 72-hour footprint age limit is lifted for this question only.** The
> request said a footprint older than 72 h should fall back. The limit exists because a
> footprint cannot see the clock: reusing a VERDICT across time can miss a date bomb. The
> docs lane carries no verdict across time. It compares main + docs against main, at the
> same moment, and asks only whether the doc diff is in the test's read set, which the clock
> does not change. Keeping the limit would have sent ~10% of files (the reused-but-not-rerun
> ones) to "unprovable" for no gain. Whether `main` itself has gone stale is the nightly full
> run's and the drain's main-health check's job, as before.

### D3. Opaque tests: a reviewed classification, pinned to the test's bytes and its children's scripts

51 test files spawn child processes (`git`, `tar`, repo scripts, `esbuild`, …) whose reads
the recorder cannot see. Each was traced (2026-12-03) and recorded in
`scripts/docs-lane-opaque.tsv` with a **scope**: `none` (no child can depend on docs),
`docs/…` prefixes and/or `STATUS.md`, or `always`. The row carries the test file's git blob; a
changed test voids its row and the test runs. A test not listed runs. `decide()` gained an
`allowSubprocess` option so the lane can still ask about such a file's OWN reads; only the docs
lane passes it (a self-test asserts that).

> **REFINED 2026-12-03 (review lane block of #6599 at `30d77a22ff`):** the blob pin alone
> did not cover the scripts a test's children RUN, so a repo script that started reading
> `docs/` left the row standing (the review named `adr1201-deploy-pack-tiers`, which runs
> `deploy/gcp/up.sh`, and `whd18-scripts`, which runs `scripts/publish-evidence.sh`). Each row
> now also carries **`at`**, the commit it was classified at, and **`runs`**, the repo paths
> (`dir/` for everything under it) its children execute. The row is **void** and the test
> runs when any of these holds:
>
> - `at` is not an ancestor of the tree under test;
> - anything in `runs` changed between `at` and that tree (`git diff --name-only`);
> - the test file names a `scripts/…`, `deploy/…` or `*/scripts/…` path (a literal or a
>   `join(…, 'scripts', …)`) that exists and that `runs` does not cover. That catches a row
>   whose classification missed a script, and a test edited to run a new one even before
>   the blob pin would.
>
> Children that execute backend source (the pack-isolation worker, the `tsx` contract
> helper, `createApp`) list that entry or directory; `node-pack-cold-process-workflow` lists
> all of `backend/typescript/src/`, so it runs whenever backend source changed. A self-test
> asserts every real row lists each script its test names.
>
> *CORRECTED 2026-12-20 (grade-tests, PRN-H8): `node-pack-cold-process-workflow` was deleted
> and its row removed. Re-probed at main, both breaks it caught (the replace guard in
> `nodePackImportLifetime.ts`, the restart-error translation in `installLane.ts`) also turn
> `node-pack-import-lifetime`, `node-pack-import-lifetime-io-errors` and
> `node-pack-import-http-policy` red.*

- `adr-status-not-stale` is `always`: it reads every commit SUBJECT, which any merge changes,
  not only `docs/adr/`.
- `deploy-gates-harness` keeps a conservative `docs/,STATUS.md`: its 2,187-line harness was
  sampled, not read whole.

### D4. A lane Tracegate has suspended: the steward fallback, not trust

While a lane has an untriaged miss in the last 14 days (Tracegate's own entry bar), its
footprints are not trusted the way an enforcing lane's are. The lane then also runs the whole
backend steward lane (10 files), the request's suggested fallback. The backend lane is
suspended as this is written (`tracegate.mjs status`: "misses: 9, one in the last 14 days"), so
today the lane runs heavier.

### D5. The slot: through `heavy.sh`, light only when it is light

> **Refinement: `--light` does not run beside a train.** The request said to run the lane as a
> light job "so it runs beside trains". `scripts/heavy.sh` says otherwise: a light waiter jumps
> heavy waiters when the slot frees, but "a light job never runs beside the holder". So a
> light docs lane still waits for a running train. The lane gets its parallelism another way:
> a docs PR never joins a train's queue or bisect, lands between trains in minutes, and trains
> no longer re-gate for it (D6).

The gate (statics + selected files) runs through the heavy slot: `--light` when it runs at most
`OPENWOP_DOCSLANE_LIGHT_FILES` (5) files, not counting environment-skipped live files with no
footprint (`*-live`, `*-postgres-live`, `*testcontainers*`: the gate skips those without a DSN
or Docker, and they still run here). Otherwise heavy, which is ADR 1166 D2's definition (a
vitest of more than ~5 files). Installing the worktree's dependencies, when its lockfiles
moved, is a heavy step of its own. `OPENWOP_DOCSLANE_SLOT=none` runs the gate beside the holder:
an operator's call, never the default.

### D6. A merge train tolerates a main moved only by docs-lane merges

In `merge_train()`, when `origin/main` moved from the train's base `B` to `N`,
`docs_moved_ok` lands the train without a re-gate only if ALL of these hold:

1. `N` descends from `B`, and every first-parent commit in `B..N`, and the net change,
   qualifies (D1);
2. the train allocated no versions (ADR 1199 cars land by tree), changed none of those paths,
   and `git merge-tree` of the train onto `N` is exactly the gated tree with those paths' blobs
   from `N` overlaid (what GitHub's merges will produce);
3. `docs-lane.mjs affected` on that overlay, against the train's ledger, selects nothing
   except history readers (scope `always`);
4. the static checks and those history readers are green on the overlay, in the train worktree;
5. `main` has not moved again.

Then the train merges as before, and the final check is that `main`'s tree equals the overlay
(the gated tree plus exactly those docs). Anything else, including any check that cannot run,
is the old rebuild-and-re-gate. `OPENWOP_TRAIN_DOCS_TOLERANCE=off` restores it outright.

> **Refinement of the request:** it asked to verify the final tree as "the gated tree with
> exactly those doc paths' blobs from new main overlaid", which D6 does. It did not ask to
> re-run the static checks on the overlay; D6 does, because check-adr-refs is a cross-file
> check. A train adding ADR 0999 and a docs merge adding a different ADR 0999 are each green
> alone and red together: the #6505 class again, one level up.

### D7. The drain picks docs-only PRs into the lane

`scripts/drain-backlog.sh`, for a repo that ships `scripts/docs-lane.sh`, first lists PRs whose
every file matches the docs path pattern (a cheap prefilter on `gh`'s file list), then runs
`docs-lane.sh` on each: 0 merged; 1 red, parked at its head in `drain-red.tsv` and reported, as
a train culprit is; 3 left for the train as before; 4 bare main is red, so the lane stops for
that repo this pass; 6 reported loudly. The never-merge list and VOID requests apply.
`OPENWOP_DRAIN_DOCS_LANE=off` turns it off. Only openwop-app ships the script; other repos are
unchanged.

## Alternatives considered

- **Always ride the train (status quo).** Correct, and slow for no gain: a prose PR waits for
  a 45-minute gate and a slot queue, and every docs hand merge costs a running train a full
  re-gate (#6514).
- **No gate at all (hand merge).** That is #6505: `check-adr-refs` and the steward tests
  read docs, and a docs change alone can redden `main`.
- **A path-only skip, without footprints** (docs-only → statics only). Cheaper, and wrong for
  the 6 test files that read a `.md` (`slo-projection-doc-parity` reads `docs/SLO.md`,
  `chain-config-conformance` reads an ADR, the steward lane reads its trackers). Their reds
  would reach `main`.
- **Steward lane plus "any test that greps for the path"** (the request's fallback), always.
  A grep finds a literal path, not a computed one or a directory walk; the footprint finds
  reads as they happened. It stays as the fallback for a suspended lane (D4).
- **Run the whole vitest lane, but skip e2e/conformance/date-bomb.** Still ~20 min, a heavy
  job, and it does not stop #6514's re-gate.

## Trade-offs and what could not be made fail-closed

The lane is as strong as the footprints and the classification it reads. Residual risks,
stated so nobody reads this as a proof:

1. **The opaque classification is a traced claim**, pinned to each test file's blob and,
   since the 2026-12-03 refinement, to the scripts its children run (`at` + `runs`, D3). What
   remains: a script reached only indirectly (a script that sources or spawns another not
   under a listed `dir/`) is covered only when the row lists its directory. Rows that run
   anything under `scripts/lib/` list the whole directory for that reason.
2. **Recorder holes.** A read the recorder does not see (a native module, a worker thread it
   does not instrument) is invisible to the lane, as it is to Tracegate under enforce. The
   suspended-lane fallback (D4) is the mitigation, not a cure.
3. **The race between the check and the merge.** A train landing in the seconds between the
   lane's `main` check and `gh pr merge` produces a tree that was not gated. It is detected
   after the fact (exit 6, bus event, "treat main as ungated"), not prevented, exactly as the
   train's own final check works.
4. **Slot class** counts env-skipped live files with no footprint as cheap. They still run; a
   live file that is not env-skipped would run heavier than declared, and `heavy.sh` warns
   about a light job past 10 minutes.
5. **Lanes the lane does not run**: e2e, conformance and the date-bomb sweep. Nothing builds
   from `docs/` (D1), so a doc change cannot reach them; that is argued from the build inputs,
   not measured by running them.

Measured cost on 2026-12-03, a one-ADR change against `main` with the backend lane suspended:
selection 1 min 39 s (vitest listing both lanes plus `decide()` over ~4,800 files); 50 files
selected: 39 env-skipped live files with no footprint, 8 steward fallback files,
`adr-status-not-stale`, `deploy-gates-harness` (conservative scope) and one file whose
footprint read the probe's own fixture. Statics 7 s.

## Implementation

| Phase | What | Where |
| --- | --- | --- |
| P1 | Qualification + selection | `scripts/lib/docs-lane.mjs`; `scripts/tracegate.mjs` (`decide(…, {allowSubprocess})`, exported `allTestFiles`, `footprintInputs`) |
| P1 | Opaque classification (51 rows) | `scripts/docs-lane-opaque.tsv` |
| P1 | Static block extraction | `scripts/lib/docs-lane-static.sh`; markers in `scripts/ci.sh` |
| P1 | The lane | `scripts/docs-lane.sh` |
| P2 | Train tolerance | `scripts/merge-train.sh` (`docs_moved_ok`) |
| P3 | Drain wiring | `scripts/drain-backlog.sh` |
| P4 | Self-test, registered in the gate's tooling tests | `scripts/test-docs-lane.sh` (60 cases), `scripts/ci.sh` |
| P5 | Review-lane fixes: `at` + `runs` row voiding, real-Tracegate selection case, merge-tree and always-filter sabotages, one `DEFAULT_MAX` | `scripts/lib/docs-lane.mjs` (`rowVoid`, `unlistedScript`, `namedScripts`), `scripts/docs-lane-opaque.tsv`, `scripts/docs-lane.sh`, `scripts/test-docs-lane.sh` (76 cases) |

Sabotage witnesses in `scripts/test-docs-lane.sh` (each run, each caught):

- a qualifier whose path rule accepts any extension under `docs/`: the qualification cases
  red on `docs/adr/x.ts`;
- a qualifier that accepts every path: `merge-train.sh` then lets a CODE move of `main` skip
  its re-gate, which the code-move case (2 gates) catches;
- a doc that a train test reads (`affected` selects it): the train takes the old re-gate path;
- `check-adr-refs`, for real, on a worktree of `HEAD` with a colliding ADR number: red;
- a lane whose `rowVoid` never voids a row: it skips a test whose child script changed since
  the row was classified;
- (merge-train, a) the `merge-tree == overlay` check always passing: a train whose PR merged
  the docs branch and then reverted the doc lands on one gate, and main's tree is NOT the
  tree it vouched for (`is NOT the expected tree`, exit 1). With the check, it re-gates;
- (merge-train, b) the always-filter accepting any reason: a doc a train test reads skips the
  re-gate.

The selection is also tested over the REAL `scripts/tracegate.mjs` (section 2b): a
constructed v4 ledger in which an opaque footprint read `docs/adr` (selected through
`decide()`), an older kept footprint read the doc (selected through `footprintInputs()`), and
an opaque `none` file is reused only because the lane passes `allowSubprocess`.

## Open questions

- **Q1.** Widen D1 to other root prose (`ROADMAP.md`, `CHANGELOG.md`)? Their readers are in
  the ledger like any other; the question is whether adopters' bundles change. The user's call.
- **Q2.** Should the drain run the lane on its own short loop, so a docs PR does not wait for
  the drain's current train to finish? Today the drain is one sequential loop (D5).
- **Q3.** ~~Pin each opaque row to the scripts its children run.~~ Done 2026-12-03 (D3
  refinement, P5): `at` + `runs`.
- **Q4.** Triage the backend lane's untriaged recent miss, which keeps the steward fallback
  on until it ages out of the 14-day window.
