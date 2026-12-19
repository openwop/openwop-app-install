# ADR 1230 — Drain main-health skip, machine preflight, tooling self-test lane, per-session status files

Status: Accepted

Workstream E of the 2026-12-03 CI fixes. Plan items 4, 5, the self-test half of 6,
and 7 of the report *Local CI gating best practices* (research workspace,
`reports/Local CI gating best practices.md`, with the measured numbers in
`research_notes/…/our_pipeline_diagnosis.md`). Builds stay local: nothing here adds
hosted CI or a cloud gate.

## Context

The pipeline is not slow because its tests are slow. A green full gate takes a
median 27.5 min; a ready PR waits a median 22.4 h. Four avoidable costs from the
diagnosis are in scope here:

1. **Main-health re-checks a tree the gate already passed.** Before each repo's
   train the drain runs `npm run ci:quick` on bare `main` in the heavy slot. Measured
   acquire waits: median 55 min, max 2 h 08 m, then ~17 min of work, per repo per
   pass. Yet a `main` a train just landed is, by `merge-train.sh`'s own tree check
   ("main is <sha> and its tree is the tree that was gated"), a tree that already
   passed the full gate, which runs every quick check and more.
2. **Machine faults are found hours late.** After a reboot an unaccepted Xcode licence
   made `/usr/bin/git` refuse to run, and every gate on Pro-48 reddened 33 self-tests.
   An expired gcloud token silenced the Air's release bus (its ready lines were
   relayed by hand, which triggered a release takeover) and broke its deploys. Both
   are knowable in seconds and neither is a PR's fault.
3. **The gate's own tooling self-tests sit inside every product gate.** ~90 s per gate
   (in-line: gate tooling, heavy slot, node pin, night window, drain …; background
   `selftests` lane: deploy gates, preflight-suite, merge-train, Tracegate, release
   bus …). Under load they reddened two trains whose product lanes were green
   (casavoga train 4; openwop-app train v41 on `test-preflight-suite.sh`), and a
   kicktodo main-health check hung 1 h 50 m inside `test-heavy`.
4. **STATUS.md is a hot shared file.** Each session edited its own section of one root
   file. Status PRs conflicted with each other in trains (#6557, "CONFLICT (content):
   Merge conflict in STATUS.md"); 10 status PRs were open at once.

Industry evidence the report cites: a scoped pre-merge run backed by a scheduled full
run (Google's presubmit/postsubmit split, Meta and Develocity predictive selection,
Microsoft TIA's periodic full run); GitHub's `concurrency` supersede for redundant
checks; per-file ownership as the standard cure for a hot file (or `merge=union`).

## Decisions

### D1 — Skip main-health when main's exact tree already passed a full gate

`drain-backlog.sh` `main_health` now asks `gated_tree_record` before running the check.
The evidence is the train's own green record, the line `merge-train.sh` prints only
after it verified `origin/main^{tree}` equals the gated tree:

- the drain records it itself after a green train (`main-health/gated-trees.tsv`:
  repo, tree, epoch, commit, log), and
- it reads the same line from any train log in the drain's log dir (`rm-*` trains a
  release manager ran by hand), `-maxdepth 1` so main-health logs never count.

It is never trusted by sha: the commit the line names must resolve in that repo and
its **tree must equal main's tree now**. The record must be younger than the existing
verdict TTL (`OPENWOP_DRAIN_MAIN_HEALTH_TTL_H`, 6 h), because `npm audit` can turn an
unchanged tree red. No line, an unknown commit, a different tree or an old log runs
the check. A skip is cached as a green verdict with `gated: <log>` in the log column.

**Off switch:** `OPENWOP_DRAIN_SKIP_GATED=0`.

> **Correction (review-lane BLOCK on #6608 at 6e720df0e1):** the first draft scanned
> every `*.log` in the log dir, and the drain COPIES the landing line into its own
> `drain-<stamp>.log` (and launchd's `drain-launchd.log`), which stay fresh while
> the loop runs. Their mtime would have carried a days-old gate past the TTL. The
> scan now reads only train logs, each written once: `rm-*.log` and
> `drain-<stamp>-<repo>-<n>.log`. Test: the drain test's appending-log cases.

Sources weighed: the release bus's `gate result GREEN` events carry the tree, but
reading them needs network and gcloud auth, lists only the last 50 events, and is
fail-open by design, so it is a weaker witness than the local line; the Tracegate
`full-<host>.tsv` records a lane, not the whole gate, and the head of whatever
worktree ran it. Both rejected as the primary record. Superseding older pending
checks (the report's "keep only the newest") is moot once the skip lands: a pending
check on an old tip is already re-keyed by sha.

### D2 — `scripts/preflight-machine.sh`, asked before anything is queued

Checks, each printing `✗ <check>: <problem> — fix: <action>`:

| check | fails when | fix it names |
|---|---|---|
| `xcode` (macOS) | `/usr/bin/git --version` exits non-zero or mentions a licence | `sudo xcodebuild -license accept` (the user) |
| `gcloud` | `gcloud auth print-access-token` fails or hangs (non-interactive, bounded) | `gcloud auth login` (the user) |
| `node` | the major first on PATH is not `.nvmrc`'s (Homebrew 23 shadowing nvm 22) | the nvm bin dir to put first |
| `memory` | heavy.sh's own rule: pressure level 4, or with no level, free swap < `OPENWOP_HEAVY_MIN_SWAP_MB` | quit apps / stop a job |
| `docker` | the pinned visual e2e lane will run on that tree (`scripts/lib/pinned-lane.sh`, from PR #6582) and the daemon does not answer | start Docker Desktop, or `OPENWOP_CI_E2E_VISUAL=0` on purpose |

`gcloud` is required for `--for drain|deploy` and advisory for `--for train` (a train
needs no gcloud; its bus calls are fail-open). Docker is never needed to deploy.
Every external call is bounded (`OPENWOP_PM_TIMEOUT_S`, default 20 s) and the whole
process group is killed at the bound: killing only the child left its children
holding the output pipe, and a 2 s bound took 30 s (found by the self-test).

The drain runs the machine-wide checks at the start of each pass and the Docker
check per repo (with that repo's e2e setting). On failure it queues nothing, runs no
main-health check, parks no PR, posts **one** bus note per distinct failure
signature (`preflight-machine[.<repo>].noted`) and, when fit again, one "cleared"
note. The loop re-asks every `OPENWOP_DRAIN_PREFLIGHT_POLL_S` (default 120 s); a
single pass exits 4. If gcloud itself is the failure the note cannot be delivered
(the bus is gcloud); the drain log still says why, and nothing burns a gate.

**Off switches:** `OPENWOP_PREFLIGHT_MACHINE=off` (every check), `--skip a,b`.

### D3 — The tooling self-tests become their own lane, decided by path

`scripts/lib/selftests-lane.sh` decides once per gate, and `ci.sh` guards both the
in-line tooling block and the `selftests` background lane with it:

- **RUN** when a tooling path changed against the merge base with `origin/main`
  (committed, staged, unstaged or untracked): `scripts/**`, `.nvmrc`, root
  `package.json`/`package-lock.json`, `.claude/skills/qualify-live/**`,
  `firebase.json`, and the deploy-gate certification fixture. **Required** there —
  no setting skips them when tooling changed.
- **RUN** as a daily backstop when no complete green run of the lane is recorded in
  this clone (`<git-common-dir>/ci-selftests.tsv`) within
  `OPENWOP_CI_SELFTESTS_MAX_HOURS` (24): drift from a path this list missed is caught
  within a day. Full gates only; quick mode has no backstop.
- **RUN** when the change cannot be computed (no git, no merge base): fail-safe.
- **SKIP** otherwise, with the reason in the gate log.

This is the "nightly full run" for this lane: the Tracegate daemon nightly runs only
the vitest lanes, never `ci.sh`, so the backstop lives in the gate, exactly as
Tracegate's own >24 h FULL lane does (ADR 0880 D5 correction).

A side effect worth naming: `npm run ci:quick` on bare `main` (main-health) has an
empty diff, so it no longer runs `test-heavy.sh` and the other in-line tooling tests,
the place the kicktodo check hung.

**Off switch:** `OPENWOP_CI_SELFTESTS=always` (or `1`) restores every-gate behaviour.

> **Correction (review-lane BLOCK on #6608 at 6e720df0e1):** `selftests_decide`
> runs inside ci.sh's `set -euo pipefail`, and the first draft had three commands
> that exit non-zero on a normal path: the no-match `grep` (every product-only
> gate), `awk` on a missing ledger, and a `[ … ] && echo` inside the RUN reason
> (every tooling gate). Each would have ended the gate silently. The first draft's
> test missed it because it called the function outside `set -e`. Every such
> command is now guarded. The test runs each decision in a `set -euo pipefail`
> subshell as a plain statement, never inside `if`, because bash ignores errexit
> inside a condition. Against the old library it reports 13 of 22 decisions as
> DIED. Also, `git diff --no-renames`: a file moved OUT of `scripts/` now counts
> under its old path.

Not done here: "their own lock namespace" for the heavy-slot self-test (it needs
heavy.sh, out of scope for this workstream).

### D4 — STATUS.md becomes per-session files

Each session records in `status/<session>.md` (first line `# <session>`, the same
fields). Root `STATUS.md` is a short pointer with the instructions. The index is
read, never committed: `scripts/status-index.sh` (one line per session;
`--check` for the shape). The four existing sections were split mechanically (a
round-trip check rebuilt the old Sessions section byte-for-byte). `check-adr-refs`
skips `status/` as it skipped `STATUS.md` (in-flight work cites ADRs on unmerged
branches), and `build-whitelabel-zip.sh` strips `status/`.

Alternative weighed: `STATUS.md merge=union` in `.gitattributes`. Rejected: union
merges silently interleave lines when two sessions edit adjacent lines, and GitHub's
merge does not honour custom merge drivers, so a PR could still show as conflicting.

### D5 — A risky PR enters a drain train only with a review on its exact head; a real pause switch (added 2026-12-06)

> **CORRECTION 2026-12-06 — the drain selected PRs with no regard to risk.** MEASURED:
> `drain-backlog.sh` took any open, non-draft, non-conflicting PR (bus-READY ones
> first), and it put #6618 — a deploy-rollback and gate-script PR with no review pass
> — into a train while the release manager was holding it for review. `batch.sh`
> (ADR 0976 / ADR 1169 F2a) already refused risky PRs without `local/review`; the drain,
> which lands far more PRs, never did. The interim fix was commenting openwop-app out
> of `night-repos`, which stops every PR, not only the risky ones.

- **Classify before selection.** Each candidate is classified with the review lane's
  own rules (`scripts/lib/risk-rules.mjs`, `--lane review`, plus the wide-diff rule
  from `OPENWOP_BATCH_WIDE_FILES`) on its `gh pr diff --name-only` list. The rules are
  read from the train repo's `origin/<base>` (`git show`), never from the drain's own
  checkout: stale rules auto-passed #6626 on 12-04.
- **Risky ⟹ `local/review = success` on the exact head** the listing returned. A
  review on an older head does not count, and a `local/witness` alone is not a review.
  A skip is logged as `drain: #N skipped — risky (<areas>), no local/review success
  on <sha>`. Low-risk PRs behave as before.
- **Fail closed.** A file list that cannot be read, rules that do not load, a status
  that cannot be read, an `origin/<base>` whose tree git cannot read
  (`git rev-parse --verify origin/<base>^{tree}`, checked first), or a repo that ships
  `review-lane.mjs` without the rules: the PR is skipped and the log says why. So a
  git read failure cannot make a repo with a review lane look like one without. A repo
  that git CAN read and that has neither file at `origin/<base>` (today casavoga,
  kicktodo, decktalk, bookai and myndhyve) has no review lane to ask, so it drains as
  before, and the log says that once per pass ("PRs are not risk-checked"). **User
  decision 2026-12-06** (relayed by the coordinator): repos with no review lane keep
  draining as before, with that log line.
- **The selection is re-checked in the slot.** A train can wait hours for the heavy
  slot. Right before `merge-train.sh` runs, inside the slot, a wrapper re-asks three
  things. Each has its own exit code and log line:
  - **exit 10:** a pause file (global or this repo's) now exists (`drain-pause:`). The
    train does not start, and the repo stops for the pass.
  - **exit 9:** a risky PR's live head is not the reviewed head (`drain-pin:`).
  - **exit 11:** `local/review` on that pinned head is no longer `success`
    (`drain-review:`).

  Exits 9 and 11 defer the PR for the pass; it is re-classified on the next one.
- **`merge-train.sh` refuses a head it was not told to expect.** The reviewed heads
  reach it as `OPENWOP_TRAIN_EXPECT_HEADS="<pr>:<sha> …"`. It reads the variable once
  and drops it from the environment, so the gate never sees it. When it reads each
  PR's head, a mismatch exits 1 before any gate runs
  (`merge-train: #N head is <oid>, not the expected <sha>`), and the drain defers that
  PR. `merge-train.sh` already pinned what it read and lands only that head, so a
  reviewed risky head and the landed head can no longer differ.
- **Pause switch.** `~/.config/openwop/drain.pause` (`OPENWOP_DRAIN_PAUSE_DIR`) stops
  the drain from starting anything: no conflict sweep, no docs lane, no train.
  `drain.pause.<name>` pauses one repo. Both are checked before every train, so a
  pause takes effect at the next selection without a restart. They are checked again
  inside the slot right before `merge-train.sh` starts, so a pause written while a
  train waits for the slot stops it too. A train whose `merge-train.sh` has started
  finishes. The log line is `drain: paused by <file> (<first line of the file>)`.
  Commenting a repo out of `night-repos` still works as before.

Test: `scripts/test-drain-review.sh` (32 checks, wired into `ci.sh` next to the
main-health test), on the real `risk-rules.mjs`. It has a fake heavy slot whose
"wait" can write a pause file or flip a review. `scripts/test-merge-train-bisect.sh`
has the expected-heads case (3 checks). Sabotage witnesses (each guard broken, red
shown, guard restored):
- the selection's `local/review` check replaced by `true`: 12 red;
- the in-slot review re-read removed: 2;
- the in-slot pause check removed: 4;
- the `origin/<base>` read check removed: 2 (an unreadable main trained every PR);
- `merge-train.sh`'s expected-heads check removed: 3.

## Safety properties (BRIEF-common)

- **No untested tree merges.** Nothing here changes what a train merges or its tree
  check. D1 skips only the bare-main pre-check, and only for a tree a full gate
  already passed within the TTL. D3 skips only the gate's *own tooling* tests, only
  when no tooling path changed, and never on an unknown diff.
- **A full run at least daily.** Tracegate's FULL lane and audit are untouched; the
  tooling lane gets its own 24 h backstop.
- **Critical areas never pass on a retry; holes still suspend selection; deploys ship
  only gated commits and never move backwards.** Untouched: no retry, Tracegate or
  deploy logic changes. D2 only refuses to start.
- **No freeze, ruleset or exclusive hold.** The preflight blocks only this machine's
  own drain, and only while the machine is unfit.

## Phases

| Phase | What | Evidence |
|---|---|---|
| P1 | D1 skip + record in `drain-backlog.sh` | `scripts/test-drain-main-health.sh` cases 7–7d |
| P2 | D2 `preflight-machine.sh` + drain wiring | `scripts/test-preflight-machine.sh` (26), drain test case 8 |
| P3 | D3 `lib/selftests-lane.sh` + `ci.sh` guards | `scripts/test-selftests-lane.sh` (21) |
| P4 | D4 `status/`, `status-index.sh`, consumers | round-trip check; `check-adr-refs` witness |
| P5 | D5 review-gated drain selection + `drain.pause` + in-slot re-check + `OPENWOP_TRAIN_EXPECT_HEADS` (2026-12-06) | `scripts/test-drain-review.sh` (32), `scripts/test-merge-train-bisect.sh` expected-heads case (3) |

Sabotage witnesses (each broke the guard, showed red, restored): D1 accepting any
gated sha (2 red), ignoring the log TTL (1), no machine preflight (6), no off switch
(1); D2 licence text ignored, token refresh not run (4), node major not compared (3),
critical pressure treated as fine, Docker not probed, timeout killing the child only;
D3 regex missing `scripts/` (3), no backstop (2), fail-open on no merge base (2), the
background lane unguarded (1); D4 `check-adr-refs` without the `status/` exclusion
(3 dangling).

## Open questions

- [x] D5: should a night repo with no review lane at `origin/<base>` drain as before,
      or stop? **User decision 2026-12-06:** it keeps draining as before, with the
      "not risk-checked" log line.
- [ ] D5: `scripts/drain-backlog.sh` (and `night-run.sh`, `conflict-sweep.sh`) match no
      risk rule, so a change to them alone is not routed to the review lane. Add them
      to the `gate` pattern in `scripts/lib/risk-rules.mjs`.

- [ ] Call `preflight-machine.sh --for train` from `merge-train.sh` and
      `--for deploy` from `deploy.sh` (both owned by other workstreams; one line each
      before their first queue/acquire).
- [ ] Run `ci-selftests` from the Tracegate daemon nightly as well, so the backstop
      rarely lands inside a product gate.
- [ ] Give the heavy-slot self-test its own lock namespace (heavy.sh).
- [ ] Vendor D2/D3 to the white-label repos through the tooling sync.
- [ ] Re-measure after a week: main-health checks run vs skipped, gate minutes saved,
      tooling-lane reds.
