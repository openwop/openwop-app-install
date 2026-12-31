# ADR 1252 — gate lessons from landing a 35-PR batch

Status: implemented

## Context

On 2026-12-18 one session landed 35 Campaign Studio PRs (#6889–#6924) as one batch:
`origin/main` plus every PR head, then one `npm run ci`. It took six gate runs.

| Run | Stopped at | What it found |
|---|---|---|
| 1 | static: chain packs | two PRs each took a pack to the same version (#6904/#6905, #6908/#6915) |
| 2 | static: backend typecheck | type errors in nine PRs' own tests (the proofline kit's data catalog drift from #6900 was found by hand beside it) |
| 3 | static: distributions | a cross-feature import not on the allowlist (#6895) |
| 4 | static: frontend lint and build | hex colours in help text (#6904, #6918), error notices without `announce` (#6894, #6911, #6917) |
| 5 | the backend suite | 13 failures that came from combining the PRs |
| 6 | the backend suite | the fixes for all of the above; statics passed. 16 files red, all timeouts at load 13–26 (several catalog tests at 15–90 s each), each passing alone. The run stopped there, so the frontend suite never ran: run by hand afterwards, it had two real ratchet reds (#6911) |

Each of runs 1–4 stopped on one static check, because the gate stops at the first failing
static check, and each restart cost the whole start-up again. In run 5, 10 of the 13 real backend
failures were on screen within about 10 minutes of a ~75-minute lane, and the gate ran
the rest before it reported. And run 1's failure is the one ADR 1199 solved for CasaVoga,
in a repo that shipped no hook.

## Decision

**D1 — the gate reports every static failure in one run.** In `scripts/ci.sh` each static
check from the vendored-schema check through the import-boundary check (28 commands,
including the backend typecheck, the proofline kit and the distribution checks) runs
through `sc`: a failure is recorded and the gate goes on to the next check. After the
frontend's lint/build/test-types lane is joined (which already ran its three steps
side by side), `statics_verdict` stops the gate before the suites with the whole list.
- Only one-shot external commands are wrapped. A `||` turns off `set -e` inside a
  function or a subshell, so wrapping one could let it fail half-way and read green;
  the self-test refuses any call site that is not `node`, `bash` or `npm`.
- A failure in a step that is not wrapped (the backend build, say) still stops the gate
  at once, and the EXIT trap prints the static failures recorded before it.
- `OPENWOP_CI_STATICS_KEEP_GOING=0` restores stop-at-first.
- Test: `scripts/test-ci-statics-keep-going.sh` (gate self-test lane).

**D2 — the gate starts the test files this change touched first.** Tracegate's `select`
writes `priority.txt` beside `selected.txt`: the selected files whose run reason names
something in their own footprint that this change touched (a function they ran, a module
they loaded, a file they read, the test file itself), as against a reason that makes a
file run on any change (no footprint, an old one, a new lockfile or Node, a quarantine).
Both vitest configs use `PrioritySequencer` under the gate, which moves those files to
the front and keeps vitest's own order within each group.
- Order only: what runs, and what counts as green, are unchanged. With no run dir or an
  empty list the order is vitest's own.
- The sequencer file is byte-identical in both workspaces; a backend test pins that.
- Tests: `isTargetedReason` both ways and `priority.txt` in `scripts/test-tracegate.mjs`;
  `backend/typescript/test/priority-sequencer.test.ts`.
- To port upstream to tracegate-ci: `isTargetedReason` and the `priority.txt` write are
  self-contained in `select`; the sequencer is the consumer side.

> **CORRECTED 2026-12-18: nothing to port.** The public tracegate-ci package already has
> this, and more: the Conductor (`src/conductor.mjs`, mode `order`) ranks each file by
> its run reason, its recent failures and its duration, scores the order it chose on
> every red run, and hands the order to `tracegate-ci/sequencer` through
> `TRACEGATE_ORDER`. D2 is this repo's minimal version of it (run reason only,
> two groups). When this repo selects through the package instead of its fork, D2
> should be replaced by the Conductor, not kept beside it.

**D5 — a red backend suite no longer hides the frontend suite (added 2026-12-18).** Run 6
below showed the cost: the gate stopped at the first red lane, so two real frontend reds
stayed hidden behind 16 load timeouts and were found only by a manual run afterwards.
Now, on a red backend suite, `frontend_after_backend_red` runs the whole frontend suite
(no Tracegate selection or recording: the gate is red whatever it says) and prints its
FAIL lines and verdict before the gate exits with the backend's code.
- It adds the frontend suite's time (5–10 minutes) to a red gate, and nothing to a green
  one. A run that finds nothing new tells the reader the backend reds are all there is.
- The merge train reads failing files from Tracegate's red packets, not from the log, so
  this run cannot change a train's flaky or bisect verdict.
- `OPENWOP_CI_SUITES_KEEP_GOING=0` restores stop-at-backend.
- Test: `scripts/test-ci-suites-keep-going.sh` (gate self-test lane).

**D3 — this repo ships the train's version hook.** `scripts/train-allocate-versions.sh`
(the allocator is `scripts/lib/train-allocate-versions.mjs`, ported from CasaVoga's) runs
after each car. A pack in `packs/feature.*` or `packs/vendor.openwop-app.*` whose content
the car changed, and whose version the car did not move past the train so far, gets the
next version at the author's own bump level (patch by default). It rewrites the schema
`$id`s, the pin in `backend/typescript/src/features/packPins.ts` and
`packs/.steward-manifest.json`, then runs `check-pack-schema-ids` and the steward manifest
check. `resolve` settles conflicts only in the steward manifest and in hunks that differ
only in a pack version.
- **Unlike CasaVoga's, `scope` relaxes nothing.** Batches built by hand and smash merges
  land here without the train, so `check-pack-version-bump` still requires every author
  to bump. The hook only separates siblings that claimed the same number.
- Upstream packs (`core.openwop.*`, `vendor.myndhyve.*`, `community.*`) and example chain
  packs keep the versions they were synced or published at.
- Test: `scripts/test-train-allocate-versions.mjs` (gate self-test lane).

> **ADDED 2026-12-23: the hook also settles `CHANGELOG.md` when two cars only add to it.**
> Most PRs add their entry at the top of a section, so two of them clash there although
> their code does not. MEASURED: of eleven open PRs merged in order, three stopped on
> `CHANGELOG.md` and nothing else. `resolve` now keeps both entries, the train's first,
> when each side is whole new entries at one place (the diff3 base is empty, each side opens
> with an entry, and what follows does too) and no entry is on both. A line added to an
> existing entry, an entry both sides add, an edit or a
> removal of an existing line, a hunk that carries a heading, and every other file are
> still the author's to resolve.

> **ADDED 2026-12-25: the hook also settles the import-closure allowlist.**
> `ceilingHistory` in `scripts/distribution-import-closure.allowlist.json` only takes records
> at the end, so every two PRs that add one clash, and each landing made the others merge
> main and measure again. On a conflict in that file, `resolve` keeps main's records first
> and unchanged, merges the two sides' sites and reasons entry by entry (a site one side
> removed stays removed), and appends one record: the PR's own words, and the count
> `gen-distribution.mjs` measures on the merged tree. The hook runs before any install, so
> the measurement may borrow the main checkout's `typescript` package.
> It never invents. It leaves the conflict to the author when the merged tree has an import
> neither side lists, or lacks one that is listed; when both sides changed one site or one
> reason differently; when an old record was rewritten; or when the count moved and the PR
> gave no reason. An owner gets the same result by hand, during a merge of main:
> `bash scripts/train-allocate-versions.sh settle-imports`.
> The PR's words are kept as written, so do not put counts in a record's `why`: the settled
> note at its end carries the measured ones.
> MEASURED on two open PRs that clashed on it: #7724 settles at 336 and #7373 at 334 (main
> had 333), and `gen-distribution.mjs --check` accepts both.

**D4 — the defect-pin vocabulary check skips translation catalogs.** The creative-briefs
size help, "Leave both empty if it is not fixed yet.", matched "NOT FIXED". The check is
about prose in tests that blesses a defect; product copy is never that, and rewording
copy to satisfy it is the wrong fix. `i18n/` and `locales/` directories are not scanned,
and the test pins both that none is read and that the catalog that triggered this exists.

## Not done, and why

- **A serial lane for the slow catalog tests.** It already exists: the ADR 1231 quarantine
  moved `core-shrink-w1-structured-handoffs` into the serial lane on its own at 11:00Z the
  same day, and rotates such files in and out on their record.
- **Admitting a PR only after `ci:quick` on its own head** is a release-manager rule, not
  gate code: it is in the release-manager skill (§4, "A 35-PR batch took six gate runs").
  > **CORRECTED 2026-12-19 (ADR 1253 D6):** that section is gone with the role. The rule survives as the per-PR bar in the `release-manager` handbook § 1 ("`npm run ci:quick` passes on its own head").
- ~~Running the frontend suite after a red backend suite~~: done as D5, at the user's
  "fix all of the open issues".

## Alternatives weighed

- **An ERR trap over the whole static section** instead of wrapping each command. Rejected:
  it changes `set -e` semantics for every subshell and command substitution in ~500 lines,
  where a half-run step could then read green.
- **Ordering by recent failure history** (vitest's own cache). The gate's worktrees are
  fresh, so that cache is empty exactly when it is needed; the footprint is not.
- **Relaxing `scope` as CasaVoga does.** It would let a pack land un-bumped through any
  path that is not the train.

## Implementation record

| Part | Where |
|---|---|
| D1 | `scripts/ci.sh` (`# >>> keep-going statics`), `scripts/test-ci-statics-keep-going.sh` |
| D2 | `scripts/tracegate.mjs` (`isTargetedReason`, `priority.txt`), `*/prioritySequencer.ts`, both `vitest.config.ts` |
| D3 | `scripts/train-allocate-versions.sh`, `scripts/lib/train-allocate-versions.mjs`, `scripts/test-train-allocate-versions.mjs`, CLAUDE.md correction; the import-closure allowlist (2026-12-25): `scripts/lib/settle-import-allowlist.mjs`, `scripts/test-merge-train-allocate.sh` |
| D4 | `backend/typescript/test/defect-pin-vocabulary.test.ts` |
| D5 | `scripts/ci.sh` (`# >>> keep-going suites`), `scripts/test-ci-suites-keep-going.sh` |
