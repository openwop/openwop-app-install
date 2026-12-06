# ADR 1231 — Tracegate entry by miss RATE, and a machine-written flaky-test quarantine

Status: Accepted — P1–P3 implemented in this PR; P4 (schedule the probe, retire the hand list) and P5 (upstream) open

Date: 2026-12-03. Workstream C of the CI fixes, plan items 3 (the policy half)
and 11 of the CI deep-dive report ("Local CI gating best practices",
`openwop-ci-research/reports/`). Builds on ADR 0880 (Tracegate), ADR 0918
(frontend early entry), ADR 0980 (Red Reader), and the 2026-12-02 serial
load-sensitive lane (`scripts/lib/load-sensitive-tests.txt`).

## Context

**Item 3: the backend lane never leaves shadow.** The report measured the backend
lane at 17.8 min, about 75–80% of a green gate, and a selection that needs only
13–20% of that on narrow changes. The lane has been in shadow for weeks with the
status line "misses: 9, one in the last 14 days". The report inferred that
flake-triaged misses count against the bar. **That inference is wrong, measured
from source and from the live ledger on 2026-12-03:**

- `entryBar()` in `scripts/tracegate.mjs` (host code; the vendored tracegate-ci
  copy holds only the broker, ledger and red modules) already drops every miss
  whose latest verdict is `flake`. All 18 of the week's flake-triaged misses were
  ignored.
- What held the lane was **six UN-triaged misses from a single gate**
  (2026-11-27T11:46Z, head `f3bb33c4a570`). That gate failed nine files at once
  under load. Its solo re-check reached three of them, all of which passed alone
  and were triaged `flake`. The other six were never re-run, so they stayed
  untriaged. Under the old rule ONE untriaged miss suspends the lane for 14 days,
  so this one gate kept the backend lane in shadow until 2026-12-11. In that
  window the lane logged 146 gates.

So the defect is real but different: one event, on one bad gate, overrides 146
observations. Meta's predictive test selection, Develocity and Microsoft TIA all
judge a selector by its miss **rate** against a target. None of them judge it by
the most recent single miss.

**Item 11: the serial lane is a hand-edited list on the merge path.** Dropbox's
Athena exists to remove exactly this. Uber marks a test unstable after a failure
in its last X runs and releases it after N consecutive passes. Atlassian keeps
quarantined tests running in non-blocking lanes and releases them automatically.
Slack names "suppressed tests do not run" as its V2's main weakness. Trunk and
Uber never quarantine critical tests.

## Decision

### D1 — The entry bar judges a miss RATE (`scripts/tracegate.mjs` `entryBar`)

All of this is judged over the existing 14-day window (`MISS_SUSPEND_DAYS`):

| miss's latest verdict | effect |
|---|---|
| `flake` (passed alone at the same tree) | **never counts** (unchanged) |
| `hole` (triaged, or a Red Reader escalation) | **suspends at once**, as before |
| none (the re-check timed out, was capped, or never ran) | counts toward the RATE |

- **The rate** is the number of distinct gates with an untriaged miss, divided by
  the gates observed in the window. It is counted per gate because one load storm
  logs all its misses with one timestamp: nine failed files are one bad
  observation, not nine.
- The lane is suspended when the rate is above `MISS_RATE_MAX`, which defaults to
  **2%**. With about 10 backend gates a day, that allows two unexplained gates in
  14 days and suspends on the third.
- **A miss that FAILS alone is now triaged `hole` by the gate's re-check.**
  Before, it suspended because it was untriaged. Under the rate rule that would
  have weakened a real hole into one rate sample, so the re-check now writes the
  verdict explicitly. A person's later `triage --verdict flake` still wins.
- **Unchanged:** the observation and span bars, early entry with a 20% audit,
  the 5% audit after that, the full lane when the last complete full run is
  more than 24 h old, the 72 h footprint age limit, H101, and the date-bomb
  sweep.
- **Off switches:**
  - `OPENWOP_TRACEGATE_ENTRY_POLICY=single-miss` restores the old rule: any
    untriaged miss suspends.
  - `OPENWOP_TRACEGATE_MISS_RATE_MAX=<0..1>` sets the threshold.
  - `OPENWOP_TRACEGATE_BACKEND=shadow` still pins the lane.
- `status` and the gate's `select` line now print the holes, the rate and the
  threshold. `entryBar()` keeps every existing field. `recentMiss` now means "the
  miss policy suspends".

**Where it lives: host-side.** The entry bar is not in the vendored package, so
nothing under `scripts/vendor/tracegate-ci` changed. Upstream tracegate-ci #41
("count verified predictions, not runs", under review on 2026-12-03) rewrites the
OTHER half of the same `entryBar()` in upstream `src/predictor.mjs`:

- #41 replaces the run-count floor with ≥ 1000 verified predictions on ≥ 10
  distinct commits.
- #41 keeps "no untriaged miss in 14 days" unchanged, which is the rule this ADR
  replaces.

The two changes are orthogonal, and this ADR aligns with #41 instead of competing
with it. It keeps #41's field names (`recentMiss`), leaves the observation floor
alone, and should be proposed upstream as a follow-up on top of #41. That
follow-up would add the per-gate miss rate and the "fail-alone ⇒ hole" triage
in `predictor.mjs` and `red.mjs`. The host ports #41 when it next re-vendors.
Measured on this ledger, the backend lane passes #41's verified bar too: 146
shadow gates in 14 days, each with about 3,300 reusable predictions checked.

### D2 — A machine-written quarantine (`scripts/lib/quarantine.mjs`)

**Evidence the gate writes itself** goes to
`<ledger>/quarantine/outcomes-<host>.tsv`:

- `flaky`: the file failed in a run, then passed alone at the same tree. It is
  written by `tracegate.mjs red recheck`, which the gate already runs on every red
  lane.
- `real`: the file failed alone too. This is evidence only, and it never
  quarantines anything.
- `clean`: the file passed under FULL load, in the gate's parallel lane or in
  the probe (D3). It is written by `tracegate.mjs report`, but only for watched
  files (quarantined, hand-listed, or flaky in the window), which keeps the log
  small.
- `fail`: the file failed in the non-blocking lane.

**The set is a pure function of all hosts' outcomes.** It is re-derived on every
record, so two gates writing at once converge. It is written atomically to
`state.json`.

- **JOIN:** N = 2 flaky outcomes within W = 14 days put the file in tier `serial`.
  The serial lane is the existing one-worker lane: it still blocks and is still
  under Tracegate.
- **DEMOTE:** if a file is still flaky after joining, while it runs isolated in
  the serial or non-blocking lane, N = 2 more times, it moves to tier
  `nonblocking`. This tier runs every gate in its own one-worker lane, after the
  serial lane. A red there is printed loudly, recorded and merged into
  Tracegate's results. It does not fail the gate. Probe flakes do not demote,
  because the probe starves the file on purpose.
- **CRITICAL files are never non-blocking.** A file is critical when its path
  names an area (auth, session, tenant, RLS, erasure, consent, retention, Stripe,
  billing, payments, commerce, migrations, secrets, BYOK, KMS, credentials,
  redaction, signing) or when it imports source that `scripts/lib/risk-rules.mjs`
  puts in the auth, erasure-tenant, payments, secrets or migration areas. That is
  the same area list the review lane uses. Such a file stays `serial`, which is
  blocking, and its state says why. The rule is enforced twice:
  1. `derive()` never demotes a critical file.
  2. `list --tier nonblocking` filters out critical files and lists them as serial
     whatever the state says.
- **LEAVE:** M = 5 clean full-load outcomes in a row after the file's last flaky
  one. A flaky outcome or a non-blocking red resets the streak. A pass in the
  serial lane is not full load and does not count.
- **Every addition, removal and demotion is logged** to `log-<host>.tsv` (`at`,
  `action`, `lane`, `file`, `tier`, `reason`) and printed.
- **A non-blocking file is always selected by Tracegate.** It is never reused, so
  its red can never be hidden by reuse and can never be logged as a MISS: its
  flakes must not feed D1's rate. A serial-tier file keeps normal selection.

**ci.sh reads both lists.**

- The serial lane is the hand list plus tier `serial`. A stale hand-list entry
  still fails the gate. A quarantined file that no longer exists simply drops
  out, because a machine list must not red the gate on a rename.
- The non-blocking lane is tier `nonblocking`.
- The parallel run excludes all of them, through a temp exclude file that is
  removed after the lane. When the quarantine is empty, the exclude file is the
  hand list itself, byte for byte as before.
- The backend date-bomb sweep uses the same split.
- `OPENWOP_QUARANTINE=off` records nothing and lists nothing: the hand list
  alone, as before this ADR. `OPENWOP_QUARANTINE_NONBLOCKING=off` keeps every
  quarantined file serial.
- The thresholds can be set with `OPENWOP_QUARANTINE_JOIN_N`, `_WINDOW_DAYS`,
  `_RELEASE_M` and `_DEMOTE_N`.

**The hand list is being retired.** It stays authoritative while it exists.
`quarantine.mjs status` shows each entry's clean full-load streak and marks it
"retireable" at M. Removing an entry is still a reviewed edit.

### D3 — A nightly low-resource probe (`scripts/lib/quarantine-probe.sh`)

The probe runs the whole backend suite, quarantined and hand-listed files
included, at full worker width but starved of CPU:

- **How it starves the suite:** on macOS it uses `taskpolicy -b` (background
  QoS, clamped to the efficiency cores). Elsewhere it uses `nice -n 19`.
  `--workers N` narrows the width, and `--no-starve` gives a plain run.
- **Why:** this is Uber's "deliberately limited resources" main-branch job. CPU
  starvation is the dominant cause of JavaScript flakiness (Silva et al., arXiv
  2310.12132).
- **What it records:** each failure is re-checked alone through the gate's own
  bounded `red recheck`, in batches of 10, up to `--max-batches`, with outcomes
  marked `probe`. A watched file that passes is recorded clean. This is the only
  source of full-load clean runs for files that the gate isolates.
- **What it never does:** it takes the heavy slot, ingests no footprints, triages
  nothing and never fails.
- **No launchd job is installed** (by brief). Schedule it from the nightly driver.

> The brief said "with fewer workers". Fewer workers on an idle machine give each
> test MORE CPU, which hides load sensitivity instead of finding it. So the
> default keeps full width and starves the CPU. `--workers` exists for anyone who
> wants the literal reading.

## Measured effect (2026-12-03, live ledger on MacBook-Pro-48)

- **Backend, old rule:** shadow, "entry bar not met", because of one untriaged
  gate.
- **Backend, new rule:**
  - 0 holes in 14 days.
  - An untriaged-miss rate of **0.7% (1 of 146 gates)**, under the 2% threshold.
  - The last complete full run was 0 h ago.
  - **The backend lane would enter `enforce` on its next gate, at a 5% audit**,
    because the span is over 14 days.
  - This PR does NOT force the mode. Pin it with `OPENWOP_TRACEGATE_BACKEND=shadow`
    if that is not wanted yet.
- **Frontend:** unchanged. The bar is met, and the lane runs full only because
  its last full run was 40 h ago.
- **Classifier on the report's five repeat offenders:**
  - `kms-backends` and `adr1185-iso10-cross-tenant-routes`: critical by name.
  - `media-image-dimensions` and `adr1192-analytics-parquet`: critical because
    they import `src/storage/`. This is conservative: they can be serial, never
    non-blocking.
  - `destructive-lane-census`: not critical.

## Alternatives weighed

- **Only stop counting flake misses.** Rejected: that was already true, so it
  would have changed nothing.
- **Shorten the 14-day window.** One bad gate would still win over hundreds of
  good ones, just for less time. A rate measures the selector, and a window does
  not.
- **Auto-triage untriaged misses as flakes.** Rejected: it would turn "never
  checked" into "checked" and lie in the ledger.
- **Count holes as a rate too.** The report suggested this. Rejected per the
  brief's safety properties: a footprint hole is a recorder bug, and selection
  must stop.
- **Disable quarantined tests (Slack V2).** Rejected: nothing would ever release
  them. The non-blocking tier keeps them running and recording.
- **Keep flake state in the repo (a generated list in git).** Rejected: every
  transition would be a PR on the merge path, which is the thing being removed.
  The ledger is shared by every worktree, as Tracegate's is.
- **Vendor-side change.** Not applicable to D1, because the entry bar is host
  code. The upstream follow-up is described under D1.

### D2 correction: review-lane round 1 (2026-12-03, PR #6610 at `4fa83fd3f3`)

> The review lane BLOCKED the first head. Its blocker was that a real regression
> could become non-blocking and stay that way. The bullets above are kept as
> written. Where this note contradicts them, this note wins.

1. **A non-blocking red gets the solo re-check that a red lane gets.**
   - `quarantine.mjs nb-verdict` re-runs each red non-blocking file ALONE, in its
     own process group, with a 300 s timeout.
   - **Passes alone:** it is recorded `flaky` and the gate continues.
   - **Fails alone or times out:** it is recorded `real` and **the gate fails**.
   - No readable results means the red stands.
   - So a deterministic failure in a non-blocking file can never let a gate pass.
     The `test-serial-lane.sh` witness goes red when that is broken.
2. **`derive()` acts on `real`.** A `real` outcome puts a quarantined file back
   in the **blocking** serial lane, from any tree. It then has to earn
   non-blocking again from zero.
3. **Release is reachable from the gate alone.** `clean` passes in any lane
   (serial, non-blocking, parallel or probe) count toward the M = 5 release. This
   supersedes "a pass in the serial lane does not count".
   - If a released file is still load-sensitive, it simply re-joins after N flakes.
   - Retiring a hand-list entry still needs full-load (parallel or probe) passes.
4. **Evidence is keyed by tree.** Each outcome records the tree it ran on. Only an
   isolated flake on a tree in `main`'s history (the newest 3000 commits) counts
   toward DEMOTE. A train's landed tree is `main`'s tree, by `merge-train.sh`'s
   own check, so train evidence counts once the train lands.
   - Excluded: an unmerged PR's reds, a red train's reds and a bisect half's reds
     can never make a file non-blocking.
   - Joining the blocking serial lane, a `real` and a release still take evidence
     from any tree, because each one moves toward more blocking or back to the
     parallel lane.
5. **Critical is transitive and includes egress.**
   - `egress` (plus `egress`, `ssrf` and `outbound` in file names) is now a
     critical area, matching the review lane's list.
   - A test is critical if its newest Tracegate footprint **loaded** any module in
     a critical area.
   - A test with **no footprint** is critical, because it cannot be shown safe.
   - In practice, most backend tests that boot the app are critical. For those,
     non-blocking is unavailable and the serial lane is the only quarantine. That
     is the intended, conservative result.
6. **The date-bomb sweep** runs both tiers **blocking**: a date bomb is
   deterministic, so there is no flake to forgive. The sweep also removes its
   temporary exclude file.

**Review-lane round 2 (at `b232f44538`).**
7. **A dirty tree or a moved HEAD carries no demotion weight.** `evidenceTree()`
   records `tree=''` when `git status --porcelain --untracked-files=no` is
   non-empty, or when HEAD is no longer the head the run started at. A worktree
   at `origin/main` with uncommitted edits did not test `main`'s tree, so its
   evidence must not count as `main`'s.
8. **`nb-verdict` forgives only a red that its failures fully account for.**
   - ci.sh passes the lane's own file list (`--files`).
   - The red stands unless every non-blocking file reported a terminal result,
     and every failure then passed alone.
   - So a missing result (a crash, OOM or killed worker) next to a flake in
     another file stays red.
9. **`OPENWOP_QUARANTINE_RECHECK_CMD`** (the fake solo runner) is honoured only
   beside `OPENWOP_QUARANTINE_SELFTEST=1`. Without the marker, `nb-verdict`
   refuses and the red stands.

**Review-lane round 3 (at `25d6e21f14`).**
10. **`nb-verdict` re-runs EVERY non-blocking file alone, not only the failed
    ones.** Vitest 4.1.12 exits 1 on an unhandled error while every file is
    still marked `passed`. Before this, a flake in file A (passes alone) plus an
    unhandled throw in file B (marked passed, never re-run) went green. Now the
    red is forgiven only if every non-blocking file passes alone. A file that
    was marked passed and fails alone is recorded `real` and the gate fails.
    A red with no failed file at all still stands without a re-run (stricter
    than the review asked: nothing names a flake to forgive). Witness:
    `test-serial-lane.sh` "an unhandled error in one non-blocking file (marked
    passed) + a flake in another stays RED".
11. **The run's starting fingerprint.** `ci.sh` (beside `CI_TREE_AT_START`) and
    `quarantine-probe.sh` export `OPENWOP_QUARANTINE_START_HEAD` and
    `OPENWOP_QUARANTINE_START_CLEAN` (a failed `git status` counts as dirty).
    `evidenceTree()` records `main`'s tree only if the tree was clean at the
    start AND is clean at record time, on the same HEAD. Witness: the
    `no-start-check` sabotage mode of `quarantine-selftest.mjs`.

**Timed-out rechecks (the optional item).**
- **Inside the quarantine:** a non-blocking file that times out alone is `real`,
  so it goes back to blocking and the gate fails.
- **For D1's rate:** a Tracegate miss whose solo re-check timed out stays
  untriaged. It counts in the rate as one bad gate, not as a hole.
- **Why not count it as a hole:** a timeout under load is the commonest flake
  signature here. Counting it as a hole would bring back the single-event
  suspension that D1 removes.
- **The backstop:** the Red Reader can still escalate a timed-out miss to `hole`.

## Safety properties (brief)

| Property | How it holds |
|---|---|
| No untested tree is merged | Every quarantined file still RUNS every gate: serial ones are selected by Tracegate and non-blocking ones are always selected. A non-blocking red stops blocking ONLY when every red file passes alone at the same tree. A file that fails alone fails the gate and goes back to blocking. Only evidence from `main`'s trees can make a file non-blocking. |
| A full run at least daily, with its audit | Unchanged: the gate runs the full lane when the last full run is more than 24 h old, with a 5% or 20% audit. A non-blocking red makes `allFilesPassed` false, so it can only make a FULL run more likely, never less. |
| Critical areas never pass on a retry | A critical file is never non-blocking, enforced in `derive()` and again in `list()`. Critical is TRANSITIVE: any module the test loaded counts, from its footprint, and no footprint means critical. Egress counts as a critical area. The serial lane is blocking, and a serial red fails the gate. |
| A hole still suspends | It does, and a miss that fails alone is now explicitly triaged `hole`. |
| Deploys, `main` and freezes | Untouched. Nothing here gates deploys, holds `main`, or takes an exclusive lock. |

## Phases

| Phase | What | State |
|---|---|---|
| P1 | D1: rate policy, fail-alone ⇒ hole, status lines, tests | this PR |
| P2 | D2: `quarantine.mjs`, gate hooks (`report`, `red recheck`, `select`), ci.sh tiers, self-tests | this PR |
| P3 | D3: `quarantine-probe.sh` (script only) | this PR |
| P4 | Schedule the probe nightly (operator), then retire the hand list entry by entry as `status` marks them retireable | open |
| P5 | Upstream: propose D1's rate and fail-alone triage to tracegate-ci on top of #41, then re-vendor | open |

## Open questions

- [ ] Thresholds: is a 2% miss rate, N=2/W=14d, M=5 and demote N=2 right? Re-read
      `quarantine.mjs status` and `tracegate.mjs status` after two weeks.
- [ ] `outcomes-*.tsv` lives in `<ledger>/quarantine/`, which `tracegate.mjs sync`
      does not copy, so each machine quarantines from its own evidence. Should it
      sync like `triage-*.tsv`?
- [ ] The frontend has no serial lane, so its outcomes are recorded but not acted
      on.
- [ ] The transitive critical rule marks most app-booting backend tests critical.
      For them, non-blocking is unavailable. This is conservative by design (the
      review lane's ask). Revisit only if the serial lane grows too slow.
