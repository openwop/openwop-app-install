# ADR 1253 — Prove once: stage verdicts, composed trains, build-once deploys, a release controller

Status: Accepted (D3 landed in the 2026-12-18 batch merge; the other decisions are still to build)

Date: 2026-12-18

Design doc: https://claude.ai/artifact/4rkWBunFkQfmbcjmCn5oQr

Builds on: ADR 0880 (Tracegate), ADR 1237 (Proofline: warm pool, start-up split,
per-package key, speculative prover), ADR 1229 (train verdicts), ADR 1232 (heavy
slot scheduler), ADR 0976 (batches), ADR 0530/0631 (deploy.sh), ADR 0991 (release
bus). It does not replace any of them. It extends "a verdict keyed by what was
read" from vitest files to every stage of the gate, the train and the deploy.

## Context

A read-only analysis on 2026-12-18 (tree `7ba8b26043`). **Every number below was
read on MacBook-Pro-4**, an 8 GB machine that is not the openwop-app gate host and
whose openwop-app ledger stops at 2026-12-10. Read the proportions, not the
absolute times. Nothing here was measured after the warm pool merged (#6690,
2026-12-16).

**Waiting exceeds running.** `~/.openwop-heavy-state/history.tsv`, 767 `ran` rows,
2026-12-04 to 12-18, all repos: 280.5 h waited against 91.3 h held. Mean per job:
`pre-pr` waits 956 s and runs 667 s; `train` waits 1,104 s and runs 3,854 s.

**Almost nothing is reused.** Two things can be skipped today: vitest files under
enforce, and the tooling self-tests (`selftests-lane.sh`, a path rule plus a 24 h
backstop). The static checks, both typechecks, lint, both builds, conformance, e2e,
the CSP check and three `npm audit` runs happen in every gate, every bisect half
and every re-gate, whatever changed.

**Whole-lane rules defeat backend selection.** `.git/tracegate/shadow-*.tsv`: the
three enforce gates of 2026-12-04 ran 92.9–98.7% of backend run time.
`reasons-*.tsv`: `lockfile changed` took 3,274 of 3,470 files (12-10); one
`value import … changed in aiProvidersHost.ts` forced 2,333 of 3,422 (12-05). The
per-package key (ADR 1237 P3b) exists only on the content-proof path, not on the
diff rule (`tracegate.mjs:899`). The start-up split cannot select while
`P1_OPEN_GAPS` is non-empty. The frontend lane is the opposite: 1,361 of 1,377
files reusable, 8.5% of run time needed, and it is in shadow.

**Work is repeated inside one gate.** Frontend `tsc` twice; the backend booted four
times (proofline kit, shutdown test, e2e, conformance); the backend suite a second
time for the warm A/B in every full lane; the frontend suite a second time for the
date sweep. The gate takes the heavy slot (`ci.sh:86-90`) before the preflight
wait (`ci.sh:106-110`), so it can hold the slot idle for up to 90 minutes.

**A red train bisects by full gates.** Read from `merge-train.sh`'s recursion, not
observed: one culprit among 8 PRs costs 4–7 gates. Each failing test's footprint
already says which car's diff it touches; the train does not use that.
`pregate-verdicts.tsv` covers vitest only and is read only when
`OPENWOP_TRAIN_REQUIRE_READY=1`, which is off by default.

**The deploy re-proves the gate, then waits.** The image build runs three `npm ci`
and an apt install; `.dockerignore` excludes `lib/` and `dist*`, so gate artifacts
cannot enter it. Certify is `check-conformance-major2.sh`, the script the gate ran
on the same tree. The canary blocks 15 min plus 180 s after the shift, on a service
with 1–2 requests a minute (`DEPLOY.md`). The hour hold (`deploy-timing.mjs`) can
add up to 25 min. The "16-minute deploy" predates the canary; the floor is nearer
27–32 min (an estimate from the scripts).

**The release manager is prose doing a program's job.** The skill is 1,462 lines,
changed 39 times in 66 days, +1,651 / −192. Its queue is a markdown table edited
with sed; reconcile, tree-equality and branch-safety checks are done by a model
reading text; it re-verifies what `merge-train.sh` and `deploy.sh` already verified;
nothing watches it. Its own text records stalls of 90 minutes to 18 hours and
2–22 merges a day against 40–70 PRs opened.

## Decision

Three rules.

1. **Prove once.** A step is a function of the content it reads. Its verdict is
   stored under a hash of that content and is valid wherever that hash recurs.
2. **Wait only for what you use.** Admission is by the memory and cores a job
   needs, asked for when the job is ready to run.
3. **Programs decide, agents handle exceptions.** The pipeline is a state machine;
   a model is called with a typed packet on a red, a refusal or an ambiguity.

### D1 — A verdict for every stage

Each gate stage declares its inputs: path specs, the lockfile, tool versions and
the env it reads. Its key is a hash of the git tree objects for those paths plus
those values. A green run writes a record under `<git-common-dir>/stage-verdicts/`.
A later run with the same key reuses it.

- A stage starts in **shadow**: it runs, and the gate logs what it would have
  reused. It moves to reuse only with a sabotage witness (an edit inside its
  declared inputs changes the key and the stage goes red) and after a recorded
  shadow period with no "same key, different verdict".
- A stage whose inputs cannot be declared tightly (e2e, anything reading the whole
  app) declares the whole tree. It then reuses only on an identical tree, which is
  still what a bisect half, a flaky re-gate and deploy's certify need.
- Records are never trusted across node major, platform, or a change to the gate's
  own scripts (those are part of every key).

> **ADDED 2026-12-19: the whole gate cannot be reused; it can be measured.**
> `scripts/lib/gate-verdict.sh` (#7035) first shipped an `enforce` mode that
> skipped a gate whose key had gone green. Three review rounds each found
> another input outside the key: gate settings, then commit history and
> `origin/main`, then release tags. A whole gate also reads state no key names:
> the quarantine and Tracegate ledgers, the sibling `../openwop` checkout,
> whether Chromium is installed, gitignored files. So the enforce path was
> REMOVED. What remains logs each exact gate that went green and flags when an
> identical one is asked for again (`would-reuse` rows). It skips nothing.
> That count is the input for per-stage reuse, which still follows P0's
> baseline and needs traced inputs per stage.
>
> **CORRECTED 2026-12-19: a stage's narrowed scope cannot be proven the cheap
> way.** A sparse checkout does not prove a stage reads only its declared paths
> (stages read `node_modules` and the git dir), and a Node fs hook misses reads
> made by child processes and by non-Node tools. Until a stage has a real read
> trace it declares the whole tree.

### D2 — Backend selection that bites

- The per-package key moves onto the diff rule.
- The three `P1_OPEN_GAPS` close, so the start-up split can select.
- An import edit is judged by the binding that changed.
- The clock becomes a recorded input: the 72 h expiry applies only to a test that
  read the time.
- The daily full run, the warm A/B and the whole-suite date sweep move to a
  scheduled job. They stay as safety checks and leave the gate.
- The frontend lane enters enforce on the ADR 0918 terms.

> **CORRECTED 2026-12-19: the per-package key is in SHADOW on the diff rule, not
> selecting (#6986).** The review lane blocked the selecting version: a new skip
> class with no shadow period, and the content rule is looser in two places (a
> package a dependency loads without declaring it, such as `pg-native` beside
> `pg`; and `package.json` `scripts` and `overrides`, which the projection
> drops). A lockfile change still runs the test; the reason says when the
> package key would have reused it. Before it may select: a shadow period, the
> KNOWN GAP row in `scripts/test-tracegate.mjs` flipped, a `pg-native` row, and
> a note on ADR 1237 P3b.

### D3 — Composed trains and footprint blame

- The daemon pre-proves every ready PR head, all stages (D1), not only vitest.
- On the merged tree a test must run only when its footprint is touched by two or
  more cars, or by a car and a main commit it has not seen.
- When a test fails, intersect its footprint with each car's diff. One car: evict
  it and keep the rest. Bisection by full gates stays for the case where several
  cars touch the failing test.

> **CORRECTED 2026-12-19: blame is ADVISORY and its replay cannot be run on old
> reds (#6990).** Footprints expire after 72 h, so the recorded red packets no
> longer have the footprints their failing tests relied on. P4's exit criterion
> is therefore measured forward: `merge-train.sh` asks
> `scripts/train-blame.mjs predict` at each red verdict and logs what the bisect
> then found; `train-blame.mjs score` compares them. It evicts nobody. It may
> act only after `score` shows WRONG = 0 over enough red trains of two or more
> PRs. With no footprint it names a PR only when exactly one car ADDS the
> failing test file and no other car changes it.

### D4 — Build once, promote

- The gate emits `lib/`, the site-runtime bundle and `dist/`, keyed by tree hash.
- The image is a base layer keyed by the lockfile hash plus one layer of gated
  artifacts, deployed with `--image`. The commit stamp is applied at deploy.
- Certify is a D1 lookup when the deployed tree is the gated tree.
- The canary keeps its rollback right and stops blocking (**needs the user's
  decision**, see Open decisions).
- The hour hold is re-measured on `db-custom-1-3840` with the shorter boot lead.

> **ADDED 2026-12-19: measured, and a smaller first step chosen (draft #6997).**
> MEASURED on `openwop-dev` Cloud Build, last 20 backend image builds: median
> 301 s (174–323). One build by step: apt-get build tools 32 s, backend `npm ci
> --include=dev` 56 s, backend build 6 s, frontend `npm ci` 94 s (for a 4 s vite
> build), runtime `npm ci --omit=dev` 38 s, push 41 s. The build is `docker build
> --no-cache` on the classic builder, so the stages run one after another.
> **Option A (chosen by the implementing session, not yet by the user):** the
> deploy host packs `lib/` and the site-runtime bundle, the image verifies them
> against the commit and a hash list, and the two dev installs are skipped
> (about 180 s of the 301). Opt-in (`OPENWOP_DEPLOY_PREBUILT=1`), default off; a
> failed pack falls back to building in the image. **Option B:** registry layer
> caching with BuildKit. A needs no new infrastructure; B also caches the runtime
> install. #6997 has had NO Docker build: it must not merge until the deploy
> host shows the host-built files equal the image-built ones.

### D5 — Admit by resource

- A memory and core budget replaces the single slot. Light work runs beside a
  suite; two suites still do not.
- The gate waits for a quiet machine first, then takes capacity.
- One frontend type program, one backend boot shared by the checks that need one,
  one audit.

### D6 — A release controller

- One transactional store keyed by PR and head sha:
  `READY → PROVED → MERGED → DEPLOY_OWED → LIVE → VERIFIED → CLEANED`.
- `merge-train.sh`, `deploy.sh` and `verify-deploy.sh` write result records; the
  next step and cleanup trigger on the record.
- Selection policy moves into the drain as code.
- A watchdog with deadlines alerts the user directly.
- The release-manager skill shrinks to an exceptions handbook. The user's approval
  rules do not change.

> **CORRECTED 2026-12-19: most of this controller already exists.**
> `scripts/drain-backlog.sh` selects ready PRs, checks reviews on exact heads,
> launches trains, parks culprits and loops; `scripts/pipeline-watchdog.mjs`
> (#6984) adds the deadlines. What is NOT built is the single store that carries
> a PR from `MERGED` through `DEPLOY_OWED` to `CLEANED`, and the role's
> retirement, which waits for the user.

### E4 — Behavioural early cutoff (experiment)

Record what each test observed at hub-function boundaries (argument hash, result
hash). When a hub changes, replay that function against its recorded calls.
Identical results keep every dependent verdict; differing results select only the
tests that made those calls. Run as a replay over ADR 1237 E1's 50 commits. Drop it
if p90 must-run does not fall well below 58–62%. Known risk: the worst hubs
(storage open, request middleware) take arguments that do not serialise.

> **DROPPED 2026-12-19: it fails its exit test.** MEASURED read-only on
> MacBook-Pro-4: 3,343 backend footprints (20.3 min of test time, recorded
> 12-01 to 12-10) against the 50 newest non-merge commits touching backend
> `src` before 12-10. Of 474 changed units, 45 were edits to functions that look
> replayable (plain or no arguments; no I/O, clock or `this`). Making those free
> lowered the must-run in 3 of 50 commits when only function edits count, and in
> 0 of 50 once module-level changes count. 35 of 50 commits also change imports
> (127), constants (43) or types (37), and that re-runs every test loading the
> file: median 68% of test time, against 6% for function edits alone. No single
> kind is the lever: making any one free moves the 54% mean by at most 7 points.
> The replay is cruder than Tracegate's rule (E1 measured p90 58–62%), so read
> the comparison, not the levels. The lead it leaves is D2's "an import edit is
> judged by the binding that changed".

## Alternatives weighed

- **More gate hosts only (ADR 1233).** Helps every number above and fixes none of
  the repetition. Capacity and reuse multiply; this ADR is the reuse half.
- **A build system that already caches actions (Bazel, Nx).** It would give D1 at
  target grain. It needs hermetic declared inputs for ~25 static checks and two
  apps, and discards Tracegate's dynamic footprints, which are finer than any
  surveyed system ships. D1 takes the idea and keeps the gate.
- **Probabilistic selection (Meta, Develocity, CloudBees).** Faster to adopt, and
  it merges unproven trees by design. Rejected by ADR 0880's first rule.
- **Batches only (ADR 0976).** Already here. They move the cost to `close`, where a
  red costs more gates, which D1 and D3 then reduce.

## Safety rules that do not change

- No tree merges unproven. A composed verdict is a proof only when every input
  hash was observed green.
- A full uncached run at least daily, on a schedule, plus a random audit of reused
  verdicts in every gate.
- A reused verdict that proves wrong is a P0 and suspends reuse for that stage.
- Every stage key has a sabotage witness.
- Each phase deletes more script and skill lines than it adds.

## Phases

| Phase | What ships | Exit criterion | Status |
| --- | --- | --- | --- |
| P0 | Per-stage timing written by every gate | one week of baseline on the gate host, warm pool included | writer on main (#6980, 2026-12-19); the baseline starts with the first gate after it |
| P1 | D1 in shadow, then reuse; D5's slot order and duplicate removal | a single-side PR runs no stage of the other side; `pre-pr` wait below its run time | P1a in review: stage keys and the shadow replay (`scripts/stage-verdicts.mjs`, `scripts/stage-inputs.json`). Nothing is reused yet. Every narrowed scope is a `candidate`: no read trace, no witness. On main since 2026-12-19 (#6980), with D5's beside-shadow measurement (#6983). Whole-gate repeat log reviewed, measurement only (#7035). Not started: read tracing, per-stage reuse, D5 admission. |
| P2 | D4 | blocking deploy p50 under 6 min; rollback proven by a forced bad revision | first step drafted (#6997, opt-in, no Docker build yet) |
| P3 | D2 | backend median must-run ≤ 20% of files, zero untriaged misses over 14 days | per-package key in shadow on the diff rule (#6986) |
| P4 | D3 | ~~replay over the recorded red packets~~ forward scoring (see D3's correction) names one culprit with no gate in ≥ 80%; p50 train gate under 5 min | advisory blame on main (#6990); no red train scored yet |
| P5 | D6 | no stall over 15 min unalerted; skill under 300 lines | watchdog on main (#6984); store and role retirement not started |
| E4 | early-cutoff replay | p90 must-run well below 58%, or dropped | dropped 2026-12-19 (see E4) |

The thresholds are targets, to be reset against P0's baseline. They are not
measurements.

> **STATUS 2026-12-19 (evening), recorded beside the table rather than in it.**
> - **P0:** the cross-machine share is on main (#7045): `merge-train.sh` pushes each
>   host's `stage-times-*.tsv` when a train starts. Landings that day went through
>   hand-run `land: batch N` PRs, not `merge-train.sh`, so no push had happened yet
>   and the gate host's baseline is still unread.
> - **P1:** the repeat-gate log is on main (#7035, measurement only; its enforce path
>   was removed in review: whole-gate reuse cannot key the quarantine and Tracegate
>   ledgers, the sibling `../openwop` checkout or gitignored files). **The exit
>   criterion "a single-side PR runs no stage of the other side" is NOT reachable by
>   path scopes:** the frontend lane reads backend sources, `contracts/`, `schemas/`,
>   `distributions/`, `docs/`, `firebase.json` and the `Dockerfile` (#7047). On four
>   quick gates on MacBook-Pro-4 (median 361 s, frontend lane 259 s) the reusable
>   time fell from 873 s to 0 s once those inputs were declared. Anything finer
>   needs a read trace of the frontend lane. User decision 2026-12-19: deploy path
>   first; per-stage reuse stays measurement only.
> - **P2:** #6997's one approved Docker build ran (arm64, classic builder): the
>   default path builds in 542 s, and all 15 outputs are byte-identical whether built
>   on the host (10 s) or in the image. The build WITH the prebuilt files has not
>   run; amd64 is unchecked. Still a draft.
> - **P2, frontend not worth promoting:** the gate builds the SPA with the adopter
>   example env, host code only and no commit stamp; `deploy.sh` builds it with
>   `.env.production`, the distribution and `OPENWOP_BUILD_COMMIT`, so the gate's
>   `dist/` is not the shipped artifact. The deploy's build also runs in the
>   background beside certify (~10 min), off the critical path, so reusing one
>   would save no wall time. The critical path is certify plus the image build,
>   which #6997 attacks.
> - **P4:** blame and the ADR 1229 flaky checks now watch the files a test READS, not
>   only what it loads (#7068). Before that, a red caused by a changed data file
>   could be classed flaky, and blame could not name its car. Found from main's red
>   on `adr1216-break-it-ledger`, caused by #7014 regenerating two patches that test
>   hashes.
> - **P5:** the role is retired (#7048, user decision). When a train leaves its whole
>   batch open, the drain now posts one bus note naming the failing files and the
>   open PRs that touch them (#7069, advisory). Measured the same day: main was red
>   16.5 h on a full-gate-only test while its two fixes waited, because
>   `drain-main-health.sh` runs only `ci:quick`.
> - **Where the wait is (measured 2026-12-19, read-only, 150 PRs and 27 deploys):**
>   PR opened → merged median 8.8 h (p90 16.9 h); commit on main → live median
>   23 min (p90 92 min). 150 merges fell in 9 clock hours. The wait is before the
>   merge, not in the deploy, so D4 attacks the smaller number.

## Open decisions

- [x] **Detach the canary (D4).** User said yes on 2026-12-19, on my estimate of
      18 min a deploy. **Not built:** checked afterwards, deploys already run
      outside the heavy slot (ADR 1232) and land hours apart, so detaching saves
      only an interactive `deploy.sh`'s wait. Recommended to the user not to build
      it; build only if the user repeats the ask.
- [ ] **Frontend enforce now (D2).** User asked for a recommendation (2026-12-19).
      Recommendation: leave it to Tracegate's own entry bar. The count is per
      machine; MacBook-Pro-4 reads 12 of 20 and no longer gates openwop-app, so
      forcing it there proves nothing, and the gate host switches itself on.
- [x] **Retire the release-manager role for the controller (D6).** User, 2026-12-19.
      The skill is a 298-line exceptions handbook (#7048).
- [ ] **Prebuilt bundles (A) or registry layer caching (B) for the image build
      (D4).** #6997 implements A. User.
- [ ] Where the shared stage-verdict store lives across machines: the Tracegate
      proof prefix (ADR 1237 P3) or its own. Decide in P1 once the local store has
      run in shadow.
- [ ] Whether D1 keys should use traced reads (as Tracegate does) in place of
      declared path specs for the stages where a declaration is easy to get wrong.

## Weakest assumptions

- The timings are one small machine's. P0 exists to replace them.
- Bisection gate counts and the deploy floor are read from code, not observed.
- D3's footprint blame assumes a red is caused by a car that touches the failing
  test's footprint. A red from a car that adds an unrecorded input would not be
  named; that case falls back to bisection, and P4's replay measures how often.
